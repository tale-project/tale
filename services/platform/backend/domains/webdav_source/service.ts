import { randomUUID } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod/v4';

import {
  importFilesFrom,
  type ImportSourceDescriptor,
} from '../../core/cloud_import/import_files.ts';
import {
  decryptSecret,
  encryptSecret,
  KeyRotatedError,
  type EncryptedSecret,
} from '../../core/lib/secret_box.ts';
import type { FileItem } from '../../core/onedrive/list_folder_contents.ts';
import {
  decodeSession,
  encodeSession,
  listFolder,
  openFile,
  probeConnection,
  statEntry,
  walkTree,
  type DavFile,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  basicAuthorization,
  checkWebdavSourceHost,
  childPath,
  folderItemId,
  isFolderItemId,
  normalizeBaseUrl,
  parseFolderItemId,
  parseWebdavItemId,
  remoteUrl,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { toJson } from '../../db/sql.ts';
import {
  cancelSyncConfigRow,
  createSyncImportDeps,
  runSyncConfigJobWith,
  runSyncScanWith,
  type GraphTokenResult,
  type PgSyncImportDeps,
  type SyncProviderAdapter,
} from '../onedrive/service.ts';
import { resolveFolderRoot } from './folder-root.ts';
import { projectSyncOwnerRefusal } from './project-owner.ts';

/**
 * The WebDAV file source — Knowledge sync from a remote WebDAV server (a
 * Synology NAS, Nextcloud, any RFC 4918 server), bound as the third adapter
 * to the provider-generic engine in `domains/onedrive/service.ts`.
 *
 * What is its own here is the member's CONNECTION: an address, a user name
 * and a password, sealed in `app.user_cloud_authorizations` beside the OAuth
 * grants (provider `webdav`) — one per member and organization, read only for
 * a Knowledge path that member owns, never by an agent. Everything after
 * that — claim, reconcile, prune, failure episodes, the people told — is the
 * engine's, which is why a NAS syncs exactly as a drive does.
 */

const WEBDAV_GRANT_PROVIDER = 'webdav';
const WEBDAV_CONFIG_TABLE = 'app.webdav_sync_configs';

/** How long one download may take, headers to last byte. */
const WEBDAV_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

export const WEBDAV_RECONNECT_SENTENCE =
  'The WebDAV server is not connected, or no longer accepts the saved password. Connect it again from Documents.';

// --------------------------------------------------------------- the grant

/** What is sealed: everything a request needs, nothing else. */
const connectionSecretSchema = z.object({
  baseUrl: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
});

export interface WebdavConnectionRef {
  organizationId: string;
  userId: string;
}

export type WebdavConnectionStatus = 'active' | 'needs-reauth' | 'revoked';

/** What a member may read back of their own connection: never the password. */
export interface WebdavConnectionView {
  connected: boolean;
  status?: WebdavConnectionStatus;
  baseUrl?: string;
  username?: string;
  accountLabel?: string;
  updatedAt?: number;
}

interface GrantRow {
  encryptedData: EncryptedSecret;
  status: WebdavConnectionStatus;
  accountLabel: string | null;
  updatedAt: number;
}

async function readGrantRow(
  sql: Sql,
  ref: WebdavConnectionRef,
): Promise<GrantRow | null> {
  const rows = await sql<GrantRow[]>`
    SELECT encrypted_data AS "encryptedData", status,
           account_label AS "accountLabel", updated_at_ms::float8 AS "updatedAt"
    FROM app.user_cloud_authorizations
    WHERE org_id = ${ref.organizationId} AND user_id = ${ref.userId}
      AND provider = ${WEBDAV_GRANT_PROVIDER}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/** Seal and store a member's connection, replacing the one they had. The
 * address must already be normalized and the connection proven. */
export async function saveWebdavConnection(
  sql: Sql,
  args: WebdavConnectionRef & {
    baseUrl: string;
    username: string;
    password: string;
  },
): Promise<{ accountLabel: string }> {
  const accountLabel = `${args.username}@${new URL(args.baseUrl).host}`;
  const sealed = encryptSecret(
    JSON.stringify({
      baseUrl: args.baseUrl,
      username: args.username,
      password: args.password,
    }),
  );
  const now = Date.now();
  await sql`
    INSERT INTO app.user_cloud_authorizations (
      org_id, user_id, provider, encrypted_data, account_label, status,
      created_at_ms, updated_at_ms
    ) VALUES (
      ${args.organizationId}, ${args.userId}, ${WEBDAV_GRANT_PROVIDER},
      ${sql.json(toJson(sealed))}, ${accountLabel}, 'active', ${now}, ${now}
    )
    ON CONFLICT (org_id, user_id, provider) DO UPDATE SET
      encrypted_data = EXCLUDED.encrypted_data,
      account_label = EXCLUDED.account_label,
      status = 'active',
      updated_at_ms = ${now}
  `;
  return { accountLabel };
}

type Opened =
  | {
      ok: true;
      secret: z.infer<typeof connectionSecretSchema>;
    }
  | { ok: false; reason: 'unreadable'; keyRotated: boolean };

function openSecret(row: GrantRow): Opened {
  try {
    const parsed = connectionSecretSchema.safeParse(
      JSON.parse(decryptSecret(row.encryptedData)),
    );
    if (parsed.success) return { ok: true, secret: parsed.data };
    return { ok: false, reason: 'unreadable', keyRotated: false };
  } catch (error) {
    return {
      ok: false,
      reason: 'unreadable',
      keyRotated: error instanceof KeyRotatedError,
    };
  }
}

export async function markWebdavNeedsReauth(
  db: Sql | TransactionSql,
  ref: WebdavConnectionRef,
): Promise<void> {
  await db`
    UPDATE app.user_cloud_authorizations SET
      status = 'needs-reauth', updated_at_ms = ${Date.now()}
    WHERE org_id = ${ref.organizationId} AND user_id = ${ref.userId}
      AND provider = ${WEBDAV_GRANT_PROVIDER} AND status = 'active'
  `;
}

/** Drop the member's connection: the sealed payload is replaced, not just
 * flagged, so nothing of the password stays. */
export async function revokeWebdavConnection(
  sql: Sql,
  ref: WebdavConnectionRef,
): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    UPDATE app.user_cloud_authorizations SET
      status = 'revoked',
      encrypted_data = ${sql.json(toJson(encryptSecret(JSON.stringify({ revoked: true }))))},
      updated_at_ms = ${Date.now()}
    WHERE org_id = ${ref.organizationId} AND user_id = ${ref.userId}
      AND provider = ${WEBDAV_GRANT_PROVIDER} AND status <> 'revoked'
    RETURNING id
  `;
  return rows.length > 0;
}

/** The member's connection as the settings read it back — the address and
 * the user name, never the password. */
export async function readWebdavConnection(
  sql: Sql,
  ref: WebdavConnectionRef,
): Promise<WebdavConnectionView> {
  const row = await readGrantRow(sql, ref);
  if (row === null || row.status === 'revoked') return { connected: false };
  const base: WebdavConnectionView = {
    connected: row.status === 'active',
    status: row.status,
    ...(row.accountLabel !== null ? { accountLabel: row.accountLabel } : {}),
    updatedAt: row.updatedAt,
  };
  const opened = openSecret(row);
  if (!opened.ok) return { ...base, connected: false, status: 'needs-reauth' };
  return {
    ...base,
    baseUrl: opened.secret.baseUrl,
    username: opened.secret.username,
  };
}

export type ResolveSessionResult =
  | { success: true; session: WebdavSession }
  | { success: false; error: string; needsReauth?: boolean };

/**
 * The member's connection ready to dial: decrypted, the address checked
 * against the deployment's host policy as it stands NOW (an operator who took
 * a host off the list stops the syncs that used it). A missing, revoked or
 * unreadable connection answers "reconnect"; a host the deployment no longer
 * admits answers its own sentence and is not the member's to fix by
 * reconnecting.
 */
export async function resolveWebdavSession(
  sql: Sql,
  ref: WebdavConnectionRef,
): Promise<ResolveSessionResult> {
  const row = await readGrantRow(sql, ref);
  if (row === null || row.status !== 'active') {
    return {
      success: false,
      error: WEBDAV_RECONNECT_SENTENCE,
      needsReauth: true,
    };
  }
  const opened = openSecret(row);
  if (!opened.ok) {
    // An unreadable envelope is a deployment event (a rotated
    // ENCRYPTION_SECRET_HEX, a damaged row), not a member's doing: name the
    // cause for the operator and stop the UI calling the connection live.
    console.error(
      `[webdav-source] the stored connection of user ${ref.userId} in org ${ref.organizationId} is unreadable${opened.keyRotated ? ' (the encryption key changed)' : ''}`,
    );
    await markWebdavNeedsReauth(sql, ref);
    return {
      success: false,
      error: opened.keyRotated
        ? 'The saved connection was encrypted under a previous ENCRYPTION_SECRET_HEX and cannot be read — connect it again.'
        : 'The saved connection could not be read — connect it again.',
      needsReauth: true,
    };
  }
  try {
    const baseUrl = normalizeBaseUrl(opened.secret.baseUrl);
    const { operatorAllowed } = checkWebdavSourceHost(baseUrl);
    return {
      success: true,
      session: {
        baseUrl,
        authorization: basicAuthorization(
          opened.secret.username,
          opened.secret.password,
        ),
        operatorAllowed,
      },
    };
  } catch (error) {
    if (error instanceof WebdavSourceError) {
      return { success: false, error: error.message };
    }
    throw error;
  }
}

/**
 * The engine's token for a sync RUN: the connection, proven. Reading the
 * folder is the first thing a run does, and a refused password there would
 * read as one more failed listing, told to the owner an hour late; one
 * request up front tells "the password changed" (reconnect, at once) from
 * "the server is away" (retry, quietly).
 */
async function resolveWebdavTokenForRun(
  sql: Sql,
  ref: WebdavConnectionRef,
): Promise<GraphTokenResult> {
  const resolved = await resolveWebdavSession(sql, ref);
  if (!resolved.success) return resolved;
  try {
    await probeConnection(resolved.session);
  } catch (error) {
    if (error instanceof WebdavSourceError && error.code === 'UNAUTHORIZED') {
      await markWebdavNeedsReauth(sql, ref);
      return {
        success: false,
        error: WEBDAV_RECONNECT_SENTENCE,
        needsReauth: true,
      };
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : 'The server is away',
    };
  }
  return {
    success: true,
    token: encodeSession({ ...resolved.session, runId: randomUUID() }),
  };
}

// ------------------------------------------------------------ the adapter

export const WEBDAV_SOURCE: ImportSourceDescriptor<'webdav_remote'> = {
  sourceProvider: 'webdav_remote',
  itemIdMetadataKey: 'webdavItemId',
  logTag: 'webdav_source.importFiles',
};

/** A sync was made for another server address than the one the member's
 * connection names now. Its own class: it is an error to show, never a
 * folder that vanished (which would prune its mirrors). */
class ConnectionMovedError extends Error {
  override readonly name = 'ConnectionMovedError';
  constructor() {
    super(
      'This sync was set up for another server address than the connection now uses. Connect the original address again, or stop the sync and start a new one.',
    );
  }
}

/** The path an item id names on THIS connection; null for an id that is
 * not one of ours, or that names another server. */
export function ownItemPath(
  session: WebdavSession,
  itemId: string,
): string | null {
  const id = parseWebdavItemId(itemId);
  return id === null || id.baseUrl !== session.baseUrl ? null : id.path;
}

/** A run asked for a file of a project's folder that it never found: its
 * item ids name the folder by its key, and where the folder is comes from the
 * run (`resolveFolderRoot`), never from an id. A fault of the caller, never a
 * folder that is gone. */
class FolderNotFoundForRunError extends Error {
  override readonly name = 'FolderNotFoundForRunError';
  constructor() {
    super(
      'The folder of this sync was not looked up for this run, so its files cannot be read.',
    );
  }
}

/** The path an item id names on THIS connection: the path a library sync's id
 * holds, or, for an id built on a folder's key, the path below the folder the
 * run found, read from where the run found it. */
function ownPath(session: WebdavSession, itemId: string): string {
  if (isFolderItemId(itemId)) {
    const keyed = parseFolderItemId(itemId);
    if (keyed === null)
      throw new Error('This item id is not one of this sync.');
    if (session.root === undefined || session.root.key !== keyed.key) {
      throw new FolderNotFoundForRunError();
    }
    return keyed.segments.reduce(
      (path, segment) => childPath(path, segment),
      session.root.path,
    );
  }
  const path = ownItemPath(session, itemId);
  if (path === null) throw new ConnectionMovedError();
  return path;
}

/**
 * The id the engine keys a listed file on, for the files of the folder
 * `itemId` names. A project's sync names its files by the key of its folder
 * and their path below it, so a renamed folder gives every file the id it had;
 * every other sync names them by server and path. `below` is the file's path
 * under the listed folder.
 */
function listedIdOf(
  session: WebdavSession,
  itemId: string,
): (entry: { path: string }, below: readonly string[]) => string {
  const keyed = parseFolderItemId(itemId);
  if (keyed === null) {
    return (entry) => webdavItemId(session.baseUrl, entry.path);
  }
  return (_entry, below) =>
    folderItemId(keyed.key, [...keyed.segments, ...below]);
}

function toFileItem(
  id: string,
  entry: {
    path: string;
    name: string;
    size: number;
    modifiedAt?: number;
    contentType?: string;
  },
  relativePath?: string,
): FileItem {
  return {
    id,
    name: entry.name,
    size: entry.size,
    ...(entry.contentType !== undefined ? { mimeType: entry.contentType } : {}),
    ...(entry.modifiedAt !== undefined
      ? { lastModified: entry.modifiedAt }
      : {}),
    ...(relativePath !== undefined ? { relativePath } : {}),
  };
}

/** Whether an answer has no body by definition (a `Response` refuses one). */
function hasNoBody(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

// ------------------------------------------------- what a run's listing said

/** What a listing said of one file. */
interface ListedFile {
  size: number;
  modifiedAt?: number;
  contentType?: string;
}

/**
 * The engine asks for a file's properties before it downloads or skips it, and
 * its walk has just been told them. One more request per file is what a share
 * of thousands cannot afford every fifteen minutes (a TLS handshake each), so
 * a run answers from its own listing and only asks the server about a file the
 * listing did not name. Kept under the run's own mark (its token carries it)
 * until the engine says the run is over ({@link WEBDAV_SYNC_ADAPTER}
 * `releaseRun`), however long the run takes and however many run at once: a
 * run that outlasted the listing would ask the server about every file left,
 * on a connection of its own each. The time-out is the net for a run nobody
 * ended, and counts from the listing's last use, so only a run that has gone
 * quiet loses it.
 */
const LISTED_TTL_MS = 35 * 60 * 1000;
const listedByRun = new Map<
  string,
  { until: number; files: Map<string, ListedFile> }
>();

function rememberListed(
  session: WebdavSession,
  files: readonly DavFile[],
): void {
  if (session.runId === undefined) return;
  const now = Date.now();
  for (const [id, run] of listedByRun) {
    if (run.until < now) listedByRun.delete(id);
  }
  const run = listedByRun.get(session.runId) ?? {
    until: now,
    files: new Map<string, ListedFile>(),
  };
  run.until = now + LISTED_TTL_MS;
  for (const { entry } of files) {
    run.files.set(entry.path, {
      size: entry.size,
      ...(entry.modifiedAt !== undefined
        ? { modifiedAt: entry.modifiedAt }
        : {}),
      ...(entry.contentType !== undefined
        ? { contentType: entry.contentType }
        : {}),
    });
  }
  listedByRun.set(session.runId, run);
}

function listedFile(
  session: WebdavSession,
  path: string,
): ListedFile | undefined {
  if (session.runId === undefined) return undefined;
  const run = listedByRun.get(session.runId);
  const now = Date.now();
  if (run === undefined || run.until < now) return undefined;
  run.until = now + LISTED_TTL_MS;
  return run.files.get(path);
}

/** The run behind this token is over: its listing is not needed any more. */
function releaseListed(token: string): void {
  let runId: string | undefined;
  try {
    runId = decodeSession(token).runId;
  } catch (error) {
    console.warn(
      '[webdav-source] a run ended with a token that cannot be read:',
      error instanceof Error ? error.message : error,
    );
    return;
  }
  if (runId !== undefined) listedByRun.delete(runId);
}

/** What a missing synced folder or file means to a person. */
const NOT_THERE_SENTENCE =
  'was not found on the server. It may have been renamed or moved, or its share is not mounted right now. Nothing was removed, and the next run looks again; if it is gone for good, the sync has to be stopped.';

export const WEBDAV_SYNC_ADAPTER: SyncProviderAdapter = {
  // Named as the protocol: the notice that names a failing sync carries it
  // into every language, and "WebDAV" reads the same in all of them.
  displayName: 'WebDAV',
  // A path is all a server gives to know a file by: a rename, an unmounted
  // share and a deletion read alike, so nothing is removed on a "not found".
  pathIdentity: true,
  // Its config table can name a project to file into (0242); the drives'
  // tables cannot.
  projectScoped: true,
  sourceProvider: WEBDAV_SOURCE.sourceProvider,
  configTable: WEBDAV_CONFIG_TABLE,
  configJobName: 'webdav.sync_config',
  singletonPrefix: 'webdav-sync-',
  metadataItemIdKeys: [WEBDAV_SOURCE.itemIdMetadataKey],
  // A project's sync reads with its member's connection and files as them:
  // each run asks whether they still may sync into the project (ODRIVE-R20).
  ownerRefusal: (sql, args) => projectSyncOwnerRefusal(sql, args),
  resolveToken: (sql, args) => resolveWebdavTokenForRun(sql, args),
  releaseRun: (token) => releaseListed(token),
  // A project's sync is known by its folder's key: where the folder is now is
  // found at the start of the run, by the id the server gave it.
  resolveRoot: (sql, config, token) => resolveFolderRoot(sql, config, token),
  listFolderContents: async (args) => {
    try {
      const session = decodeSession(args.token);
      const path = ownPath(session, args.itemId);
      const idOf = listedIdOf(session, args.itemId);
      if (!args.recursive) {
        const entries = await listFolder(session, path);
        const files = entries.filter((entry) => !entry.isCollection);
        rememberListed(
          session,
          files.map((entry) => ({ entry, relativePath: entry.name })),
        );
        return {
          success: true,
          files: files.map((entry) =>
            toFileItem(idOf(entry, [entry.name]), entry),
          ),
        };
      }
      const files = await walkTree(session, path);
      rememberListed(session, files);
      return {
        success: true,
        files: files.map((file) =>
          toFileItem(
            idOf(file.entry, file.relativePath.split('/')),
            file.entry,
            file.relativePath,
          ),
        ),
      };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof WebdavSourceError && error.code === 'NOT_FOUND'
            ? `The synced folder ${NOT_THERE_SENTENCE}`
            : error instanceof Error
              ? error.message
              : 'Failed to list the folder',
      };
    }
  },
  getFileMetadata: async (itemId, token) => {
    try {
      const session = decodeSession(token);
      const path = ownPath(session, itemId);
      // The run's own listing already said it; ask the server only for a file
      // it did not name (a single-file sync, a file added since).
      const entry: ListedFile | undefined =
        listedFile(session, path) ??
        (await (async () => {
          const found = await statEntry(session, path);
          if (found.isCollection) {
            throw new WebdavSourceError(
              'NOT_FOUND',
              `"${path}" is a folder, not a file.`,
            );
          }
          return found;
        })());
      return {
        success: true,
        data: {
          ...(entry.contentType !== undefined
            ? { mimeType: entry.contentType }
            : {}),
          size: entry.size,
          ...(entry.modifiedAt !== undefined
            ? { modifiedAt: entry.modifiedAt }
            : {}),
        },
      };
    } catch (error) {
      const code = error instanceof WebdavSourceError ? error.code : undefined;
      return {
        success: false,
        error:
          code === 'NOT_FOUND' && error instanceof Error
            ? `${error.message.replace(/ was not found\.$/, '')} ${NOT_THERE_SENTENCE}`
            : error instanceof Error
              ? error.message
              : 'Failed to read the file',
        // Never `notFound`: the engine would remove the mirrors on it, and a
        // path that is not there may only be a share that is away.
        ...(code === 'UNAUTHORIZED' ? { unauthorized: true } : {}),
      };
    }
  },
  buildDownloadUrl: (args) => {
    const id = parseWebdavItemId(args.itemId);
    return id === null ? args.itemId : remoteUrl(id.baseUrl, id.path);
  },
  openContent: async ({ itemId, token }) => {
    const session = decodeSession(token);
    const opened = await openFile(session, ownPath(session, itemId), {
      timeoutMs: WEBDAV_DOWNLOAD_TIMEOUT_MS,
    });
    if (opened.status < 200 || opened.status >= 300) {
      // What the server says with a refusal is its error page: no part of it
      // is carried into the log or a result — the status says it.
      await opened.close();
      return {
        response: new Response(null, {
          status: opened.status,
          statusText: opened.statusText,
        }),
        release: () => Promise.resolve(),
      };
    }
    return {
      response: new Response(hasNoBody(opened.status) ? null : opened.body, {
        status: opened.status,
        statusText: opened.statusText,
        headers: opened.headers,
      }),
      release: () => opened.close(),
    };
  },
  runImport: (sql, args) =>
    importFilesFrom(
      WEBDAV_SOURCE,
      args,
      createSyncImportDeps(
        sql,
        WEBDAV_SYNC_ADAPTER,
        args.organizationId,
        args.projectId !== undefined
          ? { projectId: args.projectId }
          : undefined,
      ),
    ),
};

/** The pg dependency object for the WebDAV import route. */
export function createWebdavImportDeps(
  sql: Sql,
  organizationId: string,
): PgSyncImportDeps {
  return createSyncImportDeps(sql, WEBDAV_SYNC_ADAPTER, organizationId);
}

export async function cancelSyncConfig(
  db: Sql | TransactionSql,
  organizationId: string,
  configId: string,
): Promise<void> {
  await cancelSyncConfigRow(db, WEBDAV_CONFIG_TABLE, organizationId, configId);
}

export async function runWebdavSyncScan(sql: Sql): Promise<number> {
  return runSyncScanWith(sql, WEBDAV_SYNC_ADAPTER);
}

export async function runWebdavSyncConfigJob(
  sql: Sql,
  payload: { organizationId: string; configId: string },
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  await runSyncConfigJobWith(
    sql,
    WEBDAV_SYNC_ADAPTER,
    payload,
    options.signal !== undefined ? { signal: options.signal } : {},
  );
}
