import type { Sql, TransactionSql } from 'postgres';

import { sanitizeUntrustedField } from '../../../lib/shared/sanitize-untrusted-field.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import {
  dismissCloudSyncFailureNotifications,
  notifyUser,
  projectReadersAmong,
} from '../collab/service.ts';
import { findHubFolderByPath } from '../folders/paths.ts';

/**
 * Cloud-sync HEALTH — what a synced folder's owner and readers learn when a
 * sync stops working, and how the page learns that a run changed anything.
 *
 * The engine (`runSyncConfigJobWith`) stamps every run's outcome on the
 * config row; this module owns the three things that used to be missing
 * around that stamp (2026-09-15):
 *
 *  - the FAILURE EPISODE (`error_since_ms`, `failure_notified_at_ms`): a
 *    config that fails is told about ONCE per episode — at once when the
 *    owner's grant is dead (only a new consent fixes it), after the episode
 *    is an hour old for anything else (a vendor blip self-heals on the next
 *    tick, an OAuth-app misconfiguration does not) — and the bell row is
 *    marked read by the run that recovers;
 *  - the LISTING decoration: every hub folder and every directly-picked
 *    synced file carries its config's health, so a broken sync shows as
 *    broken instead of quietly dropping its "(synced)" label (the folder
 *    listing used to decorate `active` configs only);
 *  - the realtime hints: a run that created, refreshed or pruned mirrors
 *    tells the open Documents page, which otherwise sat on its five-minute
 *    cache until a reload.
 */

/** A failure this old with nobody told is worth the owner's attention. */
export const SYNC_FAILURE_NOTIFY_GRACE_MS = 60 * 60 * 1000;

/** The personal-notification type — one row per config per episode. */
const CLOUD_SYNC_FAILED_NOTIFICATION_TYPE = 'cloud_sync_failed';

/** `last_sync_status` values a failed run stamps. */
export type SyncFailureKind = 'error' | 'needs-reauth';

/**
 * The `last_sync_status` of a run that reached its source and brought in what
 * it could, but left some files out: not a failed run (the sync stays on, no
 * failure episode opens and nobody is notified), and no longer a healthy one
 * to a reader, who is told how many files were left out.
 */
export function partialSyncStatus(filesFailed: number): string {
  return `partial: ${filesFailed} file(s) failed`;
}

const PARTIAL_STATUS = /^partial: (\d+) file\(s\) failed$/;

/** How many files a stamp says were left out; null for any other stamp, and
 * for a count of none. */
export function filesFailedOf(lastSyncStatus: string | null): number | null {
  const match = PARTIAL_STATUS.exec(lastSyncStatus ?? '');
  const count = match === null ? 0 : Number(match[1]);
  return count > 0 ? count : null;
}

/** How many files a summary names before it counts the rest. */
const FAILED_FILES_NAMED = 3;
/** The longest a file's name, and its reason, may run in a summary. */
const FAILED_FILE_NAME_CHARS = 120;
const FAILED_FILE_REASON_CHARS = 300;

/** What one file of an import said of itself, as far as a summary reads it. */
interface ImportedFile {
  fileId?: string;
  fileName: string;
  status: 'success' | 'skipped' | 'error';
  error?: string;
  /** A refusal Tale wrote for people, which a provider's answer is not. */
  reason?: { message: string };
}

/**
 * What a reader of a sync that left files out is told of them: the first few
 * by name, each with its reason — the words Tale wrote for people when it
 * wrote any, else what failed — and how many more there are. Names and
 * reasons come from the server, so they are cut to a line and stripped of the
 * marks that redraw the text beside them. Null when no file failed.
 */
export function summarizeFailedFiles(
  results: readonly ImportedFile[],
): string | null {
  const failed = results.filter((file) => file.status === 'error');
  if (failed.length === 0) return null;
  const lines = failed.slice(0, FAILED_FILES_NAMED).map((file) => {
    const name = sanitizeUntrustedField(file.fileName, FAILED_FILE_NAME_CHARS);
    const why = sanitizeUntrustedField(
      file.reason?.message ?? file.error ?? 'Unknown error',
      FAILED_FILE_REASON_CHARS,
    );
    return `${name}: ${why}`;
  });
  const more = failed.length - lines.length;
  if (more > 0) lines.push(`and ${more} more ${more === 1 ? 'file' : 'files'}`);
  return lines.join('\n');
}

export interface FailureEpisodeBefore {
  /** First failed run of the open episode, or null when healthy. */
  errorSince: number | null;
  /** When the owner was told about this episode, or null. */
  failureNotifiedAt: number | null;
  /** The previous run's stamp (`success`, `error`, `needs-reauth`, …). */
  lastSyncStatus: string | null;
}

