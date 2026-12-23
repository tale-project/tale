import type { Sql, TransactionSql } from 'postgres';

import { defineAbilityFor } from '../../../lib/permissions/ability.ts';
import { findOrganizationMember } from '../../auth/membership.ts';
import { probeConnection, statEntry } from '../../core/webdav_source/client.ts';
import {
  FOLDER_KEY_PREFIX,
  ITEM_ID_PREFIX,
  WebdavSourceError,
  baseName,
  childPath,
  folderKey,
  folderScope,
  isFolderItemId,
  normalizeRemotePath,
  parentPath as parentOfPath,
  parseWebdavItemId,
  sameRemotePath,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { readFolderId } from '../../core/webdav_source/folder_identity.ts';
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
 * on the server changes nothing in the project. `item_name` is the server
 * folder's name as last seen — what notices call the sync.
 *
 * A sync registered with the server's own id of the folder (`remoteId`) and
 * the folder it sits directly under (`parentPath`) is known by the folder's
 * KEY, `item_id` = `folderKey(...)`, and not by a path: a run finds the folder
 * by that id wherever it is now (`folder-root.ts`), and nothing that names the
 * sync or a file of it holds an address, a name or an ancestor of the folder.
 * The folder's place is `parentPath` and `item_name`, which the sync's own runs
 * and a repeat of this call keep current. A sync registered without both is
 * known by `webdav:<server>#<path>`, as every library sync is, and follows
 * nothing.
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
  /** The engine's identity of the folder: its key, `webdav-folder:<scope>#<id>`,
   * for a sync made with the folder's id and its parent, else
   * `webdav:<server>#<path>`. */
  itemId: string;
  /** Where the folder was last seen on the server: the path `itemId` names, or,
   * for a sync known by its folder's key, the folder it sits under and its
   * name. Null for an id of a shape this lane does not write. */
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

/** Where the sync's folder was last seen on the server, from what the row
 * says of it; null when the row says nothing a path can be made of. */
function lastSeenPath(row: ConfigRow): string | null {
  const named = parseWebdavItemId(row.itemId);
  if (named !== null) return named.path;
  if (!isFolderItemId(row.itemId) || row.parentPath === null) return null;
  try {
    return childPath(row.parentPath, row.itemName);
  } catch (error) {
    // A name a path cannot be made of: the row has no place to speak of.
    if (error instanceof WebdavSourceError) return null;
    throw error;
  }
}

function toConfig(row: ConfigRow): WebdavProjectSyncConfig {
  return {
    configId: row.configId,
    organizationId: row.organizationId,
    projectId: row.projectId,
    userId: row.userId,
    itemId: row.itemId,
    remotePath: lastSeenPath(row),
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
export const SYNCED_ONCE_SENTENCE =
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

/** Where a project's sync known by its folder's key last saw the folder, as a
 * path: the folder it sits under and its name, the one place a key keeps no
 * path of its own. */
const KEYED_LAST_SEEN_PATH = `(CASE WHEN parent_path = '/' THEN '' ELSE parent_path END || '/' || item_name)`;

/** The path a sync known by a path holds, which its item id carries after the
 * first `#`: a server's address holds none, a path may. */
const ITEM_ID_PATH = `substring(item_id from position('#' in item_id) + 1)`;

/**
 * A sync of the organization whose server folder is the one given, a folder
 * above it or anything below it — what a second sync of the folder would meet
 * in the other place. The files of a sync known by a path are one document each
 * of the organization's knowledge, and a library sync of a folder that a
 * project keeps would bring its files in again, for everyone who can read the
 * library: a project's folder is the project's alone. A sync of any status
 * counts, a stopped one included, because its documents are where they were.
 * `projectsOnly` reads the syncs of projects alone, which is all the library's
 * own registration has to keep out of.
 *
 * `keyedFor` says the sync to be made is known by its folder's key and runs
 * under that member's connection, which changes two things. Its files are
 * named by the folder's key (WDSRC-R35), so they never meet the documents of a
 * library sync: a library sync that was stopped no longer holds anything, the
 * documents it brought in staying in the library as the person who stopped it
 * left them. And a library sync of the SAME member that was made for another
 * address of the server holds the folder under this one: a connection that
 * moved to a new address leaves the syncs of the old one failing, and each runs
 * again, mirroring its whole tree into the library, the moment the old address
 * is connected again. A project's sync, stopped or not, holds its folder
 * either way: it is the project's alone.
 *
 * `enclosingOnly` asks what HOLDS the folder: a sync of it or of a folder above
 * it, not what lies below. Every folder directly inside the one given would
 * meet exactly that, so a connector that makes one project and one sync for
 * each folder of a base folder asks it once before anything is made, and the
 * syncs below the base folder, the projects' own, are not what it is looking
 * for. This is the one definition of who holds a folder, for a sync known by a
 * path and for one known by its folder's key alike; a refusal is worded in
 * {@link SYNCED_ONCE_SENTENCE}.
 *
 * A sync known by a path holds server and path in its item id, and is compared
 * on that server. A project's sync known by its folder's key holds no address,
 * so it is compared by the path its folder was last seen at, whichever server
 * the path is on: a conservative reading, since two servers that both hold the
 * folder `/Projects/Alpha` refuse each other.
 *
 * That path is the one thing about a keyed sync that can be out of date: a
 * folder that was deleted or renamed leaves its last place to whatever the
 * server puts there next. A call that names the id the server gives the folder
 * it asks for (`remoteId`, which the door then has the server confirm) is
 * therefore no overlap with a keyed sync whose own folder has another id, at
 * the very path that sync last saw it: the folder there now is not that sync's,
 * and takes a sync of its own. The same id, a folder above or below the held
 * path, a sync that kept no id and a call that names none stay held.
 */
export async function findOverlappingWebdavSync(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    /** The normalized address of the server the folder is on. */
    baseUrl: string;
    remotePath: string;
    /** The id the server gives the folder asked for, when the caller has it
     * confirmed: what tells that folder from the one a keyed sync held at the
     * same path. */
    remoteId?: string;
    projectsOnly?: boolean;
    /** A project whose own sync is no overlap: the door answers that sync
     * itself, as `existing` or `other_folder`. */
    exceptProjectId?: string;
    /** Read only the folder itself and the folders above it. */
    enclosingOnly?: boolean;
    /** The member whose connection a sync known by its folder's key would run
     * under, when that is the sync the caller is about to make. */
    keyedFor?: string;
  },
): Promise<OverlappingWebdavSync | null> {
  const remotePath = normalizeRemotePath(args.remotePath);
  const above = foldersAbove(remotePath);
  const heldPaths = [remotePath, ...above];
  const heldIds = heldPaths.map((path) => webdavItemId(args.baseUrl, path));
  // `/` under itself is `/`, with no second slash before what lies below it.
  const below = `${webdavItemId(args.baseUrl, remotePath).replace(/\/$/, '')}/`;
  const belowPath = remotePath === '/' ? '/' : `${remotePath}/`;
  const enclosingOnly = args.enclosingOnly === true;
  const keyedFor = args.keyedFor ?? null;
  const rows = await db<OverlappingWebdavSync[]>`
    SELECT id AS "configId", project_id AS "projectId", item_id AS "itemId"
    FROM ${db.unsafe(TABLE)}
    WHERE org_id = ${args.organizationId}
      AND (
        item_id = ANY(${heldIds})
        OR (NOT ${enclosingOnly}::boolean AND starts_with(item_id, ${below}))
        OR (
          project_id IS NOT NULL AND parent_path IS NOT NULL
          AND starts_with(item_id, ${FOLDER_KEY_PREFIX})
          AND (
            (
              ${db.unsafe(KEYED_LAST_SEEN_PATH)} = ${remotePath}
              AND (remote_id IS NULL
                   OR remote_id = COALESCE(${args.remoteId ?? null}::text, remote_id))
            )
            OR ${db.unsafe(KEYED_LAST_SEEN_PATH)} = ANY(${above})
            OR (NOT ${enclosingOnly}::boolean
                AND starts_with(${db.unsafe(KEYED_LAST_SEEN_PATH)}, ${belowPath}))
          )
        )
        OR (
          ${keyedFor}::text IS NOT NULL AND user_id = ${keyedFor}::text
          AND starts_with(item_id, ${ITEM_ID_PREFIX})
          AND (
            ${db.unsafe(ITEM_ID_PATH)} = ANY(${heldPaths})
            OR (NOT ${enclosingOnly}::boolean
                AND starts_with(${db.unsafe(ITEM_ID_PATH)}, ${belowPath}))
          )
        )
      )
      AND (${args.exceptProjectId ?? null}::text IS NULL
           OR project_id IS DISTINCT FROM ${args.exceptProjectId ?? null})
      AND (project_id IS NOT NULL OR status <> 'inactive'
           OR ${keyedFor}::text IS NULL)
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

/** What a repeat of the door asked for, cleaned. */
interface Asked {
  organizationId: string;
  userId: string;
  remotePath: string;
  itemName: string;
  remoteId: string | null;
  parentPath: string | null;
}

/**
 * The folder and its place as the server last said them, written to the sync
 * that is the same folder asked again: the folder it sits under (when the call
 * names one) and its name. A plain write of two facts the caller read from the
 * server a moment ago, which nothing dials for and which leaves the sync's
 * identity, owner, status and run alone; written only when one of them moved.
 */
async function rememberWhereItSits(
  sql: Sql,
  row: ConfigRow,
  asked: Asked,
): Promise<ConfigRow> {
  const parentPath = asked.parentPath ?? row.parentPath;
  if (row.parentPath === parentPath && row.itemName === asked.itemName) {
    return row;
  }
  const rows = await sql<ConfigRow[]>`
    UPDATE ${sql.unsafe(TABLE)} SET
      parent_path = ${parentPath}, item_name = ${asked.itemName},
      updated_at_ms = ${Date.now()}
    WHERE id = ${row.configId} AND org_id = ${row.organizationId}
    RETURNING ${sql.unsafe(CONFIG_SELECT)}
  `;
  return rows[0] ?? row;
}

/**
 * What the project's own sync answers to a call that came again. A sync known
 * by its folder's key is the same folder as the one asked for when the server's
 * id is the same, whatever path or address the folder is asked at now: a
 * renamed folder, a renamed parent and a server reached under a new address are
 * all the sync's own folder, and the sync keeps where it sits now. Another id is
 * another folder. A sync made without an id is a folder and a server and a path:
 * the same path on another address than the one the member's saved connection
 * names is another folder, made for an address the run no longer reads. The
 * saved address is read without dialling anything, and with none saved there is
 * nothing to compare with.
 */
async function answerExisting(
  sql: Sql,
  row: ConfigRow,
  asked: Asked,
): Promise<CreateWebdavProjectSyncConfigResult> {
  if (
    isFolderItemId(row.itemId) &&
    row.remoteId !== null &&
    asked.remoteId !== null
  ) {
    if (row.remoteId !== asked.remoteId) {
      return { outcome: 'other_folder', config: toConfig(row) };
    }
    return {
      outcome: 'existing',
      config: toConfig(await rememberWhereItSits(sql, row, asked)),
    };
  }
  let sameFolder: boolean;
  if (isFolderItemId(row.itemId)) {
    const seen = lastSeenPath(row);
    sameFolder = seen !== null && sameRemotePath(seen, asked.remotePath);
  } else {
    const synced = parseWebdavItemId(row.itemId);
    sameFolder =
      synced !== null && sameRemotePath(synced.path, asked.remotePath);
    if (sameFolder && synced !== null) {
      const saved = await readWebdavConnection(sql, {
        organizationId: asked.organizationId,
        userId: asked.userId,
      });
      sameFolder =
        saved.baseUrl === undefined || saved.baseUrl === synced.baseUrl;
    }
  }
  return {
    outcome: sameFolder ? 'existing' : 'other_folder',
    config: toConfig(row),
  };
}

/** The sentence of a refusal for a folder that does not carry the id the call
 * names: the list it was made from is older than the server's answer. */
const ID_MISMATCH_SENTENCE =
  'The server does not give the folder at that path the id it was asked to follow: it may have been renamed or replaced since it was listed. Nothing was registered, and the next run looks again.';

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
 * With the folder's id and the folder it sits under (`remoteId` and
 * `parentPath`) the sync is made for the folder, not for its path: the server
 * must say the folder at the path has that id, and the sync is known by the
 * key built on the member, the id the server gives the parent and the folder's
 * id (`folderKey`), which names no address, path or name. The key is the same
 * for the project the connector keeps for the folder, so a rename of the
 * folder, of its parent and a new address for the server leave it as it was.
 *
 * The project is the key. When it already has a sync, that sync is answered
 * and nothing is asked of the server: `existing` for the same folder,
 * `other_folder` for another — pointing a project's sync at another folder is
 * not done here. A sync known by its folder's key is the same folder when the
 * id is the same, whatever path or address it is asked for now, and a repeat
 * writes down where the folder sits now (its name and its parent), a plain
 * write; a stopped sync is answered as stopped, not woken. A new sync makes no
 * folder in the project — its files will sit at the project's root — and its
 * first run is queued.
 *
 * Refusals: the project's (`ProjectError`), the file source's
 * (`WebdavSourceError`: no connection, a refused password or folder, a server
 * that is away) and this door's (`SyncConfigError`: `SYNC_CONFIG_CONFLICT`
 * when another sync — the library's or another project's — already holds the
 * server folder or a folder at, inside or above it, `SYNC_ROOT_NOT_A_FOLDER`,
 * `SYNC_ROOT_INVALID`, `SYNC_PARENT_MISMATCH`, `SYNC_REMOTE_ID_INVALID`,
 * `SYNC_REMOTE_ID_MISMATCH`). A keyed sync that can no longer find its folder
 * keeps the name it last saw it under, and a folder that has another id and
 * took that name is not what it holds: it gets a sync of its own.
 */
export async function createWebdavProjectSyncConfig(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    projectId: string;
    /** The folder's path on the member's server. */
    remotePath: string;
    /** The server's own id of the folder, as the server gives it
     * (`oc-fileid:1234`): with `parentPath`, what the sync is known by. */
    remoteId?: string;
    /** The server folder the root sits directly under: with `remoteId`, where
     * a run looks for the folder when its name has changed. */
    parentPath?: string;
  },
): Promise<CreateWebdavProjectSyncConfigResult> {
  await authorize(sql, args);
  const remotePath = normalizeRemotePath(args.remotePath);
  const itemName = serverFolderName(remotePath);
  const remoteId = cleanRemoteId(args.remoteId);
  const parentPath = cleanParentPath(args.parentPath, remotePath);
  const asked: Asked = {
    organizationId: args.organizationId,
    userId: args.userId,
    remotePath,
    itemName,
    remoteId,
    parentPath,
  };

  const existing = await readProjectConfig(
    sql,
    args.organizationId,
    args.projectId,
  );
  if (existing !== null) return await answerExisting(sql, existing, asked);

  const ref = { organizationId: args.organizationId, userId: args.userId };
  const resolved = await resolveWebdavSession(sql, ref);
  if (!resolved.success) {
    throw new WebdavSourceError(
      resolved.needsReauth === true ? 'UNAUTHORIZED' : 'HOST_REFUSED',
      resolved.error,
    );
  }
  const { session } = resolved;
  // Known by the folder's key when both the id and the parent are given; the
  // server is then asked for the folder's own id, and for the parent's, which
  // is what the key is built on.
  const keyed = remoteId !== null && parentPath !== null;
  // A folder at, inside or above one that is synced already is refused before
  // the server is asked anything: its files would be met in the other place.
  // The id is told to the check only for a folder that the server is asked to
  // confirm below, and only then may it tell a folder that took the name of a
  // gone one from the folder the other sync holds. A sync known by the
  // folder's key is read as one: a stopped library sync releases the folder,
  // and the member's library syncs for another address hold it.
  const overlapping = await findOverlappingWebdavSync(sql, {
    organizationId: args.organizationId,
    baseUrl: session.baseUrl,
    remotePath,
    ...(keyed ? { remoteId, keyedFor: args.userId } : {}),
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
  let parentRemoteId: string | null = null;
  try {
    entry = keyed
      ? await statEntry(session, remotePath, { ids: true })
      : await statEntry(session, remotePath);
    if (keyed && entry.isCollection && entry.fileId === remoteId) {
      parentRemoteId = await readFolderId(session, parentPath);
    }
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

  let itemId: string;
  if (keyed) {
    if (entry.fileId !== remoteId) {
      throw new SyncConfigError(
        'SYNC_REMOTE_ID_MISMATCH',
        ID_MISMATCH_SENTENCE,
        409,
      );
    }
    try {
      itemId = folderKey(
        folderScope({
          memberId: args.userId,
          parentRemoteId,
          normalizedBase: session.baseUrl,
        }),
        remoteId,
      );
    } catch {
      // Unreachable for an id the server gave (the reader takes none that a
      // key cannot hold), but a refusal in words beats a fault if it comes.
      throw new SyncConfigError(
        'SYNC_REMOTE_ID_INVALID',
        "The server's id of the folder cannot name a sync.",
      );
    }
  } else {
    itemId = webdavItemId(session.baseUrl, remotePath);
  }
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
    if (winner !== null) return await answerExisting(sql, winner, asked);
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
