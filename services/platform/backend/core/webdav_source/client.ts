/**
 * The client side of a remote WebDAV server — a Synology NAS, Nextcloud, any
 * RFC 4918 server: probe a connection, list a folder, read one entry's
 * properties, walk a tree, open a file.
 *
 * Every request goes through `lib/net/safe-fetch.ts`: the name is resolved
 * and checked before the dial and the checked address is the one dialled, a
 * redirect never leaves the host the connection names, and the credential is
 * dropped on any hop that does. The only way a request reaches a private
 * network is the operator naming the host (`checkWebdavSourceHost`), which
 * sets `operatorAllowed` on the session. Errors carry a code and a sentence
 * a person can act on; no message ever holds the credential.
 */

import { z } from 'zod/v4';

import {
  SafeFetchError,
  safeFetch,
  safeFetchStream,
  type SafeFetchOptions,
  type SafeFetchResponse,
  type SafeFetchStreamResponse,
} from '../../../lib/net/safe-fetch.ts';
import {
  WebdavSourceError,
  basePathOf,
  childPath,
  normalizeRemotePath,
  remoteUrl,
} from './connection.ts';
import {
  PROPFIND_BODY,
  PROPFIND_IDS_BODY,
  readMultistatus,
  type DavEntry,
  type MultistatusRead,
} from './propfind.ts';

/** Where the folder a project's sync mirrors is on the server right now.
 * A run finds it fresh every time and nothing stores it: the key names the
 * folder for good, the path only for as long as nobody renames it. */
export interface WebdavSessionRoot {
  /** The folder's key (`folderKey`), which every item id of the run is built
   * on. */
  key: string;
  /** The folder's path under the connection's base URL, in the server's
   * spelling, as of the start of the run. */
  path: string;
}

/** A member's connection as the lane uses it: where, and how to sign. */
export interface WebdavSession {
  /** The canonical base URL (`normalizeBaseUrl`). */
  baseUrl: string;
  /** The `Authorization` header value. */
  authorization: string;
  /** The operator named the host: it may sit on a private network. */
  operatorAllowed: boolean;
  /** One sync run's own mark: what the run's listing learned of each file is
   * kept under it (`domains/webdav_source/service.ts`), and no other run, nor
   * another member's, can read it. */
  runId?: string | undefined;
  /** The folder of a project's sync, found for this run: the item ids built
   * on its key are read from its path. Absent for every other sync, which
   * reads the path its item ids name. */
  root?: WebdavSessionRoot | undefined;
}

const sessionSchema = z.object({
  baseUrl: z.string().min(1),
  authorization: z.string().min(1),
  operatorAllowed: z.boolean(),
  runId: z.string().min(1).optional(),
  root: z
    .object({ key: z.string().min(1), path: z.string().min(1) })
    .optional(),
});

/** The opaque credential the sync engine carries between calls (its
 * "token"): the session, serialized. Never logged, never stored. */
export function encodeSession(session: WebdavSession): string {
  return JSON.stringify(session);
}

export function decodeSession(token: string): WebdavSession {
  let raw: unknown;
  try {
    raw = JSON.parse(token);
  } catch {
    throw new Error('The WebDAV session is not readable');
  }
  const parsed = sessionSchema.safeParse(raw);
  if (!parsed.success) throw new Error('The WebDAV session is not readable');
  return parsed.data;
}

/** One listing request: a big folder on a NAS spinning its disks up is slow. */
const PROPFIND_TIMEOUT_MS = 60_000;
/**
 * The answer of one listing, bytes: 10,000 entries are about 5 MiB, and a
 * listing is read into objects many times its length, in the process every
 * member's requests share. A server that answers more is a folder to select
 * a part of, or a server that means harm.
 */
const PROPFIND_MAX_BYTES = 8 * 1024 * 1024;
/** The most entries one folder's listing may hold (the Drive picker's bound). */
const WEBDAV_LIST_MAX_ITEMS = 10_000;
/** How deep a sync walks: the folder tree's own cap. */
const WEBDAV_MAX_DEPTH = 20;
/** The most files one synced folder may hold. */
const WEBDAV_MAX_FILES = 20_000;
/** The most folders one walk lists, a bound on the requests it makes. */
const WEBDAV_MAX_FOLDERS = 5_000;
/** How long one walk may take, whatever the server's pace: 5,000 listings at
 * the timeout of one each would be days. A sync's walk may use a run's time. */
