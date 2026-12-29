import { transactSerializable } from '@tale/shared/db/serializable';
import { Hono } from 'hono';
import type { Sql } from 'postgres';

import type { OrganizationCapabilities } from '../../../lib/shared/constants/organization-creation.ts';
import { SESSION_ORGANIZATION_MESSAGE } from '../../../lib/shared/constants/session-authority.ts';
import { isRecord } from '../../../lib/utils/type-utils.ts';
import type { Auth } from '../../auth/auth.ts';
import {
  MembershipError,
  requireOrganizationMember,
} from '../../auth/membership.ts';
import {
  organizationCreationRefusal,
  parseOrganizationCreators,
} from '../../auth/organization-creation-gate.ts';
import {
  sessionAllowsOrganization,
  sessionOrganizationId,
} from '../../auth/session-authority.ts';
import { requireSession, type AuthEnv } from '../../auth/session.ts';
import { notifyUser } from '../collab/service.ts';
import { LegalHoldError } from '../legal_holds/service.ts';
import { hasAnyOrganizations } from './has-any-organizations.ts';
import {
  deleteOrganization,
  getOrganization,
  legacyAutomationHoldError,
  listUserOrganizations,
  OrganizationError,
  recordOrgSwitch,
} from './service.ts';

/** The personal row an owner or admin gets when a member asks for credits. */
export const USAGE_CREDITS_REQUESTED_NOTIFICATION_TYPE =
  'usage_credits_requested';

/**
 * /api/app/organizations — app-side org semantics. Better Auth's org plugin
 * owns create/update/invitations on /api/auth/organization/*; these routes
 * carry the reads and doors around them, and the deletion door itself. Org
 * scope comes from the path param and is membership-checked per handler
 * (`requireOrgMember`'s query-param convention doesn't fit the /:id shape).
 */
