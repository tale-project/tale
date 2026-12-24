import type { Sql, TransactionSql } from 'postgres';

import { isRagIndexableFile } from '../../../lib/shared/file-types.ts';
import { isRecord } from '../../../lib/utils/type-utils.ts';
import { extractExtension } from '../../core/documents/extract_extension.ts';
import { sourceFromProvider } from '../../core/file_metadata/source_from_provider.ts';
import { audienceMirror } from '../../core/lib/audience.ts';
import { getFileMetadata } from '../../core/onedrive/get_file_metadata.ts';
import { importFiles } from '../../core/onedrive/import_files.ts';
import type { FileItem } from '../../core/onedrive/list_folder_contents.ts';
import { listFolderContents } from '../../core/onedrive/list_folder_contents.ts';
import {
  buildSyncImportItems,
  selectDocumentsToPrune,
  type SyncedDocumentRef,
} from '../../core/onedrive/reconcile_folder_sync.ts';
import { toJson } from '../../db/sql.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import { resolveCloudAccessToken } from '../cloud_import/service.ts';
import { MAX_UPLOAD_BYTES, readBodyBounded } from '../files/bounded-body.ts';
import { FileError, putOrgBlobBytes } from '../files/service.ts';
import {
  buildHubFolderPath,
  findHubFolderByPath,
  getOrCreateHubFolderPath,
  getOrCreateProjectFolderPath,
  reapEmptyAncestorFolders,
} from '../folders/paths.ts';
import {
  markRagQueued,
  markRagUnsupportedIfNoExtractor,
  syncRagDocumentScope,
  syncRagRefHolderScopes,
} from '../knowledge/service.ts';
import { assertNotHeld, LegalHoldError } from '../legal_holds/service.ts';
import { purgeDocument } from '../retention/service.ts';
import {
  decideFailureNotification,
  emitSyncRunHints,
  filesFailedOf,
  notifyOwnerOfSyncFailure,
  ownerMayBeToldOfSync,
  partialSyncStatus,
  PROJECT_SCOPED_CONFIG_TABLES,
  resolveSyncItemListingFolderId,
  settleSyncRecovery,
  summarizeFailedFiles,
} from './sync-health.ts';

/**
 * OneDrive Knowledge sync — the 0.5 twin of `convex/onedrive`: the
 * browse/import surface reuses the PURE 0.4 pipeline (`importFiles` with a
 * pg dependency object, the Graph fetch modules verbatim), and the ongoing
 * sync runs as a native pg-boss engine (`onedrive.sync_scan` cron →
 * one `onedrive.sync_config` job per active config) — the 0.4 automation
 * pack that used to drive it was retired with the automation rebuild.
 *
 * Tokens are GRANT-ONLY: the explicit per-user Documents grant (inc 64).
 * The 0.4 fallback to the Better Auth Microsoft login account is gone — SSO
 * sign-in deliberately never carries Graph file scopes, so that lane could
 * only ever hand the engine a token Graph answers with 403. Agents never
 * reach these.
 *
 * Like the 0.4 tree (google_drive imports onedrive's prune/reconcile
 * helpers), this module is also the home of the PROVIDER-GENERIC engine:
 * everything below is parameterized over a {@link SyncProviderAdapter}, and
 * `domains/google_drive` binds a second adapter to the same machinery.
 */

export class SyncConfigError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409;

  constructor(
    code: string,
    message: string,
    status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = 'SyncConfigError';
    this.code = code;
    this.status = status;
  }
}

// --------------------------------------------------------------- config rows

export interface SyncConfigRow {
  id: string;
  organizationId: string;
  userId: string;
  itemType: 'file' | 'folder';
  itemId: string;
  itemName: string;
  /**
   * The library path the sync files under: where the synced folder sits in
   * the hub. A project's sync has none (null) — it files at the project's
   * root, and `itemName` is only what the notices call the server folder.
   */
  itemPath: string | null;
  targetBucket: string;
  storagePrefix: string | null;
  teamId: string | null;
  status: 'active' | 'inactive' | 'error';
  lastSyncAt: number | null;
  lastSyncStatus: string | null;
  errorMessage: string | null;
  /** First failed run of the open failure episode (`sync-health.ts`);
   * null while the config is healthy. */
  errorSince: number | null;
  /** When the owner was told about the open episode; null until then. */
  failureNotifiedAt: number | null;
  /**
   * The project the sync files into — read only for an adapter whose table
   * says it can (`projectScoped`); absent or null, the sync files into the
   * library hub, as every sync of the drives does.
   */
  projectId?: string | null;
  /** When that project was archived, read with the row; null while it is not. */
  projectArchivedAt?: number | null;
  /**
   * The source's own id of the synced folder and the folder it sits directly
   * under — read, with the project, only for an adapter whose table says it
   * can hold them (`projectScoped`). They are what a source that finds its
   * folder by an id (`resolveRoot`) looks it up by; null for a sync made
   * without them, and for every sync of the library.
   */
  remoteId?: string | null;
  parentPath?: string | null;
}

const CONFIG_COLUMNS = `
  id, org_id AS "organizationId", user_id AS "userId",
  item_type AS "itemType", item_id AS "itemId", item_name AS "itemName",
  item_path AS "itemPath", target_bucket AS "targetBucket",
  storage_prefix AS "storagePrefix", team_id AS "teamId", status,
  last_sync_at_ms::float8 AS "lastSyncAt",
  last_sync_status AS "lastSyncStatus", error_message AS "errorMessage",
  error_since_ms::float8 AS "errorSince",
  failure_notified_at_ms::float8 AS "failureNotifiedAt"
`;

/** The columns of an adapter's config row: a table that can file into a
 * project also says which one, whether it is archived right now, and the id
 * and the parent folder its source finds the synced folder by. */
function configColumnsOf(adapter: SyncProviderAdapter): string {
  if (adapter.projectScoped !== true) return CONFIG_COLUMNS;
  const table = adapter.configTable;
  return `${CONFIG_COLUMNS},
  ${table}.project_id AS "projectId",
  ${table}.remote_id AS "remoteId",
  ${table}.parent_path AS "parentPath",
  (SELECT p.archived_at_ms::float8 FROM app.projects p
    WHERE p.id = ${table}.project_id) AS "projectArchivedAt"
`;
}

/** The provider seam the generic sync engine runs over. Fetchers are the
 * reused 0.4 modules; table/provider names come from a CLOSED constant set
 * (never user input — they land in SQL via `unsafe`). */
export interface SyncProviderAdapter {
  /** Log tag + error copy ('OneDrive' / 'Google Drive'). */
  displayName: string;
  /** `app.documents.source_provider` value this engine owns. */
  sourceProvider: string;
  /** Schema-qualified sync-config table. */
  configTable: string;
  /** Per-config job + its dedup key prefix. */
  configJobName:
    | 'onedrive.sync_config'
    | 'google_drive.sync_config'
    | 'webdav.sync_config';
  singletonPrefix: string;
  /**
   * The source knows an item by WHERE it sits, not by an id that survives a
   * move or a rename (a WebDAV server's paths): a folder that was renamed, a
   * share that is not mounted at the moment and one that was deleted answer
   * alike, and so does an empty listing. A source that sets this is never read
   * as "deleted" — its adapter reports the failure instead of `notFound` — and
   * a folder whose whole tree lists empty while the config owns mirrors fails
   * the run and removes nothing. The owner says the files are gone for good by
   * stopping the sync or deleting its folder. A sync that knows its folder by
   * an id as well (`resolveRoot`) follows a rename and fails the same way
   * when it cannot find the folder by that id.
   */
  pathIdentity?: boolean;
  /**
   * The config table has a `project_id` column (migration 0242): a config may
   * file its documents into a project's own tree instead of the library hub.
   * Only the WebDAV source says so — the drives' tables have no such column,
   * and a sync that sets nothing here behaves exactly as it always did.
   */
  projectScoped?: boolean;
  /** Legacy metadata keys that may carry the external item id. */
  metadataItemIdKeys: readonly string[];
  /**
   * Whether the member a PROJECT's sync runs under may still sync into that
   * project — asked at the start of every run of a sync that files into one,
   * before the member's connection is opened, and again at every heartbeat of
   * a run that is going. A sentence says why not and the run fails with it,
   * removing nothing (at its start; a run that is going finishes the file in
   * hand and begins no other), so a member who left the organization, lost the
   * role that adds files or lost the project's teams no longer reads their
   * server for the project, nor files as themselves in it; `null` lets the run
   * go on. A throw is a fault, not a refusal: at its start it fails the run as
   * any fault does; in a run that is going the run goes on and the question is
   * asked again at the next heartbeat. Absent, no such question is asked, as
   * for every sync of the library.
   */
  ownerRefusal?: (
    sql: Sql,
    args: { organizationId: string; userId: string; projectId: string },
  ) => Promise<string | null>;
  resolveToken(
    sql: Sql,
    args: { organizationId: string; userId: string },
  ): Promise<GraphTokenResult>;
  /**
   * Where the synced folder is NOW, asked once at the start of a claimed run,
   * after the token is resolved and before anything is listed. For a source
   * that knows its folder by an id that outlives the folder's name (a
   * project's WebDAV sync): the run may find the folder under another name
   * and keep every document, whose ids do not name it. Answers the token the
   * whole run carries from here on (it may name the folder's place) or the
   * sentence that says why the folder cannot be found; the run then fails
   * like any run that cannot read its source. Whatever it finds, it removes
   * nothing: a folder it cannot find is never read as one that is gone.
   * Absent, the token is used as it is, as it always was.
   */
  resolveRoot?(
    sql: Sql,
    config: SyncConfigRow,
    token: string,
  ): Promise<RootResolution>;
  listFolderContents(args: {
    itemId: string;
    token: string;
    recursive: boolean;
  }): Promise<{ success: boolean; files?: FileItem[]; error?: string }>;
  getFileMetadata(
    itemId: string,
    token: string,
    siteId?: string,
    driveId?: string,
  ): Promise<{
    success: boolean;
    data?: {
      hash?: string;
      mimeType?: string;
      size?: number;
      modifiedAt?: number;
    };
    notFound?: boolean;
    /** The vendor refused the token (401). */
    unauthorized?: boolean;
    error?: string;
  }>;
  /** Vendor download URL for one item (the import deps' fetch target). */
  buildDownloadUrl(args: {
    itemId: string;
    siteId?: string;
    driveId?: string;
  }): string;
  /**
   * Open one item's bytes when the vendor's download is not a bearer-token
   * GET of `buildDownloadUrl` — a WebDAV server is signed with its own
   * credential and dialled through the hardened client. The engine streams
   * the body into the store and calls `release` once, in a `finally`.
   * Absent, the engine fetches `buildDownloadUrl` with `Bearer <token>`.
   */
  openContent?: (args: { itemId: string; token: string }) => Promise<{
    response: Response;
    release: () => Promise<void>;
  }>;
  /**
   * The run is over, whatever it did: a source that kept something for the
   * length of a run, under the run's own mark in its token (a WebDAV listing
   * its files are read from), lets go of it here. Called once with the token
   * the run opened, after the last file and the outcome; never for a run that
   * opened none. Absent, a source keeps nothing.
   */
  releaseRun?: (token: string) => void;
  /** Run the provider's REUSED 0.4 import pipeline with pg deps. */
  runImport(
    sql: Sql,
    args: {
      items: SyncImportItem[];
      organizationId: string;
      importType: 'one-time' | 'sync';
      teamId?: string;
      /** The project the documents belong to (a `projectScoped` adapter's
       * config that names one); absent files into the library hub. */
      projectId?: string;
      token: string;
      userId: string;
      /** The run is told to stop: no file begins once it fires. */
      signal?: AbortSignal;
    },
  ): Promise<SyncImportOutcome>;
}

