import { isBackendRefusal } from '@/app/lib/backend/adapters';
import type { WebdavImportAnswer } from '@/app/lib/backend/contract/webdav-source';

import {
  readCloudImportAnswer,
  type CloudImportInterruption,
  type CloudImportOutcome,
} from './cloud-import-outcome';

/**
 * The most items one WebDAV import takes: the door refuses a longer
 * selection (`selectionSchema` in `backend/domains/webdav_source/routes.ts`).
 * Ticking a folder counts one however much it holds, so a bigger pick is
 * answered by selecting the folders instead.
 */
export const WEBDAV_MAX_SELECTIONS = 100;

/** The most files a ONE-TIME import brings in (`ONE_TIME_IMPORT_MAX_FILES`
 * in the same door): more is answered `TOO_MANY_FILES` with the cap it names;
 * this is the number to word when an answer names none. */
export const WEBDAV_ONE_TIME_MAX_FILES = 500;

/**
 * What the server (or the saved connection) refused with, kept with the code
 * the screen words. `message` is the backend's English: for the log, never
 * for a toast or an alert.
 */
export class WebdavFailureError extends Error {
  override readonly name = 'WebdavFailureError';
  readonly code: string;
  readonly needsReauth: boolean;

  constructor(failure: { code: string; error: string; needsReauth?: boolean }) {
    super(failure.error);
    this.code = failure.code;
    this.needsReauth = failure.needsReauth === true;
  }
}

/**
 * Whether the answer means the connection has to be made again: the door
 * says so, there is no usable saved connection, or the server refused the
 * password. The dialog turns to its connect form instead of reporting it.
 */
export function needsReconnect(failure: {
  code: string;
  needsReauth?: boolean;
}): boolean {
  return (
    failure.needsReauth === true ||
    failure.code === 'NOT_CONNECTED' ||
    failure.code === 'UNAUTHORIZED'
  );
}

/**
 * Who the connection is, for "Connected as …": the label the door saved
 * (`user@host`), or the same read off the saved address and user name.
 */
export function webdavAccountLabel(connection: {
  accountLabel?: string;
  username?: string;
  baseUrl?: string;
}): string | undefined {
  if (connection.accountLabel !== undefined) return connection.accountLabel;
  if (connection.username === undefined || connection.baseUrl === undefined) {
    return undefined;
  }
  try {
    return `${connection.username}@${new URL(connection.baseUrl).host}`;
  } catch (error) {
    console.warn('The saved WebDAV address is not a URL:', error);
    return undefined;
  }
}

/** What a retry can change: a server that did not answer, or answered with a
 * fault. Every other code is the server's final word until something else
 * does — a retry would only ask again (and spend the rate limit). */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'UNREACHABLE',
  'SERVER_ERROR',
]);

/** react-query's retry rule for a folder listing. */
export function retryWebdavListing(
  failureCount: number,
  error: unknown,
): boolean {
  if (failureCount >= 2) return false;
  if (error instanceof WebdavFailureError) {
    return TRANSIENT_CODES.has(error.code);
  }
  // A refusal of the door (a 4xx) is deterministic; a fault may pass.
  return !isBackendRefusal(error);
}

/** The way a WebDAV import's answer reads for the person. */
export type WebdavImportOutcome =
  /** A sync import: registered, its first run queued — nothing read yet. */
  | { kind: 'syncQueued'; queued: number }
  /** A one-time import whose selection held no file at all. */
  | { kind: 'empty' }
  /** The connection has to be made again; `interruption` says how far a
   *  running import got when it ended (absent when it never started). */
  | { kind: 'reconnect'; interruption: CloudImportInterruption | undefined }
  /** The request was refused before any file was read, with its code (and
   *  the cap it names, for `TOO_MANY_FILES`). */
  | { kind: 'refused'; code: string; limit?: number }
  | Exclude<CloudImportOutcome, { kind: 'interrupted' }>;

/**
 * How a WebDAV import's answer reads. Everything that is not a plain result
 * carries a `code`: a request refused before a file was read, or a
 * connection that ended — before the import began, or part-way, when the
 * files before it stay and `successCount` / `skippedCount` count them. The
 * rest is the drive imports' answer, read as they read it.
 */
export function readWebdavImportAnswer(
  answer: WebdavImportAnswer,
): WebdavImportOutcome {
  if (answer.success && answer.queued !== undefined) {
    return { kind: 'syncQueued', queued: answer.queued };
  }
  if (!answer.success && answer.code !== undefined) {
    if (
      needsReconnect({ code: answer.code, needsReauth: answer.needsReauth })
    ) {
      const done = answer.successCount + answer.skippedCount;
      return {
        kind: 'reconnect',
        interruption:
          done > 0 ? { imported: done, total: answer.totalFiles } : undefined,
      };
    }
    return {
      kind: 'refused',
      code: answer.code,
      ...(answer.limit !== undefined ? { limit: answer.limit } : {}),
    };
  }
  if (answer.success && answer.totalFiles === 0) return { kind: 'empty' };
  // No lapsed-connection test: that case carries its code, handled above.
  const outcome = readCloudImportAnswer(answer, () => false);
  return outcome.kind === 'interrupted'
    ? { kind: 'reconnect', interruption: outcome.interruption }
    : outcome;
}
