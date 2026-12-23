/**
 * Knowing a remote folder by something that outlives its name.
 *
 * A WebDAV server knows a folder by its path, so a rename on the server is a
 * different folder to anything keyed on the path. Some servers also hand out a
 * stable id (Nextcloud and ownCloud `oc:fileid`, RFC 5842 `DAV:resource-id`),
 * and a few APIs beside the protocol do (Synology Drive's `file_id`). Where the
 * id comes from is the one thing the connector, the sync engine and the project
 * code must never learn, so they ask a {@link FolderIdentityProvider}: this
 * module holds the interface and the provider that reads ids as WebDAV
 * properties. Another source is another provider behind the same calls: the
 * subfolders of a folder, the id of one folder, and the folder that has an id.
 *
 * Reading is read-only and never throws because ids are absent: a server that
 * serves none yields a listing that says so (`idSupport: 'none'`), and the
 * caller decides what that means. A path is never passed off as an id.
 */

import { readFolder, statEntry, type WebdavSession } from './client.ts';
import { WebdavSourceError } from './connection.ts';

/** A folder of the server, with the id the server knows it by. */
export interface RemoteFolder {
  name: string;
  /** Path under the connection's base URL, in the server's spelling. */
  path: string;
  /** The stable id as `<source>:<value>` (`oc-fileid:1234`), or null when the
   * server gave this folder none. */
  remoteId: string | null;
}

/** Why a listing cannot be keyed by id: the server serves no ids at all (or
 * refused the request that asks for them), it gave some folders one and not
 * others, or two folders share one. */
export type FolderIdReason = 'unsupported' | 'missing' | 'duplicate';

export interface FolderListing {
  /** `provided` only when EVERY listed folder has an id and no two share one;
   * `remoteId` is to be trusted as a key only then. */
  idSupport: 'provided' | 'none';
  /** Why `idSupport` is `none`. */
  reason?: FolderIdReason;
  /** The parent holds more than one listing carries: `folders` is a cut of
   * them, and a folder missing from it is not known to be gone. */
  truncated: boolean;
  /** The id the server gives the parent folder itself, as `<source>:<value>`;
   * null when the answer carried none: a server that gives none, or one that
   * refused the request that asks for ids. It names the place the folders are
   * listed in by something that outlives the parent's name and the server's
   * address, so a folder's key can be built on it. It says nothing of the
   * folders' own ids: a server may give the parent one and its folders none,
   * or the folders one and the parent none. */
  parentRemoteId: string | null;
  /** The parent's direct folders by name, the server's housekeeping folders
   * and an editor's leftovers left out. */
  folders: RemoteFolder[];
}

export interface FolderIdentityProvider {
  /** The direct subfolders of a folder, each with its id when the source
   * knows one. Throws what a failed listing throws (`NOT_FOUND`, `UNREACHABLE`,
   * …), never for want of ids. */
  listSubfolders(
    session: WebdavSession,
    parentPath: string,
  ): Promise<FolderListing>;
  /** The id the source gives the folder at `path` right now, as
   * `<source>:<value>`; null when it gives none. `NOT_FOUND` when nothing, or
   * no folder, is there: the cheap question a sync asks first, whether its
   * folder is still where it left it. */
  readFolderId(session: WebdavSession, path: string): Promise<string | null>;
  /** The subfolder of `parentPath` that carries `remoteId`, wherever its name
   * is now; null when no folder, or more than one, carries it. Throws
   * (`LISTING_TOO_LARGE`) when the listing was cut and the id is not in what
   * it holds: the folder may be beyond the cut, and that is not null. */
  resolveById(
    session: WebdavSession,
    parentPath: string,
    remoteId: string,
  ): Promise<RemoteFolder | null>;
}

const nameOrder = new Intl.Collator('en', { sensitivity: 'base' });

/** By name as a person reads it, then by the bytes, so that the order of two
 * names that differ in case or accents alone is the same on every run. */
