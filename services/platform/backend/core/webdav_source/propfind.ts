/**
 * The PROPFIND exchange with a remote WebDAV server: the request body Tale
 * sends and the reading of the multistatus a server answers (RFC 4918 §9.1,
 * §13). Pure — no network, no clock — so every server's habits (absolute or
 * relative `href`s, a prefix the server mounts its files under, `D:` or `d:`
 * or `lp1:` namespaces, a `404` propstat for a property it does not keep) are
 * pinned by plain fixtures.
 *
 * Reading is strict where a mistake would delete documents: the sync engine
 * prunes every mirror a listing does not name, so an answer that does not
 * contain the folder asked for, that was cut short, or that holds an entry it
 * could not describe is an error, never a shorter folder. Only what a server
 * says is hidden (403) or gone (404, 410) is left out of the list.
 */

import { isRecord } from '../../../lib/utils/type-utils.ts';
import { createWebdavXmlParser } from '../../../lib/webdav/xml/parse.ts';
import {
  WebdavSourceError,
  baseName,
  normalizeRemotePath,
  parentPath,
  sameRemotePath,
} from './connection.ts';

/** What the sync reads of a resource — nothing else is asked for. */
export const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/>' +
  '<d:getetag/><d:getcontenttype/>' +
  '</d:prop></d:propfind>';

/** One file or folder as a server describes it. */
export interface DavEntry {
  /** Path under the connection's base URL, in the server's spelling. */
  path: string;
  /** The last segment of `path`. */
  name: string;
  isCollection: boolean;
  /** Bytes; 0 for a folder or a server that reports no length. */
  size: number;
  /** `getlastmodified` as ms since the epoch. */
  modifiedAt?: number;
  etag?: string;
  contentType?: string;
}

/**
 * Names no person keeps documents under: the metadata and recycle folders
 * file servers keep inside every share (Synology's `@eaDir` and `#recycle`,
 * the macOS and Windows litter), and the lock and temp files an editor leaves
 * beside an open document. They would index as noise — thumbnails, half-saved
 * copies — and a synced share would otherwise mirror its own trash.
 */
const IGNORED_NAMES: ReadonlySet<string> = new Set(
  [
    '@eaDir',
    '#recycle',
    '#snapshot',
    '@Recycle',
    '@Recently-Snapshot',
    '.DS_Store',
    '.AppleDouble',
    '.AppleDB',
    '.AppleDesktop',
    '.TemporaryItems',
    '.Trashes',
    '.Spotlight-V100',
    '.fseventsd',
    '.DocumentRevisions-V100',
    '.localized',
    'Thumbs.db',
    'desktop.ini',
    '$RECYCLE.BIN',
    'System Volume Information',
    'lost+found',
  ].map((name) => name.toLowerCase()),
);

/** Whether a file or folder name is server or editor litter, not a
 * document: see {@link IGNORED_NAMES}; `~$` (an Office lock), `._` (an
 * AppleDouble twin) and `.~lock.` (LibreOffice) prefixes too. */
export function isIgnoredName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    IGNORED_NAMES.has(lower) ||
    name.startsWith('~$') ||
    name.startsWith('._') ||
    name.startsWith('.~lock.') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.part')
  );
}

interface RawResponse {
  href: string;
  /** The response's own status (a whole resource that failed), else null. */
  status: number | null;
  props: Record<string, unknown> | null;
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** The number in `HTTP/1.1 200 OK`; null when the line is not a status. */
function statusCode(line: unknown): number | null {
  if (typeof line !== 'string') return null;
  const match = /\s(\d{3})(?:\s|$)/.exec(line);
  return match?.[1] === undefined ? null : Number(match[1]);
}

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (isRecord(value) && typeof value['#text'] === 'string') {
    return textOf(value['#text']);
  }
  return undefined;
}

/** Whether the document opens with a multistatus element: an HTML page, a
 * login screen or plain text does not, and is no WebDAV answer at all. */
function opensMultistatus(xml: string): boolean {
  return /<(?:[^\s<>:/!?]+:)?multistatus[\s>/]/.test(xml.slice(0, 4_096));
}

/** A multistatus document ends with its closing tag; one that does not was
 * cut off — a server that answers without a length and drops the connection
 * leaves exactly such a body, which would read as a shorter folder. */
function isComplete(xml: string): boolean {
  const tail = xml.slice(-256).trimEnd();
  return (
    /<\/(?:[^\s<>:/]+:)?multistatus\s*>$/.test(tail) ||
    /<(?:[^\s<>:/!?]+:)?multistatus\b[^>]*\/>$/.test(tail)
  );
}

