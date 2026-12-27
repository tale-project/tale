import { transactSerializable } from '@tale/shared/db/serializable';
import { generateId } from 'better-auth';
import type { Sql, TransactionSql } from 'postgres';

import { API_KEY_HINT_ENTITY } from '../../../lib/shared/hint-entities.ts';
import {
  API_KEY_CREATE_FORBIDDEN_MESSAGE,
  mayHoldApiKeyIn,
} from '../../auth/api-key-create-gate.ts';
import type { Auth } from '../../auth/auth.ts';
import {
  findOrganizationMember,
  isAdminRole,
  roleRank,
} from '../../auth/membership.ts';
import {
  splitEmailForAudit,
  splitIpForAudit,
} from '../../core/lib/helpers/pii_hash.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { createAuditLog } from '../audit_logs/service.ts';
import { notifyUser } from '../collab/service.ts';
import { isApiKeyHolderBlockedInOrg } from './block-check.ts';
import {
  type ApiKeyOwnerKind,
  isServiceKeyRole,
  readApiKeyOwner,
  SCOPED_SERVICE_KEY_ROLES,
  type ServiceKeyRole,
} from './owners.ts';
import { revokeBoundKeysInTx } from './retire.ts';

/**
 * The app's door for API keys that are not simply their maker's own: a key
 * an Owner or Admin makes for another member, and the keys of a team, a
 * project and the organization. A person's own key is still minted by the
 * api-key plugin's endpoint (`/api/auth/api-key/create`), where its create
 * gate and its trail live — except from a session single sign-on or an
 * authenticating proxy bound to one organization: such a session may not
 * hand out a key that works in every organization, so the key its person
 * makes for themselves is made here, as a key for a member bound to that
 * organization. This module also lists every key a person may see in one
 * organization and revokes them.
 *
 * Every key made here is bound to ONE organization by its
 * `app.api_key_owners` row (`owners.ts`), written before the secret leaves
 * the server — no request can authenticate with a key whose binding is not
 * written yet, because nobody holds its secret yet. A key that is not a
 * person acts as an identity of its own: a `"user"` row with no `member` or
 * `teamMember` row and an address that names nothing, so no member list,
 * picker, notification, e-mail or identity-provider sync reaches it.
 */

type Db = Sql | TransactionSql;

/** The bell row a member gets when a key is made for them. */
export const API_KEY_CREATED_NOTIFICATION_TYPE = 'api_key_created';

/** The api-key plugin's own name bound (`maximumNameLength`, 32). */
const API_KEY_NAME_MAX = 32;
/** The longest lifetime the plugin accepts (`keyExpiration.maxExpiresIn`). */
const API_KEY_MAX_EXPIRY_DAYS = 365;
const DAY_SECONDS = 86_400;

export class ApiKeyError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409;

  constructor(code: string, message: string, status: 400 | 403 | 404 | 409) {
    super(message);
    this.name = 'ApiKeyError';
    this.code = code;
    this.status = status;
  }
}

/** Whose key a new one is. `self` is the maker's own, which this door makes
 * only for a session bound to this organization. */
export type ApiKeyOwnerInput =
  | { kind: 'self' }
  | { kind: 'member'; userId: string }
  | { kind: 'team'; teamId: string; role: ServiceKeyRole }
  | { kind: 'project'; projectId: string; role: ServiceKeyRole }
  | { kind: 'organization'; role: ServiceKeyRole };

/** Whose key a new one is, other than the maker's own. */
type OthersKeyOwnerInput = Exclude<ApiKeyOwnerInput, { kind: 'self' }>;

/** The signed-in member acting here: an Owner or Admin making or ending a
 * key, or anyone making their own from a session bound to this organization
 * or ending a key made for them. */
export interface ApiKeyActor {
  userId: string;
  email?: string;
  name?: string;
  role: string;
  ip?: string;
  userAgent?: string;
}

/** The address of a key's own identity: one that names nothing, so no
 * password reset, invitation or notification e-mail can reach it. */
export function servicePrincipalEmail(userId: string): string {
  return `${userId.toLowerCase()}@api-keys.invalid`;
}

/** The plugin's create response, as far as this module reads it. */
interface MintedKey {
  id: string;
  key: string;
  start: string | null;
  expiresAt: Date | string | null;
}