export interface FailureDecision {
  /** The episode's first failure — kept across runs, opened by this one. */
  errorSince: number;
  lastSyncStatus: SyncFailureKind;
  /** Tell the owner now (a first notice, or an escalation to a dead grant). */
  notify: boolean;
}

/**
 * Pure: what a failed run stamps and whether it notifies. The episode opens
 * on the first failure and only a successful run closes it (a re-import
 * reactivating the row keeps it open — the sync is still not working).
 * Once told, the owner hears again only when the cause escalates from a
 * retryable error to a dead grant: that is news (the fix changed), and the
 * unread row is rewritten in place rather than stacked.
 */
export function decideFailureNotification(
  before: FailureEpisodeBefore,
  args: { now: number; needsReauth: boolean },
): FailureDecision {
  const errorSince = before.errorSince ?? args.now;
  const lastSyncStatus: SyncFailureKind = args.needsReauth
    ? 'needs-reauth'
    : 'error';
  const notify =
    before.failureNotifiedAt === null
      ? args.needsReauth ||
        args.now - errorSince >= SYNC_FAILURE_NOTIFY_GRACE_MS
      : args.needsReauth && before.lastSyncStatus !== 'needs-reauth';
  return { errorSince, lastSyncStatus, notify };
}

/** The bell/email body quotes the run's error; keep it a sentence, not a
 * stack. */
const REASON_MAX_CHARS = 200;

/**
 * The run's error as the notice quotes it: one line, at most
 * {@link REASON_MAX_CHARS} long, without the marks that redraw the text beside
 * it. A sentence of Tale's own can carry a name the server chose (the folder it
 * could not find), so the reason is cleaned like any text from the server.
 */
export function failureReason(errorMessage: string | null): string {
  const reason = sanitizeUntrustedField(errorMessage ?? '', REASON_MAX_CHARS);
  return reason === '' ? 'unknown error' : reason;
}

/** The longest a server folder's name runs in a notice: the project made from
 * the folder is cut to the same. */
const NOTICE_NAME_CHARS = 80;

/** The double quotes a notice may wrap a name in: the English and German texts
 * use straight ones, the French « ». */
const DOUBLE_QUOTES = /["“”„‟«»]/g;

/**
 * A server folder's name as a notice quotes it. The name is the server's, so
 * whoever can write in the base folder chose it: it is cut to a short line,
 * stripped of the marks that redraw the text beside it, and its double quotes
 * become single, as the quotes of a quotation inside a quotation do, so that
 * it cannot end the quotation early and go on in Tale's voice.
 */
export function quotedNameOf(name: string): string {
  return sanitizeUntrustedField(
    name.replace(DOUBLE_QUOTES, "'"),
    NOTICE_NAME_CHARS,
  );
}

/**
 * The hub folder whose listing shows the synced item's row — the parent of
 * the sync root (a folder config) or of the mirror (a file config). The
 * root listing (no folder) answers null.
 */
export async function resolveSyncItemListingFolderId(
  sql: Sql,
  args: { organizationId: string; itemPath: string | null; itemName: string },
): Promise<string | null> {
  const segments = (args.itemPath || args.itemName)
    .split('/')
    .filter((segment) => segment.trim().length > 0);
  const parentSegments = segments.slice(0, -1);
  if (parentSegments.length === 0) return null;
  return findHubFolderByPath(sql, args.organizationId, parentSegments);
}

/**
 * Whether the failure of a sync may be told to its owner at all. A library
 * sync's owner always may. A project's sync outlives its member's seat, and the
 * notice names the project and the sync's folder, so it goes only to a member
 * who can still open the project. The run asks before it stamps the owner as
 * told: a notice nobody was given is not one told, and the first failed run
 * after the member may read the project again is the one that tells them.
 */
export async function ownerMayBeToldOfSync(
  sql: Sql,
  args: {
    organizationId: string;
    ownerUserId: string;
    /** The project a project's sync files into; null for a library sync. */
    projectId?: string | null;
  },
): Promise<boolean> {
  if (args.projectId == null) return true;
  const readers = await projectReadersAmong(sql, {
    organizationId: args.organizationId,
    projectId: args.projectId,
    userIds: [args.ownerUserId],
  });
  return readers.length > 0;
}

/**
 * Tell the config OWNER — the member whose grant the sync runs under, the
 * only person who can reconnect it — that the sync stopped working. The row
 * carries where the broken sync is marked so both the bell and the email open
 * the page with it in view: the library listing folder that holds the synced
 * item, or the project whose Files tab marks a project's sync. The folder's
 * name and the reason come from the server, so the notice quotes them cleaned
 * ({@link quotedNameOf}, {@link failureReason}). The caller has asked
 * {@link ownerMayBeToldOfSync}.
 */
export async function notifyOwnerOfSyncFailure(
  sql: Sql,
  args: {
    organizationId: string;
    ownerUserId: string;
    configId: string;
    /** Display name of the vendor ('OneDrive' / 'Google Drive'). */
    provider: string;
    itemName: string;
    needsReauth: boolean;
    errorMessage: string | null;
    hubFolderId: string | null;
    /** The project a project's sync files into; null for a library sync. */
    projectId?: string | null;
  },
): Promise<void> {
  await notifyUser(sql, {
    userId: args.ownerUserId,
    organizationId: args.organizationId,
    type: CLOUD_SYNC_FAILED_NOTIFICATION_TYPE,
    titleKey: args.needsReauth ? 'cloudSyncNeedsReauth' : 'cloudSyncFailed',
    bodyKey: args.needsReauth
      ? 'cloudSyncNeedsReauthBody'
      : 'cloudSyncFailedBody',
    params: {
      provider: args.provider,
      itemName: quotedNameOf(args.itemName),
      reason: failureReason(args.errorMessage),
      syncConfigId: args.configId,
      ...(args.hubFolderId !== null ? { hubFolderId: args.hubFolderId } : {}),
      ...(args.projectId != null ? { projectId: args.projectId } : {}),
    },
    resourceType: 'sync_config',
    resourceId: args.configId,
    actorType: 'system',
  });
}

/** The run that closes an episode stops the owner's bell ringing. */
export async function settleSyncRecovery(
  sql: Sql,
  args: { organizationId: string; ownerUserId: string; configId: string },
): Promise<void> {
  await dismissCloudSyncFailureNotifications(sql, {
    organizationId: args.organizationId,
    userId: args.ownerUserId,
    configId: args.configId,
  });
}

/**
 * Hints for the open Documents page: `document` when mirrors were created,
 * refreshed or pruned (the hub list refetches), `folder` when the folder
 * rows' decoration moved too — created/reaped sync folders, or a health
 * flip the badge must show. Org-wide, like every listing hint.
 */
export async function emitSyncRunHints(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    contentChanged: boolean;
    healthChanged: boolean;
  },
): Promise<void> {
  if (args.contentChanged) {
    await emitHintInTx(db, {
      orgId: args.organizationId,
      entity: 'document',
      entityId: null,
    });
  }
  if (args.contentChanged || args.healthChanged) {
    await emitHintInTx(db, {
      orgId: args.organizationId,
      entity: 'folder',
      entityId: null,
    });
  }
}

