import type { Sql, TransactionSql } from 'postgres';

import { defineAbilityFor } from '../../../lib/permissions/ability.ts';
import { findOrganizationMember } from '../../auth/membership.ts';
import { probeConnection, statEntry } from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  baseName,
  normalizeRemotePath,
  parentPath as parentOfPath,
  parseWebdavItemId,
  sameRemotePath,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import {
  assertProjectActive,
  assertWritable,
  getProjectAuthContext,
  loadProjectOrThrow,
  type ProjectAuthContext,
} from '../projects/service.ts';
import {
  markWebdavNeedsReauth,
  readWebdavConnection,
  resolveWebdavSession,
} from './service.ts';

/**
 * A PROJECT's WebDAV sync: the door that registers it, and the read a
 * connector makes of one parent folder's projects.
 *
 * A project gets the documents of ONE folder of a member's server, and the
 * project IS that folder: the files sit at the project's root and the
 * server's subfolders directly under it, with no folder named for the server's
 * folder between. Its sync is the engine's own (`domains/onedrive/service.ts`),
 * told to file into the project instead of the library hub; what is its own
 * here is the row that says so (`app.webdav_sync_configs.project_id`,
 * migration 0242) and the way it is made. There is ONE sync per project, and
 * that is the key this door is idempotent on — a connector that runs it every
 * scan for every folder finds the sync it made and changes nothing.
 *
 * The row's `item_path`, the library path a sync files under, is NULL for a
 * project's sync: it files at the project's root, so a server folder renamed
 * on the server changes nothing in the project, and a later re-point of the
 * server path touches the row's address alone. `item_name` is the server
 * folder's name as last seen — what notices call the sync.
 *
 * `remoteId` and `parentPath` are what a later run needs to find the folder
 * again when its path vanishes (the server's own id of it, and the folder it
 * sits directly under). They are stored and read back here and acted on
 * nowhere: nothing in this module follows a renamed folder.
 */

const TABLE = 'app.webdav_sync_configs';

/** The longest id of a server's folder a config keeps. */
const REMOTE_ID_MAX_LENGTH = 512;

/** One project's sync, as the door and the list answer it. */
export interface WebdavProjectSyncConfig {
  configId: string;
  organizationId: string;
  projectId: string;
  /** The member whose connection the sync runs under. */
  userId: string;
  /** `webdav:<server>#<path>`: the engine's identity of the folder. */
  itemId: string;
  /** The folder's path on the server, read from `itemId`; null for an id of a
   * shape this lane does not write. */
  remotePath: string | null;
  /** The server folder's name as last seen: what notices call the sync. */
  itemName: string;
  /** The library path a sync files under. Always null for a project's sync,
   * whose files sit at the project's root. */
  itemPath: string | null;
  /** The server's own id of the folder, when its client could read one. */
  remoteId: string | null;
  /** The server folder the root sits directly under. */
  parentPath: string | null;
  status: 'active' | 'inactive' | 'error';
  lastSyncStatus: string | null;
}

export type CreateWebdavProjectSyncConfigOutcome =
  /** A new sync was registered and its first run queued. */
  | 'created'
  /** The project already syncs this folder: that sync, as it was. */
  | 'existing'
  /** The project already syncs ANOTHER folder: that sync, as it was. A project
   * has one sync; pointing it elsewhere is not this door's to do. */
  | 'other_folder';

export interface CreateWebdavProjectSyncConfigResult {
  outcome: CreateWebdavProjectSyncConfigOutcome;
  config: WebdavProjectSyncConfig;
}

interface ConfigRow {
  configId: string;
  organizationId: string;
  projectId: string;
  userId: string;
  itemId: string;
  itemName: string;
  itemPath: string | null;
  remoteId: string | null;
  parentPath: string | null;
  status: 'active' | 'inactive' | 'error';
  lastSyncStatus: string | null;
}

const CONFIG_SELECT = `
  id AS "configId", org_id AS "organizationId", project_id AS "projectId",
  user_id AS "userId", item_id AS "itemId", item_name AS "itemName",
  item_path AS "itemPath", remote_id AS "remoteId",
  parent_path AS "parentPath", status, last_sync_status AS "lastSyncStatus"
`;

function toConfig(row: ConfigRow): WebdavProjectSyncConfig {
  return {
    configId: row.configId,
    organizationId: row.organizationId,
    projectId: row.projectId,
    userId: row.userId,
    itemId: row.itemId,
    remotePath: parseWebdavItemId(row.itemId)?.path ?? null,
    itemName: row.itemName,
    itemPath: row.itemPath,
    remoteId: row.remoteId,
    parentPath: row.parentPath,
    status: row.status,
    lastSyncStatus: row.lastSyncStatus,
  };
}

