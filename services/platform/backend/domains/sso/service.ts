import { sessionExpiryMs } from '@tale/shared/utils/session-idle';
import { generateId } from 'better-auth';
import type { Sql } from 'postgres';

import { mapEntraRoleToPlatformRole } from '../../core/enterprise_sso/entra_id/role_mapping.ts';
import type {
  PlatformRole,
  SsoUserInfo,
} from '../../core/enterprise_sso/types.ts';
import { normalizeAuthEmail } from '../../core/lib/auth/normalize_auth_email.ts';
import { anchorTwoFactorGraceOnSignIn } from '../two_factor/service.ts';
import { resolveProvisioning } from './config.ts';
import { isDisabledSeat } from './seat.ts';
import { syncTeamsFromGroupLinks } from './team-sync.ts';

/**
 * SSO storage + login orchestration — the 0.5 twin of
 * `enterprise_sso/{find_or_create_sso_user,create_user_session,handle_sso_login}.ts`:
 * the SAME choreography, written straight onto the Better Auth tables
 * ("user"/"account"/"member"/"session") instead of the Convex component
 * adapter. The 0.4 memberMirror / teamMemberMirror caches existed only for
 * the Convex runtime split (rule 5) — 0.5 reads the tables directly, so no
 * mirror is maintained.
 */

// ---------------------------------------------------------------- users

export interface FindOrCreateSsoUserArgs {
  email: string;
  emailVerified?: boolean;
  name: string;
  externalId: string;
  providerId: string;
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  scope?: string;
  organizationId: string;
  role: PlatformRole;
  /** Re-apply `role` on every login (IdP-authoritative roles). */
  syncRole?: boolean;
}

function toDate(ms: number | undefined): Date | null {
  return ms === undefined ? null : new Date(ms);
}

/**
 * Whether to overwrite an existing membership's role with the IdP-mapped role on
 * login. Only when "auto-assign roles from the IdP" is on (`syncRole`), never
 * for an `owner` (that would orphan the org) or a disabled seat (only an
 * explicit act restores it), and not for a no-op.
 */
export function shouldSyncMemberRole(
  syncRole: boolean | undefined,
  currentRole: string | undefined,
  newRole: string,
): boolean {
  return (
    Boolean(syncRole) &&
    currentRole !== 'owner' &&
    !isDisabledSeat(currentRole) &&
    currentRole !== newRole
  );
}

export interface FindOrCreateSsoUserResult {
  userId: string | null;
  isNewUser: boolean;
  /**
   * `existing_user_not_in_org`: the asserted email belongs to a user with NO
   * membership in the connection's org — the login is refused before any
   * write. Org admins self-serve their IdP config, so honouring the match
   * would let a hostile org's IdP assert any known email and walk away with
   * a session as that user (cross-org account takeover).
   *
   * `seat_disabled`: the person's seat in the org is disabled — refused
   * before any write too, whether or not roles sync [SSO-R29].
   */
  refusal?:
    | 'existing_user_not_in_org'
    | 'provider_identity_conflict'
    | 'seat_disabled';
}

/**
 * Find or create the user + provider account + org membership, under the
 * org-binding contract: an org's IdP may sign in users the org already has
 * (a `member` row — invited and accepted, SCIM-provisioned, or admin-added)
 * and may JIT-create users NEW to the deployment, but never attaches to an
 * existing user from outside the org. Token columns refresh on every login;
 * an existing membership's role syncs only under `syncRole` and never off
 * `owner` (that would orphan the org). A disabled seat signs nobody in.
 */
