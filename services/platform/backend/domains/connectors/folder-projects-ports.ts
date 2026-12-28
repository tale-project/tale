import type { Sql } from 'postgres';

import {
  probeConnection,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  folderKey,
  folderScope,
  WebdavSourceError,
} from '../../core/webdav_source/connection.ts';
import {
  webdavPropertiesProvider,
  type FolderIdentityProvider,
  type FolderListing,
} from '../../core/webdav_source/folder_identity.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import { ProjectError } from '../projects/service.ts';
import {
  createWebdavProjectSyncConfig,
  findOverlappingWebdavSync,
  listWebdavProjectSyncConfigs,
  SYNCED_ONCE_SENTENCE,
} from '../webdav_source/project-sync.ts';
import {
  markWebdavNeedsReauth,
  readWebdavConnection,
  resolveWebdavSession,
  type ResolveSessionResult,
  type WebdavConnectionRef,
  type WebdavConnectionView,
} from '../webdav_source/service.ts';

/**
 * What the folder-projects store takes from the WebDAV file source and from
 * the syncs of project folders, as the shapes the store needs and no more.
 *
 * The store names no function of those modules: this file is the one place
 * that joins them ({@link liveFolderProjectsPorts}, at the foot), so the store
 * is tested over doubles of the shapes below and the live join is tested
 * against the real doors' answers. A listing is the file source's own
 * (`FolderListing`), read through its identity provider, so another way to
 * learn a folder's id is another provider and changes nothing here.
 */

/** A project's sync, as the store needs to read it. */
export interface ProjectSyncConfig {
  readonly projectId: string;
  /** The member whose connection the sync runs under. */
  readonly userId: string;
  /** The id the folder had when the sync was made; null for one made
   * without. */
  readonly remoteId: string | null;
  /** The folder's path as the sync last knew it. */
  readonly remotePath: string;
}

/**
 * What making a project's sync came to.
 *
 * `existing` is also the answer for a sync bound to the SAME folder (the
 * same id) under an older path or another address: a folder renamed on the
 * server is the normal case, the sync follows it by its id, and a pass that
 * called it a failure would raise an alarm at every rename.
 */
export type ProjectSyncAnswer =
  | { readonly status: 'created' | 'existing' }
  /** The project has a sync bound to ANOTHER folder than the one named (a
   * different id, or none); it was left as it was. */
  | { readonly status: 'repoint_needed'; readonly pointsAt: string }
  /** The project was archived before its sync was made. */
  | { readonly status: 'archived' }
  /** The sync was not made; `detail` is a sentence a person can read. */
  | { readonly status: 'refused'; readonly detail: string };

export interface FolderProjectsPorts {
  /** The member's WebDAV connection, ready to dial. */
  resolveSession(
    sql: Sql,
    ref: WebdavConnectionRef,
  ): Promise<ResolveSessionResult>;
  /** The server refused the member's password: ask them to connect again. */
  markNeedsReauth(sql: Sql, ref: WebdavConnectionRef): Promise<void>;
  /** Whether the server's top folder accepts the connection's password.
   * Throws a `WebdavSourceError` for what the server says if it does not. */
  probeConnection(session: WebdavSession): Promise<void>;
  /** What the member's connection is: `connected: false` with no `status`
   * says none was ever made, or it was disconnected on purpose; a `status`
   * says one exists that the server refused or nobody can read. */
  readConnection(
    sql: Sql,
    ref: WebdavConnectionRef,
  ): Promise<WebdavConnectionView>;
  /** The direct subfolders of `parentPath`, each with the id the server
   * gives it. Throws a `WebdavSourceError` for what the server refused. */
  listSubfolders(
    session: WebdavSession,
    parentPath: string,
  ): Promise<FolderListing>;
  /** The part of every key under one base folder that names the member and
   * the base folder: made of the member and the id the server gives the base
   * folder, and, only for a server that gives it none, of the connection's
   * canonical address. */
  folderScope(args: {
    memberId: string;
    parentRemoteId: string | null;
    normalizedBase: string;
  }): string;
  /** The key a folder's project carries: the scope and the folder's id. It
   * holds no address, path or name. Throws for an id that cannot name a
   * project (too long, not plain text). */
  folderKey(scope: string, remoteId: string): string;
  /** One sync for a project's folder, made once for the project. Answers a
   * refusal of the project or of the file source as `refused` or `archived`
   * and throws only for a fault. */
  ensureProjectSync(
    sql: Sql,
    args: {
      organizationId: string;
      userId: string;
      projectId: string;
      remotePath: string;
      remoteId: string;
      parentPath: string;
    },
  ): Promise<ProjectSyncAnswer>;
  /** The syncs of projects whose folder lies directly in `parentPath`. */
  listProjectSyncs(
    sql: Sql,
    args: { organizationId: string; parentPath: string },
  ): Promise<readonly ProjectSyncConfig[]>;
  /** A sync of the organization that holds `remotePath` on the server at
   * `baseUrl`, which the sync door of a folder there would refuse for: a sync
   * of that folder, of one inside it or of one above it. With `enclosingOnly`
   * only the folder itself and the folders above it count, which is what the
   * sync of every folder directly inside it would meet. `remoteId` is the id
   * the server gives the folder asked for, which is how the door tells a
   * folder that took the name of a gone one from the folder a project's sync
   * last saw there, as the door asks it for its own call. `keyedFor` is the
   * member whose connection the sync would run under: it is read as the door
   * reads the sync of a project's folder known by its key, so a library sync
   * that was stopped holds nothing and one that member made for another
   * address of the server holds the folder still. Null when none holds it;
   * else the sentence the file source's own door refuses with. */
  findHeldSync(
    sql: Sql,
    args: {
      organizationId: string;
      baseUrl: string;
      remotePath: string;
      remoteId?: string;
      enclosingOnly?: boolean;
      keyedFor?: string;
    },
  ): Promise<{ readonly detail: string } | null>;
}