/** The `<response>` elements a document holds, counted on the text by their
 * opening tags: an upper bound (a prefix of any spelling, text that only looks
 * like one), cheap enough to run before the document is built into objects. */
function countResponses(xml: string): number {
  let count = 0;
  const element = /<(?:[^\s<>/:]+:)?response[\s/>]/g;
  while (element.exec(xml) !== null) count += 1;
  return count;
}

function readResponses(xml: string, maxResponses: number): RawResponse[] {
  if (!opensMultistatus(xml)) {
    throw new WebdavSourceError(
      'NOT_WEBDAV',
      'The server did not answer with a WebDAV listing.',
    );
  }
  if (!isComplete(xml)) {
    throw new WebdavSourceError(
      'SERVER_ERROR',
      "The server's listing was cut short. Try again in a moment.",
    );
  }
  // A folder is read as an object tree, so its size is bounded before it is
  // built: a few megabytes of empty elements cost the process far more than
  // their length.
  if (countResponses(xml) > maxResponses) {
    throw new WebdavSourceError(
      'LISTING_TOO_LARGE',
      'The folder holds more items than a listing can carry. Select a subfolder instead.',
    );
  }
  let parsed: unknown;
  try {
    parsed = createWebdavXmlParser().parse(xml);
  } catch {
    throw new WebdavSourceError(
      'NOT_WEBDAV',
      'The server did not answer with a WebDAV listing.',
    );
  }
  const multistatus = isRecord(parsed) ? parsed['multistatus'] : undefined;
  if (!isRecord(multistatus)) {
    throw new WebdavSourceError(
      'NOT_WEBDAV',
      'The server did not answer with a WebDAV listing.',
    );
  }
  const responses: RawResponse[] = [];
  for (const response of asArray(multistatus['response'])) {
    if (!isRecord(response)) continue;
    const href = textOf(asArray(response['href'])[0]);
    if (href === undefined) continue;
    let props: Record<string, unknown> | null = null;
    for (const propstat of asArray(response['propstat'])) {
      if (!isRecord(propstat)) continue;
      const code = statusCode(propstat['status']);
      // The properties a server could not give sit under a 404 propstat.
      if (code !== null && (code < 200 || code >= 300)) continue;
      if (isRecord(propstat['prop'])) {
        props = Object.assign({}, props, propstat['prop']);
      }
    }
    responses.push({
      href,
      status: statusCode(response['status']),
      props,
    });
  }
  return responses;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The decoded path an `href` names, relative to the server root. */
function hrefPath(href: string, requestUrlPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(href, `http://placeholder.invalid${requestUrlPath}`)
      .pathname;
  } catch {
    pathname = href.split('?')[0] ?? href;
  }
  return pathname.split('/').map(decodeSegment).join('/');
}

/**
 * The path an `href` names below the connection's base, as `/a/b` (`/` for
 * the base itself); null for an `href` outside it. Compared segment by
 * segment in decoded form, so a base with a space or an umlaut in it
 * (`/Gemeinsame%20Dateien`) meets the same name as the server writes it in
 * its answers, whichever Unicode form either used; the part below the base
 * keeps the server's own spelling.
 */
function pathBelowBase(
  href: string,
  requestUrlPath: string,
  baseSegments: readonly string[],
): string | null {
  const segments = hrefPath(href, requestUrlPath)
    .split('/')
    .filter((segment) => segment !== '');
  if (segments.length < baseSegments.length) return null;
  for (const [index, base] of baseSegments.entries()) {
    if (!sameRemotePath(segments[index] ?? '', base)) return null;
  }
  return `/${segments.slice(baseSegments.length).join('/')}`;
}

/** What an entry the server could not give inside a listing means: null when
 * it is simply not listed (hidden from this account, or gone since the
 * listing began), else the failure that ends the read. A listing that
 * dropped an entry the server could not describe would read as a shorter
 * folder, and a sync prunes what a folder no longer names. */
function entryFailure(
  status: number,
  path: string,
  isSelf: boolean,
): WebdavSourceError | null {
  if (!isSelf && (status === 403 || status === 404 || status === 410)) {
    return null;
  }
  if (status === 401) {
    return new WebdavSourceError(
      'UNAUTHORIZED',
      'The server refused the user name or password.',
    );
  }
  if (status === 403) {
    return new WebdavSourceError(
      'FORBIDDEN',
      `The server refused access to "${path}". The account may lack permission for it.`,
    );
  }
  if (status === 404 || status === 410) {
    return new WebdavSourceError('NOT_FOUND', `"${path}" was not found.`);
  }
  return new WebdavSourceError(
    'SERVER_ERROR',
    `The server answered ${status} for "${path}" within its listing.`,
  );
}

