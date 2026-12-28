import { transactSerializable } from '@tale/shared/db/serializable';
import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';

import type { Auth } from '../../auth/auth.ts';
import { requireOrgMember, type OrgEnv } from '../../auth/org.ts';
import { requireSession } from '../../auth/session.ts';
import { invalidBodyResponse } from '../../lib/invalid-body-response.ts';
import { purgeIncompleteResponse } from '../../lib/purge-incomplete-response.ts';
import { rateLimitedResponse } from '../../lib/rate-limit-response.ts';
import {
  checkOrganizationRateLimit,
  RateLimitExceededError,
} from '../../lib/rate-limit.ts';
import { deleteFolderCascade, DocumentError } from '../documents/service.ts';
import {
  syncRagDocumentScope,
  syncRagFolderSubtree,
} from '../knowledge/service.ts';
import { LegalHoldError } from '../legal_holds/service.ts';
import { loadSyncHealthIndex } from '../onedrive/sync-health.ts';
import {
  getProjectAuthContext,
  ProjectError,
  type ProjectAuthContext,
} from '../projects/service.ts';
import { PurgeIncompleteError } from '../retention/service.ts';
import { buildHubFolderPath, hubPathsOverlap } from './paths.ts';
import {
  createFolder,
  decorateProjectFolders,
  FolderError,
  getFolderBreadcrumb,
  getFolderView,
  getProjectSync,
  listFolders,
  renameFolder,
  updateFolderTeams,
} from './service.ts';

const createSchema = z.object({
  name: z.string().min(1).max(200),
  parentId: z.string().optional(),
  /** The audience; empty or absent = organization-wide. */
  teamIds: z.array(z.string().min(1)).max(64).optional(),
  /** @deprecated The single-team spelling of `teamIds`; still accepted. */
  teamId: z.string().optional(),
  projectId: z.string().optional(),
});