function byName(a: RemoteFolder, b: RemoteFolder): number {
  const order = nameOrder.compare(a.name, b.name);
  if (order !== 0) return order;
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

/**
 * Whether a listing can be keyed by id. What the parent itself says counts
 * where its folders say nothing: an empty parent on a server that serves ids
 * is `provided` (there is nothing to key), and a server that serves an id for
 * the parent but for none of its folders is `missing`, not `unsupported`.
 */
function judge(
  folders: readonly RemoteFolder[],
  read: { idsRefused: boolean; parentHasId: boolean },
): Pick<FolderListing, 'idSupport' | 'reason'> {
  if (read.idsRefused) return { idSupport: 'none', reason: 'unsupported' };
  const ids = folders.flatMap((folder) =>
    folder.remoteId === null ? [] : [folder.remoteId],
  );
  if (ids.length === 0 && !read.parentHasId) {
    return { idSupport: 'none', reason: 'unsupported' };
  }
  if (ids.length < folders.length) {
    return { idSupport: 'none', reason: 'missing' };
  }
  if (new Set(ids).size < ids.length) {
    return { idSupport: 'none', reason: 'duplicate' };
  }
  return { idSupport: 'provided' };
}

/**
 * The direct subfolders of `parentPath` with the ids the server serves as
 * properties. The listing is the walk's own (whole, bounded, from the named
 * host, litter left out) with the id properties added to the request; a
 * parent past the listing bound is cut and says so, never refused, because a
 * read that removes nothing can use what it got. The id the server gives the
 * parent itself comes from the same answer, with no request of its own.
 */
export async function listSubfolders(
  session: WebdavSession,
  parentPath: string,
): Promise<FolderListing> {
  const read = await readFolder(session, parentPath, {
    ids: true,
    truncate: true,
  });
  const folders = read.children
    .filter((entry) => entry.isCollection)
    .map((entry): RemoteFolder => ({
      name: entry.name,
      path: entry.path,
      remoteId: entry.fileId ?? null,
    }))
    .sort(byName);
  return {
    ...judge(folders, {
      idsRefused: read.idsRefused,
      parentHasId: read.self.fileId !== undefined,
    }),
    truncated: read.truncated,
    parentRemoteId: read.self.fileId ?? null,
    folders,
  };
}

/** The id the server gives the folder at `path` right now; null when it gives
 * none. `NOT_FOUND` when nothing, or no folder, is there. */
export async function readFolderId(
  session: WebdavSession,
  path: string,
): Promise<string | null> {
  const entry = await statEntry(session, path, { ids: true });
  if (!entry.isCollection) {
    throw new WebdavSourceError('NOT_FOUND', `"${path}" is not a folder.`);
  }
  return entry.fileId ?? null;
}

/**
 * The subfolder of `parentPath` that carries `remoteId`. Never a guess by
 * name: the folder is the one holder of that id, and a server that gives two
 * folders the id, or none, answers null. Where the listing is whole, the
 * other folders may carry no id at all, since one id found once among them
 * says nothing a folder without one could contradict; `listSubfolders` stays
 * strict about the same listing, because a key is made of every folder's id.
 *
 * A listing that was cut holds only what lies before the cut, so it must be
 * keyed by id throughout to be believed, and then fails instead of answering
 * null when the id is not in it: null says the folder is not there, and a
 * folder beyond the cut may be.
 */
export async function resolveById(
  session: WebdavSession,
  parentPath: string,
  remoteId: string,
): Promise<RemoteFolder | null> {
  const listing = await listSubfolders(session, parentPath);
  const holders = listing.folders.filter(
    (folder) => folder.remoteId === remoteId,
  );
  if (listing.truncated) {
    if (listing.idSupport !== 'provided') return null;
    if (holders.length === 0) {
      throw new WebdavSourceError(
        'LISTING_TOO_LARGE',
        `The folder "${parentPath}" holds more subfolders than one listing carries, so whether the folder with that id is still in it cannot be told.`,
      );
    }
  }
  return holders.length === 1 ? (holders[0] ?? null) : null;
}

/** Reads ids the way a WebDAV server serves them: as properties of the
 * folder (`oc:fileid`, `DAV:resource-id`, `oc:id`). */
export const webdavPropertiesProvider: FolderIdentityProvider = {
  listSubfolders,
  readFolderId,
  resolveById,
};