// ------------------------------------------------------------ the listing

/** One synced item's health as the listings ship it (both providers). */
export interface SyncHealthView {
  configId: string;
  /** `app.documents.source_provider` value of the engine — what the Source
   * column labels the row with. */
  provider: 'onedrive' | 'google_drive' | 'webdav_remote';
  /** `failed`: the last run did not reach the source. `partial`: it did, and
   * left some files out ({@link partialSyncStatus}); `errorMessage` says
   * which and why. `healthy`: it brought in everything, or was told to stop
   * before it had read every file (its time limit, a restart) and goes on at
   * the next scan: a first fill of a big share takes several runs. */
  status: 'healthy' | 'partial' | 'failed';
  /** The owner's grant is dead: only reconnecting (or a re-import under
   * another account) resumes the sync. */
  needsReauth: boolean;
  /** How many files the last run left out; present when `status` is
   * `partial`. */
  filesFailed?: number;
  /** Last run, successful or not. */
  lastSyncAt?: number;
  /** First failed run of the open episode. */
  errorSince?: number;
  errorMessage?: string;
  ownerUserId: string;
  ownerName?: string;
}

export interface SyncHealthIndex {
  /** Folder configs by their hub item path — the folder rows' decoration. */
  byPath: Map<string, SyncHealthView>;
  /** Every syncable config by id — the directly-picked file rows'. */
  byConfigId: Map<string, SyncHealthView>;
}

/** What a listing reads of a config: its health and who owns it. */
const SYNC_HEALTH_COLUMNS = `
  cfg.id, cfg.item_path AS "itemPath", cfg.status,
  cfg.last_sync_status AS "lastSyncStatus",
  cfg.last_sync_at_ms::float8 AS "lastSyncAt",
  cfg.error_since_ms::float8 AS "errorSince",
  cfg.error_message AS "errorMessage",
  cfg.user_id AS "ownerUserId",
  u."name" AS "ownerName", u."email" AS "ownerEmail"
`;

interface SyncHealthRow {
  id: string;
  itemPath: string | null;
  status: 'active' | 'error';
  lastSyncStatus: string | null;
  lastSyncAt: number | null;
  errorSince: number | null;
  errorMessage: string | null;
  ownerUserId: string;
  ownerName: string | null;
  ownerEmail: string | null;
}

const SYNC_HEALTH_TABLES: readonly {
  table: string;
  provider: SyncHealthView['provider'];
}[] = [
  { table: 'app.onedrive_sync_configs', provider: 'onedrive' },
  { table: 'app.google_drive_sync_configs', provider: 'google_drive' },
  { table: 'app.webdav_sync_configs', provider: 'webdav_remote' },
];