async function readProjectConfig(
  sql: Sql,
  organizationId: string,
  projectId: string,
): Promise<ConfigRow | null> {
  const rows = await sql<ConfigRow[]>`
    SELECT ${sql.unsafe(CONFIG_SELECT)} FROM ${sql.unsafe(TABLE)}
    WHERE org_id = ${organizationId} AND project_id = ${projectId}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/** Who may register a sync into a project: a member whose role writes to the
 * knowledge base (the file source's own gate, WDSRC-R18) and who can change
 * this project — in this organization, and not archived. The refusals are
 * the project's own (`PROJECT_NOT_FOUND`, `PROJECT_FORBIDDEN`,
 * `RBAC_FORBIDDEN`, `PROJECT_ARCHIVED`). */
async function authorize(
  sql: Sql,
  args: { organizationId: string; userId: string; projectId: string },
): Promise<void> {
  const member = await findOrganizationMember(
    sql,
    args.organizationId,
    args.userId,
  );
  if (
    member === null ||
    defineAbilityFor(member.role).cannot('write', 'knowledgeWrite')
  ) {
    throw new SyncConfigError(
      'RBAC_FORBIDDEN',
      'Your role cannot perform this action in this organization.',
      403,
    );
  }
  const auth = await getProjectAuthContext(sql, {
    organizationId: args.organizationId,
    userId: args.userId,
    role: member.role,
  });
  const project = await loadProjectOrThrow(sql, args.projectId);
  assertWritable(project, auth);
  assertProjectActive(project);
}

/** The server folder's own name, which notices call the sync. The server's
 * top folder is no folder to give a project. */
function serverFolderName(remotePath: string): string {
  if (remotePath === '/') {
    throw new SyncConfigError(
      'SYNC_ROOT_INVALID',
      'A project syncs one folder of the server, not the whole server.',
    );
  }
  return baseName(remotePath);
}

function cleanRemoteId(remoteId: string | undefined): string | null {
  const trimmed = remoteId?.trim() ?? '';
  if (trimmed === '') return null;
  if (trimmed.length > REMOTE_ID_MAX_LENGTH) {
    throw new SyncConfigError(
      'SYNC_REMOTE_ID_INVALID',
      `The server's id of the folder is longer than ${REMOTE_ID_MAX_LENGTH} characters.`,
    );
  }
  return trimmed;
}

/** The sentence of a refusal for a server folder another sync already holds,
 * identical, above or below. */
const SYNCED_ONCE_SENTENCE =
  'That folder of the server, or a folder at, inside or above it, is already synced into the library or into a project. A file is mirrored once per organization, so a server folder is synced once.';

/** `/Projects/Alpha/2026` is under `/`, `/Projects` and `/Projects/Alpha`. */
function foldersAbove(remotePath: string): string[] {
  const above: string[] = [];
  for (let path = parentOfPath(remotePath); ; path = parentOfPath(path)) {
    above.push(path);
    if (path === '/') return above;
  }
}

/** One sync of the organization that shares a tree with a server folder. */
export interface OverlappingWebdavSync {
  configId: string;
  /** The project it files into; null for a sync of the library. */
  projectId: string | null;
  /** The item id of what it syncs. */
  itemId: string;
}

/**
 * A sync of the organization, of any status, whose server folder is the one
 * given, a folder above it or anything below it on the same server — what a
 * second sync of the folder would meet on every run. A file is one document of
 * the organization, so two syncs over one tree cannot both keep it: the one
 * that did not make the document leaves it alone and counts it failed. A
 * stopped sync counts: its documents are where they were. `projectsOnly` reads
 * the syncs of projects alone, which is all the library's own registration
 * has to keep out of.
 */