function epochMs(value: Date | string | number | null): number | null {
  if (value === null) return null;
  if (value instanceof Date) return value.getTime();
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** The plugin's own window: whole days, from one to a year. */
function assertExpiresIn(expiresIn: number | undefined): void {
  if (expiresIn === undefined) return;
  const days = expiresIn / DAY_SECONDS;
  if (
    !Number.isInteger(expiresIn) ||
    days < 1 ||
    days > API_KEY_MAX_EXPIRY_DAYS
  ) {
    throw new ApiKeyError(
      'API_KEY_EXPIRY_INVALID',
      `A key expires between one day and ${API_KEY_MAX_EXPIRY_DAYS} days after it is made.`,
      400,
    );
  }
}

/** What the new key will be bound to, checked against this organization. */
interface ResolvedOwner {
  kind: ApiKeyOwnerKind;
  /** The member a member's key acts as; absent for a key of its own. */
  memberUserId?: string;
  memberName?: string;
  teamId?: string;
  projectId?: string;
  role: ServiceKeyRole | null;
}

/** Whose a key for someone or something else is, or null for the maker's
 * own: asked for as such, or as a key for a member who is the maker. */
function othersKeyOwner(
  actor: ApiKeyActor,
  owner: ApiKeyOwnerInput,
): OthersKeyOwnerInput | null {
  if (owner.kind === 'self') return null;
  if (owner.kind === 'member' && owner.userId === actor.userId) return null;
  return owner;
}

/**
 * The maker's own key, bound to this organization: a key for a member that
 * its member made. Whether they may make one is the create rule of a
 * personal key read for this organization alone — their role here, or a
 * live grant here of a competence used with a key — since the key works
 * here and nowhere else (`API_KEY_CREATE_FORBIDDEN`). Their live seat is
 * read, so a member disabled or demoted meanwhile makes none.
 */
async function resolveOwnKeyOwner(
  db: Db,
  organizationId: string,
  userId: string,
): Promise<ResolvedOwner> {
  const seat = await findOrganizationMember(db, organizationId, userId);
  if (
    seat === null ||
    seat.role === 'disabled' ||
    // The rule a coding agent's connection to one organization is held to.
    !(await mayHoldApiKeyIn(db, { organizationId, userId, role: seat.role }))
  ) {
    throw new ApiKeyError(
      'API_KEY_CREATE_FORBIDDEN',
      API_KEY_CREATE_FORBIDDEN_MESSAGE,
      403,
    );
  }
  const users = await db<{ name: string | null; email: string | null }[]>`
    SELECT "name", "email" FROM "user" WHERE "id" = ${userId} LIMIT 1
  `;
  return {
    kind: 'member',
    memberUserId: userId,
    memberName: users[0]?.name ?? users[0]?.email ?? userId,
    role: null,
  };
}

async function resolveOwner(
  db: Db,
  organizationId: string,
  actor: ApiKeyActor,
  owner: OthersKeyOwnerInput,
): Promise<ResolvedOwner> {
  if (owner.kind === 'member') {
    const member = await findOrganizationMember(
      db,
      organizationId,
      owner.userId,
    );
    if (member === null || member.role === 'disabled') {
      throw new ApiKeyError(
        'API_KEY_MEMBER_NOT_FOUND',
        'That person is not an active member of this organization.',
        404,
      );
    }
    // A key acts as the member: making one is acting as them, which takes
    // more authority than they hold here — an admin cannot mint a key
    // for a peer admin or the owner.
    if (roleRank(actor.role) <= roleRank(member.role)) {
      throw new ApiKeyError(
        'API_KEY_MEMBER_FORBIDDEN',
        'You can make a key only for a member whose role is below yours.',
        403,
      );
    }
    const users = await db<{ name: string | null; email: string | null }[]>`
      SELECT "name", "email" FROM "user" WHERE "id" = ${owner.userId} LIMIT 1
    `;
    return {
      kind: 'member',
      memberUserId: owner.userId,
      memberName: users[0]?.name ?? users[0]?.email ?? owner.userId,
      role: null,
    };
  }

  const scoped = owner.kind === 'team' || owner.kind === 'project';
  if (
    (scoped && !SCOPED_SERVICE_KEY_ROLES.includes(owner.role)) ||
    roleRank(owner.role) > roleRank(actor.role)
  ) {
    throw new ApiKeyError(
      'API_KEY_ROLE_FORBIDDEN',
      scoped
        ? 'A team or project key acts as a Member, Editor or Developer.'
        : 'A key cannot act with a role above your own.',
      400,
    );
  }
  if (owner.kind === 'team') {
    const teams = await db<{ id: string }[]>`
      SELECT "id" FROM "team"
      WHERE "id" = ${owner.teamId} AND "organizationId" = ${organizationId}
      LIMIT 1
    `;
    if (teams.length === 0) {
      throw new ApiKeyError(
        'API_KEY_TEAM_NOT_FOUND',
        'That team does not exist in this organization.',
        404,
      );
    }
    return { kind: 'team', teamId: owner.teamId, role: owner.role };
  }
  if (owner.kind === 'project') {
    const projects = await db<{ archivedAt: string | null }[]>`
      SELECT archived_at_ms AS "archivedAt" FROM app.projects
      WHERE id = ${owner.projectId} AND org_id = ${organizationId}
      LIMIT 1
    `;
    const project = projects[0];
    if (project === undefined) {
      throw new ApiKeyError(
        'API_KEY_PROJECT_NOT_FOUND',
        'That project does not exist in this organization.',
        404,
      );
    }
    if (project.archivedAt !== null) {
      throw new ApiKeyError(
        'API_KEY_PROJECT_ARCHIVED',
        'An archived project takes no new keys.',
        409,
      );
    }
    return { kind: 'project', projectId: owner.projectId, role: owner.role };
  }
  return { kind: 'organization', role: owner.role };
}

/** Someone whose own keys this organization blocked makes no key here, for
 * themselves or for anyone else (APIKEY-R11): either would be a way around
 * the block. */
async function assertMakerNotBlocked(
  db: Db,
  organizationId: string,
  userId: string,
): Promise<void> {
  if (await isApiKeyHolderBlockedInOrg(db, organizationId, userId)) {
    throw new ApiKeyError(
      'API_KEY_BLOCKED',
      'This organization has blocked your API keys, so you cannot make one here.',
      403,
    );
  }
}

/** The maker's live role, read where the binding is written: one demoted
 * while the key was minted makes none. */
async function liveMakerRole(
  db: Db,
  organizationId: string,
  userId: string,
): Promise<string> {
  const maker = await findOrganizationMember(db, organizationId, userId);
  if (maker === null || !isAdminRole(maker.role)) {
    throw new ApiKeyError(
      'API_KEY_OWNER_FORBIDDEN',
      'Only Owners and Admins make keys for a member, a team, a project or the organization.',
      403,
    );
  }
  return maker.role;
}

export interface CreatedOwnedApiKey {
  id: string;
  /** The secret, shown once. */
  key: string;
  name: string;
  expiresAt: number | null;
  owner: ResolvedOwner;
}

/**
 * Make a key for another member, a team, a project or the organization —
 * an Owner's or Admin's act, bound to this organization — or, from a
 * session bound to this organization alone, the maker's own key, bound
 * here as a key for a member that its member made.
 *
 * The secret is minted by the api-key plugin as a server call (no session,
 * so the plugin's own create gate and its holder-wide trail stay out of
 * it), the binding, the audit row and the hint are written in one
 * transaction, and only then does the secret leave. A failure after the
 * mint removes the key, and the identity made for it, again.
 */
export async function createOwnedApiKey(
  deps: { sql: Sql; auth: Auth },
  args: {
    organizationId: string;
    actor: ApiKeyActor;
    name: string;
    expiresIn?: number;
    owner: ApiKeyOwnerInput;
    /** The request's session is bound to this organization alone — single
     * sign-on or an authenticating proxy signed it in. Its person's own key
     * is then made here, bound to this organization too: a key that works
     * in every organization is not such a session's to give. */
    sessionBoundHere?: boolean;
  },
): Promise<CreatedOwnedApiKey> {
  const { sql, auth } = deps;
  const others = othersKeyOwner(args.actor, args.owner);
  if (others === null) {
    // Any other session makes its person's own key at the api-key plugin's
    // door; it works in each of their organizations that admits it.
    if (args.sessionBoundHere !== true) {
      throw new ApiKeyError(
        'API_KEY_MEMBER_SELF',
        'Your own key is made as a personal key, not as a key for a member.',
        400,
      );
    }
  } else if (!isAdminRole(args.actor.role)) {
    throw new ApiKeyError(
      'API_KEY_OWNER_FORBIDDEN',
      'Only Owners and Admins make keys for a member, a team, a project or the organization.',
      403,
    );
  }
  const name = args.name.trim();
  if (name.length === 0 || name.length > API_KEY_NAME_MAX) {
    throw new ApiKeyError(
      'API_KEY_NAME_INVALID',
      `A key name has 1 to ${API_KEY_NAME_MAX} characters.`,
      400,
    );
  }
  assertExpiresIn(args.expiresIn);
  await assertMakerNotBlocked(sql, args.organizationId, args.actor.userId);
  const owner =
    others === null
      ? await resolveOwnKeyOwner(sql, args.organizationId, args.actor.userId)
      : await resolveOwner(sql, args.organizationId, args.actor, others);

  // The identity the key authenticates as — one of its own for every kind,
  // a member's key included: only the binding says whom it acts as, so an
  // image that does not read the binding refuses the key instead of reading
  // it as the member's own. Inserted directly: the user-create hooks
  // (first-run setup, verification mail) are a person's.
  const keyUserId = generateId(32);
  const principalUserId = owner.memberUserId ?? keyUserId;
  await sql`
    INSERT INTO "user" ("id", "name", "email", "emailVerified")
    VALUES (${keyUserId}, ${name}, ${servicePrincipalEmail(keyUserId)}, false)
  `;
  const dropIdentity = async (): Promise<void> => {
    try {
      await sql`DELETE FROM "user" WHERE "id" = ${keyUserId}`;
    } catch (error) {
      console.error(
        '[api-keys] failed to remove the identity of a key that was not made',
        error instanceof Error ? error.message : error,
      );
    }
  };

  let minted: MintedKey;
  try {
    // A server call: no headers, so the key is the named user's.
    const result: unknown = await auth.api.createApiKey({
      body: {
        name,
        userId: keyUserId,
        ...(args.expiresIn !== undefined ? { expiresIn: args.expiresIn } : {}),
      },
    });
    minted = readMintedKey(result);
  } catch (error) {
    await dropIdentity();
    throw error;
  }

  const now = Date.now();
  const expiresAt = epochMs(minted.expiresAt);
  const suffix = minted.key.length > 4 ? minted.key.slice(-4) : null;
  try {
    const emailParts =
      args.actor.email !== undefined
        ? await splitEmailForAudit(args.actor.email)
        : {};
    const ipParts =
      args.actor.ip !== undefined ? await splitIpForAudit(args.actor.ip) : {};
    await transactSerializable(sql, async (tx) => {
      // What the key is bound to is checked again in the transaction that
      // binds it: a member removed, a team or project deleted, the maker
      // demoted or blocked, or — for the maker's own key — their right to a
      // key lost while the key was minted refuses it, and the catch below
      // removes the key again.
      await assertMakerNotBlocked(tx, args.organizationId, args.actor.userId);
      if (others === null) {
        await resolveOwnKeyOwner(tx, args.organizationId, args.actor.userId);
      } else {
        const makerRole = await liveMakerRole(
          tx,
          args.organizationId,
          args.actor.userId,
        );
        await resolveOwner(
          tx,
          args.organizationId,
          { ...args.actor, role: makerRole },
          others,
        );
      }
      await tx`
        INSERT INTO app.api_key_owners (
          api_key_id, org_id, owner_kind, key_user_id, principal_user_id,
          team_id, project_id, role, name, created_by, created_at_ms
        ) VALUES (
          ${minted.id}, ${args.organizationId}, ${owner.kind}, ${keyUserId},
          ${principalUserId}, ${owner.teamId ?? null},
          ${owner.projectId ?? null}, ${owner.role}, ${name},
          ${args.actor.userId}, ${now}
        )
      `;
      // The after-hook writes it too; a key made here never depends on that.
      if (suffix !== null) {
        await tx`UPDATE "apikey" SET "suffix" = ${suffix} WHERE "id" = ${minted.id}`;
      }
      await createAuditLog(tx, {
        organizationId: args.organizationId,
        actorId: args.actor.userId,
        ...(emailParts.plaintext !== undefined
          ? { actorEmail: emailParts.plaintext }
          : {}),
        ...(emailParts.hash !== undefined
          ? { actorEmailHash: emailParts.hash }
          : {}),
        actorRole: args.actor.role,
        actorType: 'user',
        action: 'api_key.created',
        category: 'security',
        resourceType: 'api_key',
        resourceId: minted.id,
        resourceName: name,
        newState: {
          name,
          start: minted.start,
          suffix,
          expiresAt,
          owner: owner.kind,
          ...(owner.memberUserId !== undefined
            ? { userId: owner.memberUserId }
            : {}),
          ...(owner.teamId !== undefined ? { teamId: owner.teamId } : {}),
          ...(owner.projectId !== undefined
            ? { projectId: owner.projectId }
            : {}),
          ...(owner.role !== null ? { role: owner.role } : {}),
        },
        ...(ipParts.plaintext !== undefined
          ? { ipAddress: ipParts.plaintext }
          : {}),
        ...(ipParts.hash !== undefined ? { actorIpHash: ipParts.hash } : {}),
        ...(args.actor.userAgent !== undefined
          ? { userAgent: args.actor.userAgent }
          : {}),
        status: 'success',
      });
      await emitHintInTx(tx, {
        orgId: args.organizationId,
        entity: API_KEY_HINT_ENTITY,
        entityId: minted.id,
      });
    });
  } catch (error) {
    try {
      await sql`DELETE FROM "apikey" WHERE "id" = ${minted.id}`;
    } catch (cleanup) {
      console.error(
        '[api-keys] failed to remove a key whose binding was not written',
        cleanup instanceof Error ? cleanup.message : cleanup,
      );
    }
    await dropIdentity();
    throw error;
  }

  // The member hears of a credential in their name, and where to end it —
  // unless they made it themselves. The key exists either way: a notice
  // that cannot be written is logged.
  if (owner.memberUserId !== undefined && others !== null) {
    try {
      await notifyUser(sql, {
        organizationId: args.organizationId,
        userId: owner.memberUserId,
        type: API_KEY_CREATED_NOTIFICATION_TYPE,
        titleKey: 'apiKeyCreatedForYou',
        bodyKey: 'apiKeyCreatedForYouBody',
        params: {
          name: args.actor.name || args.actor.email || args.actor.userId,
          keyName: name,
          apiKeys: true,
        },
        resourceType: 'api_key',
        resourceId: minted.id,
        actorType: 'user',
        actorId: args.actor.userId,
      });
    } catch (error) {
      console.error(
        '[api-keys] failed to notify the member a key was made for',
        error instanceof Error ? error.message : error,
      );
    }
  }

  return { id: minted.id, key: minted.key, name, expiresAt, owner };
}

function readMintedKey(result: unknown): MintedKey {
  if (typeof result !== 'object' || result === null) {
    throw new Error('API key creation returned no key');
  }
  const id: unknown = Reflect.get(result, 'id');
  const key: unknown = Reflect.get(result, 'key');
  const start: unknown = Reflect.get(result, 'start');
  const expiresAt: unknown = Reflect.get(result, 'expiresAt');
  if (typeof id !== 'string' || typeof key !== 'string') {
    throw new Error('API key creation returned no key');
  }
  return {
    id,
    key,
    start: typeof start === 'string' ? start : null,
    expiresAt:
      expiresAt instanceof Date || typeof expiresAt === 'string'
        ? expiresAt
        : null,
  };
}

/** Whose a listed key is, as the keys table names it. */
export type ListedApiKeyOwner =
  | { kind: 'user' }
  | {
      kind: 'member';
      userId: string;
      name: string | null;
      email: string | null;
    }
  | { kind: 'team'; teamId: string; teamName: string | null }
  | { kind: 'project'; projectId: string; projectName: string | null }
  | { kind: 'organization' }
  /** Another member's own key, which works here because they are a member:
   * listed for an Owner or Admin who asks for all keys, never ended here. */
  | {
      kind: 'personal';
      userId: string;
      name: string | null;
      email: string | null;
    };

/** Which keys the list holds: the ones the viewer manages, or — for an
 * Owner or Admin — every key that works here, members' own keys included. */
export const API_KEY_LIST_SCOPES = ['managed', 'all'] as const;
export type ApiKeyListScope = (typeof API_KEY_LIST_SCOPES)[number];

export interface ListedApiKey {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  suffix: string | null;
  enabled: boolean | null;
  expiresAt: number | null;
  createdAt: number;
  lastRequest: number | null;
  owner: ListedApiKeyOwner;
  /** The role a team, project or organization key acts with. */
  role: ServiceKeyRole | null;
  /** Who made a key bound to this organization; null for a person's own. */
  createdBy: { userId: string; name: string | null } | null;
  canRevoke: boolean;
  /** Whether this organization has blocked the key's holder here
   * (APIKEY-R11): true for a key they made for themselves, bound here or
   * not; false for every other key. Another member's personal key is listed
   * only while unblocked. */
  blockedHere: boolean;
}

interface ListedRow {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  suffix: string | null;
  enabled: boolean | null;
  expiresAt: Date | null;
  createdAt: Date;
  lastRequest: Date | null;
  referenceId: string;
  ownerKind: string | null;
  principalUserId: string | null;
  teamId: string | null;
  projectId: string | null;
  role: string | null;
  createdBy: string | null;
  memberName: string | null;
  memberEmail: string | null;
  teamName: string | null;
  projectName: string | null;
  createdByName: string | null;
  blockedHere: boolean;
  holderName: string | null;
  holderEmail: string | null;
  /** The live role here of the member a key bound to them acts as. */
  principalRole: string | null;
}

/**
 * An Owner's own key — one they made for themselves after a sign-in that
 * covers this organization alone (`APIKEY-R13`) — is theirs or another
 * Owner's to end, never an Admin's: an Admin acts on nothing of a role above
 * theirs (`APIKEY-R3`).
 */
function shieldedFromActor(
  key: {
    readonly kind: string | null;
    readonly createdBy: string | null;
    readonly principalUserId: string | null;
    readonly principalRole: string | null;
  },
  actor: { readonly userId: string; readonly role: string },
): boolean {
  return (
    key.kind === 'member' &&
    key.createdBy !== null &&
    key.createdBy === key.principalUserId &&
    key.principalRole?.toLowerCase() === 'owner' &&
    actor.userId !== key.principalUserId &&
    actor.role.toLowerCase() !== 'owner'
  );
}

/** A generous bound: the keys table pages on the client. */
const LISTED_KEY_LIMIT = 1000;

/**
 * The keys a person sees on the organization's API settings: their own
 * keys (which work in each organization that admits them), the keys made for
 * them in this organization, and — for an Owner or Admin — every key bound
 * to this organization: the members', the teams', the projects' and the
 * organization's own. An Owner or Admin who asks for all keys also gets the
 * live keys the organization's members made for themselves, which work here
 * too: read-only, and without their last use, which the key records across
 * every organization its holder belongs to.
 */
export async function listApiKeysForViewer(
  db: Db,
  viewer: {
    organizationId: string;
    userId: string;
    role: string;
    /** The viewer's session covers this organization alone: their own
     * keys that work everywhere are ended after a password sign-in. */
    sessionBound?: boolean;
  },
  scope: ApiKeyListScope = 'managed',
): Promise<ListedApiKey[]> {
  const admin = isAdminRole(viewer.role);
  const everyKey = admin && scope === 'all';
  const rows = await db<ListedRow[]>`
    SELECT k."id", k."name", k."start", k."prefix", k."suffix", k."enabled",
           k."expiresAt", k."createdAt", k."lastRequest", k."referenceId",
           o.owner_kind AS "ownerKind",
           o.principal_user_id AS "principalUserId",
           o.team_id AS "teamId", o.project_id AS "projectId", o.role,
           o.created_by AS "createdBy",
           mu."name" AS "memberName", mu."email" AS "memberEmail",
           t."name" AS "teamName", p.name AS "projectName",
           cu."name" AS "createdByName",
           b.blocked AS "blockedHere",
           hu."name" AS "holderName", hu."email" AS "holderEmail",
           pm."role" AS "principalRole"
    FROM "apikey" k
    LEFT JOIN app.api_key_owners o ON o.api_key_id = k."id"
    -- A block names the holder and covers the keys they made for themselves;
    -- a row of either table blocks (block-check.ts).
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN o.api_key_id IS NULL THEN k."referenceId"
        WHEN o.owner_kind = 'member' AND o.created_by = o.principal_user_id
          THEN o.principal_user_id
      END AS user_id
    ) holder
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1 FROM app.api_key_holder_org_blocks hb
        WHERE hb.org_id = ${viewer.organizationId}
          AND hb.holder_user_id = holder.user_id
      ) OR EXISTS (
        SELECT 1 FROM app.api_key_org_blocks kb
        WHERE kb.org_id = ${viewer.organizationId}
          AND kb.holder_user_id = holder.user_id
      ) AS blocked
    ) b
    LEFT JOIN "user" mu
      ON o.owner_kind = 'member' AND mu."id" = o.principal_user_id
    LEFT JOIN "member" pm
      ON o.owner_kind = 'member'
     AND pm."organizationId" = ${viewer.organizationId}
     AND pm."userId" = o.principal_user_id
    LEFT JOIN "team" t ON t."id" = o.team_id
    LEFT JOIN app.projects p ON p.id = o.project_id
    LEFT JOIN "user" cu ON cu."id" = o.created_by
    -- A person's own key works wherever they are a member: the membership
    -- the budget picker's list, listOrgApiKeys, joins the same way.
    LEFT JOIN "member" m
      ON o.api_key_id IS NULL
     AND m."userId" = k."referenceId"
     AND m."organizationId" = ${viewer.organizationId}
    LEFT JOIN "user" hu ON m."id" IS NOT NULL AND hu."id" = k."referenceId"
    WHERE (o.api_key_id IS NULL AND k."referenceId" = ${viewer.userId})
       OR (o.org_id = ${viewer.organizationId} AND o.revoked_at_ms IS NULL
           AND (${admin}::boolean
                OR (o.owner_kind = 'member'
                    AND o.principal_user_id = ${viewer.userId})))
       -- A member's own key, while it can act here: a disabled member is
       -- refused at the door, and so are a disabled and an expired key and
       -- the keys of a holder this organization blocked (APIKEY-R11).
       OR (${everyKey}::boolean
           AND lower(m."role") <> 'disabled'
           AND k."enabled" IS NOT FALSE
           AND (k."expiresAt" IS NULL OR k."expiresAt" > now())
           AND NOT b.blocked)
    ORDER BY k."createdAt" ASC, k."id" ASC
    LIMIT ${LISTED_KEY_LIMIT}
  `;
  if (rows.length >= LISTED_KEY_LIMIT) {
    console.warn(
      `[api-keys] the key list of organization ${viewer.organizationId} reached ${LISTED_KEY_LIMIT} rows; later keys are not shown`,
    );
  }
  return rows.map((row): ListedApiKey => {
    const owner = listedOwner(row, viewer.userId);
    // Another member's own key is theirs to end, and its last use may have
    // been in another organization: neither is the viewer's to see here.
    const personal = owner.kind === 'personal';
    return {
      id: row.id,
      name: row.name,
      start: row.start,
      prefix: row.prefix,
      suffix: row.suffix,
      enabled: row.enabled,
      expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime(),
      createdAt: row.createdAt.getTime(),
      lastRequest:
        personal || row.lastRequest === null ? null : row.lastRequest.getTime(),
      owner,
      role: row.role !== null && isServiceKeyRole(row.role) ? row.role : null,
      createdBy:
        row.createdBy === null
          ? null
          : { userId: row.createdBy, name: row.createdByName },
      // Every other key listed here is one the viewer may end: their own, one
      // made for them, or — as an Owner or Admin — one bound to this
      // organization, an Owner's own excepted for an Admin. A session that
      // covers this organization alone ends no key that works everywhere:
      // the personal-key door refuses it (`ORG_FORBIDDEN`).
      canRevoke:
        !personal &&
        !(owner.kind === 'user' && viewer.sessionBound === true) &&
        !shieldedFromActor(
          {
            kind: row.ownerKind,
            createdBy: row.createdBy,
            principalUserId: row.principalUserId,
            principalRole: row.principalRole,
          },
          viewer,
        ),
      blockedHere: row.blockedHere,
    };
  });
}

function listedOwner(row: ListedRow, viewerUserId: string): ListedApiKeyOwner {
  switch (row.ownerKind) {
    case null:
      return row.referenceId === viewerUserId
        ? { kind: 'user' }
        : {
            kind: 'personal',
            userId: row.referenceId,
            name: row.holderName,
            email: row.holderEmail,
          };
    case 'member':
      return {
        kind: 'member',
        userId: row.principalUserId ?? '',
        name: row.memberName,
        email: row.memberEmail,
      };
    case 'team':
      return { kind: 'team', teamId: row.teamId ?? '', teamName: row.teamName };
    case 'project':
      return {
        kind: 'project',
        projectId: row.projectId ?? '',
        projectName: row.projectName,
      };
    default:
      return { kind: 'organization' };
  }
}

/**
 * End a key bound to this organization that the viewer may end: one made
 * for them, or — for an Owner or Admin — any bound key. Its secret is
 * deleted and its binding stamped revoked, with one audit row and a hint in
 * this organization. A person's own key is ended through the api-key
 * plugin's own door, whose trail lands in every organization the key works
 * in; here it, a key bound elsewhere and a key the viewer may not end are
 * all not found.
 */
export async function revokeBoundApiKey(
  deps: { sql: Sql },
  args: {
    organizationId: string;
    actor: ApiKeyActor;
    keyId: string;
  },
): Promise<void> {
  const { sql } = deps;
  const owner = await readApiKeyOwner(sql, args.keyId);
  if (owner === null) {
    throw new ApiKeyError('API_KEY_NOT_FOUND', 'API key not found.', 404);
  }
  const mayRevoke =
    owner.organizationId === args.organizationId &&
    owner.revokedAt === null &&
    (isAdminRole(args.actor.role) ||
      (owner.kind === 'member' && owner.principalUserId === args.actor.userId));
  if (!mayRevoke) {
    throw new ApiKeyError('API_KEY_NOT_FOUND', 'API key not found.', 404);
  }
  if (
    owner.kind === 'member' &&
    owner.createdBy === owner.principalUserId &&
    owner.principalUserId !== args.actor.userId
  ) {
    const holder = await findOrganizationMember(
      sql,
      args.organizationId,
      owner.principalUserId,
    );
    if (
      shieldedFromActor(
        {
          kind: owner.kind,
          createdBy: owner.createdBy,
          principalUserId: owner.principalUserId,
          principalRole: holder?.role ?? null,
        },
        args.actor,
      )
    ) {
      throw new ApiKeyError('API_KEY_NOT_FOUND', 'API key not found.', 404);
    }
  }
  const emailParts =
    args.actor.email !== undefined
      ? await splitEmailForAudit(args.actor.email)
      : {};
  const ipParts =
    args.actor.ip !== undefined ? await splitIpForAudit(args.actor.ip) : {};
  await transactSerializable(sql, async (tx) => {
    const revoked = await revokeBoundKeysInTx(tx, {
      organizationId: args.organizationId,
      keyIds: [owner.apiKeyId],
      revokedBy: args.actor.userId,
    });
    for (const key of revoked) {
      await createAuditLog(tx, {
        organizationId: args.organizationId,
        actorId: args.actor.userId,
        ...(emailParts.plaintext !== undefined
          ? { actorEmail: emailParts.plaintext }
          : {}),
        ...(emailParts.hash !== undefined
          ? { actorEmailHash: emailParts.hash }
          : {}),
        actorRole: args.actor.role,
        actorType: 'user',
        action: 'api_key.revoked',
        category: 'security',
        resourceType: 'api_key',
        resourceId: key.apiKeyId,
        resourceName: key.name,
        previousState: { owner: key.kind },
        ...(ipParts.plaintext !== undefined
          ? { ipAddress: ipParts.plaintext }
          : {}),
        ...(ipParts.hash !== undefined ? { actorIpHash: ipParts.hash } : {}),
        ...(args.actor.userAgent !== undefined
          ? { userAgent: args.actor.userAgent }
          : {}),
        status: 'success',
      });
    }
  });
}