/** The config tables that can also hold a PROJECT's sync, which has no
 * library path (its `item_path` is empty: it files at the project's root) and
 * is the project's to report, never the library's: the hub-path lookups
 * (`deactivateSyncConfigsForPath`, the index below) leave it out, and
 * {@link loadProjectSyncHealth} reads it. Held to the adapters' own
 * `projectScoped` flag by `sync-health.tables.test.ts`. */
export const PROJECT_SCOPED_CONFIG_TABLES: readonly string[] = [
  'app.webdav_sync_configs',
];

function toSyncHealthView(
  row: SyncHealthRow,
  provider: SyncHealthView['provider'],
  table: string,
): SyncHealthView {
  const ownerName = row.ownerName ?? row.ownerEmail ?? undefined;
  // A sync that stopped working is failed, whatever it stamped before: the
  // files it left out are the lesser news. Only a source that can hold a
  // project's sync tells them; a drive's listing reads as it always did.
  const filesFailed =
    row.status === 'error' || !PROJECT_SCOPED_CONFIG_TABLES.includes(table)
      ? null
      : filesFailedOf(row.lastSyncStatus);
  return {
    configId: row.id,
    provider,
    status:
      row.status === 'error'
        ? 'failed'
        : filesFailed === null
          ? 'healthy'
          : 'partial',
    needsReauth: row.lastSyncStatus === 'needs-reauth',
    ...(filesFailed !== null ? { filesFailed } : {}),
    ...(row.lastSyncAt !== null ? { lastSyncAt: row.lastSyncAt } : {}),
    ...(row.errorSince !== null ? { errorSince: row.errorSince } : {}),
    ...(row.errorMessage !== null ? { errorMessage: row.errorMessage } : {}),
    ownerUserId: row.ownerUserId,
    ...(ownerName !== undefined ? { ownerName } : {}),
  };
}

/**
 * Every syncable config of the org's LIBRARY (`active` OR `error` — an
 * errored sync is still a sync, and the one the listing must flag), keyed for
 * both row kinds. `inactive` (stopped, cancelled, source deleted) is not
 * synced and decorates nothing, as before. A project's sync is not in it: it
 * has no library path and is the project's to report, and counting it among
 * the library's syncs would decorate and lock library rows with a sync that
 * files nowhere in the library ({@link loadProjectSyncHealth} reads a
 * project's own).
 */
export async function loadSyncHealthIndex(
  sql: Sql,
  organizationId: string,
): Promise<SyncHealthIndex> {
  const byPath = new Map<string, SyncHealthView>();
  const byConfigId = new Map<string, SyncHealthView>();
  for (const { table, provider } of SYNC_HEALTH_TABLES) {
    const rows = await sql<SyncHealthRow[]>`
      SELECT ${sql.unsafe(SYNC_HEALTH_COLUMNS)}
      FROM ${sql.unsafe(table)} cfg
      LEFT JOIN "user" u ON u."id" = cfg.user_id
      WHERE cfg.org_id = ${organizationId}
        AND cfg.status IN ('active', 'error')
        ${sql.unsafe(PROJECT_SCOPED_CONFIG_TABLES.includes(table) ? 'AND cfg.project_id IS NULL' : '')}
    `;
    for (const row of rows) {
      const view = toSyncHealthView(row, provider, table);
      byConfigId.set(row.id, view);
      if (row.itemPath !== null && row.itemPath !== '') {
        byPath.set(row.itemPath, view);
      }
    }
  }
  return { byPath, byConfigId };
}

/**
 * The health of ONE PROJECT's sync, keyed by the project — a project's sync
 * has no library path to be found by, because its files are the project's root:
 * what the project's files tab flags when a sync stopped working, the way the
 * library's folders do. A project has at most one sync (0242); null when it
 * has none that is syncing (`active` or `error`).
 */
export async function loadProjectSyncHealth(
  sql: Sql,
  organizationId: string,
  projectId: string,
): Promise<SyncHealthView | null> {
  for (const { table, provider } of SYNC_HEALTH_TABLES) {
    if (!PROJECT_SCOPED_CONFIG_TABLES.includes(table)) continue;
    const rows = await sql<SyncHealthRow[]>`
      SELECT ${sql.unsafe(SYNC_HEALTH_COLUMNS)}
      FROM ${sql.unsafe(table)} cfg
      LEFT JOIN "user" u ON u."id" = cfg.user_id
      WHERE cfg.org_id = ${organizationId}
        AND cfg.project_id = ${projectId}
        AND cfg.status IN ('active', 'error')
      LIMIT 1
    `;
    const row = rows[0];
    if (row !== undefined) return toSyncHealthView(row, provider, table);
  }
  return null;
}
