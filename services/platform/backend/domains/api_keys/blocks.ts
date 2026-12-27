import { transactSerializable } from '@tale/shared/db/serializable';
import type { Sql, TransactionSql } from 'postgres';

import { API_KEY_HINT_ENTITY } from '../../../lib/shared/hint-entities.ts';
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
import { type ApiKeyActor, ApiKeyError } from './service.ts';

/**
 * An organization's blocks on its members' own API keys (APIKEY-R11).
 *
 * A block names the person, not a key. While it stands, the REST door
 * refuses every key they made for themselves here (`API_KEY_BLOCKED`,
 * `rest/v1.ts` and `rest/bound-key.ts`), keys made after the block included,
 * and they make no key bound to this organization (`service.ts`). Their
 * keys keep working in their other organizations.
 *
 * Only an Owner or Admin blocks or lifts, never on themselves and never on a
 * role above their own. A block holds against anyone ranked below the person
 * who placed it: the row keeps the role they held then, and an Owner who
 * blocks someone an Admin blocked takes the block over. Each change is one
 * audit row; the holder is told in the bell when a block starts and ends.
 *
 * Rows of the per-key table before it (`app.api_key_org_blocks`, 0231) block
 * their holder too, until that table is dropped: the previous image may
 * write one while a deploy rolls. A lift clears both tables.
 */

type Db = Sql | TransactionSql;

/** The bell rows a holder gets when their own keys are blocked or freed. */
const API_KEY_BLOCKED_NOTIFICATION_TYPE = 'api_key_blocked';
const API_KEY_UNBLOCKED_NOTIFICATION_TYPE = 'api_key_unblocked';

/** A member's own key, as an Owner or Admin sees it on the member's row. */
export interface MemberPersonalApiKey {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  suffix: string | null;
  enabled: boolean | null;
  expiresAt: number | null;
  createdAt: number;
  /** The holder's block, repeated on each key; null while the key works. */
  blocked: ApiKeyHolderBlock | null;
}

/** When and by whom an organization blocked a member's own keys. */
export interface ApiKeyHolderBlock {
  at: number;
  by: {
    userId: string;
    name: string | null;
    /** The role they placed it with: only that rank or above lifts it. */
    role: BlockerRole;
  };
}

type BlockerRole = 'owner' | 'admin';

export interface MemberPersonalApiKeys {
  keys: MemberPersonalApiKey[];
  /** This organization's block on the member's own keys, later ones too. */
  blocked: ApiKeyHolderBlock | null;
  /** Whether the viewer may block this member's own keys. */
  canBlock: boolean;
  /** Whether a block stands that the viewer may lift. */
  canLift: boolean;
}

interface PersonalKeyRow {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  suffix: string | null;
  enabled: boolean | null;
  expiresAt: Date | null;
  createdAt: Date;
}

/** A generous bound: nobody holds this many keys of their own. */
const LISTED_KEY_LIMIT = 200;

const forbidden = (message: string) =>
  new ApiKeyError('API_KEY_BLOCK_FORBIDDEN', message, 403);
const notFound = () =>
  new ApiKeyError('API_KEY_NOT_FOUND', 'API key not found.', 404);
const memberNotFound = () =>
  new ApiKeyError(
    'API_KEY_MEMBER_NOT_FOUND',
    'Not a member of this organization.',
    404,
  );

/**
 * Whether the viewer may block the keys of this holder here: an Owner or
 * Admin, on someone else's keys, never on those of a role above their own.
 */
function blockDenial(
  actor: Pick<ApiKeyActor, 'userId' | 'role'>,
  holder: { userId: string; role: string },
): string | null {
  if (!isAdminRole(actor.role)) {
    return "Only an Owner or Admin can block a member's API keys.";
  }
  if (holder.userId === actor.userId) {
    return 'Your own API keys are ended in your own key settings, not blocked.';
  }
  if (roleRank(holder.role) > roleRank(actor.role)) {
    return "An Admin cannot block or free an Owner's API keys.";
  }
  return null;
}

/** An unknown role counts as an Owner's: the block fails closed. */
const blockerRole = (role: string | null): BlockerRole =>
  role?.toLowerCase() === 'admin' ? 'admin' : 'owner';

/** Whether a block placed with this role holds against the actor. */
const outranks = (placed: BlockerRole, actorRole: string): boolean =>
  roleRank(placed) > roleRank(actorRole);

/**
 * The block that stands on this person here: the holder's row, else the
 * earliest per-key row a previous image wrote, whose role is not known. A
 * folded per-key row stays in its table, so the holder's row decides.
 */
