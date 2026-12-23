/**
 * What a member's WebDAV connection is made of, and the rules for every
 * address it names: the base URL, the item ids the sync engine keys documents
 * on, and which hosts the deployment lets a member connect to.
 *
 * A WebDAV server is a file source the deployment dials on a member's word —
 * from inside the operator's network — so it answers to the same
 * boundary rules as any outbound lane: the cloud metadata addresses, and
 * every other link-local, "this network" or multicast address, are refused
 * whatever anyone says; a private-network host (a NAS on the LAN) only when
 * the operator named it in `TALE_WEBDAV_SOURCE_HOSTS`; and a public host only
 * over `https://`, because the credential rides every request.
 *
 * The list has a second reader: the backend container's entrypoint
 * (`docker-entrypoint.sh`, `install_ssrf_firewall`) lets exactly the named
 * IPv4 addresses through its kernel-level private-network fence as the
 * container starts. Both must admit a host before a NAS on the LAN answers.
 */

import { createHash } from 'node:crypto';

import {
  isMetadataAddress,
  isPrivateIp,
  isUnroutableAddress,
} from '@tale/shared/net/private-ip';

import { BLOCKED_METADATA_HOSTS } from '../../../lib/net/host-policy.ts';
import { FOLDER_KEY_PREFIX } from '../../../lib/shared/utils/external-key.ts';

/** The env var an operator lists the private-network (and plain-HTTP) WebDAV
 * hosts a member may connect to in: a NAS by name or address. */
const WEBDAV_SOURCE_HOSTS_ENV = 'TALE_WEBDAV_SOURCE_HOSTS';

export type WebdavSourceErrorCode =
  /** The address or a path is not one this lane accepts. */
  | 'INVALID_URL'
  /** The deployment does not let a member connect to this host. */
  | 'HOST_REFUSED'
  /** The server refused the user name or password (401). */
  | 'UNAUTHORIZED'
  /** The server answered, but not as a WebDAV server. */
  | 'NOT_WEBDAV'
  /** Nothing answered: DNS, a closed port, a timeout. */
  | 'UNREACHABLE'
  /** The TLS handshake failed — an unknown CA, an expired certificate. */
  | 'TLS_ERROR'
  /** The folder or file is not there (any more). */
  | 'NOT_FOUND'
  /** The server refused the request (403) — not the password. */
  | 'FORBIDDEN'
  /** The folder holds more than one listing may carry. */
  | 'LISTING_TOO_LARGE'
  /** The tree under a synced folder is past what one run reads. */
  | 'TOO_MANY_FILES'
  /** The server answered with an error of its own (5xx). */
  | 'SERVER_ERROR';

/** A failure of the WebDAV lane that carries a code the routes and the
 * engine can tell apart; its message is a sentence a person may read. */
export class WebdavSourceError extends Error {
  override readonly name = 'WebdavSourceError';
  readonly code: WebdavSourceErrorCode;

