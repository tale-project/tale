import type { Sql } from 'postgres';

import {
  decodeSession,
  encodeSession,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  childPath,
  isFolderItemId,
} from '../../core/webdav_source/connection.ts';
import {
  webdavPropertiesProvider,
  type FolderIdentityProvider,
  type RemoteFolder,
} from '../../core/webdav_source/folder_identity.ts';
import type { RootResolution, SyncConfigRow } from '../onedrive/service.ts';

/**
 * Where a PROJECT's synced folder is right now, found by the id the server
 * gave it — the question the engine asks at the start of every run
 * (`resolveRoot`, ODRIVE-R18).
 *
 * A project's sync is known by the key of its folder (WDSRC-R35), so what a
 * run needs and no id holds is the folder's PATH today. The row keeps where
 * the folder was last seen: the folder it sits directly under (`parent_path`)
 * and its name there (`item_name`). A run asks the server first whether the
 * folder is still there with the id it has; when it is not (it was renamed, or
 * the name belongs to another folder now) it looks the id up among the
 * subfolders of the parent. A folder found under a new name is written back to
 * the row, so the notices and the next run read the name it has now.
 *
 * It never guesses by name and never takes a failed lookup for a folder that
 * is gone: a folder it cannot find by its id, a server that no longer says an
 * id, a listing that was cut or a parent that is gone fail the run with the
 * sentence that says which, and remove nothing. Only a sync made for a folder
 * key is asked: the library's syncs, and a project's sync made without the
 * folder's id, are known by their path, which is what they read.
 */

/** Why a lookup in the parent failed, as a sentence for the owner of the
 * sync. A refused password is not one: the run proved it a moment ago, so a
 * refusal here is the permission of one folder. */
function lookupFailure(error: WebdavSourceError, parentPath: string): string {
  switch (error.code) {
    case 'NOT_FOUND':
      return `The folder "${parentPath}", which the folder of this project sits in, was not found on the server, so it cannot be looked for there. If "${parentPath}" was renamed or moved, name its new path as the base folder of the automation. Nothing was removed, and the next run looks again.`;
    case 'LISTING_TOO_LARGE':
      // The client's own sentence tells a person importing to select a
      // subfolder, which a sync has no way to do.
      return `The server answered with more than one listing carries while the folder of this project was looked up in "${parentPath}", so whether it is still there cannot be told. Nothing was removed, and the next run looks again.`;
    case 'UNAUTHORIZED':
      return 'The server refused access to this folder. The account may lack permission for it.';
    default:
      return error.message;
  }
}

/** The sentence for a folder no listing of its parent holds: a folder that
 * is gone from there cannot be told from a server that stopped saying ids. */
function notInParent(parentPath: string): string {
  return `No folder inside "${parentPath}" has the id of the folder this project syncs: it was moved out of "${parentPath}" or deleted, or the server no longer gives folders an id. Nothing was removed. Each run looks again and goes on once the folder is found; if it is gone for good, archive the project to stop the sync trying.`;
}

/** Remember the name the folder has now: what notices call the sync, and half
 * of where the next run looks first. A write of the row's own text, so a
 * stop that landed meanwhile is left as it is. */
async function rememberName(
  sql: Sql,
  config: SyncConfigRow,
  name: string,
): Promise<void> {
  await sql`
    UPDATE app.webdav_sync_configs SET
      item_name = ${name}, updated_at_ms = ${Date.now()}
    WHERE id = ${config.id} AND org_id = ${config.organizationId}
  `;
}

function withRoot(
  session: WebdavSession,
  config: SyncConfigRow,
  path: string,
): RootResolution {
  return {
    success: true,
    token: encodeSession({ ...session, root: { key: config.itemId, path } }),
  };
}

export async function resolveFolderRoot(
  sql: Sql,
  config: SyncConfigRow,
  token: string,
  provider: FolderIdentityProvider = webdavPropertiesProvider,
): Promise<RootResolution> {
  if (!isFolderItemId(config.itemId)) return { success: true, token };

  const session = decodeSession(token);
  const remoteId = config.remoteId ?? null;
  const parentPath = config.parentPath ?? null;
  if (remoteId === null || parentPath === null) {
    return {
      success: false,
      error:
        "This project's sync has lost the id of its folder or the folder it sits in, so it cannot find the folder again. Nothing was removed.",
    };
  }

  // Where the folder was last seen: the folder it sits under and its name there.
  let seenAt: string;
  try {
    seenAt = childPath(parentPath, config.itemName);
  } catch (error) {
    if (!(error instanceof WebdavSourceError)) throw error;
    return {
      success: false,
      error: `The name "${config.itemName}" is not one the server can take, so the folder of this project cannot be looked for. Nothing was removed.`,
    };
  }

  // Still where it was seen, with the id it has? Most runs end here, after one
  // request for one folder.
  try {
    if ((await provider.readFolderId(session, seenAt)) === remoteId) {
      return withRoot(session, config, seenAt);
    }
  } catch (error) {
    if (!(error instanceof WebdavSourceError)) throw error;
    // A folder that is not there, or is a file now, is looked for by its id.
    // Anything else (the server is away, the folder refuses the account) is
    // the failure of this run, said as the server said it.
    if (error.code !== 'NOT_FOUND') {
      return { success: false, error: lookupFailure(error, parentPath) };
    }
  }

  // The name belongs to another folder, or to none: the folder is the one in
  // its parent that carries the id, under whatever name it has now.
  let found: RemoteFolder | null;
  try {
    found = await provider.resolveById(session, parentPath, remoteId);
  } catch (error) {
    if (!(error instanceof WebdavSourceError)) throw error;
    return { success: false, error: lookupFailure(error, parentPath) };
  }
  if (found === null) return { success: false, error: notInParent(parentPath) };
  if (found.name !== config.itemName) {
    await rememberName(sql, config, found.name);
  }
  return withRoot(session, config, found.path);
}