export async function findOrCreateSsoUser(
  sql: Sql,
  args: FindOrCreateSsoUserArgs,
): Promise<FindOrCreateSsoUserResult> {
  const email = normalizeAuthEmail(args.email);
  return sql.begin(async (tx) => {
    const now = new Date();
    // Serialize the immutable subject across replicas, including first login.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`sso-subject:${args.providerId}:${args.externalId}`}, 0))`;
    const boundAccounts = await tx<{ userId: string }[]>`
      SELECT "userId" FROM "account"
      WHERE "providerId" = ${args.providerId} AND "accountId" = ${args.externalId}
      LIMIT 1
    `;
    const users = await tx<{ id: string }[]>`
      SELECT "id" FROM "user" WHERE "email" = ${email} LIMIT 1 FOR UPDATE
    `;
    const existingUserId = users[0]?.id;
    if (boundAccounts[0] && boundAccounts[0].userId !== existingUserId) {
      return {
        userId: null,
        isNewUser: false,
        refusal: 'provider_identity_conflict' as const,
      };
    }

    if (existingUserId !== undefined) {
      // Membership gates EVERYTHING for an existing user — checked first,
      // inside the transaction, so a refusal writes nothing (no account
      // link, no auto-join, no session for the caller to mint). The row lock
      // makes a change of the seat wait for this sign-in or this sign-in for
      // it, so the role judged here is the role the writes below meet.
      const members = await tx<{ id: string; role: string }[]>`
        SELECT "id", "role" FROM "member"
        WHERE "organizationId" = ${args.organizationId}
          AND "userId" = ${existingUserId}
        LIMIT 1 FOR UPDATE
      `;
      const member = members[0];
      if (member === undefined) {
        return {
          userId: null,
          isNewUser: false,
          refusal: 'existing_user_not_in_org' as const,
        };
      }
      if (isDisabledSeat(member.role)) {
        return {
          userId: null,
          isNewUser: false,
          refusal: 'seat_disabled' as const,
        };
      }

      const accounts = await tx<{ id: string; accountId: string }[]>`
        SELECT "id", "accountId" FROM "account"
        WHERE "userId" = ${existingUserId}
          AND "providerId" = ${args.providerId}
        LIMIT 1
      `;
      const account = accounts[0];
      if (account && account.accountId !== args.externalId) {
        return {
          userId: null,
          isNewUser: false,
          refusal: 'provider_identity_conflict' as const,
        };
      }
      if (account === undefined) {
        await tx`
          INSERT INTO "account" (
            "id", "userId", "providerId", "accountId", "accessToken",
            "refreshToken", "accessTokenExpiresAt", "scope", "createdAt",
            "updatedAt"
          ) VALUES (
            gen_random_uuid(), ${existingUserId}, ${args.providerId},
            ${args.externalId}, ${args.accessToken},
            ${args.refreshToken ?? null},
            ${toDate(args.accessTokenExpiresAt)}, ${args.scope ?? null},
            ${now}, ${now}
          )
        `;
      } else {
        await tx`
          UPDATE "account" SET
            "accountId" = ${args.externalId},
            "accessToken" = ${args.accessToken},
            "refreshToken" = ${args.refreshToken ?? null},
            "accessTokenExpiresAt" = ${toDate(args.accessTokenExpiresAt)},
            "scope" = ${args.scope ?? null},
            "updatedAt" = ${now}
          WHERE "id" = ${account.id}
        `;
      }

      if (shouldSyncMemberRole(args.syncRole, member.role, args.role)) {
        await tx`
          UPDATE "member" SET "role" = ${args.role} WHERE "id" = ${member.id}
        `;
      }
      if (args.emailVerified === true) {
        // The current provider ceremony proved this exact canonical email.
        // Membership and any pre-existing immutable account binding were
        // checked before touching the shared credential row.
        await tx`
          UPDATE "user" SET "emailVerified" = true, "updatedAt" = ${now}
          WHERE "id" = ${existingUserId} AND "email" = ${email}
            AND "emailVerified" = false
        `;
      }
      return { userId: existingUserId, isNewUser: false };
    }

    const created = await tx<{ id: string }[]>`
      INSERT INTO "user" (
        "id", "email", "name", "emailVerified", "createdAt", "updatedAt"
      ) VALUES (
        gen_random_uuid(), ${email}, ${args.name}, ${args.emailVerified === true}, ${now}, ${now}
      )
      RETURNING "id"
    `;
    const userId = created[0]?.id;
    if (userId === undefined) {
      throw new Error('Failed to create the SSO user');
    }
    await tx`
      INSERT INTO "account" (
        "id", "userId", "providerId", "accountId", "accessToken",
        "refreshToken", "accessTokenExpiresAt", "scope", "createdAt",
        "updatedAt"
      ) VALUES (
        gen_random_uuid(), ${userId}, ${args.providerId}, ${args.externalId},
        ${args.accessToken}, ${args.refreshToken ?? null},
        ${toDate(args.accessTokenExpiresAt)}, ${args.scope ?? null},
        ${now}, ${now}
      )
    `;
    await tx`
      INSERT INTO "member" (
        "id", "organizationId", "userId", "role", "createdAt"
      ) VALUES (
        gen_random_uuid(), ${args.organizationId}, ${userId}, ${args.role},
        ${now}
      )
    `;
    return { userId, isNewUser: true };
  });
}

// ---------------------------------------------------------------- session

/**
 * Mint a Better Auth session row for an SSO login — 30 days unless a session
 * idle timeout is configured (the 0.4 `createUserSession` contract). The
 * caller signs the token into the cookie; Better Auth verifies the signature
 * and reads this row on every request. `activeOrganizationId` is bound to
 * the connection's org: the session an org's IdP minted starts IN that org
 * and trustedOrganizationId permanently confines its authority to that org.
 */
export async function createSsoUserSession(
  sql: Sql,
  args: { userId: string; organizationId: string },
): Promise<{ sessionToken: string }> {
  const sessionToken = generateId(32);
  const now = Date.now();
  const expiresAt = sessionExpiryMs(now, 30 * 24 * 60 * 60 * 1000);
  await sql`
    INSERT INTO "session" (
      "id", "token", "userId", "expiresAt", "createdAt", "updatedAt",
      "activeOrganizationId", "trustedOrganizationId"
    ) VALUES (
      gen_random_uuid(), ${sessionToken}, ${args.userId},
      ${new Date(expiresAt)}, ${new Date(now)}, ${new Date(now)},
      ${args.organizationId}, ${args.organizationId}
    )
  `;
  return { sessionToken };
}