const WEBDAV_WALK_MAX_MS = 10 * 60 * 1_000;

function transport(session: WebdavSession): SafeFetchOptions {
  if (!session.operatorAllowed) return {};
  const host = new URL(session.baseUrl).hostname.toLowerCase();
  // Exactly the host the operator named: `nas.lan` does not admit
  // `admin.nas.lan`, not even as the target of a redirect.
  return {
    allowPrivateAddresses: true,
    allowedHosts: [host],
    exactHosts: true,
  };
}

/** The cause code a refused certificate's text ends with, in parentheses, or
 * nothing. The text before it is Node's own, and names the host that was asked
 * for and every name the certificate holds: a sentence that is kept with a sync
 * and read by everyone who can open its project must carry none of them. */
function tlsCauseOf(message: string): string {
  const code = /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(message)?.[1];
  return code === undefined ? '' : ` (${code})`;
}

/** What a failed exchange means for a person, in a code and a sentence. */
function refusalOf(error: SafeFetchError): WebdavSourceError {
  switch (error.kind) {
    case 'invalid_url':
    case 'unsupported_protocol':
    case 'insecure_public_http':
    case 'private_ip':
    case 'host_not_allowed':
      return new WebdavSourceError(
        'HOST_REFUSED',
        'This deployment does not allow connecting to that address.',
      );
    case 'tls_error':
      return new WebdavSourceError(
        'TLS_ERROR',
        `The server's certificate is not trusted${tlsCauseOf(error.message)}. Use a certificate from a public authority, or ask an administrator to trust your certificate authority.`,
      );
    case 'dns_failed':
      return new WebdavSourceError(
        'UNREACHABLE',
        'The server name could not be found. Check the address.',
      );
    case 'response_too_large':
      return new WebdavSourceError(
        'LISTING_TOO_LARGE',
        'The server answered with more than a listing can hold. Select a subfolder instead.',
      );
    case 'timeout':
    case 'aborted':
      return new WebdavSourceError(
        'UNREACHABLE',
        'The server did not answer in time.',
      );
    default:
      return new WebdavSourceError(
        'UNREACHABLE',
        'The server could not be reached. Check the address, the port and that the WebDAV service is running.',
      );
  }
}

/** The failure a non-success status stands for. */
function statusFailure(status: number, what: string): WebdavSourceError {
  if (status === 401) {
    return new WebdavSourceError(
      'UNAUTHORIZED',
      'The server refused the user name or password.',
    );
  }
  if (status === 403) {
    return new WebdavSourceError(
      'FORBIDDEN',
      `The server refused access to ${what}. The account may lack permission for it.`,
    );
  }
  if (status === 404 || status === 410) {
    return new WebdavSourceError('NOT_FOUND', `${what} was not found.`);
  }
  if (status === 405 || status === 501) {
    return new WebdavSourceError(
      'NOT_WEBDAV',
      'The server does not offer WebDAV at this address. On a Synology NAS, install and enable the WebDAV Server package and use its port.',
    );
  }
  if (status === 429) {
    return new WebdavSourceError(
      'SERVER_ERROR',
      'The server is limiting the requests. Try again in a moment.',
    );
  }
  return new WebdavSourceError(
    'SERVER_ERROR',
    `The server answered ${status} for ${what}.`,
  );
}

/** The answers to the id request that the plain request would meet as well,
 * because they are about who asks (401), where (404, 410), which method (405),
 * how often (429) or what the address is (200, a web page): each is the failure
 * itself, and asking again would only double a failed login or a request over a
 * limit. Any other answer but a listing says the server refused, or failed on,
 * THAT request (a property or a namespace it does not know, a body it does not
 * parse, a firewall in front of it), and the same listing is asked for once
 * more without the ids. */
const SAME_FOR_ANY_BODY_STATUSES: ReadonlySet<number> = new Set([
  200, 401, 404, 405, 410, 429,
]);

/** The header Tale's own WebDAV door sets on a listing it cut at its cap of
 * 1,000 entries: the body is whole XML, and nothing in it says a folder is
 * missing from it. */
const SERVER_CUT_HEADER = 'Tale-Truncated';

/** Whether the server says the listing it answered is a cut of the folder.
 * Any value but `0` says so, because a cut listing taken for the whole is a
 * sync that removes what the cut left out. */
