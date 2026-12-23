import type { Sql } from 'postgres';

import type { FolderIdReason } from '../../../lib/connectors/natives/index.ts';
import {
  probeConnection,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import { folderKey, folderScope } from '../../core/webdav_source/connection.ts';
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
 * Two of its sources are built beside it: the listing of a folder's direct
 * subfolders with the ids the server gives them, and the sync that fills a
 * PROJECT from one folder. The store codes against the shapes below and
 * never imports either, so the modules can land in any order; the one place
 * that joins them is {@link liveFolderProjectsPorts}, at the foot of this
 * file. Nothing else in the store names where a function comes from.
 */

/** The direct subfolders of a folder, as the server listed them. */
export interface FolderIdentityListing {
  /** `provided` only when every listed folder has an id and no two share
   * one; the ids are to be trusted as keys only then. */
  readonly idSupport: 'provided' | 'none';
  /** Why `idSupport` is `none`; a provider that does not say reads as
   * `unsupported`. */
  readonly reason?: FolderIdReason;
  /** The folder holds more than one listing carries: `folders` is a cut of
   * them, and a folder missing from it is not known to be gone. */
  readonly truncated: boolean;
  /** The id the server gives the folder these are listed in; null when it
   * gives it none. A folder's key is built on it, in place of the address of
   * the server. */
  readonly parentRemoteId: string | null;
  readonly folders: ReadonlyArray<{
    readonly name: string;
    /** The folder's path on the server. */
    readonly path: string;
    /** The id the server gave this folder; null when it gave it none. */
    readonly remoteId: string | null;
  }>;
}

/** A project's sync, as the store needs to read it. */
export interface ProjectSyncConfig {
  readonly projectId: string;
  /** The member whose connection the sync runs under. */
  readonly userId: string;
  /** The address of the server the sync reads, as its connection names it;
   * null for a sync whose folder id is of a shape this build does not
   * read. A parent folder's path alone does not say which server it is on. */
  readonly baseUrl: string | null;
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
 * same id) under an older path: a folder renamed on the server is the
 * normal case, the sync follows it by its id, and a pass that called it
 * a failure would raise an alarm at every rename.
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
  ): Promise<FolderIdentityListing>;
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
   * holds no address, path or name. */
  folderKey(scope: string, remoteId: string): string;
  /** One sync for a project's folder, made once for the project. */
  ensureProjectSync(args: {
    organizationId: string;
    userId: string;
    projectId: string;
    remotePath: string;
    remoteId: string;
    parentPath: string;
  }): Promise<ProjectSyncAnswer>;
  /** The syncs of projects whose folder lies directly in `parentPath`. */
  listProjectSyncs(args: {
    organizationId: string;
    parentPath: string;
  }): Promise<readonly ProjectSyncConfig[]>;
}

/** A source the store needs that this build does not have yet. */
class SourceNotJoined extends Error {
  override readonly name = 'SourceNotJoined';
  constructor(what: string) {
    super(
      `folder-projects cannot run in this build: ${what} is not joined in folder-projects-ports.ts`,
    );
  }
}

function notJoined(what: string): () => Promise<never> {
  return () => Promise.reject(new SourceNotJoined(what));
}

/**
 * The ports as the platform runs them.
 *
 * INTEGRATOR: this is the one place the units built beside the store are
 * joined. The WebDAV connection and the key of a folder (`folderScope` and
 * `folderKey`) are the file source's own; the other three are not in this
 * build, and each stops the connector with a sentence that says so, rather
 * than guessing:
 *
 *  - `listSubfolders`: the folder-id reading of the WebDAV client
 *    (`listSubfolders(session, parentPath)` answering
 *    `{ idSupport, parentRemoteId, folders: [{ name, path, remoteId }] }`);
 *  - `ensureProjectSync` and `listProjectSyncs`: the project-scoped sync of
 *    the WebDAV source (`createWebdavProjectSyncConfig` and
 *    `listWebdavProjectSyncConfigs`), their answers shaped into
 *    {@link ProjectSyncAnswer} and {@link ProjectSyncConfig}. The store
 *    names the base folder once (`parentPath`, as the server spells it) and
 *    passes that same string to both, so a sync is found under the folder
 *    it was made for. A sync with the folder's own id answers `existing`
 *    whatever path it holds. A refusal of the project's own, that it is
 *    archived, answers `archived`. A config's `userId` is its member, and
 *    its `baseUrl` is the server of its item id
 *    (`parseWebdavItemId(itemId)?.baseUrl ?? null`): the parent path of a
 *    sync does not hold the server, so the store keeps only the syncs of
 *    the connection it is reading.
 */
export function liveFolderProjectsPorts(): FolderProjectsPorts {
  return {
    resolveSession: resolveWebdavSession,
    markNeedsReauth: markWebdavNeedsReauth,
    probeConnection,
    readConnection: readWebdavConnection,
    listSubfolders: notJoined('the listing of folders with their ids'),
    folderScope,
    folderKey,
    ensureProjectSync: notJoined('the sync of a project folder'),
    listProjectSyncs: notJoined('the list of project syncs'),
  };
}