/** What a source answers to where its synced folder is (`resolveRoot`). */
export type RootResolution =
  | { success: true; token: string }
  | { success: false; error: string };

/** Structural superset of both providers' 0.4 `ImportItem` shapes. */
export interface SyncImportItem {
  id: string;
  name: string;
  size: number;
  relativePath?: string;
  isDirectlySelected?: boolean;
  selectedParentId?: string;
  selectedParentName?: string;
  selectedParentPath?: string;
  siteId?: string;
  driveId?: string;
  sourceType?: 'onedrive' | 'sharepoint';
}

/** Structural projection of both providers' 0.4 `ImportFilesResult`. */
export interface SyncImportOutcome {
  success: boolean;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  results: {
    fileId: string;
    fileName: string;
    status: 'success' | 'skipped' | 'error';
    documentId?: string;
    error?: string;
    /** Why a file was refused, in words Tale wrote for people. */
    reason?: { code: string; message: string };
  }[];
}

async function getSyncConfigRow(
  db: Sql | TransactionSql,
  table: string,
  configId: string,
  columns: string = CONFIG_COLUMNS,
): Promise<SyncConfigRow | null> {
  const rows = await db<SyncConfigRow[]>`
    SELECT ${db.unsafe(columns)} FROM ${db.unsafe(table)}
    WHERE id = ${configId} LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Create-or-reactivate the sync config for a selected item (the 0.4
 * `create*SyncConfig`): one config per (org, source item); an
 * inactive/error row is reactivated in place with the fresh selection. A
 * reactivation starts a fresh run lifecycle — the previous one's marker is
 * cleared so the first job claims at once (a 'running' left by a cancelled
 * run would otherwise hold the claim fence for the stale window). A live
 * row keeps its marker: re-selecting an item whose sync is in flight must
 * not admit a second concurrent run.
 *
 * `hubOnly` is for a table that can also hold a PROJECT's sync (`projectScoped`
 * adapters): the same item selected for the hub never takes such a row over —
 * its owner, path and team stay, and the call answers null, as for any item the
 * statement did not write.
 */
export async function upsertSyncConfigRow(
  db: Sql | TransactionSql,
  table: string,
  args: {
    organizationId: string;
    userId: string;
    itemType: 'file' | 'folder';
    itemId: string;
    itemName: string;
    itemPath?: string;
    targetBucket: string;
    storagePrefix?: string;
    teamId?: string;
  },
  options: { hubOnly?: boolean } = {},
): Promise<string | null> {
  const now = Date.now();
  // `cfg` names the EXISTING row inside DO UPDATE — an unqualified column
  // there is ambiguous against EXCLUDED (Postgres refuses the statement).
  const rows = await db<{ id: string }[]>`
    INSERT INTO ${db.unsafe(table)} AS cfg (
      org_id, user_id, item_type, item_id, item_name, item_path,
      target_bucket, storage_prefix, team_id, status, created_at_ms,
      updated_at_ms
    ) VALUES (
      ${args.organizationId}, ${args.userId}, ${args.itemType},
      ${args.itemId}, ${args.itemName}, ${args.itemPath ?? null},
      ${args.targetBucket}, ${args.storagePrefix ?? null},
      ${args.teamId ?? null}, 'active', ${now}, ${now}
    )
    ON CONFLICT (org_id, item_id) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      item_name = EXCLUDED.item_name,
      item_path = EXCLUDED.item_path,
      target_bucket = EXCLUDED.target_bucket,
      storage_prefix = EXCLUDED.storage_prefix,
      team_id = EXCLUDED.team_id,
      status = 'active',
      error_message = NULL,
      last_sync_status = CASE
        WHEN cfg.status = 'inactive' THEN NULL ELSE cfg.last_sync_status END,
      updated_at_ms = ${now}
    ${db.unsafe(options.hubOnly === true ? 'WHERE cfg.project_id IS NULL' : '')}
    RETURNING id
  `;
  return rows[0]?.id ?? null;
}

/**
 * The run marker a deactivation leaves behind. A cancel that lands while a
 * run is in flight refuses that run's final stamp (see
 * `updateSyncConfigStatusRow`), so without this the row kept
 * `last_sync_status = 'running'` forever — the listing showed a running
 * inactive config, and a reactivation sat behind the claim fence until the
 * stamp was 30 minutes stale. The heartbeat is gated on 'running', so the
 * in-flight run also stops renewing a claim it no longer holds.
 */
const SETTLE_RUN_MARKER_ON_DEACTIVATE = `
  last_sync_status = CASE
    WHEN last_sync_status = 'running' THEN 'cancelled' ELSE last_sync_status END
`;

/**
 * Patch a config's run outcome (the 0.4 `updateSyncConfig` twin). A status
 * write never touches an `inactive` row — a cancel landing while a sync is
 * in flight must not be resurrected by that run's final stamp.
 */
export async function updateSyncConfigStatusRow(
  db: Sql | TransactionSql,
  table: string,
  args: {
    configId: string;
    /** Caller's org — when set, a config in another tenant is not touched. */
    organizationId?: string;
    status?: 'active' | 'inactive' | 'error';
    lastSyncAt?: number;
    lastSyncStatus?: string;
    errorMessage?: string | null;
    /** The failure episode (`sync-health.ts`): a failed run opens or keeps
     * it, a successful run clears both; `undefined` leaves them alone. */
    errorSince?: number | null;
    failureNotifiedAt?: number | null;
  },
): Promise<void> {
  await db`
    UPDATE ${db.unsafe(table)} SET
      status = ${args.status !== undefined ? args.status : db.unsafe('status')},
      last_sync_at_ms = ${args.lastSyncAt !== undefined ? args.lastSyncAt : db.unsafe('last_sync_at_ms')},
      last_sync_status = ${args.lastSyncStatus !== undefined ? args.lastSyncStatus : db.unsafe('last_sync_status')},
      error_message = ${args.errorMessage !== undefined ? args.errorMessage : db.unsafe('error_message')},
      error_since_ms = ${args.errorSince !== undefined ? args.errorSince : db.unsafe('error_since_ms')},
      failure_notified_at_ms = ${args.failureNotifiedAt !== undefined ? args.failureNotifiedAt : db.unsafe('failure_notified_at_ms')},
      updated_at_ms = ${Date.now()}
    WHERE id = ${args.configId}
      AND (${args.organizationId ?? null}::text IS NULL
           OR org_id = ${args.organizationId ?? null})
      AND (${args.status ?? null}::text IS NULL OR status <> 'inactive')
  `;
}

/**
 * Stop a sync without touching the already-imported documents; re-running
 * "Sync import" on the same item reactivates the config.
 */
export async function cancelSyncConfigRow(
  db: Sql | TransactionSql,
  table: string,
  organizationId: string,
  configId: string,
): Promise<void> {
  const rows = await db<{ id: string }[]>`
    UPDATE ${db.unsafe(table)} SET
      status = 'inactive', updated_at_ms = ${Date.now()},
      ${db.unsafe(SETTLE_RUN_MARKER_ON_DEACTIVATE)}
    WHERE id = ${configId} AND org_id = ${organizationId}
    RETURNING id
  `;
  if (rows.length === 0) {
    throw new SyncConfigError(
      'SYNC_CONFIG_NOT_FOUND',
      'Sync config not found',
      404,
    );
  }
}

/** Every provider's config table — the cross-provider hooks sweep all of
 * them, the 0.4 `deactivate_sync_configs.ts` posture. */
const ALL_SYNC_CONFIG_TABLES = [
  'app.onedrive_sync_configs',
  'app.google_drive_sync_configs',
  'app.webdav_sync_configs',
] as const;

/**
 * Deleting a synced hub folder means "stop syncing it" — deactivate every
 * active config (any provider) whose synced tree lives at or below the
 * given hub path, or the next sync run resurrects the folder just removed.
 * A project's sync is not one of them: a library folder that shares its
 * path's name is another folder, and the project's tree is not touched.
 */
export async function deactivateSyncConfigsForPath(
  db: Sql | TransactionSql,
  organizationId: string,
  folderPath: string,
): Promise<number> {
  let deactivated = 0;
  for (const table of ALL_SYNC_CONFIG_TABLES) {
    const rows = await db<{ id: string }[]>`
      UPDATE ${db.unsafe(table)} SET
        status = 'inactive', updated_at_ms = ${Date.now()},
        ${db.unsafe(SETTLE_RUN_MARKER_ON_DEACTIVATE)}
      WHERE org_id = ${organizationId} AND status = 'active'
        AND (coalesce(item_path, '') = ${folderPath}
             OR coalesce(item_path, '') LIKE ${folderPath + '/%'})
        ${db.unsafe(PROJECT_SCOPED_CONFIG_TABLES.includes(table) ? 'AND project_id IS NULL' : '')}
      RETURNING id
    `;
    deactivated += rows.length;
  }
  return deactivated;
}

/**
 * Trashing a directly-selected single-file synced document means "stop
 * syncing it" — otherwise the next scheduled run refreshes the mirror the
 * user just removed. Only a directly-selected single-file config maps 1:1
 * to a document; folder-member docs carry the FOLDER's config id and are
 * left alone. No-op for manual uploads. Covers both providers' tables (the
 * 0.4 `stopSyncForDeletedDocument`, hooked at the 0.5 trash lane).
 */
export async function stopSyncForTrashedDocument(
  db: Sql | TransactionSql,
  document: { organizationId: string; metadata: unknown },
): Promise<boolean> {
  const meta = isRecord(document.metadata) ? document.metadata : {};
  if (
    meta.sourceMode !== 'auto' ||
    meta.isDirectlySelected !== true ||
    typeof meta.syncConfigId !== 'string'
  ) {
    return false;
  }
  for (const table of ALL_SYNC_CONFIG_TABLES) {
    const rows = await db<{ id: string }[]>`
      UPDATE ${db.unsafe(table)} SET
        status = 'inactive', updated_at_ms = ${Date.now()},
        ${db.unsafe(SETTLE_RUN_MARKER_ON_DEACTIVATE)}
      WHERE id = ${meta.syncConfigId} AND org_id = ${document.organizationId}
        AND status <> 'inactive'
      RETURNING id
    `;
    if (rows.length > 0) return true;
  }
  return false;
}

// ------------------------------------------------------------------- tokens

export type GraphTokenResult =
  | { success: true; token: string }
  | {
      success: false;
      error: string;
      /** The grant is dead — only a new consent (or a re-import under
       * another member's account) resumes the sync. */
      needsReauth?: boolean;
    };

/**
 * A run refused for want of a usable grant. Its own class so the engine can
 * tell "reconnect" (the owner's move) from "retry" (the vendor's, or an
 * operator's) when it stamps the outcome and decides whom to tell.
 */
export class SyncAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncAuthError';
  }
}

/**
 * Resolve a Microsoft Graph token for Knowledge OneDrive/SharePoint from the
 * user's cloud-import grant. Only a missing/dead grant is fixed by
 * reconnecting; a vendor outage or a deployment misconfiguration is named
 * as itself so the sync error reads true. Agents must not call this.
 */
export async function resolveGraphTokenForUser(
  sql: Sql,
  args: { organizationId: string; userId: string },
  options: { forceRefresh?: boolean } = {},
): Promise<GraphTokenResult> {
  const cloud = await resolveCloudAccessToken(
    sql,
    {
      organizationId: args.organizationId,
      userId: args.userId,
      provider: 'onedrive',
    },
    options,
  );
  if (cloud.success) return { success: true, token: cloud.accessToken };
  if (cloud.needsReauth !== true) return { success: false, error: cloud.error };
  return {
    success: false,
    error:
      'OneDrive is not authorized for importing. Connect Microsoft 365 from Documents.',
    needsReauth: true,
  };
}

// -------------------------------------------------------------- import deps

interface DocumentSyncRow {
  id: string;
  externalItemId: string | null;
  fileRef: string | null;
  folderId: string | null;
  projectId: string | null;
  historyFiles: string[];
  contentHash: string | null;
  metadata: Record<string, unknown> | null;
}

const DOC_SYNC_COLUMNS = `
  id, external_item_id AS "externalItemId", file_ref AS "fileRef",
  folder_id AS "folderId", project_id AS "projectId",
  history_files AS "historyFiles",
  content_hash AS "contentHash", metadata
`;

/** How long one vendor download may take, headers to last byte — generous
 * for a 512 MB file on a slow link, finite for a stalled one. */
const VENDOR_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

async function fetchVendorContentToStorage(
  sql: Sql,
  adapter: SyncProviderAdapter,
  args: {
    organizationId: string;
    itemId: string;
    token: string;
    siteId?: string;
    driveId?: string;
  },
): Promise<{
  success: boolean;
  storageId?: string;
  mimeType?: string;
  size?: number;
  error?: string;
  /** The vendor refused the token (401): the import refreshes the grant. */
  unauthorized?: boolean;
  /** A refusal a person can read — the file is past the size cap. */
  refusal?: { code: string; message: string };
}> {
  const url = adapter.buildDownloadUrl(args);
  let release: (() => Promise<void>) | undefined;
  try {
    // A hung vendor download must not park a sync worker forever.
    let download: Response;
    if (adapter.openContent !== undefined) {
      const opened = await adapter.openContent({
        itemId: args.itemId,
        token: args.token,
      });
      download = opened.response;
      release = opened.release;
    } else {
      download = await fetch(url, {
        headers: { Authorization: `Bearer ${args.token}` },
        signal: AbortSignal.timeout(VENDOR_DOWNLOAD_TIMEOUT_MS),
      });
    }
    if (!download.ok) {
      const errorText = await download.text();
      return {
        success: false,
        error: `Failed to download file: ${download.status} ${errorText}`,
        ...(download.status === 401 && { unauthorized: true }),
      };
    }
    const mimeType =
      download.headers.get('content-type') || 'application/octet-stream';
    // Buffered (the blob store signs whole bodies), but never unbounded: the
    // declared length is refused before a byte is read and the received
    // bytes abort at the cap — `putOrgBlobBytes` re-checks the same ceiling,
    // it just can no longer be the FIRST check a multi-GB file meets.
    const bytes = await readBodyBounded(download, MAX_UPLOAD_BYTES);
    const ref = await putOrgBlobBytes(sql, args.organizationId, {
      bytes,
      contentType: mimeType,
    });
    return {
      success: true,
      storageId: ref,
      mimeType,
      size: bytes.byteLength,
    };
  } catch (error) {
    // A file past the size cap is refused in the words the upload door's
    // 413 uses, which a person can read; any other failure is a fault whose
    // text is for the log alone.
    const refusal =
      error instanceof FileError && error.status === 413
        ? { code: error.code, message: error.message }
        : undefined;
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      ...(refusal !== undefined && { refusal }),
    };
  } finally {
    // The source's own connection, when it opened one (`openContent`): freed
    // whether the body was stored, refused or never read.
    await release?.();
  }
}

/** Queue RAG indexing for a hub document's current blob — the 0.4
 * `scheduleHubDocumentRagIndexing` gates over the pg file row. A file no
 * extractor reads is not queued: it lands on the terminal `unsupported`
 * state here instead. The document is read for its blob alone: every
 * decision below is the stored file's. */
async function scheduleDocumentRagIndexing(
  sql: Sql,
  documentId: string,
): Promise<boolean> {
  const docs = await sql<{ fileRef: string | null }[]>`
    SELECT file_ref AS "fileRef"
    FROM app.documents WHERE id = ${documentId} LIMIT 1
  `;
  const doc = docs[0];
  if (!doc?.fileRef) return false;
  const files = await sql<
    {
      id: string;
      fileName: string;
      threadId: string | null;
      skipRagIndexing: boolean | null;
      ragStatus: string | null;
    }[]
  >`
    SELECT id, file_name AS "fileName", thread_id AS "threadId",
           skip_rag_indexing AS "skipRagIndexing", rag_status AS "ragStatus"
    FROM app.file_metadata
    WHERE storage_ref = ${doc.fileRef}
    LIMIT 1
  `;
  const file = files[0];
  if (!file) return false;
  if (file.threadId !== null || file.skipRagIndexing === true) return false;
  // Every scan re-offers an unchanged file, so a status that needs no new
  // run ends here — `unsupported` included: it is terminal (a retry
  // reproduces the answer, and the retry door refuses it), so an image, an
  // empty file or a scanned PDF is not queued, downloaded and refused again
  // on every scan. Changed bytes arrive on a new file row, which starts
  // with no status and is judged afresh.
  if (
    file.ragStatus === 'completed' ||
    file.ragStatus === 'running' ||
    file.ragStatus === 'queued' ||
    file.ragStatus === 'unsupported'
  ) {
    return false;
  }
  // Both lanes judge the stored file name, the one the indexer reads — its
  // type does not stand in for a missing extension, as the indexer's does
  // not. The document title is renamed on its own (REST PATCH, the app's
  // rename) and never decides: a title of "Minutes 27.09" reads as
  // extension `09`, which sent a readable `minutes.docx` whose last run
  // failed to the terminal lane on every rescan, where it was never queued
  // again; a title ending in `.pdf` over a `standup.loop` queued a job the
  // indexer only refuses.
  if (!isRagIndexableFile(file.fileName)) {
    // A file no extractor reads — a Loop page (`.loop`, served as
    // `application/octet-stream`), a legacy `.doc` — gets the terminal state
    // the indexer would give it; its empty status used to read "Not indexed"
    // with a Reindex that could never succeed. A `.log`, which a Reindex can
    // index, keeps its empty status.
    await markRagUnsupportedIfNoExtractor(sql, file.id, file.fileName);
    return false;
  }
  await sql.begin(async (tx) => {
    await markRagQueued(tx, file.id);
    await addJobInTx(tx, 'rag.index_file', { fileId: file.id });
  });
  return true;
}

/** Where a sync files its documents when it is not the library hub: one
 * project's own tree. A sync with no scope files into the hub, as always. */
export interface SyncImportScope {
  /** The project whose folders and documents the sync writes. */
  projectId: string;
}

/** Which side of the fence a sync stood on when it met the document. */
export type SyncScopeConflict =
  /** A project's sync met a document that is not its own project's: the
   * library's, or another project's. */
  | 'outside-project'
  /** A sync with no project (the library's, or a one-time import) met a
   * document that belongs to a project. */
  | 'in-project';

/**
 * A sync met a document of the same source file that lives in the other place:
 * a project's sync, one outside its project (in the library, in another
 * project, or one that a deleted project left behind until the retention
 * policy removes it, which no project holds any more); a sync with no project,
 * one that belongs to a project. A document's external id is unique per
 * organization (0073), so one file is never mirrored twice: the sync leaves
 * that document exactly as it is, and the file counts as left out of the run.
 */
export class SyncScopeConflictError extends Error {
  readonly conflict: SyncScopeConflict;

  constructor(conflict: SyncScopeConflict = 'outside-project') {
    super(
      conflict === 'in-project'
        ? 'This file is already a document of a project. A file is mirrored once per organization, so the library leaves it as it is.'
        : 'This file is already a document outside this project: one of the library, of another project, or one that a deleted project left behind and the retention policy has not removed yet. A file is mirrored once per organization, so this project leaves it as it is until that document is gone.',
    );
    this.name = 'SyncScopeConflictError';
    this.conflict = conflict;
  }
}

/**
 * Where a sync files, as far as meeting a document of the same source file is
 * concerned. A project's sync (`scope`) takes only the documents of its own
 * project. A sync with no project takes any document, as it always did — unless
 * its table can hold a project's sync (`leavesProjectsAlone`, the WebDAV
 * source's): then a document that belongs to a project is that project's, and
 * the library's run or import never adopts, moves or refreshes it. The drives'
 * tables hold no project's sync, so their syncs meet no such document.
 */
interface SyncPlace {
  scope?: SyncImportScope;
  leavesProjectsAlone: boolean;
}

function assertOwnDocument(
  place: SyncPlace,
  documentProjectId: string | null,
): void {
  if (place.scope !== undefined) {
    if (documentProjectId !== place.scope.projectId) {
      throw new SyncScopeConflictError('outside-project');
    }
    return;
  }
  if (place.leavesProjectsAlone && documentProjectId !== null) {
    throw new SyncScopeConflictError('in-project');
  }
}

/** The structural dep object both providers' REUSED pipelines accept —
 * wide-typed params (a `sourceProvider: string` impl satisfies each
 * pipeline's narrower literal union under parameter contravariance). */
export interface PgSyncImportDeps {
  getFileMetadata: (
    itemId: string,
    token: string,
    siteId?: string,
    driveId?: string,
  ) => Promise<{
    success: boolean;
    data?: {
      hash?: string;
      mimeType?: string;
      size?: number;
      modifiedAt?: number;
    };
    error?: string;
    unauthorized?: boolean;
  }>;
  downloadToStorage: (args: {
    itemId: string;
    token: string;
    siteId?: string;
    driveId?: string;
  }) => Promise<{
    success: boolean;
    storageId?: never;
    mimeType?: string;
    size?: number;
    error?: string;
    unauthorized?: boolean;
    refusal?: { code: string; message: string };
  }>;
  findDocumentByExternalId: (args: {
    organizationId: string;
    externalItemId: string;
  }) => Promise<{
    _id: never;
    contentHash?: string;
    metadata?: Record<string, unknown> | null;
    folderId: string | null;
  } | null>;
  setDocumentFolder: (args: {
    documentId: string;
    folderId: string;
  }) => Promise<void>;
  createDocument: (args: {
    organizationId: string;
    title: string;
    fileId: string;
    mimeType?: string;
    sourceProvider: string;
    externalItemId: string;
    contentHash?: string;
    teamId?: string;
    metadata?: Record<string, unknown>;
    createdBy?: string;
    folderId?: string;
  }) => Promise<never>;
  updateDocument: (args: {
    documentId: string;
    title: string;
    fileId: string;
    mimeType?: string;
    sourceProvider: string;
    externalItemId: string;
    contentHash?: string;
    teamId?: string;
    metadata?: Record<string, unknown>;
    folderId?: string;
  }) => Promise<void>;
  getOrCreateFolderPath: (
    organizationId: string,
    pathSegments: string[],
    createdBy?: string,
    teamId?: string,
    parentId?: string,
  ) => Promise<never>;
  saveFileMetadata: (
    storageId: string,
    fileName: string,
    contentType: string,
    size: number,
    documentId: string,
  ) => Promise<void>;
  linkDocumentToFile: (storageId: string, documentId: string) => Promise<void>;
  scheduleHubDocumentRagIndexing: (documentId: string) => Promise<void>;
  bindDocumentToSync: (args: {
    documentId: string;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
  upsertSyncConfig: (
    target: {
      itemType: 'file' | 'folder';
      itemId: string;
      itemName: string;
      itemPath?: string;
    } & {
      organizationId: string;
      userId: string;
      teamId?: string;
      targetBucket: string;
      storagePrefix?: string;
    },
  ) => Promise<string | null>;
}

/**
 * The audience an imported document lands with: inside a team folder the
 * folder's FULL team list (a team folder owns the scope of everything in
 * it); outside one, the single team the pipeline carries (`[teamId]`, or
 * `[]` for an org-wide import). `undefined` = the pipeline said nothing and
 * the landing folder owns no audience, so an update leaves the stored
 * audience alone — a refresh must never lift a restriction an admin set by
 * hand (a create reads `undefined` as organization-wide).
 */
async function importedAudience(
  sql: Sql,
  folderId: string | null,
  teamId: string | undefined,
): Promise<string[] | undefined> {
  if (folderId !== null) {
    const rows = await sql<{ teamTags: string[] }[]>`
      SELECT team_tags AS "teamTags" FROM app.folders
      WHERE id = ${folderId} LIMIT 1
    `;
    const inherited = rows[0]?.teamTags ?? [];
    if (inherited.length > 0) return inherited;
  }
  if (teamId === undefined) return undefined;
  return teamId ? [teamId] : [];
}

/**
 * Refresh a synced document with a freshly landed blob — the 0.4
 * `updateDocument` internal mutation. Whenever the blob actually changes,
 * the previous one joins `history_files` (an addressable, erasable history
 * rather than a hard drop) and its corpus chunks are released. This is
 * keyed on the REF, never on the content hash: a vendor file without a
 * hash (Graph omits `file.hashes` for some item types, Drive omits
 * `md5Checksum` for non-binary items) used to swap `file_ref` with no
 * bookkeeping at all — one stranded blob, file row and duplicate chunk set
 * per scan, reclaimed by nothing, not even the document's delete.
 */
async function updateDocumentRow(
  sql: Sql,
  organizationId: string,
  updateArgs: {
    documentId: string;
    title: string;
    fileId: string;
    mimeType?: string;
    sourceProvider: string;
    externalItemId: string;
    contentHash?: string;
    teamId?: string;
    metadata?: Record<string, unknown>;
    folderId?: string;
  },
  place: SyncPlace,
): Promise<void> {
  const { scope } = place;
  const documentId = updateArgs.documentId;
  const rows = await sql<DocumentSyncRow[]>`
    SELECT ${sql.unsafe(DOC_SYNC_COLUMNS)} FROM app.documents
    WHERE id = ${documentId} LIMIT 1
  `;
  const doc = rows[0];
  if (!doc) throw new Error('Document not found');
  // A sync refreshes only documents of its own place: the same source file
  // held in the other one — a project's, or the library's — is left exactly as
  // it is.
  assertOwnDocument(place, doc.projectId);
  // `projectId`/`teamId` are mutually exclusive (the 0.4 invariant) —
  // refuse rather than team-stamp a doc someone attached to a project.
  if (updateArgs.teamId !== undefined && doc.projectId !== null) {
    throw new Error('A project document cannot be assigned to a team');
  }

  const newFileRef = updateArgs.fileId;
  const oldFileRef = doc.fileRef;
  const blobReplaced = oldFileRef !== null && oldFileRef !== newFileRef;
  let historyFiles = doc.historyFiles;
  if (oldFileRef !== null && blobReplaced) {
    if (!historyFiles.includes(oldFileRef)) {
      historyFiles = [...historyFiles, oldFileRef];
    }
  }
  // 0.4 patch semantics: an UNDEFINED field stays as it is — a sync
  // must not strip a user's manual folder move, team assignment, or the
  // stored hash just because the pipeline had nothing to say about it.
  const folderId =
    updateArgs.folderId !== undefined ? updateArgs.folderId : null;
  // A project document keeps no denormalized path (the folder tree is the
  // truth, `resolveDocumentFolderPath`) and no team: the project decides who
  // sees it, so its audience columns are never written.
  const folderPath =
    folderId !== null && scope === undefined
      ? await buildHubFolderPath(sql, organizationId, folderId)
      : null;
  // A team folder owns the audience of everything inside it, so a landing
  // folder's FULL team list wins over the single team the pipeline carries;
  // outside one, the pipeline's team (if it said anything) is the audience.
  const nextTeamTags =
    scope === undefined
      ? await importedAudience(sql, folderId, updateArgs.teamId)
      : undefined;

  await sql`
    UPDATE app.documents SET
      title = ${updateArgs.title},
      file_ref = ${newFileRef},
      mime_type = ${updateArgs.mimeType ?? null},
      extension = ${extractExtension(updateArgs.title) ?? null},
      source_provider = ${updateArgs.sourceProvider},
      external_item_id = ${updateArgs.externalItemId},
      content_hash = ${updateArgs.contentHash !== undefined ? updateArgs.contentHash : sql.unsafe('content_hash')},
      team_id = ${nextTeamTags !== undefined ? audienceMirror(nextTeamTags).teamId : sql.unsafe('team_id')},
      team_tags = ${nextTeamTags !== undefined ? nextTeamTags : sql.unsafe('team_tags')},
      metadata = ${updateArgs.metadata !== undefined ? sql.json(toJson(updateArgs.metadata)) : sql.unsafe('metadata')},
      folder_id = ${updateArgs.folderId !== undefined ? folderId : sql.unsafe('folder_id')},
      folder_path = ${updateArgs.folderId !== undefined ? folderPath : sql.unsafe('folder_path')},
      history_files = ${historyFiles},
      updated_at_ms = ${Date.now()}
    WHERE id = ${documentId}
  `;
  // A re-filed document keeps its embeddings but moves in the corpus
  // FILTER (folder-scoped search matches the stamped path) — re-stamp.
  // A replaced blob re-indexes via the schedule dep and stamps itself.
  if (updateArgs.folderId !== undefined && !blobReplaced) {
    await syncRagDocumentScope(sql, organizationId, documentId);
  }

  // The replaced blob's corpus chunks are keyed by the OLD ref — release
  // them through the shared refcounted seam (the 0.4
  // `reindexDocumentInRag` old-entry purge, made durable: a swallowed
  // failure used to strand the stale rows forever). The ref sits in
  // `history_files` now, so the job de-indexes the corpus and keeps the
  // bytes; the new blob indexes via the schedule dep.
  if (oldFileRef !== null && blobReplaced) {
    await sql.begin(async (tx) => {
      await addJobInTx(tx, 'knowledge.release_refs', {
        organizationId,
        refs: [oldFileRef],
      });
    });
    // A twin still holding the old ref (a WebDAV COPY of the synced file)
    // keeps its corpus row, and is its holder now.
    await syncRagRefHolderScopes(sql, organizationId, [oldFileRef]);
  }
}

/**
 * The pg dependency object for the REUSED 0.4 `importFiles` pipelines —
 * direct SQL twins of the 0.4 internal mutations, provider-parameterized.
 * System lane: the route gates membership; the sync engine runs under the
 * config owner.
 *
 * With a `scope` the sync files into ONE PROJECT instead of the hub: its
 * folders and documents are the project's (project id stamped, no team — the
 * project decides who sees them), it refreshes only documents of that project
 * and leaves the same source file anywhere else exactly as it is
 * ({@link SyncScopeConflictError}), and it never writes its own config row
 * (a project's sync is created through one door and only read here, so a run
 * of a deleted project cannot bring a hub sync of the same folder back).
 * Without one, every statement below is what the drives always ran.
 */
export function createSyncImportDeps(
  sql: Sql,
  adapter: SyncProviderAdapter,
  organizationId: string,
  scope?: SyncImportScope,
): PgSyncImportDeps {
  const projectId = scope?.projectId ?? null;
  const place: SyncPlace = {
    ...(scope !== undefined ? { scope } : {}),
    leavesProjectsAlone: scope === undefined && adapter.projectScoped === true,
  };
  return {
    getFileMetadata: (itemId, token, siteId, driveId) =>
      adapter.getFileMetadata(itemId, token, siteId, driveId),
    downloadToStorage: (streamArgs) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg blob refs stand in for the reused pipeline's BlobRef brand
      fetchVendorContentToStorage(sql, adapter, {
        ...streamArgs,
        organizationId,
      }) as never,
    findDocumentByExternalId: async (findArgs) => {
      // Deliberately NO lifecycle filter (0.4 contract): a trashed row with
      // the same external id must update in place, or the next sweep would
      // resurrect the document the user just trashed as a duplicate.
      const rows = await sql<
        {
          id: string;
          contentHash: string | null;
          metadata: Record<string, unknown> | null;
          folderId: string | null;
          projectId: string | null;
        }[]
      >`
        SELECT id, content_hash AS "contentHash", metadata,
               folder_id AS "folderId", project_id AS "projectId"
        FROM app.documents
        WHERE org_id = ${findArgs.organizationId}
          AND external_item_id = ${findArgs.externalItemId}
        ORDER BY created_at_ms ASC
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return null;
      // The id is unique per organization, so the row is in the other place —
      // the library's or another project's for a project's sync, a project's
      // for the library's: not this sync's to adopt, move or refresh.
      assertOwnDocument(place, row.projectId);
      return {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg ids stand in for the reused pipeline's Convex Id<'documents'> brand
        _id: row.id as never,
        ...(row.contentHash !== null ? { contentHash: row.contentHash } : {}),
        metadata: row.metadata,
        folderId: row.folderId,
      };
    },
    // An adopted-unchanged document moves into the folder its sync names;
    // the corpus stamp follows so a folder-scoped search finds it there.
    setDocumentFolder: async ({ documentId, folderId }) => {
      // A project document keeps no denormalized path: the tree is the truth.
      const folderPath =
        scope === undefined
          ? await buildHubFolderPath(sql, organizationId, folderId)
          : null;
      await sql`
        UPDATE app.documents SET
          folder_id = ${folderId},
          folder_path = ${folderPath},
          updated_at_ms = ${Date.now()}
        WHERE id = ${documentId} AND org_id = ${organizationId}
      `;
      await syncRagDocumentScope(sql, organizationId, documentId);
    },
    createDocument: async (createArgs) => {
      const now = Date.now();
      const folderId =
        createArgs.folderId !== undefined ? createArgs.folderId : null;
      const folderPath =
        folderId !== null && projectId === null
          ? await buildHubFolderPath(sql, createArgs.organizationId, folderId)
          : null;
      // The landing folder's full audience, else the pipeline's team; a
      // project's document carries none (the project decides who sees it).
      const teamTags =
        projectId !== null
          ? []
          : ((await importedAudience(sql, folderId, createArgs.teamId)) ?? []);
      const inserted = await sql<{ id: string }[]>`
        INSERT INTO app.documents (
          org_id, title, file_ref, mime_type, extension, source_provider,
          external_item_id, content_hash, team_id, team_tags, project_id,
          metadata, created_by, folder_id, folder_path, created_at_ms,
          updated_at_ms
        ) VALUES (
          ${createArgs.organizationId}, ${createArgs.title},
          ${createArgs.fileId}, ${createArgs.mimeType ?? null},
          ${extractExtension(createArgs.title) ?? null},
          ${createArgs.sourceProvider}, ${createArgs.externalItemId},
          ${createArgs.contentHash ?? null}, ${audienceMirror(teamTags).teamId},
          ${teamTags}, ${projectId},
          ${createArgs.metadata === undefined ? null : sql.json(toJson(createArgs.metadata))},
          ${createArgs.createdBy ?? null}, ${folderId}, ${folderPath},
          ${now}, ${now}
        )
        ON CONFLICT (org_id, external_item_id)
          WHERE external_item_id IS NOT NULL
          DO NOTHING
        RETURNING id
      `;
      let id = inserted[0]?.id;
      if (id === undefined) {
        // Lost a race with a concurrent sync of the same item (an
        // overlapping run, a second config over the same folder): the key
        // is unique in the schema (0073), so the row exists now. Refresh it
        // with THIS run's blob through the update lane — the winner's blob
        // joins the history and releases its corpus rows — rather than
        // hand the id back over a blob the document never references
        // (the pipeline's file row would then point at a document whose
        // file_ref is a different blob, and the bytes leaked for good).
        const existing = await sql<{ id: string }[]>`
          SELECT id FROM app.documents
          WHERE org_id = ${createArgs.organizationId}
            AND external_item_id = ${createArgs.externalItemId}
          ORDER BY created_at_ms ASC
          LIMIT 1
        `;
        id = existing[0]?.id;
        if (id !== undefined) {
          await updateDocumentRow(
            sql,
            organizationId,
            {
              documentId: id,
              title: createArgs.title,
              fileId: createArgs.fileId,
              ...(createArgs.mimeType !== undefined
                ? { mimeType: createArgs.mimeType }
                : {}),
              sourceProvider: createArgs.sourceProvider,
              externalItemId: createArgs.externalItemId,
              ...(createArgs.contentHash !== undefined
                ? { contentHash: createArgs.contentHash }
                : {}),
              ...(createArgs.teamId !== undefined
                ? { teamId: createArgs.teamId }
                : {}),
              ...(createArgs.metadata !== undefined
                ? { metadata: createArgs.metadata }
                : {}),
              ...(createArgs.folderId !== undefined
                ? { folderId: createArgs.folderId }
                : {}),
            },
            place,
          );
        }
      }
      if (!id) throw new Error('Document insert failed');
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg ids stand in for the reused pipeline's Convex Id<'documents'> brand
      return id as never;
    },
    updateDocument: (updateArgs) =>
      updateDocumentRow(sql, organizationId, updateArgs, place),
    getOrCreateFolderPath: async (
      orgId,
      pathSegments,
      createdBy,
      teamId,
      parentId,
    ) =>
      scope !== undefined
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg ids stand in for the reused pipeline's Convex Id<'folders'> brand
          ((await getOrCreateProjectFolderPath(sql, {
            organizationId: orgId,
            projectId: scope.projectId,
            pathSegments,
            ...(createdBy !== undefined ? { createdBy } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
          })) as never)
        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg ids stand in for the reused pipeline's Convex Id<'folders'> brand
          ((await getOrCreateHubFolderPath(sql, {
            organizationId: orgId,
            pathSegments,
            ...(createdBy !== undefined ? { createdBy } : {}),
            ...(teamId !== undefined ? { teamId } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
          })) as never),
    saveFileMetadata: async (
      storageId,
      fileName,
      contentType,
      size,
      documentId,
    ) => {
      const ref = storageId;
      const existing = await sql<{ id: string }[]>`
        SELECT id FROM app.file_metadata
        WHERE org_id = ${organizationId} AND storage_ref = ${ref}
        LIMIT 1
      `;
      if (existing[0]) {
        await sql`
          UPDATE app.file_metadata SET
            file_name = ${fileName}, content_type = ${contentType},
            size = ${size}, document_id = ${documentId}
          WHERE id = ${existing[0].id}
        `;
        return;
      }
      await sql`
        INSERT INTO app.file_metadata (
          org_id, storage_ref, file_name, content_type, size, source,
          document_id, created_at_ms
        ) VALUES (
          ${organizationId}, ${ref}, ${fileName}, ${contentType}, ${size},
          'user', ${documentId}, ${Date.now()}
        )
      `;
    },
    linkDocumentToFile: async (storageId, documentId) => {
      const docs = await sql<{ sourceProvider: string | null }[]>`
        SELECT source_provider AS "sourceProvider" FROM app.documents
        WHERE id = ${documentId} LIMIT 1
      `;
      const source = sourceFromProvider(docs[0]?.sourceProvider ?? undefined);
      await sql`
        UPDATE app.file_metadata SET
          document_id = ${documentId},
          source = ${source !== undefined ? source : sql.unsafe('source')}
        WHERE org_id = ${organizationId}
          AND storage_ref = ${storageId}
      `;
    },
    scheduleHubDocumentRagIndexing: async (documentId) => {
      await scheduleDocumentRagIndexing(sql, documentId);
    },
    // A metadata MERGE, never a replace: the document's content, hash, and
    // every other key stay; only the sync binding lands.
    bindDocumentToSync: async ({ documentId, metadata }) => {
      await sql`
        UPDATE app.documents SET
          metadata = COALESCE(metadata, '{}'::jsonb)
            || ${sql.json(toJson(metadata))}::jsonb,
          updated_at_ms = ${Date.now()}
        WHERE id = ${documentId} AND org_id = ${organizationId}
      `;
    },
    upsertSyncConfig: async (target) => {
      if (scope === undefined) {
        return upsertSyncConfigRow(sql, adapter.configTable, target, {
          hubOnly: adapter.projectScoped === true,
        });
      }
      const configId = await readProjectSyncConfigId(sql, adapter.configTable, {
        organizationId: target.organizationId,
        projectId: scope.projectId,
        itemId: target.itemId,
      });
      // Files filed without their sync's id would never be pruned: a run whose
      // config is gone (its project was deleted meanwhile) stops here.
      if (configId === null) {
        throw new Error('The sync of this project was removed while it ran.');
      }
      return configId;
    },
  };
}

