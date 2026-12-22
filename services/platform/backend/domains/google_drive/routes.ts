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
import { importFiles } from '../../core/google_drive/import_files.ts';
import { listFiles } from '../../core/google_drive/list_files.ts';
import { invalidBodyResponse } from '../../lib/invalid-body-response.ts';
import { chargeOrgRateLimit } from '../../lib/rate-limit-response.ts';
import { resolveImportAudience } from '../cloud_import/import-audience.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import {
  cancelSyncConfig,
  createGoogleDriveImportDeps,
  resolveDriveTokenForUser,
} from './service.ts';

/**
 * /api/app/google-drive — the Knowledge Google Drive browse + import
 * surface (the 0.4 `google_drive/actions` + `mutations.cancelSyncConfig`).
 * The whole surface exists to write Knowledge documents, so it sits behind
 * `knowledgeWrite` — the same gate the cloud-import OAuth start enforces and
 * the UI hides the import behind. Tokens are grant-only and never reach the
 * client. Native Google Workspace files are excluded by the reused listers.
 * The org-wide vendor budgets mirror the OneDrive twin's and answer a 429
 * with Retry-After when spent.
 */

function handleError<E extends OrgEnv>(
  c: Context<E>,
  error: unknown,
): Response {
  if (error instanceof SyncConfigError) {
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  throw error;
}

const importItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  size: z.number(),
  relativePath: z.string().optional(),
  isDirectlySelected: z.boolean().optional(),
  selectedParentId: z.string().optional(),
  selectedParentName: z.string().optional(),
  selectedParentPath: z.string().optional(),
});

const importBodySchema = z.object({
  items: z.array(importItemSchema).min(1).max(500),
  importType: z.enum(['one-time', 'sync']),
  teamId: z.string().optional(),
  /** The hub folder the person had open; the import lands there. */
  destinationFolderId: z.string().min(1).optional(),
});

export function createGoogleDriveRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<OrgEnv> {
  const app = new Hono<OrgEnv>();
  app.use(
    requireSession(deps.auth),
    requireOrgMember(deps.sql),
    requireOrgAbility('write', 'knowledgeWrite'),
  );

  const tokenFor = async (
    c: Context<OrgEnv>,
    options: { forceRefresh?: boolean } = {},
  ) =>
    resolveDriveTokenForUser(
      deps.sql,
      {
        organizationId: c.get('orgId'),
        userId: c.get('sessionBundle').user.id,
      },
      options,
    );

  /**
   * A listing under the member's grant. When the provider refuses the token
   * (401) — access removed at the provider ends it while the stored expiry
   * still counts it live — the grant is refreshed once: a grant that cannot
   * be refreshed answers its own sentence, which the picker (and an
   * import's folder walk) hands to the connect dialog; one that can is
   * listed again with the new token.
   */
  const listUnderGrant = async <
    T extends { success: boolean; unauthorized?: boolean },
  >(
    c: Context<OrgEnv>,
    list: (token: string) => Promise<T>,
  ): Promise<T | { success: false; error: string }> => {
    const token = await tokenFor(c);
    if (!token.success) return { success: false, error: token.error };
    const listed = await list(token.token);
    if (listed.success || listed.unauthorized !== true) return listed;
    const renewed = await tokenFor(c, { forceRefresh: true });
    if (!renewed.success) return { success: false, error: renewed.error };
    return list(renewed.token);
  };

  app.post('/list-files', async (c) => {
    const body = z
      .object({
        folderId: z.string().optional(),
        search: z.string().optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return invalidBodyResponse(c, body.error);
    const limited = await chargeOrgRateLimit(
      deps.sql,
      c,
      'external:google-drive-list',
      c.get('orgId'),
    );
    if (limited !== null) return limited;
    return c.json(
      await listUnderGrant(c, (token) =>
        listFiles(token, body.data.folderId, body.data.search),
      ),
    );
  });

  /** One-time or sync import through the REUSED 0.4 pipeline. A "sync"
   *  import registers the sync configs the pg-boss engine keeps fresh. */
  app.post('/import', async (c) => {
    const body = importBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return invalidBodyResponse(c, body.error);
    const limited = await chargeOrgRateLimit(
      deps.sql,
      c,
      'external:google-drive-read',
      c.get('orgId'),
    );
    if (limited !== null) return limited;
    const token = await tokenFor(c);
    if (!token.success) {
      return c.json({
        success: false,
        results: [],
        totalFiles: body.data.items.length,
        successCount: 0,
        failedCount: 0,
        skippedCount: 0,
        error: token.error,
      });
    }
    // Where the import lands and who may read it: the answer every drive's
    // import door gives (`resolveImportAudience`).
    const audience = await resolveImportAudience(deps.sql, c, body.data);
    if (!audience.ok) return audience.response;
    const { destination, teamId: effectiveTeamId } = audience;
    const result = await importFiles(
      {
        items: body.data.items,
        organizationId: c.get('orgId'),
        importType: body.data.importType,
        ...(effectiveTeamId != null ? { teamId: effectiveTeamId } : {}),
        ...(destination !== null
          ? { destinationFolderId: destination.id }
          : {}),
        token: token.token,
        userId: c.get('sessionBundle').user.id,
      },
      {
        ...createGoogleDriveImportDeps(deps.sql, c.get('orgId')),
        // The grant again before each file, the check each listing makes,
        // so a grant revoked or expired mid-import stops the import there
        // and answers the grant's own sentence with the files done so far.
        resolveToken: ({ forceRefresh }) => tokenFor(c, { forceRefresh }),
      },
    );
    return c.json(result);
  });

  /** Stop a sync; already-imported documents stay. */
  app.post('/sync-configs/:id/cancel', async (c) => {
    try {
      await cancelSyncConfig(deps.sql, c.get('orgId'), c.req.param('id'));
      return c.json({ ok: true });
    } catch (error) {
      return handleError(c, error);
    }
  });

  return app;
}