function toEntry(path: string, response: RawResponse): DavEntry {
  const props = response.props ?? {};
  const resourcetype = props['resourcetype'];
  const isCollection =
    (isRecord(resourcetype) && 'collection' in resourcetype) ||
    // A server that leaves `resourcetype` out still marks a folder with the
    // trailing slash of its href.
    (resourcetype === undefined && response.href.endsWith('/'));
  const length = Number(textOf(props['getcontentlength']));
  const modified = Date.parse(textOf(props['getlastmodified']) ?? '');
  const etag = textOf(props['getetag']);
  const contentType = textOf(props['getcontenttype']);
  return {
    path,
    name: baseName(path),
    isCollection,
    size: !isCollection && Number.isFinite(length) && length >= 0 ? length : 0,
    ...(Number.isNaN(modified) ? {} : { modifiedAt: modified }),
    ...(etag === undefined ? {} : { etag }),
    ...(contentType === undefined ? {} : { contentType }),
  };
}

export interface MultistatusRead {
  /** The resource that was asked for. */
  self: DavEntry;
  /** Its direct children, litter left out. Empty for a file. */
  children: DavEntry[];
}

/**
 * Read a multistatus answering a PROPFIND on `requestPath`.
 *
 * `basePath` is the path the server mounts the connection under (the base
 * URL's path, as a URL writes it: encoded); every `href` is read relative to
 * it. Throws `NOT_WEBDAV` when the XML is not a multistatus and when no
 * response names the resource asked for, `LISTING_TOO_LARGE` past
 * `maxChildren`, and `SERVER_ERROR` for an answer that was cut short or that
 * holds an entry the server failed to read or describe — a short list must
 * fail the run, because a sync reads what is missing from it as deleted.
 */
export function readMultistatus(
  xml: string,
  args: { basePath: string; requestPath: string; maxChildren: number },
): MultistatusRead {
  const requestPath = normalizeRemotePath(args.requestPath);
  const baseSegments = args.basePath
    .split('/')
    .filter((segment) => segment !== '')
    .map(decodeSegment);
  // A relative `href` resolves against the folder's own address, which is
  // written the way a server writes it: encoded.
  const requestUrlPath = `${args.basePath}${
    requestPath === '/'
      ? '/'
      : `${requestPath.split('/').map(encodeURIComponent).join('/')}/`
  }`;
  let self: DavEntry | undefined;
  const children: DavEntry[] = [];
  // Entries that are litter are left out after they are counted, so the cut
  // before the XML is read allows for them.
  for (const response of readResponses(xml, args.maxChildren * 2 + 2)) {
    const below = pathBelowBase(response.href, requestUrlPath, baseSegments);
    if (below === null) continue;
    let path: string;
    try {
      path = normalizeRemotePath(below);
    } catch (error) {
      // A name this lane cannot address (a backslash in it) is not a document
      // it could ever read: it is left out, not a reason to refuse the folder.
      if (error instanceof WebdavSourceError && error.code === 'INVALID_URL') {
        continue;
      }
      throw error;
    }
    const isSelf = sameRemotePath(path, requestPath);
    if (!isSelf && !sameRemotePath(parentPath(path), requestPath)) continue;
    if (!isSelf) {
      const name = baseName(path);
      if (name === '' || isIgnoredName(name)) continue;
    }
    if (response.status !== null && response.status >= 400) {
      const failure = entryFailure(response.status, path, isSelf);
      if (failure !== null) throw failure;
      continue;
    }
    // No property of it came back at all: a folder is told by the slash of its
    // href, but a file that is not one cannot be told from a folder whose
    // properties failed — and guessing "file" drops the folder's whole tree.
    if (response.props === null && !response.href.endsWith('/')) {
      throw new WebdavSourceError(
        'SERVER_ERROR',
        `The server did not describe "${path}" within its listing.`,
      );
    }
    if (isSelf) {
      self ??= toEntry(requestPath, response);
      continue;
    }
    children.push(toEntry(path, response));
    if (children.length > args.maxChildren) {
      throw new WebdavSourceError(
        'LISTING_TOO_LARGE',
        `The folder "${requestPath}" holds more than ${args.maxChildren} items. Select a subfolder instead.`,
      );
    }
  }
  if (self === undefined) {
    throw new WebdavSourceError(
      'NOT_WEBDAV',
      `The server's listing does not contain "${requestPath}". Check that the address points at the WebDAV folder itself.`,
    );
  }
  return { self, children };
}