/** The id of the project's own sync config for an item — a read, never a
 * write: a project's sync is created through one door (`project-sync.ts`) and
 * the run that files into the project only learns the id it stamps on its
 * documents. */
async function readProjectSyncConfigId(
  db: Sql | TransactionSql,
  table: string,
  args: { organizationId: string; projectId: string; itemId: string },
): Promise<string | null> {
  const rows = await db<{ id: string }[]>`
    SELECT id FROM ${db.unsafe(table)}
    WHERE org_id = ${args.organizationId} AND project_id = ${args.projectId}
      AND item_id = ${args.itemId}
    LIMIT 1
  `;
  return rows[0]?.id ?? null;
}

// -------------------------------------------------------------------- prune

/**
 * Delete synced mirrors whose source files are gone — the 0.4
 * `scheduleSyncedDocumentDeletes` semantics, inline: per ref the row is
 * RE-READ and snapshot-verified (externalItemId / fileRef) so an
 * interleaving re-upload aborts the stale delete; a legal hold skips the
 * doc (warn) without failing the sync; a blob-bearing doc goes through the
 * corpus-purging hard delete, a metadata-only doc deletes directly; emptied
 * ancestor folders are reaped up to (never including) the sync root — or,
 * for a project's sync, which has no folder of its own, up to and including
 * the folder at the top of the project's tree (`reapInProject`), and never a
 * folder outside that project.
 */
