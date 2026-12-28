import type { Context } from 'hono';
import type { Sql } from 'postgres';

import type { OrgEnv } from '../../auth/org.ts';
import {
  assertTeamsAssignable,
  TeamAssignmentError,
} from '../../core/lib/audience.ts';
import {
  FolderError,
  loadHubImportDestination,
  type FolderRow,
} from '../folders/service.ts';
import { getProjectAuthContext } from '../projects/service.ts';

/**
 * Where an import lands and who may read it — the answer every drive's
 * import door gives before it brings a file in, held in one place so the
 * doors cannot drift apart.
 *
 * A destination is a write into that folder, so it answers to the same gate
 * an upload does; a team folder owns the scope of what lands inside it, so
 * its team wins over whatever the picker had selected; otherwise the picker's
 * team must be one the caller may assign (`assertTeamsAssignable`), the rule
 * an upload obeys.
 */
export type ImportAudience =
  | {
      ok: true;
      /** The hub folder the person had open, when they named one. */
      destination: FolderRow | null;
      /** The team the import stamps; absent for an organization-wide one. */
      teamId: string | undefined;
    }
  | { ok: false; response: Response };

export async function resolveImportAudience(
  sql: Sql,
  c: Context<OrgEnv>,
  body: {
    destinationFolderId?: string | undefined;
    teamId?: string | undefined;
  },
): Promise<ImportAudience> {
  const auth = await getProjectAuthContext(
    sql,
    {
      organizationId: c.get('orgId'),
      userId: c.get('sessionBundle').user.id,
      role: c.get('orgMember').role,
    },
    c.get('sessionBundle').user.email,
  );
  let destination: FolderRow | null = null;
  if (body.destinationFolderId !== undefined) {
    try {
      destination = await loadHubImportDestination(
        sql,
        auth,
        body.destinationFolderId,
      );
    } catch (error) {
      if (error instanceof FolderError) {
        return {
          ok: false,
          response: c.json({ error: error.code, message: error.message }, 403),
        };
      }
      throw error;
    }
  }
  let teamId: string | undefined;
  if (destination !== null && destination.teamTags.length > 0) {
    teamId = destination.teamTags[0];
  } else if (body.teamId !== undefined) {
    try {
      await assertTeamsAssignable(sql, auth, [body.teamId]);
      teamId = body.teamId;
    } catch (error) {
      if (error instanceof TeamAssignmentError) {
        return {
          ok: false,
          response: c.json(
            { error: error.code, message: error.message },
            error.status,
          ),
        };
      }
      throw error;
    }
  }
  return { ok: true, destination, teamId };
}
