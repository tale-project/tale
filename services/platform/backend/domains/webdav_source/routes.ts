import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';

import type { Auth } from '../../auth/auth.ts';
import {
  requireOrgAbility,
  requireOrgMember,
  type OrgEnv,
} from '../../auth/org.ts';
import { requireSession } from '../../auth/session.ts';
import {
  importFilesFrom,
  type ImportItem,
} from '../../core/cloud_import/import_files.ts';
import {
  encodeSession,
  listFolder,
  probeConnection,
  statEntry,
  walkTree,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  baseName,
  basicAuthorization,
  checkWebdavSourceHost,
  normalizeBaseUrl,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { invalidBodyResponse } from '../../lib/invalid-body-response.ts';
import { chargeOrgRateLimit } from '../../lib/rate-limit-response.ts';
import { resolveImportAudience } from '../cloud_import/import-audience.ts';
import { buildHubFolderPath } from '../folders/paths.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import { getProjectAuthContext, ProjectError } from '../projects/service.ts';
import {
  assertMayStopWebdavSync,
  findOverlappingWebdavSync,
} from './project-sync.ts';
import {
  WEBDAV_RECONNECT_SENTENCE,
  WEBDAV_SOURCE,
  cancelSyncConfig,
  createWebdavImportDeps,
  markWebdavNeedsReauth,
  ownItemPath,
  readWebdavConnection,
  resolveWebdavSession,
  revokeWebdavConnection,
  saveWebdavConnection,
  type WebdavConnectionRef,
} from './service.ts';

/**
 * /api/app/webdav-source — the Knowledge WebDAV file source: connect a
 * member's own WebDAV server (a Synology NAS, Nextcloud, any RFC 4918 server),
 * browse it, import from it once or keep a folder in sync. The surface exists
 * to write Knowledge documents, so it sits behind `knowledgeWrite` like the
 * drive doors it mirrors; the connection is the member's own and its password
 * never reaches the client.
 *
 * A refusal from the SERVER is an answer, not a fault of this door: it comes
 * back as `{ success: false, code, error }` in a 200, the way the drive
 * pickers answer, never as a 401/403 — the app reads those as "your session
 * ended". `code` is what the screen words; `error` is the backend's English.
 */

/** The most files one one-time import brings in (the drive doors' cap). */
const ONE_TIME_IMPORT_MAX_FILES = 500;
/** How long a one-time import may spend reading folders before it answers: it
 * runs inside the request, which a person is waiting on. */
const ONE_TIME_IMPORT_WALK_MAX_MS = 2 * 60 * 1_000;

function handleError<E extends OrgEnv>(
  c: Context<E>,
  error: unknown,
): Response {
  if (error instanceof SyncConfigError || error instanceof ProjectError) {
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  throw error;
}

const connectionBodySchema = z.object({
  baseUrl: z.string().min(1).max(2_000),
  username: z.string().min(1).max(255),
  password: z.string().min(1).max(1_024),
});

const selectionSchema = z.object({
  id: z.string().min(1).max(4_000),
  name: z.string().min(1).max(500),
  isFolder: z.boolean(),
  size: z.number().nonnegative().optional(),
});

const importBodySchema = z.object({
  selections: z.array(selectionSchema).min(1).max(100),
  importType: z.enum(['one-time', 'sync']),
  teamId: z.string().optional(),
  /** The hub folder the person had open; the import lands there. */
  destinationFolderId: z.string().min(1).optional(),
});

interface Failure {
  success: false;
  code: string;
  error: string;
  needsReauth?: boolean;
  /** The cap a refusal names (`TOO_MANY_FILES` of a one-time import). */
  limit?: number;
}

/** One answer for every failure of the lane: a server's refusal or a
 * connection that has to be made again. */
function failureOf(error: WebdavSourceError): Failure {
  return {
    success: false,
    code: error.code,
    error: error.message,
    ...(error.code === 'UNAUTHORIZED' ? { needsReauth: true } : {}),
  };
}

export function createWebdavSourceRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<OrgEnv> {
  const app = new Hono<OrgEnv>();
  app.use(
    requireSession(deps.auth),
    requireOrgMember(deps.sql),
    requireOrgAbility('write', 'knowledgeWrite'),
  );

  const refOf = (c: Context<OrgEnv>): WebdavConnectionRef => ({
    organizationId: c.get('orgId'),
    userId: c.get('sessionBundle').user.id,
  });

  /** The member's connection, or the answer to give when there is none. */
  const sessionFor = async (
    c: Context<OrgEnv>,
  ): Promise<
    | { ok: true; session: WebdavSession }
    | {
        ok: false;
        failure: Failure & { code: 'NOT_CONNECTED' | 'HOST_REFUSED' };
      }
  > => {
    const resolved = await resolveWebdavSession(deps.sql, refOf(c));
    if (resolved.success) return { ok: true, session: resolved.session };
    return {
      ok: false,
      failure: {
        success: false,
        code: resolved.needsReauth === true ? 'NOT_CONNECTED' : 'HOST_REFUSED',
        error: resolved.error,
        ...(resolved.needsReauth === true ? { needsReauth: true } : {}),
      },
    };
  };

  /** What the server's root says of the saved password: `null` when it
   * accepts it, else why it does not. */
  const rootRefusal = async (
    session: WebdavSession,
  ): Promise<WebdavSourceError | null> => {
    try {
      await probeConnection(session);
      return null;
    } catch (error) {
      if (error instanceof WebdavSourceError) return error;
      throw error;
    }
  };

  /** What a server's refusal does to the connection: a refused password
   * marks it for reconnecting, so the screen and the syncs say so too. A 401
   * below the root is not yet that — Apache answers it, not a 403, to an
   * account it knows that lacks a folder's permission — so the root is asked
   * before a member who only browsed into a closed folder is sent to type a
   * password that was right. */
  const failWith = async (
    c: Context<OrgEnv>,
    error: unknown,
    session: WebdavSession,
  ): Promise<Failure> => {
    if (!(error instanceof WebdavSourceError)) throw error;
    if (error.code !== 'UNAUTHORIZED') return failureOf(error);
    const root = await rootRefusal(session);
    if (root === null) {
      return failureOf(
        new WebdavSourceError(
          'FORBIDDEN',
          'The server refused access to this folder. The account may lack permission for it.',
        ),
      );
    }
    if (root.code !== 'UNAUTHORIZED') return failureOf(root);
    await markWebdavNeedsReauth(deps.sql, refOf(c));
    return failureOf(error);
  };

  // ------------------------------------------------------------ connection

  app.get('/connection', async (c) =>
    c.json(await readWebdavConnection(deps.sql, refOf(c))),
  );

  /** Prove the address and password against the server, then keep them. A
   * wrong password or an address that is no WebDAV server is never saved. */
  app.put('/connection', async (c) => {
    const body = connectionBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return invalidBodyResponse(c, body.error);
    const limited = await chargeOrgRateLimit(
      deps.sql,
      c,
      'external:webdav-source-list',
      c.get('orgId'),
    );
    if (limited !== null) return limited;
    try {
      const baseUrl = normalizeBaseUrl(body.data.baseUrl);
      const { operatorAllowed } = checkWebdavSourceHost(baseUrl);
      await probeConnection({
        baseUrl,
        authorization: basicAuthorization(
          body.data.username,
          body.data.password,
        ),
        operatorAllowed,
      });
      const saved = await saveWebdavConnection(deps.sql, {
        ...refOf(c),
        baseUrl,
        username: body.data.username,
        password: body.data.password,
      });
      return c.json({
        success: true,
        accountLabel: saved.accountLabel,
        baseUrl,
      });
    } catch (error) {
      if (error instanceof WebdavSourceError) {
        // A refused password here is the member typing it wrong, not a saved
        // connection going stale: nothing to mark.
        return c.json(failureOf(error));
      }
      throw error;
    }
  });

  app.delete('/connection', async (c) => {
    await revokeWebdavConnection(deps.sql, refOf(c));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- browse

  /** One folder of the server: its folders and files, folders first. An
   * absent `folderId` is the server's root. Each item carries the stable id
   * its server gave it (`remoteId`), when it gave one: unlike the path in
   * `id`, that survives a rename on the server. */
  app.post('/list-files', async (c) => {
    const body = z
      .object({ folderId: z.string().min(1).max(4_000).optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return invalidBodyResponse(c, body.error);
    const limited = await chargeOrgRateLimit(
      deps.sql,
      c,
      'external:webdav-source-list',
      c.get('orgId'),
    );
    if (limited !== null) return limited;
    const resolved = await sessionFor(c);
    if (!resolved.ok) return c.json(resolved.failure);
    const { session } = resolved;
    let path = '/';
    if (body.data.folderId !== undefined) {
      const own = ownItemPath(session, body.data.folderId);
      if (own === null) {
        return c.json({
          success: false,
          code: 'CONNECTION_MOVED',
          error: 'That folder belongs to another server address.',
        });
      }
      path = own;
    }
    try {
      const entries = await listFolder(session, path, { ids: true });
      const items = entries
        .map((entry) => {
          const item: {
            id: string;
            name: string;
            size: number;
            isFolder: boolean;
            mimeType?: string;
            lastModified?: number;
            remoteId?: string;
          } = {
            id: webdavItemId(session.baseUrl, entry.path),
            name: entry.name,
            size: entry.size,
            isFolder: entry.isCollection,
          };
          if (entry.contentType !== undefined)
            item.mimeType = entry.contentType;
          if (entry.fileId !== undefined) item.remoteId = entry.fileId;
          if (entry.modifiedAt !== undefined) {
            item.lastModified = entry.modifiedAt;
          }
          return item;
        })
        .sort(
          (a, b) =>
            Number(b.isFolder) - Number(a.isFolder) ||
            a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
        );
      return c.json({
        success: true,
        folder: {
          id: webdavItemId(session.baseUrl, path),
          name: path === '/' ? '' : baseName(path),
          path,
        },
        items,
      });
    } catch (error) {
      return c.json(await failWith(c, error, session));
    }
  });

  // ---------------------------------------------------------------- import

  /**
   * One-time import, or the start of a sync. A one-time import expands
   * the picked folders on the server and brings the files in before it
   * answers (bounded to {@link ONE_TIME_IMPORT_MAX_FILES}). A sync import
   * only registers what is to be kept in sync — the config rows and the
   * folders they fill — and queues the first run: a NAS folder may hold
   * thousands of files, and an HTTP request is no place to read them.
   */
  app.post('/import', async (c) => {
    const body = importBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return invalidBodyResponse(c, body.error);
    const limited = await chargeOrgRateLimit(
      deps.sql,
      c,
      'external:webdav-source-read',
      c.get('orgId'),
    );
    if (limited !== null) return limited;
    const empty = {
      results: [],
      totalFiles: body.data.selections.length,
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };
    const resolved = await sessionFor(c);
    if (!resolved.ok) {
      return c.json({ ...empty, ...resolved.failure });
    }
    const { session } = resolved;
    const picked: {
      id: string;
      path: string;
      name: string;
      isFolder: boolean;
      size: number;
    }[] = [];
    for (const selection of body.data.selections) {
      const path = ownItemPath(session, selection.id);
      if (path === null) {
        return c.json({
          ...empty,
          success: false,
          code: 'CONNECTION_MOVED',
          error: 'A selected item belongs to another server address.',
        });
      }
      picked.push({
        id: selection.id,
        path,
        name: selection.name,
        isFolder: selection.isFolder,
        size: selection.size ?? 0,
      });
    }
    const audience = await resolveImportAudience(deps.sql, c, body.data);
    if (!audience.ok) return audience.response;
    const { destination, teamId } = audience;
    const orgId = c.get('orgId');
    const userId = c.get('sessionBundle').user.id;
    const importDeps = createWebdavImportDeps(deps.sql, orgId);

    if (body.data.importType === 'sync') {
      // Each item is asked of the server with THIS member's own connection
      // before anything is registered. An item id is only an address and is
      // easily written; a sync takes over the one that exists for the same
      // item, and runs from then on under this member's account — so it is
      // never registered for a path this account cannot read, and its kind
      // is the server's word, not the request's.
      const kinds = new Map<string, boolean>();
      try {
        for (const item of picked) {
          kinds.set(
            item.id,
            (await statEntry(session, item.path)).isCollection,
          );
        }
      } catch (error) {
        return c.json({ ...empty, ...(await failWith(c, error, session)) });
      }
      // A project's sync holds its server folder and everything inside it, for
      // the project's readers alone: the library neither takes the same folder
      // nor one that holds or sits inside it, since its run would mirror those
      // files again for everyone who reads the library (a project made
      // without its folder's id would meet them as one document and leave
      // every one failed). Refused before anything is registered.
      for (const item of picked) {
        const overlapping = await findOverlappingWebdavSync(deps.sql, {
          organizationId: orgId,
          baseUrl: session.baseUrl,
          remotePath: item.path,
          projectsOnly: true,
        });
        if (overlapping !== null) {
          return c.json({
            ...empty,
            success: false,
            code: 'SYNC_CONFIG_CONFLICT',
            error: `"${item.name}" is, holds or sits inside a folder that a project keeps in sync. A file is mirrored once per organization, so a server folder is synced once.`,
          });
        }
      }
      // The sync's hub path carries the destination, so the engine, which
      // runs without one, files into the same folders the first run did.
      const destinationPath =
        destination === null
          ? null
          : await buildHubFolderPath(deps.sql, orgId, destination.id);
      let queued = 0;
      for (const item of picked) {
        const isFolder = kinds.get(item.id) ?? item.isFolder;
        const itemPath =
          destinationPath === null
            ? item.name
            : `${destinationPath}/${item.name}`;
        const configId = await importDeps.upsertSyncConfig({
          itemType: isFolder ? 'folder' : 'file',
          itemId: item.id,
          itemName: item.name,
          itemPath,
          organizationId: orgId,
          userId,
          ...(teamId !== undefined ? { teamId } : {}),
          targetBucket: 'documents',
          storagePrefix: `${orgId}/${itemPath}`,
        });
        if (configId === null) continue;
        if (isFolder) {
          // The sync root exists from the moment its config does — the row a
          // person stops the sync from — whatever the first run finds.
          await importDeps.getOrCreateFolderPath(
            orgId,
            itemPath.split('/'),
            userId,
            teamId,
          );
        }
        await addJobInTx(
          deps.sql,
          'webdav.sync_config',
          { organizationId: orgId, configId },
          { singletonKey: `webdav-sync-${configId}` },
        );
        queued += 1;
      }
      return c.json({
        ...empty,
        success: true,
        successCount: queued,
        queued,
      });
    }

    // One-time: expand the folders, then import what they hold.
    const items: ImportItem[] = [];
    try {
      for (const item of picked) {
        if (!item.isFolder) {
          items.push({
            id: item.id,
            name: item.name,
            size: item.size,
            relativePath: item.name,
            isDirectlySelected: true,
          });
          continue;
        }
        const room = ONE_TIME_IMPORT_MAX_FILES - items.length;
        for (const file of await walkTree(session, item.path, {
          maxFiles: room,
          maxMs: ONE_TIME_IMPORT_WALK_MAX_MS,
        })) {
          items.push({
            id: webdavItemId(session.baseUrl, file.entry.path),
            name: file.entry.name,
            size: file.entry.size,
            relativePath: `${item.name}/${file.relativePath}`,
            isDirectlySelected: false,
            selectedParentId: item.id,
            selectedParentName: item.name,
            selectedParentPath: item.name,
          });
          if (items.length > ONE_TIME_IMPORT_MAX_FILES) {
            return c.json({
              ...empty,
              success: false,
              code: 'TOO_MANY_FILES',
              limit: ONE_TIME_IMPORT_MAX_FILES,
              error: `A one-time import brings in at most ${ONE_TIME_IMPORT_MAX_FILES} files. Select fewer, or keep the folder in sync instead.`,
            });
          }
        }
      }
    } catch (error) {
      const failure = await failWith(c, error, session);
      return c.json({
        ...empty,
        ...failure,
        // A tree too big for one-time is told with the cap that applies to it.
        ...(failure.code === 'TOO_MANY_FILES'
          ? { limit: ONE_TIME_IMPORT_MAX_FILES }
          : {}),
      });
    }
    const result = await importFilesFrom(
      WEBDAV_SOURCE,
      {
        items,
        organizationId: orgId,
        importType: 'one-time',
        ...(teamId !== undefined ? { teamId } : {}),
        ...(destination !== null
          ? { destinationFolderId: destination.id }
          : {}),
        token: encodeSession(session),
        userId,
      },
      {
        ...importDeps,
        // The connection again before each file, so one disconnected or
        // refused mid-import stops the import there and keeps what is done.
        resolveToken: async ({ forceRefresh }) => {
          const again = await resolveWebdavSession(deps.sql, refOf(c));
          if (!again.success) {
            return {
              success: false,
              error: again.error,
              ...(again.needsReauth === true ? { needsReauth: true } : {}),
            };
          }
          if (!forceRefresh) {
            return { success: true, token: encodeSession(again.session) };
          }
          // The server refused the saved password for a file. Asking the
          // saved connection again cannot change that, but the root can say
          // whether it is the password or only this file's permission: a
          // refused password ends the import here and marks the connection;
          // a refused file is that file's failure, and the rest go on.
          const root = await rootRefusal(again.session);
          if (root === null) {
            return {
              success: false,
              error: 'The server refused access to this file.',
            };
          }
          if (root.code !== 'UNAUTHORIZED') {
            return { success: false, error: root.message };
          }
          await markWebdavNeedsReauth(deps.sql, refOf(c));
          return {
            success: false,
            error: WEBDAV_RECONNECT_SENTENCE,
            needsReauth: true,
          };
        },
      },
    );
    // The connection ended part-way (disconnected, or the server stopped
    // accepting the password): the files before it stay, and the answer says
    // so in a code the screen words, beside the English sentence.
    if (result.error !== undefined) {
      return c.json({ ...result, code: 'NOT_CONNECTED', needsReauth: true });
    }
    return c.json(result);
  });

  /** Stop a sync; already-imported documents stay. A project's sync is a
   * change to that project, so it takes the right to change it. */
  app.post('/sync-configs/:id/cancel', async (c) => {
    try {
      await assertMayStopWebdavSync(
        deps.sql,
        await getProjectAuthContext(
          deps.sql,
          {
            organizationId: c.get('orgId'),
            userId: c.get('sessionBundle').user.id,
            role: c.get('orgMember').role,
          },
          c.get('sessionBundle').user.email,
        ),
        c.req.param('id'),
      );
      await cancelSyncConfig(deps.sql, c.get('orgId'), c.req.param('id'));
      return c.json({ ok: true });
    } catch (error) {
      return handleError(c, error);
    }
  });

  return app;
}