function cutByServer(response: SafeFetchResponse): boolean {
  const value = response.headers.get(SERVER_CUT_HEADER);
  return value !== null && value.trim() !== '0';
}

async function exchange(
  session: WebdavSession,
  url: string,
  depth: 0 | 1,
  body: string,
): Promise<SafeFetchResponse> {
  try {
    return await safeFetch(url, {
      method: 'PROPFIND',
      headers: {
        Authorization: session.authorization,
        Depth: String(depth),
        'Content-Type': 'application/xml; charset=utf-8',
        Accept: 'application/xml, text/xml',
      },
      body,
      timeoutMs: PROPFIND_TIMEOUT_MS,
      maxResponseBytes: PROPFIND_MAX_BYTES,
      ...transport(session),
    });
  } catch (error) {
    if (error instanceof SafeFetchError) throw refusalOf(error);
    throw error;
  }
}

/**
 * One PROPFIND, read whole. With `ids` the request also names the properties a
 * server may serve a stable id under, and a server that refuses that request
 * is asked once more with the plain one (`idsRefused` says it happened). A
 * request without `ids` is the plain one, exactly as the sync always sent it.
 * `truncate` lets a read-only caller take a folder past the listing bound, or
 * one the server itself says it cut, as a cut list instead of a failure.
 */
async function propfind(
  session: WebdavSession,
  path: string,
  depth: 0 | 1,
  options: { collection: boolean; ids?: boolean; truncate?: boolean },
): Promise<MultistatusRead & { idsRefused: boolean }> {
  const requestPath = normalizeRemotePath(path);
  const url = remoteUrl(session.baseUrl, requestPath, {
    collection: options.collection,
  });
  let response = await exchange(
    session,
    url,
    depth,
    options.ids === true ? PROPFIND_IDS_BODY : PROPFIND_BODY,
  );
  const idsRefused =
    options.ids === true &&
    response.status !== 207 &&
    !SAME_FOR_ANY_BODY_STATUSES.has(response.status);
  if (idsRefused) response = await exchange(session, url, depth, PROPFIND_BODY);
  if (response.status !== 207) {
    // A 200 is a web page where a WebDAV server should be.
    if (response.status === 200) {
      throw new WebdavSourceError(
        'NOT_WEBDAV',
        'The address answers with a web page, not a WebDAV listing. On a Synology NAS, use the WebDAV Server port (5006 for https, 5005 for http), not the DSM address.',
      );
    }
    throw statusFailure(
      response.status,
      requestPath === '/' ? 'the server' : `"${requestPath}"`,
    );
  }
  const cutHere = cutByServer(response);
  if (cutHere && options.truncate !== true) {
    // Whole as far as its XML goes, and a sync reads what a listing does not
    // name as deleted.
    throw new WebdavSourceError(
      'LISTING_TOO_LARGE',
      `The server cut its listing of "${requestPath}": the folder holds more items than one listing carries. Select a subfolder instead.`,
    );
  }
  const read = readMultistatus(response.body, {
    basePath: basePathOf(session.baseUrl),
    requestPath,
    maxChildren: WEBDAV_LIST_MAX_ITEMS,
    ...(options.truncate === true ? { truncate: true } : {}),
  });
  return {
    ...read,
    ...(cutHere ? { truncated: true } : {}),
    idsRefused,
  };
}

/** Whether the credentials and address reach a WebDAV server: a listing of
 * its root. Throws what is wrong, in a code. */
export async function probeConnection(session: WebdavSession): Promise<void> {
  await propfind(session, '/', 0, { collection: true });
}

/** A folder read whole: itself and its direct children, litter left out. */
export interface FolderRead {
  self: DavEntry;
  children: DavEntry[];
  /** The server would not take the request that names the id properties, so
   * no entry carries an id (`ids` reads only). */
  idsRefused: boolean;
  /** The folder holds more than a listing carries and `children` is a cut of
   * it, by this client's bound or by the server's own (`truncate` reads
   * only). */
  truncated: boolean;
}

/**
 * A folder and its direct children, with each entry's stable id when asked
 * for (`ids`: see {@link propfind}) and, for a read that removes nothing, the
 * children cut at the listing bound instead of refused (`truncate`).
 * `NOT_FOUND` when the path is gone or is no folder.
 */