/** A path under a parent, for a sentence only. */
function pathUnder(parentPath: string, name: string): string {
  return `${parentPath === '/' ? '' : parentPath}/${name}`;
}

async function ensureProjectSync(
  sql: Sql,
  args: Parameters<FolderProjectsPorts['ensureProjectSync']>[1],
): Promise<ProjectSyncAnswer> {
  try {
    const made = await createWebdavProjectSyncConfig(sql, {
      organizationId: args.organizationId,
      userId: args.userId,
      projectId: args.projectId,
      remotePath: args.remotePath,
      remoteId: args.remoteId,
      parentPath: args.parentPath,
    });
    if (made.outcome === 'other_folder') {
      // The project keeps the sync it has: moving it is a person's decision.
      return {
        status: 'repoint_needed',
        pointsAt: made.config.remotePath ?? made.config.itemName,
      };
    }
    return { status: made.outcome };
  } catch (error) {
    if (error instanceof ProjectError && error.code === 'PROJECT_ARCHIVED') {
      return { status: 'archived' };
    }
    // The refusals of the project, of the sync's own door and of the server
    // are each a sentence for a person; anything else is a fault.
    if (
      error instanceof ProjectError ||
      error instanceof SyncConfigError ||
      error instanceof WebdavSourceError
    ) {
      return { status: 'refused', detail: error.message };
    }
    throw error;
  }
}

async function listProjectSyncs(
  sql: Sql,
  args: { organizationId: string; parentPath: string },
): Promise<readonly ProjectSyncConfig[]> {
  const configs = await listWebdavProjectSyncConfigs(sql, args);
  return configs.map((config) => ({
    projectId: config.projectId,
    userId: config.userId,
    remoteId: config.remoteId,
    remotePath:
      config.remotePath ?? pathUnder(args.parentPath, config.itemName),
  }));
}

async function findHeldSync(
  sql: Sql,
  args: Parameters<FolderProjectsPorts['findHeldSync']>[1],
): Promise<{ readonly detail: string } | null> {
  const held = await findOverlappingWebdavSync(sql, args);
  return held === null ? null : { detail: SYNCED_ONCE_SENTENCE };
}

/**
 * The ports as the platform runs them: the file source's own connection,
 * identity provider and project syncs. `identity` is how a folder's id is
 * read, the WebDAV properties of the server unless a build brings another
 * source of ids.
 */
export function liveFolderProjectsPorts(
  identity: FolderIdentityProvider = webdavPropertiesProvider,
): FolderProjectsPorts {
  return {
    resolveSession: resolveWebdavSession,
    markNeedsReauth: markWebdavNeedsReauth,
    probeConnection,
    readConnection: readWebdavConnection,
    listSubfolders: (session, parentPath) =>
      identity.listSubfolders(session, parentPath),
    folderScope,
    folderKey,
    ensureProjectSync,
    listProjectSyncs,
    findHeldSync,
  };
}