function handleError<E extends OrgEnv>(
  c: Context<E>,
  error: unknown,
): Response {
  if (error instanceof FolderError || error instanceof ProjectError) {
    return c.json({ error: error.code }, error.status);
  }
  if (error instanceof DocumentError || error instanceof LegalHoldError) {
    // The delete cascade surfaces document-side refusals (protected
    // records, legal holds) with their message intact.
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  if (error instanceof RateLimitExceededError) {
    return rateLimitedResponse(c, error);
  }
  if (error instanceof PurgeIncompleteError) {
    return purgeIncompleteResponse(c, error);
  }
  throw error;
}

/** /api/app/folders — the Document Hub tree. */
export function createFolderRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<OrgEnv> {
  const app = new Hono<OrgEnv>();
  app.use(requireSession(deps.auth), requireOrgMember(deps.sql));

  const authCtx = (c: Context<OrgEnv>): Promise<ProjectAuthContext> =>
    getProjectAuthContext(
      deps.sql,
      {
        organizationId: c.get('orgId'),
        userId: c.get('sessionBundle').user.id,
        role: c.get('orgMember').role,
      },
      c.get('sessionBundle').user.email,
    );

  app.get('/', async (c) => {
    try {
      const auth = await authCtx(c);
      const parentParam = c.req.query('parentId');
      const projectId = c.req.query('projectId');
      const parentId =
        parentParam !== undefined ? parentParam || null : undefined;
      const folders = await listFolders(deps.sql, auth, {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      });
      // A project's folders carry what its own sync says (one sync per
      // project): the folder it fills with its health, everything at, inside
      // or above it as the sync's to keep.
      if (projectId !== undefined) {
        return c.json({
          folders: await decorateProjectFolders(
            deps.sql,
            auth.organizationId,
            projectId,
            folders,
          ),
        });
      }
      // Hub rows carry their sync config (path-keyed): the id powers "stop
      // syncing" and the delete warning, the health flags a sync that stopped
      // working — an `error` config is still a synced folder, and the one
      // the row must say something about.
      const syncByPath = (
        await loadSyncHealthIndex(deps.sql, auth.organizationId)
      ).byPath;
      const basePath =
        syncByPath.size > 0 && parentId != null
          ? await buildHubFolderPath(deps.sql, auth.organizationId, parentId)
          : null;
      const syncedPaths = [...syncByPath.keys()];
      return c.json({
        folders: folders.map((folder) => {
          if (syncByPath.size === 0) return folder;
          const path =
            basePath !== null ? `${basePath}/${folder.name}` : folder.name;
          const sync = syncByPath.get(path);
          // At, inside or above a synced folder the sync decides the name,
          // so the row offers no rename (the server refuses one too).
          const inSyncedTree = syncedPaths.some((synced) =>
            hubPathsOverlap(path, synced),
          );
          if (sync !== undefined) {
            return Object.assign(folder, {
              syncConfigId: sync.configId,
              sync,
              inSyncedTree,
            });
          }
          return inSyncedTree
            ? Object.assign(folder, { inSyncedTree })
            : folder;
        }),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  /** How a project's sync is doing — the project's, since its files sit at
   * the project's root with no folder of their own to carry it. `null` when
   * the project has no sync that is syncing. */
  app.get('/project-sync', async (c) => {
    const projectId = c.req.query('projectId');
    if (projectId === undefined || projectId === '') {
      return c.json({ error: 'PROJECT_ID_REQUIRED' }, 400);
    }
    try {
      const auth = await authCtx(c);
      return c.json({
        sync: await getProjectSync(deps.sql, auth, projectId),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.get('/:folderId', async (c) => {
    try {
      const auth = await authCtx(c);
      return c.json({
        folder: await getFolderView(deps.sql, auth, c.req.param('folderId')),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post('/:folderId/teams', async (c) => {
    const body = z
      .object({ teamIds: z.array(z.string().min(1)).max(64) })
      .safeParse(await c.req.json());
    if (!body.success) {
      return invalidBodyResponse(c, body.error);
    }
    try {
      const auth = await authCtx(c);
      await checkOrganizationRateLimit(
        deps.sql,
        'folder:mutate',
        auth.organizationId,
      );
      const touched = await transactSerializable(deps.sql, (tx) =>
        updateFolderTeams(tx, auth, {
          folderId: c.req.param('folderId'),
          teamIds: body.data.teamIds,
        }),
      );
      // The cascade re-scoped these documents — re-stamp their corpus rows
      // (retrieval filters on team scope; scope-only, no re-embed).
      for (const doc of touched) {
        await syncRagDocumentScope(deps.sql, auth.organizationId, doc.id);
      }
      return c.json({ ok: true });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.get('/:folderId/breadcrumb', async (c) => {
    try {
      const auth = await authCtx(c);
      return c.json({
        breadcrumb: await getFolderBreadcrumb(
          deps.sql,
          auth,
          c.req.param('folderId'),
        ),
      });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post('/', async (c) => {
    const body = createSchema.safeParse(await c.req.json());
    if (!body.success) {
      return invalidBodyResponse(c, body.error);
    }
    try {
      const auth = await authCtx(c);
      await checkOrganizationRateLimit(
        deps.sql,
        'folder:mutate',
        auth.organizationId,
      );
      const folderId = await transactSerializable(deps.sql, (tx) =>
        createFolder(tx, auth, body.data),
      );
      return c.json({ folderId });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.post('/:folderId/rename', async (c) => {
    const body = z
      .object({ name: z.string().min(1).max(200) })
      .safeParse(await c.req.json());
    if (!body.success) {
      return invalidBodyResponse(c, body.error);
    }
    try {
      const auth = await authCtx(c);
      await checkOrganizationRateLimit(
        deps.sql,
        'folder:mutate',
        auth.organizationId,
      );
      await transactSerializable(deps.sql, (tx) =>
        renameFolder(tx, auth, c.req.param('folderId'), body.data.name),
      );
      // Every document beneath now has a new path; the corpus copies it
      // (folder-scoped search matches on it) — re-stamp after commit.
      await syncRagFolderSubtree(
        deps.sql,
        auth.organizationId,
        c.req.param('folderId'),
      );
      return c.json({ ok: true });
    } catch (error) {
      return handleError(c, error);
    }
  });

  app.delete('/:folderId', async (c) => {
    try {
      const auth = await authCtx(c);
      await checkOrganizationRateLimit(
        deps.sql,
        'folder:mutate',
        auth.organizationId,
      );
      // Cascade delete (0.4 contract): hold + protected-record pre-walks,
      // sync deactivation, descendant document purge, then the subtree.
      await deleteFolderCascade(deps.sql, auth, c.req.param('folderId'), {
        refuseSyncedProjectTree: true,
      });
      return c.json({ ok: true });
    } catch (error) {
      return handleError(c, error);
    }
  });

  return app;
}