export async function readFolder(
  session: WebdavSession,
  path: string,
  options: { ids?: boolean; truncate?: boolean } = {},
): Promise<FolderRead> {
  const read = await propfind(session, path, 1, {
    collection: true,
    ...options,
  });
  if (!read.self.isCollection) {
    throw new WebdavSourceError('NOT_FOUND', `"${path}" is not a folder.`);
  }
  return {
    self: read.self,
    children: read.children,
    idsRefused: read.idsRefused,
    truncated: read.truncated === true,
  };
}

/** The direct children of a folder — folders and files, litter left out. With
 * `ids`, each entry carries the stable id its server gave it, when it gave one. */
export async function listFolder(
  session: WebdavSession,
  path: string,
  options: { ids?: boolean } = {},
): Promise<DavEntry[]> {
  return (await readFolder(session, path, options)).children;
}

/** One file or folder's properties; `NOT_FOUND` when it is gone. With `ids`,
 * the entry carries the stable id its server gave it, when it gave one. */
export async function statEntry(
  session: WebdavSession,
  path: string,
  options: { ids?: boolean } = {},
): Promise<DavEntry> {
  const read = await propfind(session, path, 0, {
    collection: false,
    ...options,
  });
  return read.self;
}

export interface DavFile {
  entry: DavEntry;
  /** Path below the walked root, with the file name (`2026/Q1/plan.pdf`). */
  relativePath: string;
}

/**
 * Every file below `rootPath`, breadth first. A walk whose count or size
 * bound cuts it is an error and never a short list: the sync reads what a
 * listing lacks as deleted, so a partial one would remove mirrors that are
 * still there.
 *
 * Folders nested deeper than `maxDepth` are the one thing left out without an
 * error. That bound is the hub's own folder-depth cap: Tale cannot file a
 * document that deep, so such a tree is outside what a sync mirrors — as with
 * the drives — rather than part of a listing that came back short. (A folder
 * moved on the server from within the cap to below it leaves the listing, and
 * its mirrors go with it.) A walk that runs past `maxMs` is an error too: the
 * server is too slow for the tree asked of it.
 */
export async function walkTree(
  session: WebdavSession,
  rootPath: string,
  options: {
    maxDepth?: number;
    maxFiles?: number;
    maxFolders?: number;
    maxMs?: number;
  } = {},
): Promise<DavFile[]> {
  const maxDepth = options.maxDepth ?? WEBDAV_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? WEBDAV_MAX_FILES;
  const maxFolders = options.maxFolders ?? WEBDAV_MAX_FOLDERS;
  const deadline = Date.now() + (options.maxMs ?? WEBDAV_WALK_MAX_MS);
  const root = normalizeRemotePath(rootPath);
  const files: DavFile[] = [];
  const queue: { path: string; prefix: string; depth: number }[] = [
    { path: root, prefix: '', depth: 0 },
  ];
  let listed = 0;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    listed += 1;
    if (Date.now() >= deadline) {
      throw new WebdavSourceError(
        'TOO_MANY_FILES',
        'Reading the folders took too long. Select smaller folders instead.',
      );
    }
    if (listed > maxFolders) {
      throw new WebdavSourceError(
        'TOO_MANY_FILES',
        `The folder holds more than ${maxFolders} subfolders. Select smaller folders instead.`,
      );
    }
    for (const entry of await listFolder(session, next.path)) {
      const relativePath =
        next.prefix === '' ? entry.name : `${next.prefix}/${entry.name}`;
      if (entry.isCollection) {
        if (next.depth < maxDepth) {
          queue.push({
            path: childPath(next.path, entry.name),
            prefix: relativePath,
            depth: next.depth + 1,
          });
        }
        continue;
      }
      files.push({ entry, relativePath });
      if (files.length > maxFiles) {
        throw new WebdavSourceError(
          'TOO_MANY_FILES',
          `The folder holds more than ${maxFiles} files. Select smaller folders instead.`,
        );
      }
    }
  }
  return files;
}

/** Open a file for reading. The caller streams the body and then closes the
 * exchange; a refusal throws. */
export async function openFile(
  session: WebdavSession,
  path: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<SafeFetchStreamResponse> {
  const url = remoteUrl(session.baseUrl, path);
  try {
    return await safeFetchStream(url, {
      method: 'GET',
      headers: { Authorization: session.authorization, Accept: '*/*' },
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...transport(session),
    });
  } catch (error) {
    if (error instanceof SafeFetchError) throw refusalOf(error);
    throw error;
  }
}