  constructor(code: WebdavSourceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The longest address a connection takes. */
const WEBDAV_URL_MAX_LENGTH = 2_000;

/**
 * The canonical address of a connection: scheme, lower-case host, a
 * non-default port and the path prefix the server mounts its files under
 * (`/remote.php/dav/files/ada` on Nextcloud), with no trailing slash, no query,
 * no fragment and no credentials. Every item id is built on it, so two
 * spellings of one server must not give two identities.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new WebdavSourceError('INVALID_URL', 'Enter the server address.');
  }
  if (trimmed.length > WEBDAV_URL_MAX_LENGTH) {
    throw new WebdavSourceError(
      'INVALID_URL',
      'The server address is too long.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebdavSourceError(
      'INVALID_URL',
      'The server address is not a valid URL. Start it with https:// and the host name.',
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebdavSourceError(
      'INVALID_URL',
      'The server address must start with https:// (or http:// for a host your administrator allows).',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new WebdavSourceError(
      'INVALID_URL',
      'Leave the user name and password out of the address; enter them in their own fields.',
    );
  }
  if (parsed.hostname === '') {
    throw new WebdavSourceError(
      'INVALID_URL',
      'The server address names no host.',
    );
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

/** The path part of a base URL (`''` for a server's root): what a server's
 * `href`s carry in front of every path of ours. */
export function basePathOf(baseUrl: string): string {
  return new URL(baseUrl).pathname.replace(/\/+$/, '');
}

/**
 * A path inside the server's file tree: a leading slash, no trailing slash
 * (the root is `/`), and no `.` or `..` segment — a listing is asked for what
 * a person picked, never for a way out of the tree. The spelling is the
 * server's own, byte for byte: a name a Mac wrote decomposed (NFD) is only
 * found by asking for it decomposed, so nothing here recomposes it. Where
 * two spellings must meet (matching a server's `href` to the path asked
 * for), `sameRemotePath` compares them composed.
 */
export function normalizeRemotePath(raw: string): string {
  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment === '') continue;
    if (segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new WebdavSourceError(
        'INVALID_URL',
        'The path leads outside the connected folder.',
      );
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** Whether two paths name one entry, whichever Unicode form either was
 * written in. */
export function sameRemotePath(a: string, b: string): boolean {
  return a.normalize('NFC') === b.normalize('NFC');
}

/** The parent of a normalized path (`/` has none: it answers `/`). */
export function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

/** The last segment of a normalized path (`''` for the root). */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** `path` joined to a child name, normalized. */
export function childPath(path: string, name: string): string {
  return normalizeRemotePath(`${path}/${name}`);
}

/** The absolute request URL of a path under a base URL, each segment
 * percent-encoded. A collection keeps the trailing slash servers expect. */
export function remoteUrl(
  baseUrl: string,
  path: string,
  options: { collection?: boolean } = {},
): string {
  const encoded = normalizeRemotePath(path)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const url = `${baseUrl}${encoded === '/' ? '' : encoded}`;
  return options.collection === true ? `${url}/` : url;
}

/** What a sync known by a server and a path names its item ids with. */
export const ITEM_ID_PREFIX = 'webdav:';

/**
 * The id the sync engine keys a remote file or folder on, unique across
 * servers: the connection's base URL and the path, so two NAS holding
 * `/Shared/plan.pdf` are two documents and a second member syncing the same
 * folder of the same server adopts the first's.
 */
export function webdavItemId(baseUrl: string, path: string): string {
  return `${ITEM_ID_PREFIX}${baseUrl}#${normalizeRemotePath(path)}`;
}

/** The base URL and path an item id names; null for an id that is not one
 * of ours. A base URL holds no `#`, so the first one splits. */
export function parseWebdavItemId(
  id: string,
): { baseUrl: string; path: string } | null {
  if (!id.startsWith(ITEM_ID_PREFIX)) return null;
  const rest = id.slice(ITEM_ID_PREFIX.length);
  const split = rest.indexOf('#');
  if (split <= 0) return null;
  const baseUrl = rest.slice(0, split);
  const path = rest.slice(split + 1);
  if (!path.startsWith('/')) return null;
  return { baseUrl, path };
}

/** What every folder key, and every item id built on one, begins with: the
 * prefix the projects domain reserves for the platform's own keys. */
export { FOLDER_KEY_PREFIX };

/** The longest outside identity a project takes (its `external_item_id`): the
 * projects domain's `PROJECT_EXTERNAL_ITEM_ID_MAX`. A core module does not
 * import a domain, so the number is repeated here and the test of `folderKey`
 * fails when the two differ. */
const FOLDER_KEY_MAX_LENGTH = 256;

/** How many hex digits of a digest make a scope: 64 bits, so that two of the
 * places a deployment lists folders in sharing one is not a case to plan for,
 * and a key stays short. */
const FOLDER_SCOPE_DIGITS = 16;

const FOLDER_SCOPE_PATTERN = new RegExp(`^[0-9a-f]{${FOLDER_SCOPE_DIGITS}}$`);

/**
 * The part of a folder's key that says whose folders they are and where they
 * are listed: the first 16 hex digits of the SHA-256 digest of the member, a
 * line break and the place. The place is the id the server gives the parent
 * folder itself, which outlives the parent's name, a move of the parent and
 * the address the server is reached at; only when the server gives the parent
 * no id is it the connection's canonical address (`base:<address>`), the one
 * thing left to tell one server from another, which then makes a new address
 * a new scope. A parent id begins with the source it came from
 * (`oc-fileid:`), never with `base:`, so the two cannot meet.
 *
 * A digest, not the text, because a project's key is part of what every reader
 * of the project receives: it must show no address, no path and no name. The
 * member is in it because each member's projects are their own: the sync of a
 * project runs under its member's connection, so two members who read one
 * folder of one server make two projects. `normalizedBase` is the session's
 * own address (`normalizeBaseUrl`); where it is used, any other spelling of it
 * is refused, because it would give one server two scopes.
 */
export function folderScope(args: {
  memberId: string;
  parentRemoteId: string | null;
  normalizedBase: string;
}): string {
  const { memberId, parentRemoteId, normalizedBase } = args;
  if (memberId.trim() === '' || memberId.includes('\n')) {
    throw new Error('A folder scope needs the user id of one member.');
  }
  if (parentRemoteId !== null && parentRemoteId.trim() === '') {
    throw new Error(
      "A folder scope needs the parent folder's own id, or none.",
    );
  }
  if (
    parentRemoteId === null &&
    normalizeBaseUrl(normalizedBase) !== normalizedBase
  ) {
    throw new Error("A folder scope needs the connection's canonical address.");
  }
  const place = parentRemoteId ?? `base:${normalizedBase}`;
  return createHash('sha256')
    .update(`${memberId}\n${place}`, 'utf8')
    .digest('hex')
    .slice(0, FOLDER_SCOPE_DIGITS);
}

/**
 * The key a remote folder is known by across renames, moves of its parent and
 * a change of the server's address: `webdav-folder:<scope>#<id>`, the scope
 * `folderScope` makes and the id the server gave the folder, percent-encoded
 * with its source (`oc-fileid%3A1234`) so that a server that changes the
 * property it serves never hands out one key for two folders. It holds no
 * address, no path and no name. Refuses, never cuts, a key past what a project
 * can store: a cut key could name two folders alike. The reader takes no id
 * that long (`FILE_ID_MAX_LENGTH` counts an id as written here), so a refusal
 * is a fault of the caller, not an answer of a server.
 */
export function folderKey(scope: string, remoteId: string): string {
  if (!FOLDER_SCOPE_PATTERN.test(scope)) {
    throw new Error('A folder key needs the scope that folderScope makes.');
  }
  if (remoteId.trim() === '') {
    throw new Error("A folder key needs the folder's own id.");
  }
  if (!remoteId.isWellFormed()) {
    throw new Error('A folder key needs an id that is well-formed text.');
  }
  const key = `${FOLDER_KEY_PREFIX}${scope}#${encodeURIComponent(remoteId)}`;
  if (key.length > FOLDER_KEY_MAX_LENGTH) {
    throw new Error("The folder's id is too long to name a project by.");
  }
  return key;
}

/** What a folder key looks like: the prefix, a scope, `#` and an id with no
 * `/` in it (an id is percent-encoded), which is what lets a path follow. */
const FOLDER_KEY_PATTERN = new RegExp(
  `^${FOLDER_KEY_PREFIX}[0-9a-f]{${FOLDER_SCOPE_DIGITS}}#[^/]+$`,
);

/** Whether an item id is made on a folder key: the key itself, which is the
 * id of a project's synced folder, or the id of a file below that folder. */
export function isFolderItemId(id: string): boolean {
  return id.startsWith(FOLDER_KEY_PREFIX);
}

/** A name one level of a path can hold: not empty, not a step to the folder
 * itself or its parent, and no slash, which would make it two levels. */
function isPlainSegment(segment: string): boolean {
  return (
    segment !== '' &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/')
  );
}

/**
 * The id the sync engine keys a file on when its folder is known by a key (a
 * project's sync): the key, then each segment of the path below the folder,
 * percent-encoded and joined by `/`. The folder itself is the key alone. The
 * id holds no address, no name of the folder and no ancestor of it, so a
 * folder renamed or moved inside its parent, a parent renamed and a server
 * reached at a new address leave every id as it was. The segments are the
 * server's own names, byte for byte, as `webdavItemId` keeps a path.
 */
export function folderItemId(
  key: string,
  segments: readonly string[] = [],
): string {
  if (!FOLDER_KEY_PATTERN.test(key)) {
    throw new Error('A folder item id needs the key that folderKey makes.');
  }
  if (segments.some((segment) => !isPlainSegment(segment))) {
    throw new Error(
      'A folder item id names no empty, "." or ".." segment, and none that holds a slash.',
    );
  }
  return segments.length === 0
    ? key
    : `${key}/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
}

/** The key and the path segments below the folder an item id names, decoded;
 * null for an id that is no folder item id, or is a broken one (an empty
 * segment, a `.` or `..`, an escape that is not text). */
export function parseFolderItemId(
  id: string,
): { key: string; segments: string[] } | null {
  if (!isFolderItemId(id)) return null;
  const split = id.indexOf('/');
  const key = split === -1 ? id : id.slice(0, split);
  if (!FOLDER_KEY_PATTERN.test(key)) return null;
  if (split === -1) return { key, segments: [] };
  const segments: string[] = [];
  for (const raw of id.slice(split + 1).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!isPlainSegment(segment)) return null;
    segments.push(segment);
  }
  return { key, segments };
}

/** `Authorization` value of a user name and password (RFC 7617, UTF-8). */
export function basicAuthorization(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

// ------------------------------------------------------------- host policy

/** The hosts the operator named, lower-cased and without a trailing dot:
 * comma, semicolon or whitespace separated. */
export function webdavSourceHosts(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env[WEBDAV_SOURCE_HOSTS_ENV] ?? '';
  return raw
    .split(/[\s,;]+/)
    .map((entry) => normalizeHost(entry))
    .filter((entry) => entry !== '');
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

export interface WebdavHostDecision {
  /** The host the connection dials, normalized. */
  host: string;
  /** The operator named this host: it may sit on a private network and may
   * be reached over plain HTTP. */
  operatorAllowed: boolean;
}

/**
 * Whether a member may connect to the server `baseUrl` names, and on what
 * terms. Refuses, with a sentence a person can act on:
 *  - a cloud metadata host, always, and any other address no server sits at
 *    (link-local, "this network", multicast): naming it changes nothing;
 *  - a private-network host the operator did not name (loopback, RFC 1918,
 *    link-local, CGNAT, `.local`) — the sentence says who can allow it;
 *  - plain `http://` to any host the operator did not name.
 *
 * The check is on the name as typed; the dial itself resolves the name,
 * refuses what it resolves to unless the host is named, and pins the address
 * it checked (`lib/net/safe-fetch.ts`).
 */
export function checkWebdavSourceHost(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): WebdavHostDecision {
  const url = new URL(baseUrl);
  const host = normalizeHost(url.hostname);
  if (BLOCKED_METADATA_HOSTS.has(host) || isMetadataAddress(host)) {
    throw new WebdavSourceError(
      'HOST_REFUSED',
      'This address is not allowed: it is a cloud metadata service.',
    );
  }
  if (isUnroutableAddress(host)) {
    throw new WebdavSourceError(
      'HOST_REFUSED',
      'This address is not allowed: it is a link-local, reserved or "this network" address.',
    );
  }
  const operatorAllowed = webdavSourceHosts(env).includes(host);
  if (operatorAllowed) return { host, operatorAllowed };
  if (isPrivateIp(host)) {
    throw new WebdavSourceError(
      'HOST_REFUSED',
      `"${host}" is on a private network, which this deployment does not allow members to connect to. ` +
        `An administrator can allow it by adding it to ${WEBDAV_SOURCE_HOSTS_ENV}.`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new WebdavSourceError(
      'HOST_REFUSED',
      `"${host}" must be reached over https://, because the password is sent with every request. ` +
        `An administrator can allow plain http:// for a host by adding it to ${WEBDAV_SOURCE_HOSTS_ENV}.`,
    );
  }
  return { host, operatorAllowed };
}