export function createOrganizationRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.use(requireSession(deps.auth));

  // The caller's own memberships (the org picker / boot resolution).
  app.get('/', async (c) => {
    const scope = sessionOrganizationId(c.get('sessionBundle').session);
    const organizations = await listUserOrganizations(
      deps.sql,
      c.get('sessionBundle').user.id,
    );
    return c.json({
      organizations:
        scope === null
          ? organizations
          : organizations.filter(
              (organization) => organization.organizationId === scope,
            ),
    });
  });

  // Whether THIS caller may open a new organization: the operator's creator
  // list (TALE_ORGANIZATION_CREATORS) judged by the same gate that refuses
  // `/api/auth/organization/create`, so the UI shows the create door exactly
  // when the door would answer. A refusal says why, so the app can tell the
  // reasons apart. A managed deployment that declares no creators still
  // answers this at its edge with `{"canCreate":false}`, without a reason.
  app.get('/capabilities', async (c) => {
    const { session, user } = c.get('sessionBundle');
    const reason =
      sessionOrganizationId(session) !== null
        ? 'session_bound'
        : await organizationCreationRefusal({
            overHttp: true,
            email: user.email,
            creators: parseOrganizationCreators(process.env),
            deploymentHasOrganizations: () => hasAnyOrganizations(deps.sql),
          });
    const capabilities: OrganizationCapabilities =
      reason === null ? { canCreate: true } : { canCreate: false, reason };
    return c.json(capabilities, 200, { 'cache-control': 'no-store' });
  });

  app.use('/:id/*', async (c, next) => {
    if (
      !sessionAllowsOrganization(
        c.get('sessionBundle').session,
        c.req.param('id') ?? '',
      )
    ) {
      return c.json(
        { code: 'ORG_FORBIDDEN', error: SESSION_ORGANIZATION_MESSAGE },
        403,
      );
    }
    return next();
  });
  app.use('/:id', async (c, next) => {
    if (
      !sessionAllowsOrganization(
        c.get('sessionBundle').session,
        c.req.param('id') ?? '',
      )
    ) {
      return c.json(
        { code: 'ORG_FORBIDDEN', error: SESSION_ORGANIZATION_MESSAGE },
        403,
      );
    }
    return next();
  });

  app.get('/:id', async (c) => {
    const organizationId = c.req.param('id');
    const userId = c.get('sessionBundle').user.id;
    try {
      await requireOrganizationMember(deps.sql, organizationId, userId);
    } catch (error) {
      if (error instanceof MembershipError) {
        return c.json({ error: error.code }, 403);
      }
      throw error;
    }
    return c.json({
      organization: await getOrganization(deps.sql, organizationId),
    });
  });

  // Budget banner: ask for more usage credits. The request goes to the
  // people who can grant them — the organization's owners and admins, one
  // personal row each — never to the org-wide bell every member reads, which
  // announced one member's exhausted budget to all of their colleagues.
  app.post('/:id/request-credits', async (c) => {
    const organizationId = c.req.param('id');
    const userId = c.get('sessionBundle').user.id;
    try {
      await requireOrganizationMember(deps.sql, organizationId, userId);
    } catch (error) {
      if (error instanceof MembershipError) {
        return c.json({ ok: false }, 403);
      }
      throw error;
    }
    const session = c.get('sessionBundle');
    const recipients = await deps.sql<{ userId: string }[]>`
      SELECT "userId" FROM "member"
      WHERE "organizationId" = ${organizationId}
        AND "role" IN ('owner', 'admin')
        AND "userId" <> ${userId}
    `;
    // Nobody else can grant credits (the requester is the only admin):
    // there is no one to tell, so the banner must not claim it asked.
    if (recipients.length === 0) return c.json({ ok: false });
    await deps.sql.begin(async (tx) => {
      for (const recipient of recipients) {
        await notifyUser(tx, {
          userId: recipient.userId,
          organizationId,
          type: USAGE_CREDITS_REQUESTED_NOTIFICATION_TYPE,
          titleKey: 'usageCreditsRequested',
          bodyKey: 'usageCreditsRequestedBody',
          // `budgets` opens the budget rules, where the credits are granted.
          params: {
            name: session.user.name || session.user.email || 'A member',
            budgets: true,
          },
          // The requester is the subject: a repeated request rewrites the
          // unread row instead of stacking a second one.
          resourceType: 'member',
          resourceId: userId,
          actorType: 'user',
          actorId: userId,
        });
      }
    });
    return c.json({ ok: true });
  });

  app.post('/:id/record-switch', async (c) => {
    const organizationId = c.req.param('id');
    const session = c.get('sessionBundle');
    try {
      const member = await requireOrganizationMember(
        deps.sql,
        organizationId,
        session.user.id,
      );
      await transactSerializable(deps.sql, (tx) =>
        recordOrgSwitch(
          tx,
          {
            userId: session.user.id,
            email: session.user.email,
            role: member.role,
          },
          organizationId,
        ),
      );
    } catch (error) {
      if (error instanceof MembershipError) {
        return c.json({ error: error.code }, 403);
      }
      throw error;
    }
    return c.json({ ok: true });
  });

  // The ONE deletion door (Better Auth's `/organization/delete` is disabled):
  // guards, audit, cascade, Better Auth rows and the cleanup job commit as
  // one serializable transaction — a refusal or a failure leaves the
  // organization exactly as it was.
  app.post('/:id/delete', async (c) => {
    const organizationId = c.req.param('id');
    const session = c.get('sessionBundle');
    // `confirmName`: the organization's name typed back — the door refuses
    // a body without it (`ORG_CONFIRM_NAME_MISMATCH`, 400).
    const body: unknown = await c.req.json().catch(() => null);
    const confirmName =
      isRecord(body) && typeof body.confirmName === 'string'
        ? body.confirmName
        : '';
    try {
      const result = await transactSerializable(deps.sql, (tx) =>
        deleteOrganization(
          tx,
          { userId: session.user.id, email: session.user.email },
          organizationId,
          confirmName,
        ),
      );
      return c.json(result);
    } catch (error) {
      // A cutover can race the preflight. Its trigger rolls back the whole
      // transaction; report the same conflict without exposing SQL details.
      if (isRecord(error) && error.code === 'P7502') {
        const blocked = legacyAutomationHoldError();
        return c.json(
          { error: blocked.code, message: blocked.message },
          blocked.status,
        );
      }
      if (error instanceof OrganizationError) {
        return c.json(
          { error: error.code, message: error.message },
          error.status,
        );
      }
      if (error instanceof LegalHoldError) {
        return c.json(
          { error: error.code, message: error.message },
          error.status,
        );
      }
      if (error instanceof MembershipError) {
        return c.json({ error: error.code, message: error.message }, 403);
      }
      throw error;
    }
  });

  return app;
}