export async function findOverlappingWebdavSync(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    /** The normalized address of the server the folder is on. */
    baseUrl: string;
    remotePath: string;
    projectsOnly?: boolean;
    /** A project whose own sync is no overlap: the door answers that sync
     * itself, as `existing` or `other_folder`. */
    exceptProjectId?: string;
  },
): Promise<OverlappingWebdavSync | null> {
  const remotePath = normalizeRemotePath(args.remotePath);
  const heldIds = [remotePath, ...foldersAbove(remotePath)].map((path) =>
    webdavItemId(args.baseUrl, path),
  );
  // `/` under itself is `/`, with no second slash before what lies below it.
  const below = `${webdavItemId(args.baseUrl, remotePath).replace(/\/$/, '')}/`;
  const rows = await db<OverlappingWebdavSync[]>`
    SELECT id AS "configId", project_id AS "projectId", item_id AS "itemId"
    FROM ${db.unsafe(TABLE)}
    WHERE org_id = ${args.organizationId}
      AND (item_id = ANY(${heldIds}) OR starts_with(item_id, ${below}))
      AND (${args.exceptProjectId ?? null}::text IS NULL
           OR project_id IS DISTINCT FROM ${args.exceptProjectId ?? null})
      ${db.unsafe(args.projectsOnly === true ? 'AND project_id IS NOT NULL' : '')}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/** The parent a root is stored under: absent when not given, else the
 * normalized path — which must be the folder the root sits directly under. */
function cleanParentPath(
  parentPath: string | undefined,
  remotePath: string,
): string | null {
  if (parentPath === undefined) return null;
  const parent = normalizeRemotePath(parentPath);
  if (!sameRemotePath(parent, parentOfPath(remotePath))) {
    throw new SyncConfigError(
      'SYNC_PARENT_MISMATCH',
      'The sync root is not a direct subfolder of the parent folder given.',
    );
  }
  return parent;
}

/**
 * Register the sync of one server folder into a project, idempotently.
 *
 * It checks who asks (a member who writes to the knowledge base and can change
 * this project, which is in the organization and not archived), then — for a
 * sync that does not exist yet — the connection the sync will run under: the
 * member's saved connection is resolved, its password proven at the server's
 * top folder (a refusal there marks the connection for reconnecting, as in
 * every door of the file source), and the folder asked for must exist and be a
 * folder. Nothing is registered for a path the account cannot see.
 *
 * The project is the key. When it already has a sync, that sync is answered
 * as it is and nothing is written or asked of the server: `existing` for the
 * same folder, `other_folder` for another — pointing a project's sync at
 * another folder is not done here. A new sync makes no folder in the project
 * — its files will sit at the project's root — and its first run is queued.
 *
 * Refusals: the project's (`ProjectError`), the file source's
 * (`WebdavSourceError`: no connection, a refused password or folder, a server
 * that is away) and this door's (`SyncConfigError`: `SYNC_CONFIG_CONFLICT`
 * when another sync — the library's or another project's — already holds the
 * server folder or a folder at, inside or above it, `SYNC_ROOT_NOT_A_FOLDER`,
 * `SYNC_ROOT_INVALID`, `SYNC_PARENT_MISMATCH`, `SYNC_REMOTE_ID_INVALID`).
 */
export async function createWebdavProjectSyncConfig(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    projectId: string;
    /** The folder's path on the member's server. */
    remotePath: string;
    /** The server's own id of the folder; stored, never read by a run. */
    remoteId?: string;
    /** The server folder the root sits directly under; stored, never read by a
     * run. */
    parentPath?: string;
  },
): Promise<CreateWebdavProjectSyncConfigResult> {
  await authorize(sql, args);
  const remotePath = normalizeRemotePath(args.remotePath);
  const itemName = serverFolderName(remotePath);
  const remoteId = cleanRemoteId(args.remoteId);
  const parentPath = cleanParentPath(args.parentPath, remotePath);

  // A folder is a server and a path. The same path on another address is
  // another folder: the member's connection was made again for a new address,
  // and the sync — made for the old one — fails on every run. The address the
  // saved connection names is read without dialling anything; with none saved
  // there is nothing to compare with, and the path alone answers.
  const answerExisting = async (
    row: ConfigRow,
  ): Promise<CreateWebdavProjectSyncConfigResult> => {
    const synced = parseWebdavItemId(row.itemId);
    let sameFolder = synced !== null && sameRemotePath(synced.path, remotePath);
    if (sameFolder && synced !== null) {
      const saved = await readWebdavConnection(sql, {
        organizationId: args.organizationId,
        userId: args.userId,
      });
      sameFolder =
        saved.baseUrl === undefined || saved.baseUrl === synced.baseUrl;
    }
    return {
      outcome: sameFolder ? 'existing' : 'other_folder',
      config: toConfig(row),
    };
  };
  const existing = await readProjectConfig(
    sql,
    args.organizationId,
    args.projectId,
  );
  if (existing !== null) return await answerExisting(existing);

  const ref = { organizationId: args.organizationId, userId: args.userId };
  const resolved = await resolveWebdavSession(sql, ref);
  if (!resolved.success) {
    throw new WebdavSourceError(
      resolved.needsReauth === true ? 'UNAUTHORIZED' : 'HOST_REFUSED',
      resolved.error,
    );
  }
  const { session } = resolved;
  // A folder at, inside or above one that is synced already is refused before
  // the server is asked anything: its files would be met in the other place.
  const overlapping = await findOverlappingWebdavSync(sql, {
    organizationId: args.organizationId,
    baseUrl: session.baseUrl,
    remotePath,
    exceptProjectId: args.projectId,
  });
  if (overlapping !== null) {
    throw new SyncConfigError(
      'SYNC_CONFIG_CONFLICT',
      SYNCED_ONCE_SENTENCE,
      409,
    );
  }
  try {
    await probeConnection(session);
  } catch (error) {
    if (error instanceof WebdavSourceError && error.code === 'UNAUTHORIZED') {
      await markWebdavNeedsReauth(sql, ref);
    }
    throw error;
  }
  let entry: Awaited<ReturnType<typeof statEntry>>;
  try {
    entry = await statEntry(session, remotePath);
  } catch (error) {
    // The top folder took the password a moment ago, so a refusal here is
    // this folder's permission, never a reason to reconnect.
    if (error instanceof WebdavSourceError && error.code === 'UNAUTHORIZED') {
      throw new WebdavSourceError(
        'FORBIDDEN',
        'The server refused access to this folder. The account may lack permission for it.',
      );
    }
    throw error;
  }
  if (!entry.isCollection) {
    throw new SyncConfigError(
      'SYNC_ROOT_NOT_A_FOLDER',
      'A project syncs a folder of the server, and this path is a file.',
    );
  }

  const itemId = webdavItemId(session.baseUrl, remotePath);
  const now = Date.now();
  const configId = await sql.begin(async (tx) => {
    // No conflict target: the sync of the project and the sync of the server
    // folder are both unique, and either may already be taken.
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO ${tx.unsafe(TABLE)} (
        org_id, user_id, item_type, item_id, item_name, target_bucket,
        project_id, remote_id, parent_path, status, created_at_ms,
        updated_at_ms
      ) VALUES (
        ${args.organizationId}, ${args.userId}, 'folder', ${itemId},
        ${itemName}, 'documents', ${args.projectId}, ${remoteId},
        ${parentPath}, 'active', ${now}, ${now}
      )
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    const id = inserted[0]?.id;
    if (id === undefined) return null;
    // The project now says it is kept in step with a server: the open Files
    // tab reads that again.
    await emitHintInTx(tx, {
      orgId: args.organizationId,
      entity: 'folder',
      entityId: null,
    });
    await addJobInTx(
      tx,
      'webdav.sync_config',
      { organizationId: args.organizationId, configId: id },
      { singletonKey: `webdav-sync-${id}` },
    );
    return id;
  });

  if (configId === null) {
    // Lost to a concurrent door for the same project (its sync is the answer),
    // or the server folder is already some other sync's.
    const winner = await readProjectConfig(
      sql,
      args.organizationId,
      args.projectId,
    );
    if (winner !== null) return await answerExisting(winner);
    throw new SyncConfigError(
      'SYNC_CONFIG_CONFLICT',
      SYNCED_ONCE_SENTENCE,
      409,
    );
  }
  const created = await readProjectConfig(
    sql,
    args.organizationId,
    args.projectId,
  );
  if (created === null) {
    throw new Error('The sync of the project was not found after it was made.');
  }
  return { outcome: 'created', config: toConfig(created) };
}

/**
 * The projects' syncs under one parent folder of the server: every sync of the
 * organization that records this folder as the one its root sits directly
 * under, of every status (a stopped or failing one is still the project's
 * sync), in the order of their folders. What a connector reads to know which
 * of a parent's subfolders already have a project. The organization is the
 * boundary: another organization's syncs are never read, whatever their
 * parent path.
 */
export async function listWebdavProjectSyncConfigs(
  sql: Sql,
  args: { organizationId: string; parentPath: string },
): Promise<WebdavProjectSyncConfig[]> {
  const parentPath = normalizeRemotePath(args.parentPath);
  const rows = await sql<ConfigRow[]>`
    SELECT ${sql.unsafe(CONFIG_SELECT)} FROM ${sql.unsafe(TABLE)}
    WHERE org_id = ${args.organizationId}
      AND project_id IS NOT NULL
      AND parent_path = ${parentPath}
    ORDER BY item_name, id
  `;
  return rows.map(toConfig);
}

/**
 * Stopping a sync is a change to the project it files into when it files into
 * one: whoever may stop a library sync (any writer of the knowledge base) may
 * not stop one whose project they cannot change, or that is archived. A sync
 * of the library, or none, is not this check's business.
 */
export async function assertMayStopWebdavSync(
  sql: Sql,
  auth: ProjectAuthContext,
  configId: string,
): Promise<void> {
  const rows = await sql<{ projectId: string | null }[]>`
    SELECT project_id AS "projectId" FROM ${sql.unsafe(TABLE)}
    WHERE id = ${configId} AND org_id = ${auth.organizationId}
    LIMIT 1
  `;
  const projectId = rows[0]?.projectId;
  if (projectId === undefined || projectId === null) return;
  const project = await loadProjectOrThrow(sql, projectId);
  assertWritable(project, auth);
  assertProjectActive(project);
}
