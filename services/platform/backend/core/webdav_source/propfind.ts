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
 * contain the folder asked for is an error, never an empty folder.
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

function readResponses(xml: string): RawResponse[] {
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

/** The decoded path an `href` names, relative to the server root. */
function hrefPath(href: string, requestUrlPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(href, `http://placeholder.invalid${requestUrlPath}`)
      .pathname;
  } catch {
    pathname = href.split('?')[0] ?? href;
  }
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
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
 * URL's path); every `href` is read relative to it. Throws `NOT_WEBDAV` when
 * the XML is not a multistatus and when no response names the resource asked
 * for, and `LISTING_TOO_LARGE` past `maxChildren` — a short list must fail
 * the run, because a sync reads what is missing from it as deleted.
 */
export function readMultistatus(
  xml: string,
  args: { basePath: string; requestPath: string; maxChildren: number },
): MultistatusRead {
  const requestPath = normalizeRemotePath(args.requestPath);
  const requestUrlPath = `${args.basePath}${requestPath === '/' ? '/' : `${requestPath}/`}`;
  let self: DavEntry | undefined;
  const children: DavEntry[] = [];
  for (const response of readResponses(xml)) {
    // A whole resource that failed (403 on one entry of the folder): it is
    // not listed, as a server that hides it would not list it either.
    if (response.status !== null && response.status >= 400) continue;
    const absolute = hrefPath(response.href, requestUrlPath);
    const trimmed = absolute.replace(/\/+$/, '');
    let relative: string;
    if (args.basePath === '') {
      relative = trimmed;
    } else if (trimmed === args.basePath) {
      relative = '';
    } else if (trimmed.startsWith(`${args.basePath}/`)) {
      relative = trimmed.slice(args.basePath.length);
    } else {
      continue;
    }
    const path = normalizeRemotePath(relative);
    if (sameRemotePath(path, requestPath)) {
      self ??= toEntry(requestPath, response);
      continue;
    }
    if (!sameRemotePath(parentPath(path), requestPath)) continue;
    const entry = toEntry(path, response);
    if (entry.name === '' || isIgnoredName(entry.name)) continue;
    children.push(entry);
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