async function readHolderBlock(
  db: Db,
  organizationId: string,
  holderUserId: string,
): Promise<ApiKeyHolderBlock | null> {
  const rows = await db<
    {
      blockedBy: string;
      blockedByRole: string | null;
      blockedAtMs: string | number;
      blockedByName: string | null;
    }[]
  >`
    SELECT b.blocked_by AS "blockedBy", b.blocked_by_role AS "blockedByRole",
           b.blocked_at_ms AS "blockedAtMs", bu."name" AS "blockedByName"
    FROM (
      SELECT blocked_by, blocked_by_role, blocked_at_ms, 0 AS source
      FROM app.api_key_holder_org_blocks
      WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
      UNION ALL
      SELECT blocked_by, NULL, blocked_at_ms, 1
      FROM app.api_key_org_blocks
      WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
    ) b
    LEFT JOIN "user" bu ON bu."id" = b.blocked_by
    ORDER BY b.source, b.blocked_at_ms
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    at: Number(row.blockedAtMs),
    by: {
      userId: row.blockedBy,
      name: row.blockedByName,
      role: blockerRole(row.blockedByRole),
    },
  };
}

/**
 * A member's own keys, for an Owner or Admin of this organization: the
 * keys still valid (turned on and not expired), and this organization's
 * block on the member. A key bound to an organization is not listed. Nor is
 * a key's last use: it counts every organization the key works in, and
 * would tell the admins about the holder's work in the others.
 */
export async function listMemberPersonalApiKeys(
  db: Db,
  args: {
    organizationId: string;
    actor: Pick<ApiKeyActor, 'userId' | 'role'>;
    memberUserId: string;
  },
): Promise<MemberPersonalApiKeys> {
  if (!isAdminRole(args.actor.role)) {
    throw forbidden("Only an Owner or Admin can see a member's API keys.");
  }
  const holder = await findOrganizationMember(
    db,
    args.organizationId,
    args.memberUserId,
  );
  if (holder === null) {
    throw memberNotFound();
  }
  const blocked = await readHolderBlock(
    db,
    args.organizationId,
    args.memberUserId,
  );
  const canBlock =
    blockDenial(args.actor, {
      userId: args.memberUserId,
      role: holder.role,
    }) === null;
  const rows = await db<PersonalKeyRow[]>`
    SELECT k."id", k."name", k."start", k."prefix", k."suffix", k."enabled",
           k."expiresAt", k."createdAt"
    FROM "apikey" k
    LEFT JOIN app.api_key_owners o ON o.api_key_id = k."id"
    WHERE k."referenceId" = ${args.memberUserId} AND o.api_key_id IS NULL
      AND k."enabled" IS NOT FALSE
      AND (k."expiresAt" IS NULL OR k."expiresAt" > now())
    ORDER BY k."createdAt" ASC, k."id" ASC
    LIMIT ${LISTED_KEY_LIMIT}
  `;
  return {
    keys: rows.map((row) => ({
      id: row.id,
      name: row.name,
      start: row.start,
      prefix: row.prefix,
      suffix: row.suffix,
      enabled: row.enabled,
      expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime(),
      createdAt: row.createdAt.getTime(),
      blocked,
    })),
    blocked,
    canBlock,
    canLift:
      canBlock &&
      blocked !== null &&
      !outranks(blocked.by.role, args.actor.role),
  };
}

/** Whose keys a block names: the member, or — for the deprecated per-key
 * route — the holder of one of their own keys. */
export type ApiKeyBlockTarget = { memberUserId: string } | { keyId: string };

/** The member this viewer may block here, or whose block they may lift. */
async function resolveBlockHolder(
  db: Db,
  args: {
    organizationId: string;
    actor: ApiKeyActor;
    target: ApiKeyBlockTarget;
  },
): Promise<string> {
  if (!isAdminRole(args.actor.role)) {
    throw forbidden("Only an Owner or Admin can block a member's API keys.");
  }
  let holderUserId: string;
  let missing: () => ApiKeyError;
  if ('keyId' in args.target) {
    const rows = await db<{ holderUserId: string }[]>`
      SELECT k."referenceId" AS "holderUserId"
      FROM "apikey" k
      LEFT JOIN app.api_key_owners o ON o.api_key_id = k."id"
      WHERE k."id" = ${args.target.keyId} AND o.api_key_id IS NULL
      LIMIT 1
    `;
    // An Owner or Admin learns nothing of a key that is not a member's own
    // key here: one bound to an organization, or one whose holder is not a
    // member here.
    if (rows[0] === undefined) throw notFound();
    holderUserId = rows[0].holderUserId;
    missing = notFound;
  } else {
    holderUserId = args.target.memberUserId;
    missing = memberNotFound;
  }
  const holder = await findOrganizationMember(
    db,
    args.organizationId,
    holderUserId,
  );
  if (holder === null) throw missing();
  const denial = blockDenial(args.actor, {
    userId: holderUserId,
    role: holder.role,
  });
  if (denial !== null) throw forbidden(denial);
  return holderUserId;
}

/**
 * Block a member's own keys in this organization, or lift the block.
 * Repeating either changes nothing and writes nothing. An Owner who blocks
 * someone an Admin blocked takes the block over: one audit row naming the
 * earlier placer, and no second notice, since nothing changed for the holder.
 */
export async function setApiKeyHolderBlock(
  deps: { sql: Sql },
  args: {
    organizationId: string;
    actor: ApiKeyActor;
    target: ApiKeyBlockTarget;
    blocked: boolean;
  },
): Promise<{ changed: boolean }> {
  const { sql } = deps;
  const { organizationId, actor } = args;
  const emailParts =
    actor.email !== undefined ? await splitEmailForAudit(actor.email) : {};
  const ipParts = actor.ip !== undefined ? await splitIpForAudit(actor.ip) : {};
  // The holder's role and the block that stands are read in the serializable
  // transaction that writes, so the decision and the write act as one: a
  // promotion to Owner lands either before it, and the block is refused, or
  // after it, as if the member were promoted once blocked.
  const outcome = await transactSerializable(sql, async (tx) => {
    const holderUserId = await resolveBlockHolder(tx, args);
    const standing = await readHolderBlock(tx, organizationId, holderUserId);
    if (args.blocked) {
      if (
        standing !== null &&
        roleRank(actor.role) <= roleRank(standing.by.role)
      ) {
        return { changed: false, notify: false, holderUserId };
      }
      await tx`
        INSERT INTO app.api_key_holder_org_blocks
          (org_id, holder_user_id, blocked_by, blocked_by_role, blocked_at_ms)
        VALUES (${organizationId}, ${holderUserId}, ${actor.userId},
                ${blockerRole(actor.role)}, ${Date.now()})
        ON CONFLICT (org_id, holder_user_id) DO UPDATE
          SET blocked_by = EXCLUDED.blocked_by,
              blocked_by_role = EXCLUDED.blocked_by_role,
              blocked_at_ms = EXCLUDED.blocked_at_ms
      `;
    } else {
      if (standing === null) {
        return { changed: false, notify: false, holderUserId };
      }
      if (outranks(standing.by.role, actor.role)) {
        throw forbidden(
          'An Owner placed this block; only an Owner can lift it.',
        );
      }
      await tx`
        DELETE FROM app.api_key_holder_org_blocks
        WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
      `;
      await tx`
        DELETE FROM app.api_key_org_blocks
        WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
      `;
    }
    const previousState =
      standing === null
        ? undefined
        : {
            holderUserId,
            blocked: true,
            blockedBy: standing.by.userId,
            blockedByRole: standing.by.role,
          };
    await createAuditLog(tx, {
      organizationId,
      actorId: actor.userId,
      ...(emailParts.plaintext !== undefined
        ? { actorEmail: emailParts.plaintext }
        : {}),
      ...(emailParts.hash !== undefined
        ? { actorEmailHash: emailParts.hash }
        : {}),
      actorRole: actor.role,
      actorType: 'user',
      action: args.blocked ? 'api_key.blocked' : 'api_key.unblocked',
      category: 'security',
      // The person, not a key: the block covers every key of theirs.
      resourceType: 'user',
      resourceId: holderUserId,
      ...(previousState !== undefined ? { previousState } : {}),
      ...(args.blocked
        ? {
            newState: {
              holderUserId,
              blocked: true,
              blockedBy: actor.userId,
              blockedByRole: blockerRole(actor.role),
            },
          }
        : {}),
      ...(ipParts.plaintext !== undefined
        ? { ipAddress: ipParts.plaintext }
        : {}),
      ...(ipParts.hash !== undefined ? { actorIpHash: ipParts.hash } : {}),
      ...(actor.userAgent !== undefined ? { userAgent: actor.userAgent } : {}),
      status: 'success',
    });
    await emitHintInTx(tx, {
      orgId: organizationId,
      entity: API_KEY_HINT_ENTITY,
      entityId: holderUserId,
    });
    return {
      changed: true,
      notify: !args.blocked || standing === null,
      holderUserId,
    };
  });
  if (!outcome.notify) return { changed: outcome.changed };

  // The holder hears that their keys stopped, or work again, here. The
  // block holds either way: a notice that cannot be written is logged.
  // Migration 0245 writes the same row for the blocks it folds.
  try {
    await notifyUser(sql, {
      organizationId,
      userId: outcome.holderUserId,
      type: args.blocked
        ? API_KEY_BLOCKED_NOTIFICATION_TYPE
        : API_KEY_UNBLOCKED_NOTIFICATION_TYPE,
      titleKey: args.blocked ? 'apiKeyBlockedForYou' : 'apiKeyUnblockedForYou',
      bodyKey: args.blocked
        ? 'apiKeyBlockedForYouBody'
        : 'apiKeyUnblockedForYouBody',
      params: {
        name: actor.name || actor.email || actor.userId,
        apiKeys: true,
      },
      resourceType: 'user',
      resourceId: outcome.holderUserId,
      actorType: 'user',
      actorId: actor.userId,
    });
  } catch (error) {
    console.error(
      '[api-keys] failed to notify the holder of a block change',
      error instanceof Error ? error.message : error,
    );
  }
  return { changed: true };
}