async function pruneSyncedDocuments(
  sql: Sql,
  args: {
    organizationId: string;
    refs: SyncedDocumentRef[];
    cleanupAncestorsUpTo?: string;
    /** The project whose tree a prune empties: its folders are reaped to the
     * top, and no folder that is not the project's. */
    reapInProject?: string;
  },
): Promise<number> {
  if (args.refs.length === 0) return 0;
  const orgSlug = await resolveOrgSlug(sql, args.organizationId);
  let deleted = 0;
  for (const ref of args.refs) {
    const rows = await sql<(DocumentSyncRow & { createdBy: string | null })[]>`
      SELECT ${sql.unsafe(DOC_SYNC_COLUMNS)}, created_by AS "createdBy"
      FROM app.documents
      WHERE id = ${ref.documentId} AND org_id = ${args.organizationId}
      LIMIT 1
    `;
    const doc = rows[0];
    if (!doc) continue;
    if (
      ref.externalItemId !== undefined &&
      doc.externalItemId !== ref.externalItemId
    ) {
      console.warn(
        `[sync] aborting stale prune for ${ref.documentId}: externalItemId re-bound`,
      );
      continue;
    }
    if (ref.fileId !== undefined && doc.fileRef !== ref.fileId) {
      console.warn(
        `[sync] aborting stale prune for ${ref.documentId}: fileRef re-bound`,
      );
      continue;
    }
    try {
      await assertNotHeld(
        sql,
        args.organizationId,
        'document',
        doc.id,
        undefined,
        doc.createdBy ?? undefined,
      );
    } catch (error) {
      if (error instanceof LegalHoldError) {
        console.warn(
          `[sync] prune skipped for held document ${doc.id}: ${error.message}`,
        );
        continue;
      }
      throw error;
    }

    if (doc.fileRef !== null) {
      await purgeDocument(sql, orgSlug, {
        id: doc.id,
        fileRef: doc.fileRef,
        organizationId: args.organizationId,
        historyFiles: doc.historyFiles,
      });
    } else {
      await sql.begin(async (tx) => {
        await tx`
          DELETE FROM app.file_metadata WHERE document_id = ${doc.id}
        `;
        await tx`DELETE FROM app.documents WHERE id = ${doc.id}`;
      });
    }
    deleted++;

    if (
      (args.cleanupAncestorsUpTo !== undefined ||
        args.reapInProject !== undefined) &&
      doc.folderId !== null
    ) {
      await reapEmptyAncestorFolders(sql, {
        organizationId: args.organizationId,
        startFolderId: doc.folderId,
        ...(args.cleanupAncestorsUpTo !== undefined
          ? { stopAtFolderId: args.cleanupAncestorsUpTo }
          : {}),
        ...(args.reapInProject !== undefined
          ? { projectId: args.reapInProject }
          : {}),
      });
    }
  }
  return deleted;
}

