/**
 * `webdav_source` — the wire contract for the Knowledge WebDAV file source
 * (`/api/app/webdav-source`, `backend/domains/webdav_source/routes.ts`): a
 * member's own WebDAV server — a Synology NAS, Nextcloud, any RFC 4918
 * server — connected with an address, a user name and a password, browsed,
 * and imported from once or kept in sync. One entry per function name,
 * carrying its argument and response shapes; the adapter rows in
 * `../documents.ts` are what actually serve them.
 *
 * A refusal from the SERVER (a wrong password, an address that is no WebDAV
 * server, a folder that is gone) is an answer, not a fault of the door: it
 * comes back as HTTP 200 `{ success: false, code, error }`, never as a
 * 401/403, which the app reads as "your session ended". `code` is what the
 * screen words; `error` is the backend's English, for the log.
 */

/** What a server refused with — the failing half of every answer below. */
export interface WebdavFailureAnswer {
  success: false;
  /** `INVALID_URL`, `HOST_REFUSED`, `UNAUTHORIZED`, `NOT_WEBDAV`,
   *  `UNREACHABLE`, `TLS_ERROR`, `FORBIDDEN`, `NOT_FOUND`,
   *  `LISTING_TOO_LARGE`, `TOO_MANY_FILES`, `SERVER_ERROR`, and on a listing
   *  or an import `NOT_CONNECTED` and `CONNECTION_MOVED`. A code this app does
   *  not know yet reads as a generic failure. */
  code: string;
  /** The backend's English — for the log, never shown. */
  error: string;
  /** The saved connection has to be made again. */
  needsReauth?: boolean;
  /** The cap a refusal names: the most files a one-time import takes
   *  (`TOO_MANY_FILES`). */
  limit?: number;
}

export interface WebdavConnectionView {
  connected: boolean;
  /** Absent when the member never connected or disconnected. */
  status?: 'active' | 'needs-reauth' | 'revoked';
  /** What the saved connection holds: the address and the user name, never
   *  the password. */
  baseUrl?: string;
  username?: string;
  accountLabel?: string;
  updatedAt?: number;
}

export interface WebdavListItem {
  /** Opaque: only a listing mints one, and the server reads it back. */
  id: string;
  name: string;
  size: number;
  isFolder: boolean;
  mimeType?: string;
  lastModified?: number;
  /** The stable id the server gave the item, as `<source>:<value>` (for
   *  example `oc-fileid:1234`), when it gave one. It survives a rename or a
   *  move on the server, which `id` (server and path) does not. Absent for a
   *  server that serves no ids, such as a Synology's WebDAV server. */
  remoteId?: string;
}

/** One picked row. The server expands a picked folder itself. */
export interface WebdavSelection {
  id: string;
  name: string;
  isFolder: boolean;
  size?: number;
}

export interface WebdavImportAnswer {
  success: boolean;
  results: Array<{
    fileId: string;
    fileName: string;
    status: 'success' | 'error' | 'skipped';
    documentId?: string;
    /** What failed, for the log. */
    error?: string;
    /** Why the file was refused, in words a person can read; only a refusal
     *  Tale wrote for people carries one. */
    reason?: { code: string; message: string };
  }>;
  totalFiles: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  /** The backend's English: a refused request's, or the connection's sentence
   *  when it ended part-way. For the log, never shown. */
  error?: string;
  /** Why the answer is not a plain result, in a code the screen words: a
   *  request refused before any file was read, or `NOT_CONNECTED` when the
   *  connection ended part-way through the import (the files before it stay,
   *  counted in `successCount`). */
  code?: string;
  needsReauth?: boolean;
  /** The cap a `TOO_MANY_FILES` refusal names. */
  limit?: number;
  /** A sync import answers only that the sync was registered: how many
   *  picked items now have their first run queued. */
  queued?: number;
}

export interface WebdavSourceContract {
  'webdav_source/queries:getConnection': {
    kind: 'query';
    args: { organizationId: string };
    returns: WebdavConnectionView;
  };
  'webdav_source/actions:saveConnection': {
    kind: 'action';
    args: {
      organizationId: string;
      baseUrl: string;
      username: string;
      password: string;
    };
    returns:
      | { success: true; accountLabel: string; baseUrl: string }
      | WebdavFailureAnswer;
  };
  'webdav_source/mutations:disconnect': {
    kind: 'mutation';
    args: { organizationId: string };
    returns: null;
  };
  'webdav_source/actions:listFiles': {
    kind: 'action';
    args: { organizationId: string; folderId?: string };
    returns:
      | {
          success: true;
          folder: { id: string; name: string; path: string };
          items: WebdavListItem[];
        }
      | WebdavFailureAnswer;
  };
  'webdav_source/actions:importFiles': {
    kind: 'action';
    args: {
      organizationId: string;
      selections: WebdavSelection[];
      importType: 'one-time' | 'sync';
      teamId?: string;
      destinationFolderId?: string;
    };
    returns: WebdavImportAnswer;
  };
  'webdav_source/mutations:cancelSyncConfig': {
    kind: 'mutation';
    args: { configId: string };
    returns: null;
  };
}