// ---------------------------------------------------------------- login

export interface HandleSsoLoginArgs {
  email: string;
  emailVerified?: boolean;
  name: string;
  externalId: string;
  providerId: string;
  jobTitle?: string;
  appRoles?: string[];
  /** Group names, which role rules saved before group IDs read. */
  groups?: string[];
  /** Stable group IDs, which role rules read. */
  groupIds?: string[];
  /** The IDs of every group the person holds, nested ones included, which
   * team sync compares with the group links. Absent when they are unknown. */
  teamGroupIds?: string[];
  rawClaims?: Record<string, unknown>;
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  scope?: string;
  organizationId: string;
}

export interface HandleSsoLoginResult {
  success: boolean;
  error?: string;
  sessionToken?: string;
  userId?: string;
}

/**
 * Shared sign-in provisioning — the 0.4 `handleSsoLogin` orchestration on
 * PG: role mapping (reused pure matcher), find-or-create, team sync through
 * the group links, session mint. Reached by every protocol after it
 * normalizes the IdP response into these args.
 */
export async function handleSsoLogin(
  sql: Sql,
  args: HandleSsoLoginArgs,
): Promise<HandleSsoLoginResult> {
  try {
    const config = await resolveProvisioning(sql, args.organizationId);

    let role: PlatformRole = config.defaultRole;
    if (config.autoProvisionRole) {
      const userInfo: SsoUserInfo = {
        externalId: args.externalId,
        email: args.email,
        name: args.name,
        ...(args.jobTitle !== undefined ? { jobTitle: args.jobTitle } : {}),
        ...(args.appRoles !== undefined ? { appRoles: args.appRoles } : {}),
        ...(args.groups !== undefined ? { groups: args.groups } : {}),
        ...(args.groupIds !== undefined ? { groupIds: args.groupIds } : {}),
        ...(args.rawClaims !== undefined ? { rawClaims: args.rawClaims } : {}),
      };
      role = mapEntraRoleToPlatformRole(
        config.roleMappingRules,
        config.defaultRole,
        userInfo,
      );
    }

    const result = await findOrCreateSsoUser(sql, {
      email: args.email.toLowerCase(),
      emailVerified: args.emailVerified === true,
      name: args.name,
      externalId: args.externalId,
      providerId: args.providerId,
      accessToken: args.accessToken,
      ...(args.refreshToken !== undefined
        ? { refreshToken: args.refreshToken }
        : {}),
      ...(args.accessTokenExpiresAt !== undefined
        ? { accessTokenExpiresAt: args.accessTokenExpiresAt }
        : {}),
      ...(args.scope !== undefined ? { scope: args.scope } : {}),
      organizationId: args.organizationId,
      role,
      syncRole: config.autoProvisionRole,
    });
    if (result.userId === null) {
      if (result.refusal === 'existing_user_not_in_org') {
        // i18n key — the login page renders it; the raw string still reads
        // as an answer if a locale ever misses the key.
        return { success: false, error: 'sso.errors.notOrgMember' };
      }
      if (result.refusal === 'seat_disabled') {
        return { success: false, error: 'sso.errors.seatDisabled' };
      }
      return { success: false, error: 'Failed to create or find user' };
    }

    // Absent means the provider's answer is unknown: nothing changes then. A
    // failed sync does not cost the sign-in; the next one settles it.
    if (args.teamGroupIds !== undefined) {
      try {
        const syncResult = await syncTeamsFromGroupLinks(sql, {
          organizationId: args.organizationId,
          userId: result.userId,
          userEmail: args.email,
          groupIds: args.teamGroupIds,
        });
        if (syncResult.errors.length > 0) {
          console.warn('[SSO] Team sync errors:', syncResult.errors);
        }
      } catch (syncError) {
        console.error('[SSO] Team sync failed:', syncError);
      }
    }

    // Org 2FA enforcement anchors on THIS door too: the password path's
    // after-hook never runs for an SSO session, so without it a user under
    // an enforced policy (exemptSsoUsers=false) recomputed `now + grace` on
    // every read and the enrolment deadline never arrived. A 'blocked'
    // verdict still mints the session — the org middleware withholds
    // authority server-side and the enrolment surface needs the session.
    await anchorTwoFactorGraceOnSignIn(sql, result.userId, args.organizationId);

    const session = await createSsoUserSession(sql, {
      userId: result.userId,
      organizationId: args.organizationId,
    });
    return {
      success: true,
      userId: result.userId,
      sessionToken: session.sessionToken,
    };
  } catch (error) {
    console.error('[SSO] handleSsoLogin error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