// --------------------------------------------------------------- reconcile

export interface ReconcileResult {
  created: number;
  skipped: number;
  deleted: number;
  errorsCount: number;
  /** The first files that failed, each with its reason ({@link summarizeFailedFiles}),
   * for the sync's notice; absent when none failed. */
  failedFiles?: string;
  /** The synced item itself is gone at the source (a definitive 404, or a
   *  trashed Drive item) — its mirror is removed and the config should
   *  deactivate. */
  sourceDeleted?: boolean;
  /** The run was told to stop before it had read every file: its queue's time
   *  limit, or a worker shutting down. What it read is kept and the next run
   *  goes on with the rest, so it is no failure ({@link SYNC_STOPPED_STATUS}). */
  stopped?: boolean;
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * The documents imported from this provider, as prune candidates: every one
 * of the organization's for a hub sync, as it always read. A PROJECT's sync
 * reads only the mirrors of its own project — with one sync per project, the
 * organization-wide read would make every run cost the documents of every
 * project (syncs × organization documents on each scan), and it can only ever
 * prune what carries its own config id, which sits in its own project. The hub
 * sync of a source whose table can hold a project's sync (`projectScoped`)
 * reads the library's documents alone, for the same reason the other way
 * round: a project's documents never carry its config id, and it never adopts
 * one.
 */
async function listProviderDocumentRefs(
  sql: Sql,
  adapter: SyncProviderAdapter,
  organizationId: string,
  projectId?: string,
): Promise<SyncedDocumentRef[]> {
  const refs: SyncedDocumentRef[] = [];
  const libraryOnly = sql.unsafe(
    adapter.projectScoped === true ? 'AND project_id IS NULL' : '',
  );
  let after = '';
  for (;;) {
    const rows =
      projectId === undefined
        ? await sql<DocumentSyncRow[]>`
      SELECT ${sql.unsafe(DOC_SYNC_COLUMNS)} FROM app.documents
      WHERE org_id = ${organizationId}
        AND source_provider = ${adapter.sourceProvider}
        ${libraryOnly}
        AND id > ${after}
      ORDER BY id ASC
      LIMIT 200
    `
        : await sql<DocumentSyncRow[]>`
      SELECT ${sql.unsafe(DOC_SYNC_COLUMNS)} FROM app.documents
      WHERE org_id = ${organizationId}
        AND project_id = ${projectId}
        AND source_provider = ${adapter.sourceProvider}
        AND id > ${after}
      ORDER BY id ASC
      LIMIT 200
    `;
    for (const doc of rows) {
      const meta = metadataRecord(doc.metadata);
      let fallbackId: string | undefined;
      for (const key of adapter.metadataItemIdKeys) {
        const value = meta[key];
        if (typeof value === 'string') {
          fallbackId = value;
          break;
        }
      }
      const externalItemId = doc.externalItemId ?? fallbackId;
      refs.push({
        documentId: doc.id,
        ...(externalItemId !== undefined ? { externalItemId } : {}),
        ...(typeof meta.syncConfigId === 'string'
          ? { syncConfigId: meta.syncConfigId }
          : {}),
        ...(typeof meta.sourceMode === 'string'
          ? { sourceMode: meta.sourceMode }
          : {}),
        ...(doc.fileRef !== null ? { fileId: doc.fileRef } : {}),
      });
    }
    const last = rows[rows.length - 1];
    if (rows.length < 200 || !last) break;
    after = last.id;
  }
  return refs;
}

/**
 * The reason a run's own signal is aborted with when the member whose
 * connection a project's sync runs under may no longer sync into the project,
 * as the heartbeat found while the run went on. The run ends with its message,
 * which is the sentence that says why ({@link reconcileFolderWith}).
 */
class SyncOwnerRefusedError extends Error {
  constructor(sentence: string) {
    super(sentence);
    this.name = 'SyncOwnerRefusedError';
  }
}

/** Sync a folder config: shared import pipeline + prune of departed files. */
async function reconcileFolderWith(
  sql: Sql,
  adapter: SyncProviderAdapter,
  args: {
    organizationId: string;
    configId: string;
    itemId: string;
    itemName: string;
    itemPath?: string;
    userId: string;
    teamId?: string;
    projectId?: string;
    files: FileItem[];
    token: string;
    /** The run is told to stop: no file begins once it fires. */
    signal?: AbortSignal;
  },
): Promise<ReconcileResult> {
  const items = buildSyncImportItems(
    {
      configId: args.configId,
      itemId: args.itemId,
      itemName: args.itemName,
      ...(args.itemPath !== undefined ? { itemPath: args.itemPath } : {}),
      // A project's synced folder IS the project: its files sit at the root.
      ...(args.projectId !== undefined ? { rootless: true } : {}),
    },
    args.files,
  );
  const importResult = await adapter.runImport(sql, {
    items,
    organizationId: args.organizationId,
    importType: 'sync',
    ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
    ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    token: args.token,
    userId: args.userId,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });

  // The member may no longer sync into the project (asked again while the run
  // went on): the run ends here with the sentence that says so, and removes
  // nothing, as a run that is refused at its start does. What it had filed by
  // then stays, and the open pages are told of it, since the failure that ends
  // the run announces no content. An answer that comes later, while what left
  // the folder is being removed, does not end this run in the middle of that:
  // the removal was begun while the member might, and the next run is refused.
  if (
    args.signal?.aborted === true &&
    args.signal.reason instanceof SyncOwnerRefusedError
  ) {
    await emitSyncRunHints(sql, {
      organizationId: args.organizationId,
      contentChanged: importResult.successCount > 0,
      healthChanged: false,
    });
    throw args.signal.reason;
  }

  const deleted = await pruneDepartedFolderDocuments(sql, adapter, {
    organizationId: args.organizationId,
    configId: args.configId,
    itemName: args.itemName,
    ...(args.itemPath !== undefined ? { itemPath: args.itemPath } : {}),
    ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    currentItemIds: new Set(args.files.map((f) => f.id)),
  });

  // A run told to stop before it had read every file says it stopped instead
  // of stamping a success: what it read is kept, what left the folder was
  // pruned above as ever, and the next run goes on. A run that had read every
  // file is an ordinary run, though the signal fired during its last file or
  // the prune.
  const readEveryFile = importResult.results.length >= items.length;
  const failedFiles = summarizeFailedFiles(importResult.results);
  return {
    created: importResult.successCount,
    skipped: importResult.skippedCount,
    deleted,
    errorsCount: importResult.results.filter((r) => r.status === 'error')
      .length,
    ...(failedFiles !== null ? { failedFiles } : {}),
    ...(args.signal?.aborted === true && !readEveryFile
      ? { stopped: true }
      : {}),
  };
}

/**
 * Delete the mirrors a folder config owns whose source files are not in
 * `currentItemIds` — every one of them when the folder itself is gone.
 * Each prune reaps the now-empty subfolders it leaves behind, stopping at —
 * never deleting — the sync root (an emptied folder and a deleted one leave
 * the same empty root behind; the user removes it).
 */
async function pruneDepartedFolderDocuments(
  sql: Sql,
  adapter: SyncProviderAdapter,
  args: {
    organizationId: string;
    configId: string;
    itemName: string;
    itemPath?: string;
    /** A project's sync: its mirrors are read in the project alone, and the
     * folders it empties are reaped to the top of the project's tree. */
    projectId?: string;
    currentItemIds: ReadonlySet<string>;
  },
): Promise<number> {
  const existingDocs = await listProviderDocumentRefs(
    sql,
    adapter,
    args.organizationId,
    args.projectId,
  );
  const toPrune = selectDocumentsToPrune(
    args.configId,
    args.currentItemIds,
    existingDocs,
  );
  const refById = new Map(existingDocs.map((doc) => [doc.documentId, doc]));
  const refsToPrune = toPrune
    .map((documentId) => refById.get(documentId))
    .filter((ref): ref is SyncedDocumentRef => ref !== undefined);

  // A project's sync has no folder of its own to stop at: what it emptied is
  // reaped to the top of the project's tree.
  if (args.projectId !== undefined) {
    return pruneSyncedDocuments(sql, {
      organizationId: args.organizationId,
      refs: refsToPrune,
      reapInProject: args.projectId,
    });
  }

  const rootSegments = (args.itemPath || args.itemName)
    .split('/')
    .filter((s) => s.trim().length > 0);
  const cleanupAncestorsUpTo =
    refsToPrune.length > 0 && rootSegments.length > 0
      ? ((await findHubFolderByPath(sql, args.organizationId, rootSegments)) ??
        undefined)
      : undefined;

  return pruneSyncedDocuments(sql, {
    organizationId: args.organizationId,
    refs: refsToPrune,
    ...(cleanupAncestorsUpTo !== undefined ? { cleanupAncestorsUpTo } : {}),
  });
}

/** Every auto-synced document a single-file config owns for its file. */
async function collectOwnedSingleFileRefs(
  sql: Sql,
  args: { organizationId: string; configId: string; itemId: string },
): Promise<SyncedDocumentRef[]> {
  const rows = await sql<DocumentSyncRow[]>`
    SELECT ${sql.unsafe(DOC_SYNC_COLUMNS)} FROM app.documents
    WHERE org_id = ${args.organizationId}
      AND external_item_id = ${args.itemId}
  `;
  const owned: SyncedDocumentRef[] = [];
  for (const doc of rows) {
    const meta = metadataRecord(doc.metadata);
    if (meta.syncConfigId !== args.configId || meta.sourceMode !== 'auto') {
      continue;
    }
    const ref: SyncedDocumentRef = { documentId: doc.id };
    if (doc.externalItemId !== null) ref.externalItemId = doc.externalItemId;
    if (doc.fileRef !== null) ref.fileId = doc.fileRef;
    owned.push(ref);
  }
  return owned;
}

/**
 * Sync a single-file config through the shared pipeline (dedup by external
 * id → update in place), collapse duplicate rows a prior no-dedup run
 * created, and — on a definitive 404 at the source — remove the mirror.
 */
async function reconcileSingleFileWith(
  sql: Sql,
  adapter: SyncProviderAdapter,
  args: {
    organizationId: string;
    configId: string;
    itemId: string;
    itemName: string;
    itemPath?: string;
    userId: string;
    teamId?: string;
    projectId?: string;
    token: string;
  },
): Promise<ReconcileResult> {
  const item: SyncImportItem = {
    id: args.itemId,
    name: args.itemName,
    size: 0,
    relativePath: args.itemPath ?? args.itemName,
    isDirectlySelected: true,
  };
  const importResult = await adapter.runImport(sql, {
    items: [item],
    organizationId: args.organizationId,
    importType: 'sync',
    ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
    ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    token: args.token,
    userId: args.userId,
  });

  const primary = importResult.results[0];
  const canonicalId = primary?.documentId;

  if (canonicalId === undefined) {
    // Only a definitive 404 (source deleted/trashed) removes the mirror — a
    // transient / permission / throttle failure keeps the doc and errors
    // the config (a move keeps the item id, so this 404 means truly gone).
    const meta = await adapter.getFileMetadata(args.itemId, args.token);
    if (!meta.success && meta.notFound) {
      const owned = await collectOwnedSingleFileRefs(sql, args);
      const deleted = await pruneSyncedDocuments(sql, {
        organizationId: args.organizationId,
        refs: owned,
      });
      return {
        created: 0,
        skipped: 0,
        deleted,
        errorsCount: 0,
        sourceDeleted: true,
      };
    }
    throw new Error(
      primary?.error ?? `Failed to sync file from ${adapter.displayName}`,
    );
  }

  const strays = (await collectOwnedSingleFileRefs(sql, args)).filter(
    (ref) => ref.documentId !== canonicalId,
  );
  const deleted = await pruneSyncedDocuments(sql, {
    organizationId: args.organizationId,
    refs: strays,
  });

  const failedFiles = summarizeFailedFiles(importResult.results);
  return {
    created: importResult.successCount,
    skipped: importResult.skippedCount,
    deleted,
    errorsCount: importResult.results.filter((r) => r.status === 'error')
      .length,
    ...(failedFiles !== null ? { failedFiles } : {}),
  };
}

/**
 * Sync one config end to end: resolve the owner's token, ask the source where
 * the synced folder is now when it finds it by an id (`resolveRoot`), then
 * reconcile the folder (recursive listing that THROWS on a truncated page walk
 * — a short read must fail the sync, never prune) or the single file. Throws
 * on hard failure so the caller marks the config `error`.
 *
 * A folder whose listing fails or comes back empty is probed at the source
 * before anything else happens: a definitive not-found (deleted, or a
 * trashed Drive folder — which lists empty rather than failing) removes
 * the mirrors and reports `sourceDeleted`, the single-file terminal path.
 * Without the probe a deleted folder never reached a terminal state — the
 * listing 404 stamped `error`, and the scan re-enqueued it every tick for
 * the lifetime of the org.
 */
export async function syncOneConfigWith(
  sql: Sql,
  adapter: SyncProviderAdapter,
  config: SyncConfigRow,
  options: {
    /** The run is told to stop: no file begins once it fires. */
    signal?: AbortSignal;
  } = {},
): Promise<ReconcileResult> {
  // A project's sync reads its server with one member's connection and files
  // what it reads as that member, for the project's readers. Whether they may
  // is asked afresh at every run: the connection and the row outlive a seat,
  // a role and a team, and nothing else ends a sync with them.
  if (
    typeof config.projectId === 'string' &&
    adapter.ownerRefusal !== undefined
  ) {
    const refusal = await adapter.ownerRefusal(sql, {
      organizationId: config.organizationId,
      userId: config.userId,
      projectId: config.projectId,
    });
    if (refusal !== null) throw new Error(refusal);
  }
  const token = await adapter.resolveToken(sql, {
    organizationId: config.organizationId,
    userId: config.userId,
  });
  if (!token.success) {
    const message = `No valid ${adapter.displayName} token for the config owner: ${token.error}`;
    throw token.needsReauth === true
      ? new SyncAuthError(message)
      : new Error(message);
  }
  try {
    return await syncWithToken(sql, adapter, config, token.token, options);
  } finally {
    // The run is over, whatever it did: what the source kept for it goes.
    adapter.releaseRun?.(token.token);
  }
}

/** A run's reading and filing, once its token is open ({@link syncOneConfigWith}). */
async function syncWithToken(
  sql: Sql,
  adapter: SyncProviderAdapter,
  config: SyncConfigRow,
  openedToken: string,
  options: { signal?: AbortSignal },
): Promise<ReconcileResult> {
  // Where the synced folder is now, for a source that finds it by an id: the
  // token the run carries from here may name its place. A folder it cannot
  // find fails the run here, before anything is listed, and removes nothing.
  let runToken = openedToken;
  if (adapter.resolveRoot !== undefined) {
    const root = await adapter.resolveRoot(sql, config, runToken);
    if (!root.success) throw new Error(root.error);
    runToken = root.token;
  }

  // The project a sync files into, when its config names one: read through
  // every branch below, so the project's own tree and mirrors are the ones
  // read, written and pruned.
  const projectId =
    typeof config.projectId === 'string' ? config.projectId : undefined;

  if (config.itemType === 'folder') {
    const listed = await adapter.listFolderContents({
      itemId: config.itemId,
      token: runToken,
      recursive: true,
    });
    const files = listed.files ?? [];
    if (!listed.success || files.length === 0) {
      const probe = await adapter.getFileMetadata(config.itemId, runToken);
      if (!probe.success && probe.notFound === true) {
        const deleted = await pruneDepartedFolderDocuments(sql, adapter, {
          organizationId: config.organizationId,
          configId: config.id,
          itemName: config.itemName,
          ...(config.itemPath !== null ? { itemPath: config.itemPath } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
          currentItemIds: new Set<string>(),
        });
        return {
          created: 0,
          skipped: 0,
          deleted,
          errorsCount: 0,
          sourceDeleted: true,
        };
      }
      if (!listed.success) {
        throw new Error(listed.error ?? 'Failed to list folder contents');
      }
      if (adapter.pathIdentity === true && files.length === 0) {
        const held = selectDocumentsToPrune(
          config.id,
          new Set<string>(),
          await listProviderDocumentRefs(
            sql,
            adapter,
            config.organizationId,
            projectId,
          ),
        ).length;
        if (held > 0) {
          // How the files are said to be gone for good: a library sync is
          // stopped or its folder deleted; a project's sync has no folder of
          // its own and no screen that stops it, and an archived project's
          // sync rests.
          const gone =
            projectId === undefined
              ? 'stop syncing the folder or delete its sync folder'
              : 'archive the project to stop the sync trying';
          throw new Error(
            `The folder lists no files on the ${adapter.displayName} server, so its ${held} synced ${held === 1 ? 'document was' : 'documents were'} kept. If the files are gone for good, ${gone}. If the server or its share is only away, the next run finds them again.`,
          );
        }
      }
    }
    return reconcileFolderWith(sql, adapter, {
      organizationId: config.organizationId,
      configId: config.id,
      itemId: config.itemId,
      itemName: config.itemName,
      ...(config.itemPath !== null ? { itemPath: config.itemPath } : {}),
      userId: config.userId,
      ...(config.teamId !== null ? { teamId: config.teamId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      files,
      token: runToken,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  return reconcileSingleFileWith(sql, adapter, {
    organizationId: config.organizationId,
    configId: config.id,
    itemId: config.itemId,
    itemName: config.itemName,
    ...(config.itemPath !== null ? { itemPath: config.itemPath } : {}),
    userId: config.userId,
    ...(config.teamId !== null ? { teamId: config.teamId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    token: runToken,
  });
}

// ------------------------------------------------------------------- engine

/** A run older than this may be re-claimed (crashed worker recovery). */
const SYNC_CLAIM_STALE_MS = 30 * 60 * 1000;
/** A live run refreshes its claim this often — well inside the stale window,
 * so only a run whose process died (no heartbeat) ever reads as stale. */
const SYNC_CLAIM_HEARTBEAT_MS = 5 * 60 * 1000;

/** Refresh a live run's claim stamp; a no-op once the run has stamped its
 * outcome (the row is no longer 'running'). */
async function renewSyncClaim(
  sql: Sql,
  table: string,
  payload: { organizationId: string; configId: string },
): Promise<void> {
  await sql`
    UPDATE ${sql.unsafe(table)} SET updated_at_ms = ${Date.now()}
    WHERE id = ${payload.configId} AND org_id = ${payload.organizationId}
      AND last_sync_status = 'running'
  `;
}

/** The `last_sync_status` of a sync that skipped its run because its project
 * is archived — a plain state, never a failure. */
const SYNC_PAUSED_STATUS = 'paused';

/** The `last_sync_status` of a run that was told to stop before it had read
 * every file (its queue's time limit, or a worker shutting down): the server
 * answered and what the run read is kept, so it is no failure — no episode
 * opens, nobody is told, and the next scan's run goes on with the rest. A
 * first fill of a big share takes several such runs. */
const SYNC_STOPPED_STATUS = 'stopped';

/**
 * End a run that did not happen because the project is archived. The claim
 * already marked the row 'running'; settle that marker so the next scan finds
 * a row it may claim, touching nothing else: no failure episode opens (the
 * sync is not failing), and one that was open stays as it is, with the status
 * that told its owner — so a restored project that still fails is not told
 * about again as news. The time of the last real run is kept.
 */
async function settlePausedRun(
  sql: Sql,
  table: string,
  config: SyncConfigRow,
  previousSyncStatus: string | null,
): Promise<void> {
  const failing = config.errorSince != null || config.status === 'error';
  // A stale reclaim hands back 'running' as the previous stamp: restoring
  // that would hold the claim fence shut again.
  const told =
    previousSyncStatus !== null && previousSyncStatus !== 'running'
      ? previousSyncStatus
      : 'error';
  await updateSyncConfigStatusRow(sql, table, {
    configId: config.id,
    organizationId: config.organizationId,
    lastSyncStatus: failing ? told : SYNC_PAUSED_STATUS,
  });
}

/** Configs per scan page — how many sit in memory at once, not how many
 * the platform syncs. */
const SYNC_SCAN_PAGE_SIZE = 1000;

/**
 * Cron scan: one per-config job per syncable config. `error` configs are
 * retried too (a transient vendor failure must not silently end a sync
 * forever — the 0.4 active-only listing predates this engine); `inactive`
 * is the only terminal state (cancel, source deleted, folder removed).
 *
 * The scan WALKS every syncable config (keyset pages in id order, the
 * trigger scanner's idiom) rather than taking the first N: a bare
 * `LIMIT 1000 ORDER BY created_at_ms` handed every config past the
 * thousandth to never — the newest syncs sat `active` with no job, no
 * error and no log. On a queue whose policy collapses by key (the WebDAV
 * one: `short`) the per-config `singletonKey` keeps a config that is still
 * queued from being enqueued twice, so a complete walk costs one no-op
 * enqueue per queued config and nothing else. On the drives' queues the key
 * alone dedups nothing, so a backlog there stacks one job per scan; their jobs
 * drain in seconds, which is why it never showed.
 */
export async function runSyncScanWith(
  sql: Sql,
  adapter: SyncProviderAdapter,
  options: { pageSize?: number } = {},
): Promise<number> {
  const pageSize = options.pageSize ?? SYNC_SCAN_PAGE_SIZE;
  let enqueued = 0;
  let cursor: string | null = null;
  for (;;) {
    const page: SyncScanRow[] = await sql<SyncScanRow[]>`
      SELECT id, org_id AS "organizationId" FROM ${sql.unsafe(adapter.configTable)}
      WHERE status IN ('active', 'error')
        AND (${cursor}::text IS NULL OR id > ${cursor})
      ORDER BY id
      LIMIT ${pageSize}
    `;
    for (const row of page) {
      await addJobInTx(
        sql,
        adapter.configJobName,
        { organizationId: row.organizationId, configId: row.id },
        { singletonKey: `${adapter.singletonPrefix}${row.id}` },
      );
      enqueued += 1;
    }
    if (page.length < pageSize) break;
    const last: SyncScanRow | undefined = page.at(-1);
    if (last === undefined) break;
    cursor = last.id;
  }
  return enqueued;
}

interface SyncScanRow {
  id: string;
  organizationId: string;
}

/**
 * One per-config sync job: claim, reconcile, stamp the outcome. The claim is
 * kept fresh by a heartbeat for as long as the run is alive, so the stale
 * window below only ever re-admits a run whose worker actually died.
 */
export async function runSyncConfigJobWith(
  sql: Sql,
  adapter: SyncProviderAdapter,
  payload: { organizationId: string; configId: string },
  opts: {
    heartbeatMs?: number;
    /** The job's own signal: pg-boss aborts it at the queue's time limit, and
     * the run stops starting files. */
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  // Claim fence: a second job for the same config no-ops while a fresh run
  // is in flight; a stale 'running' stamp (crashed worker) is reclaimable.
  // The claim overwrites the previous run's outcome with the run marker, so
  // it hands that outcome back (the CTE reads the statement's snapshot):
  // the failure lane needs it to tell a repeat of the same failure from an
  // escalation — after the claim the row itself only ever says 'running'.
  const claimed = await sql<
    { id: string; previousSyncStatus: string | null }[]
  >`
    WITH previous AS (
      SELECT last_sync_status FROM ${sql.unsafe(adapter.configTable)}
      WHERE id = ${payload.configId} AND org_id = ${payload.organizationId}
    )
    UPDATE ${sql.unsafe(adapter.configTable)} SET
      last_sync_status = 'running', updated_at_ms = ${Date.now()}
    WHERE id = ${payload.configId} AND org_id = ${payload.organizationId}
      AND status IN ('active', 'error')
      AND (last_sync_status IS DISTINCT FROM 'running'
           OR updated_at_ms < ${Date.now() - SYNC_CLAIM_STALE_MS})
    RETURNING id,
      (SELECT last_sync_status FROM previous) AS "previousSyncStatus"
  `;
  const claim = claimed[0];
  if (claim === undefined) return;
  const previousSyncStatus = claim.previousSyncStatus ?? null;
  const config = await getSyncConfigRow(
    sql,
    adapter.configTable,
    payload.configId,
    configColumnsOf(adapter),
  );
  if (!config) return;

  // An archived project is read-only, and its sync waits with it: the run
  // contacts nobody and writes nothing, and a restored project is served by
  // the next scan with no one setting anything up again.
  if (
    typeof config.projectId === 'string' &&
    config.projectArchivedAt != null
  ) {
    await settlePausedRun(sql, adapter.configTable, config, previousSyncStatus);
    return;
  }

  // Heartbeat: the fence treats a 'running' stamp older than
  // SYNC_CLAIM_STALE_MS as a crashed worker. Nothing used to refresh the
  // stamp during a run, so a folder sync that merely took longer than that
  // (large folder, slow tenant) was re-claimed by the next cron tick and ran
  // twice concurrently — racing createDocument into duplicate documents.
  //
  // The same tick asks a project's sync again whether its member may still sync
  // into the project: a first fill can run for hours, and a seat, a role or a
  // team that goes meanwhile would otherwise be noticed only by the next run.
  // A "no" aborts the run's own guard, so the run begins no other file and ends
  // with the sentence that says why.
  const ownerGuard =
    typeof config.projectId === 'string' && adapter.ownerRefusal !== undefined
      ? new AbortController()
      : null;
  const heartbeat = setInterval(() => {
    renewSyncClaim(sql, adapter.configTable, payload).catch(
      (error: unknown) => {
        console.warn(
          `[${adapter.displayName} sync] claim heartbeat failed for config ${payload.configId}:`,
          error instanceof Error ? error.message : error,
        );
      },
    );
    if (ownerGuard !== null) {
      void stopIfOwnerRefused(sql, adapter, config, ownerGuard);
    }
  }, opts.heartbeatMs ?? SYNC_CLAIM_HEARTBEAT_MS);
  heartbeat.unref();
  const runSignal =
    ownerGuard === null
      ? opts.signal
      : opts.signal === undefined
        ? ownerGuard.signal
        : AbortSignal.any([opts.signal, ownerGuard.signal]);

  // An open failure episode ends only with a run that reaches the source
  // again — a re-import that reactivated the row kept it open on purpose.
  const recovering = config.errorSince !== null || config.status === 'error';
  try {
    const result = await syncOneConfigWith(
      sql,
      adapter,
      config,
      runSignal !== undefined ? { signal: runSignal } : {},
    );
    const contentChanged = result.created > 0 || result.deleted > 0;
    const stopped = result.stopped === true;
    // A run that left files out is still a run that worked: the sync stays on
    // and no episode opens, but a reader is told how many files and why. A run
    // that was told to stop is one too, and says only that it stopped: the
    // files it did not reach are not files it failed on.
    const lastSyncStatus = stopped
      ? SYNC_STOPPED_STATUS
      : result.errorsCount > 0
        ? partialSyncStatus(result.errorsCount)
        : 'success';
    if (stopped) {
      console.info(
        `[${adapter.displayName} sync] config ${config.id} stopped at its time limit or on a shutdown; the next run goes on with the rest`,
      );
    }
    if (result.sourceDeleted === true) {
      await updateSyncConfigStatusRow(sql, adapter.configTable, {
        configId: config.id,
        organizationId: config.organizationId,
        status: 'inactive',
        lastSyncAt: Date.now(),
        lastSyncStatus: 'source-deleted',
        errorMessage: null,
        errorSince: null,
        failureNotifiedAt: null,
      });
      if (recovering) await settleSyncRecovery(sql, ownerOf(config));
      // The mirrors and the decoration both went: refresh everything.
      await emitSyncRunHints(sql, {
        organizationId: config.organizationId,
        contentChanged: true,
        healthChanged: true,
      });
      return;
    }
    await updateSyncConfigStatusRow(sql, adapter.configTable, {
      configId: config.id,
      organizationId: config.organizationId,
      status: 'active',
      lastSyncAt: Date.now(),
      lastSyncStatus,
      // Which files and why are kept for a source whose listing says so (the
      // one that can hold a project's sync). A drive's row never held such
      // text: its names and the vendor's answers are not for everyone who
      // can open the folder.
      errorMessage:
        adapter.projectScoped === true && !stopped
          ? (result.failedFiles ?? null)
          : null,
      errorSince: null,
      failureNotifiedAt: null,
    });
    if (recovering) await settleSyncRecovery(sql, ownerOf(config));
    await emitSyncRunHints(sql, {
      organizationId: config.organizationId,
      contentChanged,
      // The Files tab of a project's sync says how many files the last run left
      // out, so a run that ends one, begins one or still has one moves what the
      // tab reads, though it filed and removed nothing. The one still having it
      // counts too: a tab that read the sync during the run read the run's
      // marker, which says nothing was left out. A drive's listings never say.
      healthChanged:
        recovering ||
        (adapter.projectScoped === true &&
          (filesFailedOf(lastSyncStatus) !== null ||
            filesFailedOf(previousSyncStatus) !== null)),
    });
  } catch (error) {
    const now = Date.now();
    const needsReauth = error instanceof SyncAuthError;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const decided = decideFailureNotification(
      {
        errorSince: config.errorSince,
        failureNotifiedAt: config.failureNotifiedAt,
        lastSyncStatus: previousSyncStatus,
      },
      { now, needsReauth },
    );
    // A notice nobody is given is not one told: an owner who can no longer
    // open the project hears nothing, and the episode stays untold, so the
    // first failed run after they may read again tells them, however old the
    // failure is by then.
    const decision =
      decided.notify && !(await ownerMayBeToldOf(sql, adapter, config))
        ? { ...decided, notify: false }
        : decided;
    await updateSyncConfigStatusRow(sql, adapter.configTable, {
      configId: config.id,
      organizationId: config.organizationId,
      status: 'error',
      lastSyncAt: now,
      lastSyncStatus: decision.lastSyncStatus,
      errorMessage,
      errorSince: decision.errorSince,
      ...(decision.notify ? { failureNotifiedAt: now } : {}),
    });
    if (decision.notify) {
      // The stamp above already records "told": a bell that fails to write
      // must not fail the run (pg-boss would re-run the sync) nor be retried
      // into a second row — it is logged and the badge still shows.
      try {
        await notifyOwnerOfSyncFailure(sql, {
          organizationId: config.organizationId,
          ownerUserId: config.userId,
          configId: config.id,
          provider: adapter.displayName,
          itemName: config.itemName,
          needsReauth,
          errorMessage,
          // A project's sync is the project: it has no row in the library to
          // open, and its Files tab is where it is marked as broken.
          hubFolderId:
            typeof config.projectId === 'string'
              ? null
              : await resolveSyncItemListingFolderId(sql, {
                  organizationId: config.organizationId,
                  itemPath: config.itemPath,
                  itemName: config.itemName,
                }),
          ...(typeof config.projectId === 'string'
            ? { projectId: config.projectId }
            : {}),
        });
      } catch (notifyError) {
        console.error(
          `[${adapter.displayName} sync] could not notify the owner of config ${config.id}:`,
          notifyError instanceof Error ? notifyError.message : notifyError,
        );
      }
    }
    // The badge flips on the first failure and again when the cause
    // escalates; a repeat of the same failure changes nothing on screen.
    await emitSyncRunHints(sql, {
      organizationId: config.organizationId,
      contentChanged: false,
      healthChanged:
        config.status !== 'error' ||
        previousSyncStatus !== decision.lastSyncStatus,
    });
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Ask again, in the middle of a run, whether the member a project's sync runs
 * under may still sync into the project, and tell the run to stop at the file
 * in hand when they may not: the guard aborts with the refusal, which the run
 * ends with. A question that cannot be answered leaves the run going and is
 * asked again at the next heartbeat.
 */
async function stopIfOwnerRefused(
  sql: Sql,
  adapter: SyncProviderAdapter,
  config: SyncConfigRow,
  guard: AbortController,
): Promise<void> {
  if (
    guard.signal.aborted ||
    adapter.ownerRefusal === undefined ||
    typeof config.projectId !== 'string'
  ) {
    return;
  }
  try {
    const refusal = await adapter.ownerRefusal(sql, {
      organizationId: config.organizationId,
      userId: config.userId,
      projectId: config.projectId,
    });
    if (refusal !== null && !guard.signal.aborted) {
      guard.abort(new SyncOwnerRefusedError(refusal));
    }
  } catch (error) {
    console.warn(
      `[${adapter.displayName} sync] could not ask again whether the member of config ${config.id} may still sync:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Whether a failed run may tell the config's owner ({@link ownerMayBeToldOfSync}).
 * A question that cannot be answered is a no: the run still stamps its failure,
 * stamps nobody as told, and the next failed run asks again.
 */
async function ownerMayBeToldOf(
  sql: Sql,
  adapter: SyncProviderAdapter,
  config: SyncConfigRow,
): Promise<boolean> {
  try {
    return await ownerMayBeToldOfSync(sql, {
      organizationId: config.organizationId,
      ownerUserId: config.userId,
      projectId: typeof config.projectId === 'string' ? config.projectId : null,
    });
  } catch (error) {
    console.error(
      `[${adapter.displayName} sync] could not ask whether the owner of config ${config.id} can be told:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

/** The recovery settle's recipient — the member whose grant runs the sync. */
function ownerOf(config: SyncConfigRow): {
  organizationId: string;
  ownerUserId: string;
  configId: string;
} {
  return {
    organizationId: config.organizationId,
    ownerUserId: config.userId,
    configId: config.id,
  };
}

// ---------------------------------------------------- the OneDrive binding

const ONEDRIVE_CONFIG_TABLE = 'app.onedrive_sync_configs';

export const ONEDRIVE_SYNC_ADAPTER: SyncProviderAdapter = {
  displayName: 'OneDrive',
  sourceProvider: 'onedrive',
  configTable: ONEDRIVE_CONFIG_TABLE,
  configJobName: 'onedrive.sync_config',
  singletonPrefix: 'onedrive-sync-',
  metadataItemIdKeys: ['oneDriveItemId', 'oneDriveId'],
  resolveToken: (sql, args) => resolveGraphTokenForUser(sql, args),
  listFolderContents: (args) => listFolderContents(args),
  getFileMetadata: (itemId, token, siteId, driveId) =>
    getFileMetadata(itemId, token, siteId, driveId),
  buildDownloadUrl: (args) =>
    args.siteId && args.driveId
      ? `https://graph.microsoft.com/v1.0/sites/${args.siteId}/drives/${args.driveId}/items/${args.itemId}/content`
      : `https://graph.microsoft.com/v1.0/me/drive/items/${args.itemId}/content`,
  runImport: (sql, args) =>
    importFiles(
      args,
      createSyncImportDeps(sql, ONEDRIVE_SYNC_ADAPTER, args.organizationId),
    ),
};

/** The pg dependency object for the OneDrive import route. */
export function createPgImportDeps(
  sql: Sql,
  organizationId: string,
): PgSyncImportDeps {
  return createSyncImportDeps(sql, ONEDRIVE_SYNC_ADAPTER, organizationId);
}

export async function cancelSyncConfig(
  db: Sql | TransactionSql,
  organizationId: string,
  configId: string,
): Promise<void> {
  await cancelSyncConfigRow(
    db,
    ONEDRIVE_CONFIG_TABLE,
    organizationId,
    configId,
  );
}

export async function runOneDriveSyncScan(sql: Sql): Promise<number> {
  return runSyncScanWith(sql, ONEDRIVE_SYNC_ADAPTER);
}

export async function runOneDriveSyncConfigJob(
  sql: Sql,
  payload: { organizationId: string; configId: string },
): Promise<void> {
  await runSyncConfigJobWith(sql, ONEDRIVE_SYNC_ADAPTER, payload);
}
