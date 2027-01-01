import path from 'node:path';

import {
  ifMatchHolds,
  parseEntityTag,
  parseEntityTagList,
} from '@tale/shared/http/entity-tag';
import { epochMsSchema } from '@tale/shared/schemas/epoch-ms';
import {
  isValidSkillSlug,
  SKILL_EDIT_VISIBILITIES,
  skillEditFields,
} from '@tale/shared/schemas/skills';
import { Hono, type Context } from 'hono';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';

import type { KnowledgeAccessScope } from '../../lib/knowledge/types.ts';
import { KNOWLEDGE_QUERY_MAX } from '../../lib/knowledge/types.ts';
import { defineAbilityFor } from '../../lib/permissions/ability.ts';
import { EMBEDDING_SLUG } from '../../lib/shared/constants/usage.ts';
import { attachmentDisposition } from '../../lib/shared/http/content-disposition.ts';
import { dataSourceSchema } from '../../lib/shared/schemas/common.ts';
import {
  blankStringsAsAbsent,
  blankStringsAsNull,
} from '../../lib/shared/utils/blank-strings.ts';
import { boundedJsonObject } from '../../lib/shared/utils/json-bounds.ts';
import { getUserTeamIds } from '../auth/membership.ts';
import { decideInstanceAdmin } from '../core/deployment/auth_policy.ts';
import {
  CONTENT_MAX_LENGTH,
  KNOWLEDGE_SOURCE_PROVIDER,
  normalizeTopicKey,
  TOPIC_MAX_LENGTH,
} from '../core/knowledge_entries/constants.ts';
import { isAudienceAdmin } from '../core/lib/audience.ts';
import { PRODUCT_CATEGORY_MAX } from '../core/products/field_limits.ts';
import {
  deleteSkillForViewer,
  listSkillsForViewer,
  readSkillAssetForViewer,
  readSkillForViewer,
  saveSkillForViewer,
  type SkillWritePrecondition,
} from '../core/skills/file_actions.ts';
import type { ApiKeyOwner } from '../domains/api_keys/owners.ts';
import { ChatBudgetExceededError } from '../domains/chat/budget-admission.ts';
import {
  contactBulkItemSchema,
  contactCreateSchema,
  contactExternalIdText,
  contactFieldsSchema,
} from '../domains/contacts/input-schema.ts';
import {
  bulkCreateContacts,
  createContact,
  deleteContact,
  getContact,
  listContacts,
  restoreContact,
  updateContact,
  type ContactScope,
} from '../domains/contacts/service.ts';
import {
  assertDocumentsWriteRole,
  createHubDocument,
  deleteDocumentHard,
  type DocumentRow,
  getDocumentById,
  listHubDocumentsPage,
  queueRagIndexingRetry,
  readDocumentIndexing,
  readDocumentRestExtras,
  requireDocumentWriteAccess,
  updateDocument,
} from '../domains/documents/service.ts';
import type { DocumentIndexingState } from '../domains/file_metadata/indexing-state.ts';
import { deleteOrgBlobRefs } from '../domains/files/service.ts';
import {
  KnowledgeError,
  searchKnowledgeForOrg,
} from '../domains/knowledge/service.ts';
import { syncRagDocumentScope } from '../domains/knowledge/service.ts';
import {
  createKnowledgeEntry,
  deleteKnowledgeEntry,
  entryReadableClause,
  findActiveEntryForDocument,
  getKnowledgeEntryVersions,
  type KnowledgeEntryReader,
  updateKnowledgeEntry,
} from '../domains/knowledge_entries/service.ts';
import { resolveModelApiGate } from '../domains/model_api/access.ts';
import { listUserOrganizations } from '../domains/organizations/service.ts';
import {
  productCreateSchema,
  productPatchSchema,
} from '../domains/products/input-schema.ts';
import {
  createProduct,
  deleteProduct,
  getProduct,
  listProducts,
  updateProduct,
  type ProductScope,
} from '../domains/products/service.ts';
import { PRODUCT_STATUSES } from '../domains/products/service.ts';
import {
  withOneSkillAttribution,
  withSkillAttribution,
} from '../domains/skills/attribution.ts';
import { auditSkillWrite } from '../domains/skills/audit.ts';
import {
  assertSkillTeamsAssignable,
  SKILL_ERROR_STATUS,
} from '../domains/skills/errors.ts';
import {
  auditIfPublishRefused,
  maySkillPublishOrgWide,
} from '../domains/skills/publish.ts';
import { unequipDeletedSkill } from '../domains/skills/unequip.ts';
import { withSkillWriterLock } from '../domains/skills/writer-lock.ts';
import { listTeamDirectory } from '../domains/teams/service.ts';
import {
  entityTagOf,
  ifNoneMatchMatches,
  modifiedSince,
} from '../lib/conditional-get.ts';
import { resolveOrgSlug } from '../lib/org-config.ts';
import { mayActAs } from './actor.ts';
import {
  productRestImageSchema,
  productRestPayload,
  validateRestProductImage,
} from './product-images.ts';
import {
  codedRefusalResponse,
  documentDeleteRefusal,
  domainErrorResponse,
  formatKeysetCursor,
  loadRestProject,
  mintCursor,
  noQuery,
  notFound,
  PAGE_QUERY,
  nonBlank,
  parseBody,
  queryFilter,
  readIntegerCursor,
  readKeysetCursor,
  readPageLimit,
  readQuery,
  restApiKeyId,
  restBudgetExceeded,
  type RestEnv,
  restProjectAuth,
  serveDocumentBytes,
  houseIssueMessage,
  restChargeOrg,
  schemaIssues,
} from './shared.ts';
import { mayExportNotifications } from './v1-notifications.ts';

/**
 * /api/v1 core resources: contacts, products, documents (the Knowledge-Hub
 * lane), knowledge entries, knowledge search and skills (the file
 * layer, reused). Thin adapters over the SAME domain services the app
 * surface uses, shaped like the 0.4 REST handlers.
 */

/** Bodies larger than the door's default cap, bounded here: a document's
 * inline `content` may run to 5,000,000 characters (up to four bytes each,
 * escaped), a bulk create to 500 contacts with 10,000-character notes. */
const DOCUMENT_BODY_BYTES = 32 * 1024 * 1024;
const BULK_BODY_BYTES = 8 * 1024 * 1024;
/** A skill body may run to `MAX_SKILL_BODY_BYTES` of UTF-8, and JSON
 * escaping can multiply a byte by six (`\u0001`), so the save's own byte
 * cap sits above the worst encoding of a body the schema accepts. */
const SKILL_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The skills PUT body: the file layer's own field caps (`skillEditFields`)
 * with the visibilities a save may SET — never the retired `private`, so
 * a refusal cannot advertise it — and no other key (a body `slug` that
 * contradicts the URL is refused, not silently ignored).
 */
const skillEditBodySchema = z
  .object({
    ...skillEditFields,
    visibility: z.enum(SKILL_EDIT_VISIBILITIES).optional(),
  })
  .strict();

/** The contacts/products precondition: the `updatedAt` last read; a row
 * another writer moved on answers 409 `CONTACT_STALE` / `PRODUCT_STALE`. */
const expectedUpdatedAtField = {
  expectedUpdatedAt: epochMsSchema.optional(),
};

/**
 * The CRM bodies, composed with the door's one reading of a blank string:
 * on a create (and every bulk row) a blank optional field reads as left
 * out, so a CSV-shaped row imports cleanly; on a patch a blank reads as
 * `null`, which clears the field — the same clearing an explicit `null`
 * does. A blank required field (a product's `name`) keeps its own "must
 * not be blank". `""` used to be a silent no-op on one field and stored
 * as `""` on the next, and no spelling cleared a field at all.
 */
const contactCreateBody = blankStringsAsAbsent(contactCreateSchema);
/**
 * The bulk import's ENVELOPE — the `contacts` array, 1..500 rows, no other
 * key — is what the whole request is held to (400 `INVALID_BODY`). The rows
 * themselves are validated one at a time by the handler, so a row the schema
 * refuses fails ALONE, reported under `errors[]` with its `issues`, while
 * the rest land: the operation documents per-row independence, and a
 * 500-row export with one bad address used to die whole with nothing
 * created (2026-09-14 evaluation, g7-2).
 */
const contactBulkBody = z
  .object({
    // At least one row: an empty batch used to answer 201 with nothing
    // created — a success no caller meant.
    contacts: z.array(z.unknown()).min(1).max(500),
  })
  .strict();
const contactBulkRow = blankStringsAsAbsent(contactBulkItemSchema);
const contactPatchBody = blankStringsAsNull(
  contactFieldsSchema.extend(expectedUpdatedAtField),
);

/** Whose key it is: a person's own (`user`, each of their organizations that
 * admits it), one made for a member, or a team's, a project's or the
 * organization's own — the last four work in one organization only. */
interface KeyOwnerFacts {
  kind: 'user' | 'member' | 'team' | 'project' | 'organization';
  team: { id: string; name: string | null } | null;
  project: { id: string; name: string | null } | null;
}

/** What `/me` says about the key itself. Keys are minted, rotated and
 * revoked in the app — nothing under `/api/v1` does — so this is the one
 * place an unattended caller can see its own expiry coming. */
interface KeyFacts {
  id: string;
  name: string | null;
  /** Epoch ms; null for a key that never expires. */
  expiresAt: number | null;
  owner: KeyOwnerFacts;
}

/**
 * The key row behind the verified session — by the id the door stashed,
 * never by the plaintext. The api-key plugin's synthesized session names
 * the key's expiry only when it has one (a never-expiring key gets a
 * session-length date instead), so the row is the honest source. A row
 * that vanished between the door and here (revoked mid-request) reads as
 * no key.
 */
async function readKeyFacts(
  sql: Sql,
  apiKeyId: string,
  owner: ApiKeyOwner | null,
): Promise<KeyFacts | null> {
  if (apiKeyId === '') return null;
  const rows = await sql<
    {
      id: string;
      name: string | null;
      expiresAt: Date | null;
      teamName: string | null;
      projectName: string | null;
    }[]
  >`
    SELECT k."id", k."name", k."expiresAt",
           (SELECT t."name" FROM "team" t
            WHERE t."id" = ${owner?.teamId ?? null}) AS "teamName",
           (SELECT p.name FROM app.projects p
            WHERE p.id = ${owner?.projectId ?? null}) AS "projectName"
    FROM "apikey" k WHERE k."id" = ${apiKeyId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    name: row.name,
    expiresAt: row.expiresAt instanceof Date ? row.expiresAt.getTime() : null,
    owner: {
      kind: owner?.kind ?? 'user',
      team:
        owner?.teamId != null ? { id: owner.teamId, name: row.teamName } : null,
      project:
        owner?.projectId != null
          ? { id: owner.projectId, name: row.projectName }
          : null,
    },
  };
}

export function createCoreRoutes(deps: { sql: Sql }): Hono<RestEnv> {
  const app = new Hono<RestEnv>();

  const scope = (c: Context<RestEnv>): ContactScope & ProductScope => ({
    organizationId: c.get('organizationId'),
    userId: c.get('userId'),
    role: c.get('role'),
  });

  // ---- the key holder -----------------------------------------------------
  /** Who the key acts as and where: the organization this request resolved
   * to (its slug is the `X-Organization-Slug` value a multi-org key must
   * send) and every organization the holder belongs to — no other route
   * tells a client its own slug. */
  app.get('/me', noQuery, async (c) => {
    const owner = c.get('apiKeyOwner');
    // A key bound to one organization works there alone: that is the one
    // organization it lists, with the role it acts with.
    const memberships =
      owner === null
        ? await listUserOrganizations(deps.sql, c.get('userId'))
        : (
            await deps.sql<{ name: string }[]>`
              SELECT "name" FROM "organization"
              WHERE "id" = ${c.get('organizationId')} LIMIT 1
            `
          ).map((org) => ({
            organizationId: c.get('organizationId'),
            slug: c.get('orgSlug'),
            name: org.name,
            role: c.get('role'),
          }));
    // The one gate on this surface a role does not decide — the
    // browser-session pool's import and delete sit behind the deployment
    // editor allowlist (`TALE_DEPLOYMENT_CONFIG_ADMINS`) — answered here
    // from the memberships already loaded, so a client learns before its
    // first write whether the key may make it instead of branching on a
    // 403 it could not have foreseen.
    const deploymentEditor = decideInstanceAdmin({
      email: c.get('userEmail'),
      members: memberships.map((membership) => ({
        organizationId: membership.organizationId,
        role: membership.role,
      })),
      write: true,
    }).ok;
    return c.json({
      user: { id: c.get('userId'), email: c.get('userEmail') },
      organization: {
        id: c.get('organizationId'),
        slug: c.get('orgSlug'),
        role: c.get('role'),
      },
      organizations: memberships.map((membership) => ({
        id: membership.organizationId,
        slug: membership.slug ?? null,
        name: membership.name,
        role: membership.role,
      })),
      capabilities: {
        deploymentEditor,
        // The gate eight operations document as "the developer capability"
        // — a live run start, cancel and delete, the trigger doors, an
        // automation delete, the project install and the MCP authoring
        // tools — is the role's `developerSettings` ability (owner, admin,
        // developer). It had no wire representation, so a client could not
        // pre-flight it (2026-09-14 evaluation, g5-12).
        developer: defineAbilityFor(c.get('role')).can(
          'read',
          'developerSettings',
        ),
        // The notification export's own gate (v1-notifications.ts): an owner
        // or admin by role, anyone else only through a live
        // `tale:notifications.export` grant — so a delegated mirror worker
        // confirms its grant before its first page, not from a 403. An admin
        // costs no query.
        notificationExport: await mayExportNotifications(
          deps.sql,
          {
            organizationId: c.get('organizationId'),
            userId: c.get('userId'),
            role: c.get('role'),
          },
          Date.now(),
        ),
        actAs: await mayActAs(
          deps.sql,
          {
            organizationId: c.get('organizationId'),
            userId: c.get('userId'),
            role: c.get('role'),
          },
          Date.now(),
        ),
        // The skill write doors' organization-wide gate (`skill_sharing` and
        // `tale:skills.publish`): whether a `PUT /skills/{slug}` that shares
        // a skill with the whole organization would pass, so a sync learns it
        // before a 403 `SKILL_PUBLISH_FORBIDDEN`.
        skillPublish: await maySkillPublishOrgWide(deps.sql, {
          organizationId: c.get('organizationId'),
          userId: c.get('userId'),
          role: c.get('role'),
        }),
        // The model endpoints' two gates (`/api/v1/openai`,
        // `/api/v1/anthropic`): the organization turned them on and this
        // key holder may call them — by role, or by a live
        // `tale:models.api` grant — so a client learns it before a 403
        // `MODEL_API_DISABLED` / `MODEL_API_FORBIDDEN`.
        modelApi:
          (
            await resolveModelApiGate(deps.sql, {
              organizationId: c.get('organizationId'),
              orgSlug: c.get('orgSlug'),
              userId: c.get('userId'),
              role: c.get('role'),
            })
          ).kind === 'open',
      },
      key: await readKeyFacts(deps.sql, c.get('apiKeyId'), owner),
    });
  });

  /**
   * GET /teams — every team of the organization, by name, for any key
   * holder: the ids `teamIds` (projects, documents) and `teams` (skills)
   * take, which no operation used to answer — a caller could set an
   * audience only with an id a person copied out of the app (2026-09-19
   * evaluation, K4-1). A team's name is what every audience badge shows,
   * so the list is the app's own directory read, not the holder's
   * memberships; `member` says which teams the key holder belongs to, the
   * pre-flight for the audience a non-admin may assign
   * (`TEAM_ACCESS_DENIED`). A complete set: teams are few.
   */
  app.get('/teams', noQuery, async (c) => {
    const organizationId = c.get('organizationId');
    const [teams, mine] = await Promise.all([
      listTeamDirectory(deps.sql, organizationId),
      getUserTeamIds(deps.sql, organizationId, c.get('userId')),
    ]);
    const memberOf = new Set(mine);
    return c.json({
      teams: teams.map((team) => ({
        id: team.id,
        name: team.name,
        member: memberOf.has(team.id),
      })),
    });
  });

  // ---- contacts -----------------------------------------------------------
  // The shared field shape (domains/contacts/input-schema.ts), strict: an
  // unknown key answers the documented INVALID_BODY instead of vanishing.

  /** Keyset-paginated (`cursor` = the previous page's `continueCursor`, a
   * signed opaque token — `readKeysetCursor`); `limit` 1..200, default 25. */
  app.get('/contacts', async (c) => {
    const query = readQuery(c, {
      ...PAGE_QUERY,
      // A `source` filter is a closed set on the write side, so it is one
      // here too: an unknown value answers 400 `INVALID_QUERY` naming the
      // set, the way `products?status=` does — not a silently empty page
      // that reads as "no contacts from this source" (2026-09-14 eval, g7-5).
      source: queryFilter(64).pipe(dataSourceSchema).optional(),
    });
    if (query instanceof Response) return query;
    const cursor = readKeysetCursor(c, 'contacts');
    if (cursor instanceof Response) return cursor;
    const limit = readPageLimit(c, { fallback: 25, max: 200 });
    if (limit instanceof Response) return limit;
    try {
      const result = await listContacts(deps.sql, scope(c), {
        ...(query.source !== undefined ? { source: query.source } : {}),
        cursor:
          cursor === null ? null : { updatedAt: cursor.at, id: cursor.id },
        limit,
      });
      return c.json({
        page: result.items,
        isDone: result.nextCursor === null,
        continueCursor:
          result.nextCursor === null
            ? ''
            : mintCursor(
                c,
                'contacts',
                formatKeysetCursor(
                  result.nextCursor.updatedAt,
                  result.nextCursor.id,
                ),
              ),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.post('/contacts', async (c) => {
    const body = await parseBody(c, contactCreateBody);
    if (body instanceof Response) return body;
    try {
      const id = await deps.sql.begin((tx) =>
        createContact(tx, scope(c), {
          ...body,
          externalId: contactExternalIdText(body.externalId),
          source: body.source ?? 'api_import',
        }),
      );
      return c.json({ id }, 201, { location: `/api/v1/contacts/${id}` });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.post('/contacts/bulk', async (c) => {
    const body = await parseBody(c, contactBulkBody, {
      maxBytes: BULK_BODY_BYTES,
    });
    if (body instanceof Response) return body;
    try {
      // Per-row validation: a refused row is reported at its input index
      // with the same field-named issues a single create answers, and the
      // valid rows go on to the domain's own per-row lane (duplicates).
      const valid: { index: number; item: z.infer<typeof contactBulkRow> }[] =
        [];
      const refused: {
        index: number;
        error: string;
        errorCode: 'INVALID_BODY';
        issues: { path: string; message: string }[];
        contact: unknown;
      }[] = [];
      for (const [index, row] of body.contacts.entries()) {
        const parsed = contactBulkRow.safeParse(row, {
          reportInput: true,
          error: houseIssueMessage,
        });
        if (parsed.success) {
          valid.push({ index, item: parsed.data });
          continue;
        }
        const issues = schemaIssues(
          parsed.error,
          'is not a field a contact row takes',
        );
        const first = issues[0];
        refused.push({
          index,
          error:
            first === undefined
              ? 'invalid row'
              : first.path === ''
                ? `invalid row: ${first.message}`
                : `invalid row: "${first.path}" ${first.message}`,
          errorCode: 'INVALID_BODY',
          issues,
          contact: row,
        });
      }
      const landed = await bulkCreateContacts(
        deps.sql,
        scope(c),
        valid.map((entry) => entry.item),
      );
      // The domain answered by position in the VALID list; map back to the
      // caller's own indexes so `created[].index` and `errors[].index` name
      // the rows as sent.
      const originalIndex = (position: number): number =>
        valid[position]?.index ?? position;
      const errors: (
        | (typeof refused)[number]
        | (typeof landed.errors)[number]
      )[] = [...refused];
      for (const entry of landed.errors) {
        errors.push({ ...entry, index: originalIndex(entry.index) });
      }
      errors.sort((a, b) => a.index - b.index);
      const created: { index: number; id: string }[] = [];
      for (const entry of landed.created) {
        created.push({ index: originalIndex(entry.index), id: entry.id });
      }
      created.sort((a, b) => a.index - b.index);
      return c.json(
        {
          success: landed.success,
          failed: landed.failed + refused.length,
          created,
          errors,
        },
        201,
      );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** The live contact, or the documented 404. A DELETE trashes the row
   * (governance owns the hard erase), and the directory hides trash — so
   * this door does too: a trashed contact reads, patches and deletes as
   * absent, the way the reference promises "404 when it is gone". */
  const loadLiveContact = async (
    c: Context<RestEnv>,
    contactId: string,
  ): Promise<Awaited<ReturnType<typeof getContact>> | Response> => {
    const contact = await getContact(deps.sql, scope(c), contactId);
    if (contact.lifecycleStatus === 'trashed') {
      return notFound(c, 'Contact not found', 'CONTACT_NOT_FOUND');
    }
    return contact;
  };

  app.get('/contacts/:id', noQuery, async (c) => {
    try {
      const contact = await loadLiveContact(c, c.req.param('id'));
      if (contact instanceof Response) return contact;
      return c.json(contact);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Partial update, answering the contact as it now stands. `null` clears
   * an optional field (a blank string reads as `null`); `metadata` merges
   * per RFC 7396 and `address` is replaced whole. */
  app.patch('/contacts/:id', async (c) => {
    const body = await parseBody(c, contactPatchBody);
    if (body instanceof Response) return body;
    try {
      const current = await loadLiveContact(c, c.req.param('id'));
      if (current instanceof Response) return current;
      await deps.sql.begin((tx) =>
        updateContact(tx, scope(c), current.id, {
          ...body,
          externalId: contactExternalIdText(body.externalId),
          source: body.source,
        }),
      );
      const updated = await getContact(deps.sql, scope(c), current.id);
      return c.json(updated);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.delete('/contacts/:id', async (c) => {
    try {
      const current = await loadLiveContact(c, c.req.param('id'));
      if (current instanceof Response) return current;
      await deps.sql.begin((tx) => deleteContact(tx, scope(c), current.id));
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Restore a contact from the trash — the remedy a frozen mirror's 409
   * names. Body-less; a live contact is a no-op answering the contact
   * (the "already there" idiom); the create's own 409s when a live contact
   * has since taken its email or external id. */
  app.post('/contacts/:id/restore', async (c) => {
    const body = await parseBody(c, z.object({}).strict(), { optional: true });
    if (body instanceof Response) return body;
    try {
      await deps.sql.begin((tx) =>
        restoreContact(tx, scope(c), c.req.param('id')),
      );
      const restored = await loadLiveContact(c, c.req.param('id'));
      if (restored instanceof Response) return restored;
      return c.json(restored);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  // ---- products -----------------------------------------------------------
  // The shared field shape (domains/products/input-schema.ts), strict and
  // capped at the domain's own limits; the patch also takes the contacts
  // precondition (`expectedUpdatedAt`).

  /** Keyset-paginated like /contacts; `status` and `category` narrow. */
  app.get('/products', async (c) => {
    const query = readQuery(c, {
      ...PAGE_QUERY,
      category: queryFilter(PRODUCT_CATEGORY_MAX).optional(),
      status: z.enum(PRODUCT_STATUSES).optional(),
    });
    if (query instanceof Response) return query;
    const cursor = readKeysetCursor(c, 'products');
    if (cursor instanceof Response) return cursor;
    const limit = readPageLimit(c, { fallback: 25, max: 200 });
    if (limit instanceof Response) return limit;
    try {
      const result = await listProducts(deps.sql, scope(c), {
        ...(query.category !== undefined ? { category: query.category } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        cursor:
          cursor === null ? null : { updatedAt: cursor.at, id: cursor.id },
        limit,
      });
      return c.json({
        page: result.items.map((product) =>
          productRestPayload(c.req.raw, product),
        ),
        isDone: result.nextCursor === null,
        continueCursor:
          result.nextCursor === null
            ? ''
            : mintCursor(
                c,
                'products',
                formatKeysetCursor(
                  result.nextCursor.updatedAt,
                  result.nextCursor.id,
                ),
              ),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.post('/products', async (c) => {
    const body = await parseBody(
      c,
      blankStringsAsAbsent(
        productCreateSchema.extend({
          imageUrl: productRestImageSchema(c.req.raw, c.get('organizationId')),
        }),
      ),
    );
    if (body instanceof Response) return body;
    try {
      const id = await deps.sql.begin(async (tx) => {
        await validateRestProductImage(tx, scope(c), body.imageUrl);
        return createProduct(tx, scope(c), body);
      });
      return c.json({ id }, 201, { location: `/api/v1/products/${id}` });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/products/:id', noQuery, async (c) => {
    try {
      const product = await getProduct(deps.sql, scope(c), c.req.param('id'));
      if (!product)
        return notFound(c, 'Product not found', 'PRODUCT_NOT_FOUND');
      return c.json(productRestPayload(c.req.raw, product));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Partial update, answering the product as it now stands. `null` clears
   * an optional field (a blank string reads as `null`; a blank `name` is
   * refused); `metadata` merges per RFC 7396. */
  app.patch('/products/:id', async (c) => {
    const body = await parseBody(
      c,
      blankStringsAsNull(
        productPatchSchema.extend({
          imageUrl: productRestImageSchema(c.req.raw, c.get('organizationId')),
        }),
      ),
    );
    if (body instanceof Response) return body;
    try {
      const released = await deps.sql.begin(async (tx) => {
        await validateRestProductImage(tx, scope(c), body.imageUrl);
        return updateProduct(tx, scope(c), c.req.param('id'), body);
      });
      // The superseded managed image's bytes go once the row is gone.
      await deleteOrgBlobRefs(deps.sql, c.get('organizationId'), released);
      const updated = await getProduct(deps.sql, scope(c), c.req.param('id'));
      if (!updated)
        return notFound(c, 'Product not found', 'PRODUCT_NOT_FOUND');
      return c.json(productRestPayload(c.req.raw, updated));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.delete('/products/:id', async (c) => {
    try {
      const released = await deps.sql.begin((tx) =>
        deleteProduct(tx, scope(c), c.req.param('id')),
      );
      await deleteOrgBlobRefs(deps.sql, c.get('organizationId'), released);
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  // ---- documents (the Knowledge-Hub lane) ---------------------------------
  // Project files are NOT addressable here (opaque 404) — they are managed
  // through the project REST family; this mirrors the 0.4 hub gate.
  const hubDocumentPayload = (
    doc: DocumentRow,
    extras: { content: string | null } | null,
    indexing: DocumentIndexingState | undefined,
  ) => ({
    id: doc.id,
    title: doc.title,
    content: extras?.content ?? null,
    fileId: doc.fileRef,
    mimeType: doc.mimeType,
    extension: doc.extension,
    sourceProvider: doc.sourceProvider,
    // The audience — every team the document is scoped to; [] = org-wide.
    // `teamId` stays as the deprecated single-team spelling (its first).
    teamIds: doc.teamTags,
    teamId: doc.teamId,
    folderId: doc.folderId,
    metadata: doc.metadata,
    // The platform's own digest of the stored bytes (a knowledge entry's
    // content, a synced file) — a column, never a key in the caller-owned
    // `metadata` bag, so a metadata patch can no longer drop it.
    contentHash: doc.contentHash,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    // Where a file-backed document stands in the search corpus — absent
    // for a content-only document (never indexed) and for a blob the
    // platform does not track — so a client can poll after a create or a
    // `retry-indexing` instead of sleeping blind.
    ...(indexing !== undefined ? { indexing } : {}),
  });

  /** The indexing state of every file-backed document on a page, by blob. */
  const indexingOf = (
    c: Context<RestEnv>,
    docs: readonly DocumentRow[],
    sql: Sql | TransactionSql = deps.sql,
  ) =>
    readDocumentIndexing(sql, c.get('organizationId'), [
      ...new Set(
        docs
          .map((doc) => doc.fileRef)
          .filter((ref): ref is string => ref !== null),
      ),
    ]);

  /** The active knowledge entry a `knowledge`-sourced document backs, when
   * one does: such a document is the entry's own storage, and the entry's
   * delete (which retires the chain and trashes the document) is the
   * sanctioned path — a document door refuses to retire it sideways. */
  const knowledgeEntryBehind = async (
    c: Context<RestEnv>,
    doc: DocumentRow,
  ): Promise<Response | null> => {
    if (doc.sourceProvider !== KNOWLEDGE_SOURCE_PROVIDER) return null;
    const entry = await findActiveEntryForDocument(
      deps.sql,
      c.get('organizationId'),
      doc.id,
    );
    if (entry === null) return null;
    return c.json(
      {
        error: `This document backs the knowledge entry "${entry.topic}" (${entry.id}); delete or update the entry instead.`,
        code: 'DOCUMENT_HAS_KNOWLEDGE_ENTRY',
        data: { entryId: entry.id },
      },
      409,
    );
  };

  app.get('/documents', async (c) => {
    const query = readQuery(c, {
      ...PAGE_QUERY,
      sourceProvider: queryFilter(64).optional(),
      folderId: queryFilter(128).optional(),
    });
    if (query instanceof Response) return query;
    // The service decodes the `<createdAt>:<id>` position itself; the
    // signature is checked here so a token this list never answered is
    // refused, never read as page one.
    const cursor = readKeysetCursor(c, 'documents');
    if (cursor instanceof Response) return cursor;
    const limit = readPageLimit(c, { fallback: 25, max: 100 });
    if (limit instanceof Response) return limit;
    try {
      const auth = await restProjectAuth(deps.sql, c);
      // `folderId=root` is the hub root — the documents in no folder; any
      // other value is a folder id. Omitting it lists the whole hub.
      const result = await listHubDocumentsPage(deps.sql, auth, {
        ...(query.sourceProvider !== undefined
          ? { sourceProvider: query.sourceProvider }
          : {}),
        ...(query.folderId !== undefined
          ? { folderId: query.folderId === 'root' ? null : query.folderId }
          : {}),
        cursor:
          cursor === null ? null : formatKeysetCursor(cursor.at, cursor.id),
        limit,
      });
      const indexing = await indexingOf(c, result.page);
      return c.json({
        page: result.page.map((doc) =>
          hubDocumentPayload(
            doc,
            null,
            doc.fileRef === null ? undefined : indexing.get(doc.fileRef),
          ),
        ),
        isDone: result.isDone,
        continueCursor:
          result.continueCursor === ''
            ? ''
            : mintCursor(c, 'documents', result.continueCursor),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.post('/documents', async (c) => {
    const body = await parseBody(
      c,
      z
        .object({
          // Trimmed before the check, as the domain stores it: a blank
          // title is refused here with the house sentence, never as the
          // domain's own `DOCUMENT_TITLE_INVALID`.
          title: nonBlank(512),
          content: z.string().max(5_000_000).optional(),
          fileId: z.string().max(2048).optional(),
          mimeType: z.string().max(255).optional(),
          extension: z.string().max(32).optional(),
          sourceProvider: z.string().max(64).optional(),
          metadata: boundedJsonObject().optional(),
          // The audience: team ids of this organization the key holder may
          // assign (a non-admin's own); `teamId` is its single spelling.
          teamIds: z.array(nonBlank(128)).max(64).optional(),
          teamId: z.string().max(128).optional(),
          folderId: z.string().max(64).optional(),
        })
        .strict(),
      { maxBytes: DOCUMENT_BODY_BYTES },
    );
    if (body instanceof Response) return body;
    try {
      const auth = await restProjectAuth(deps.sql, c);
      const id = await deps.sql.begin((tx) =>
        createHubDocument(tx, auth, body),
      );
      return c.json({ id }, 201, { location: `/api/v1/documents/${id}` });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** One hub document, or the opaque 404 (missing, foreign, project file,
   * or a row that left the active lifecycle — trashed, or expired by a
   * project cascade and waiting for the retention sweep). */
  const loadHubDocument = async (
    c: Context<RestEnv>,
    documentId: string,
  ): Promise<DocumentRow | Response> => {
    const auth = await restProjectAuth(deps.sql, c);
    const doc = await getDocumentById(deps.sql, auth, documentId);
    if (
      doc.projectId !== null ||
      (doc.lifecycleStatus ?? 'active') !== 'active'
    ) {
      return notFound(c, 'Document not found', 'DOCUMENT_NOT_FOUND');
    }
    return doc;
  };

  app.get('/documents/:id', noQuery, async (c) => {
    try {
      const doc = await loadHubDocument(c, c.req.param('id'));
      if (doc instanceof Response) return doc;
      const extras = await readDocumentRestExtras(deps.sql, doc.id);
      const indexing = await indexingOf(c, [doc]);
      return c.json(
        hubDocumentPayload(
          doc,
          extras,
          doc.fileRef === null ? undefined : indexing.get(doc.fileRef),
        ),
      );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** The bytes lane of the Hub family — what `GET /documents/{id}` cannot
   * carry for a file-backed document (`content` is null there): the blob
   * streamed with the shared download choreography, or a content-only
   * document's inline text, so every Hub document reads back from one
   * URL. The same opaque 404 as the metadata read; HEAD answers the
   * headers alone (Hono routes HEAD through the GET handler). */
  app.get('/documents/:id/content', noQuery, async (c) => {
    try {
      const doc = await loadHubDocument(c, c.req.param('id'));
      if (doc instanceof Response) return doc;
      return await serveDocumentBytes(c, deps.sql, doc, {
        absent: { message: 'Document not found', code: 'DOCUMENT_NOT_FOUND' },
        inline: async () =>
          (await readDocumentRestExtras(deps.sql, doc.id))?.content ?? null,
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Partial update. Answers 200 with the document as it now stands (the
   * GET view) — a client that sent `expectedUpdatedAt` needs the new
   * `updatedAt` for its next write, which a 204 could never carry. */
  app.patch('/documents/:id', async (c) => {
    const body = await parseBody(
      c,
      z
        .object({
          title: nonBlank(512).optional(),
          content: z.string().max(5_000_000).nullable().optional(),
          // Merged per RFC 7396 by the service (the contacts/products
          // rule): sent keys are set, omitted keys stay, a key sent as
          // `null` is removed, the whole field as `null` clears it.
          metadata: boundedJsonObject().nullable().optional(),
          mimeType: z.string().max(255).nullable().optional(),
          extension: z.string().max(32).nullable().optional(),
          sourceProvider: z.string().max(64).nullable().optional(),
          // The audience, replaced whole ([] = organization-wide); `teamId`
          // is its single-team spelling (`null` clears).
          teamIds: z.array(nonBlank(128)).max(64).optional(),
          teamId: z.string().max(128).nullable().optional(),
          folderId: z.string().max(64).nullable().optional(),
          // The contacts/products precondition: the `updatedAt` last read;
          // a document another writer moved on answers 409 DOCUMENT_STALE.
          expectedUpdatedAt: epochMsSchema.optional(),
        })
        .strict(),
      { maxBytes: DOCUMENT_BODY_BYTES },
    );
    if (body instanceof Response) return body;
    try {
      const doc = await loadHubDocument(c, c.req.param('id'));
      if (doc instanceof Response) return doc;
      // A knowledge entry's backing document keeps its content and identity
      // through the entry (a supersede rewrites them); the entry door is
      // the way to change what it says.
      if (
        body.title !== undefined ||
        body.content !== undefined ||
        body.mimeType !== undefined ||
        body.extension !== undefined
      ) {
        const backing = await knowledgeEntryBehind(c, doc);
        if (backing) return backing;
      }
      const auth = await restProjectAuth(deps.sql, c);
      const ifMatch = c.req.header('if-match');
      const result = await deps.sql.begin(async (tx) => {
        if (ifMatch !== undefined) {
          // Validate the GET representation after acquiring the SAME row
          // lock updateDocument holds. A preflight ETag check can pass
          // before another writer commits, then overwrite that writer.
          const locked = await requireDocumentWriteAccess(tx, auth, doc.id, {
            lock: true,
          });
          if (
            locked.projectId !== null ||
            (locked.lifecycleStatus ?? 'active') !== 'active'
          ) {
            return notFound(c, 'Document not found', 'DOCUMENT_NOT_FOUND');
          }
          const extras = await readDocumentRestExtras(tx, locked.id);
          const indexing = await indexingOf(c, [locked], tx);
          const current = hubDocumentPayload(
            locked,
            extras,
            locked.fileRef === null ? undefined : indexing.get(locked.fileRef),
          );
          const etag = entityTagOf(
            new TextEncoder().encode(JSON.stringify(current)),
          );
          if (
            !ifMatchHolds(parseEntityTagList(ifMatch), parseEntityTag(etag))
          ) {
            return c.json(
              {
                error:
                  'The document does not carry the entity tag If-Match names — reload it, merge, and send its current etag',
                code: 'PRECONDITION_FAILED',
                data: { etag },
              },
              412,
            );
          }
        }
        return updateDocument(tx, auth, { documentId: doc.id, ...body });
      });
      if (result instanceof Response) return result;
      // Same post-commit re-stamp as the app door: a team or folder change
      // moves the corpus filters, not the embeddings.
      if (
        (result.teamScopeChanged || result.folderChanged) &&
        result.fileRef !== null
      ) {
        await syncRagDocumentScope(deps.sql, auth.organizationId, doc.id);
      }
      const updated = await getDocumentById(deps.sql, auth, doc.id);
      const extras = await readDocumentRestExtras(deps.sql, updated.id);
      const indexing = await indexingOf(c, [updated]);
      const payload = hubDocumentPayload(
        updated,
        extras,
        updated.fileRef === null ? undefined : indexing.get(updated.fileRef),
      );
      // The 200 is the GET's representation, so it carries that
      // representation's tag — the value the next `If-Match` sends, without
      // a read in between (RFC 5789 §2; 2026-09-14 evaluation, h4).
      return c.json(payload, 200, {
        etag: entityTagOf(new TextEncoder().encode(JSON.stringify(payload))),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.delete('/documents/:id', async (c) => {
    try {
      const doc = await loadHubDocument(c, c.req.param('id'));
      if (doc instanceof Response) return doc;
      // Deleting an entry's backing document would retire the whole
      // knowledge chain sideways, with no warning — the entry's own delete
      // is the documented path, so this door refuses instead.
      const backing = await knowledgeEntryBehind(c, doc);
      if (backing) return backing;
      const auth = await restProjectAuth(deps.sql, c);
      // The SESSION delete whole — org-role write gate, the controlled-record
      // protection predicate (in_review/approved AND retained approved
      // history, `assertRecordTrashableJson` — never re-derived from `state`
      // alone), legal holds, sync stop, the audit row, then the purge.
      await deleteDocumentHard(deps.sql, auth, doc.id);
      return c.body(null, 204);
    } catch (error) {
      return documentDeleteRefusal(c, error);
    }
  });

  /** Re-queue a Hub document's blob through the SAME guards the app's
   * "Index now" uses (`queueRagIndexingRetry`): the write role, the
   * per-user `file:rag-retry` budget (the door-wide 429), the unsupported
   * and in-flight guards. The door used to carry its own copy without the
   * last three, and answered `rag-opt-out` for a file that opted out at its
   * bind — an explicit retry is the opt-in now, so such a file queues. */
  app.post('/documents/:id/retry-indexing', async (c) => {
    // Body-less, like every other action door (2026-09-14 evaluation, h5).
    const body = await parseBody(c, z.object({}).strict(), { optional: true });
    if (body instanceof Response) return body;
    try {
      // Write-shaped: it rewrites RAG bookkeeping and enqueues billable
      // indexing — the same matrix gate as the session Retry affordance,
      // judged before the load so a reader gets the 403, not a probe.
      assertDocumentsWriteRole({ role: c.get('role') });
      const doc = await loadHubDocument(c, c.req.param('id'));
      if (doc instanceof Response) return doc;
      const auth = await restProjectAuth(deps.sql, c);
      const outcome = await queueRagIndexingRetry(deps.sql, auth, doc);
      if (outcome.kind === 'queued') return c.json({ status: 'indexing' });
      return c.json({ status: 'skipped', reason: outcome.kind });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  // ---- knowledge search ----------------------------------------------------
  // Search is read-only. A key acts as its user: a project URL searches
  // only that project's files; the global URL searches visible Hub teams
  // and registered websites without admitting project or email attachments.
  const knowledgeSearchBody = z
    .object({
      // Trimmed before the length check: a whitespace-only query is a
      // mistake to name, not a search that answers nothing.
      query: z.string().trim().min(1).max(KNOWLEDGE_QUERY_MAX),
      corpus: z.enum(['documents', 'web', 'all']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      minSimilarity: z.number().min(0).max(1).optional(),
    })
    .strict();
  const projectKnowledgeSearchBody = knowledgeSearchBody.extend({
    corpus: z.literal('documents').optional(),
  });
  /** What a 503 from the embedding provider asks a consumer to wait —
   * advisory, in whole seconds, the way the rate-limits page's own 429
   * speaks. */
  const EMBEDDING_RETRY_AFTER_SECONDS = '5';
  const search = async (c: Context<RestEnv>, projectId: string | null) => {
    const body = await parseBody(
      c,
      projectId === null ? knowledgeSearchBody : projectKnowledgeSearchBody,
    );
    if (body instanceof Response) return body;
    try {
      const auth = await restProjectAuth(deps.sql, c);
      let access: KnowledgeAccessScope;
      if (projectId !== null) {
        const project = await loadRestProject(deps.sql, auth, projectId);
        access = {
          userId: auth.userId,
          teamIds: [],
          projectIds: [project.id],
          includeHub: false,
          includeConversationScoped: false,
          archivedProjectIds: project.archivedAt === null ? [] : [project.id],
        };
      } else {
        access = {
          userId: auth.userId,
          teamIds: [...auth.teamIds],
          isAdmin: isAudienceAdmin(auth.role),
          projectIds: [],
          includeHub: true,
          includeConversationScoped: false,
        };
      }
      const apiKeyId = restApiKeyId(c);
      const result = await searchKnowledgeForOrg(deps.sql, {
        organizationId: c.get('organizationId'),
        // Embedding the query is the key holder's spend, the key's, and the
        // project's it searches in.
        spender: {
          userId: auth.userId,
          agentSlug: EMBEDDING_SLUG,
          ...(apiKeyId !== undefined ? { apiKeyId } : {}),
          ...(projectId !== null ? { projectIds: access.projectIds } : {}),
        },
        query: body.query,
        corpus: projectId === null ? (body.corpus ?? 'all') : 'documents',
        access,
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
        ...(body.minSimilarity !== undefined
          ? { minSimilarity: body.minSimilarity }
          : {}),
      });
      return c.json(result);
    } catch (error) {
      // A usage limit with too little room for the query's embedding: the
      // 429 every budget refusal answers, with the cap and its reset.
      if (error instanceof ChatBudgetExceededError) {
        return restBudgetExceeded(c, error);
      }
      // The domain reports a missing embedding model as its 503; on this
      // door that is the documented 409 — the organization's state refuses
      // the search until an admin configures a model — never the 500 an
      // unmapped 5xx domain error used to become. A provider account
      // refusal (balance spent, plan excludes the model) is the same kind
      // of fact — an admin must act, waiting fixes nothing — so it answers
      // the same 409, NEVER a 429 the consumer would back off and retry.
      if (
        error instanceof KnowledgeError &&
        (error.code === 'EMBEDDING_NOT_CONFIGURED' ||
          error.code === 'EMBEDDING_CREDIT_EXHAUSTED' ||
          error.code === 'EMBEDDING_CREDENTIAL_REJECTED')
      ) {
        return c.json({ error: error.message, code: error.code }, 409);
      }
      // Any other provider-side failure is a dependency outage: the
      // documented 503, not the bare 500 an unmapped 5xx domain error
      // becomes and not a 4xx blaming the caller — with the wait the
      // retry-with-backoff guidance names.
      if (
        error instanceof KnowledgeError &&
        error.code === 'EMBEDDING_UPSTREAM_ERROR'
      ) {
        return c.json({ error: error.message, code: error.code }, 503, {
          'retry-after': EMBEDDING_RETRY_AFTER_SECONDS,
        });
      }
      return domainErrorResponse(c, error);
    }
  };
  app.post('/knowledge/search', (c) => search(c, null));
  app.post('/projects/:id/knowledge/search', (c) =>
    search(c, c.req.param('id')),
  );

  // ---- knowledge entries ---------------------------------------------------
  interface RestEntryRow {
    id: string;
    topic: string;
    content: string;
    status: string;
    source: string;
    documentId: string | null;
    supersededBy: string | null;
    supersededAt: number | null;
    createdBy: string;
    createdAt: number;
  }

  const entryView = (row: RestEntryRow) => ({
    id: row.id,
    topic: row.topic,
    content: row.content,
    status: row.status,
    source: row.source,
    ...(row.documentId !== null ? { documentId: row.documentId } : {}),
    ...(row.supersededBy !== null ? { supersededBy: row.supersededBy } : {}),
    // When the row was replaced — the moment the version history shows;
    // only a superseded row carries it.
    ...(row.supersededAt !== null ? { supersededAt: row.supersededAt } : {}),
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  });

  const ENTRY_VIEW_COLUMNS = `
    id, topic, content, status, source, document_id AS "documentId",
    superseded_by AS "supersededBy",
    superseded_at_ms::float8 AS "supersededAt", created_by AS "createdBy",
    created_at_ms::float8 AS "createdAt", seq::float8 AS seq
  `;

  /** The key's holder as the entries' rule needs them: role and teams. */
  const entryReader = async (c: Context<RestEnv>) => ({
    role: c.get('role'),
    teamIds: await getUserTeamIds(
      deps.sql,
      c.get('organizationId'),
      c.get('userId'),
    ),
  });

  app.get('/knowledge-entries', async (c) => {
    const query = readQuery(c, {
      ...PAGE_QUERY,
      status: z.enum(['active', 'superseded']).optional(),
      // One topic's rows, matched the way duplicates are (trimmed,
      // whitespace collapsed, case-insensitive) on the indexed key —
      // composable with `status`, so `?topic=…&status=superseded` is a
      // fact's history without paging the organization's whole past.
      topic: queryFilter(TOPIC_MAX_LENGTH).optional(),
    });
    if (query instanceof Response) return query;
    const status = query.status ?? 'active';
    const topicKey =
      query.topic === undefined ? null : normalizeTopicKey(query.topic);
    const limit = readPageLimit(c, { fallback: 25, max: 100 });
    if (limit instanceof Response) return limit;
    const cursor = readIntegerCursor(c, 'knowledge-entries');
    if (cursor instanceof Response) return cursor;
    const reader = await entryReader(c);
    const rows = await deps.sql<(RestEntryRow & { seq: number })[]>`
      SELECT ${deps.sql.unsafe(ENTRY_VIEW_COLUMNS)}
      FROM app.knowledge_entries ke
      WHERE org_id = ${c.get('organizationId')} AND status = ${status}
        AND deleted_at_ms IS NULL
        AND ${entryReadableClause(deps.sql, reader)}
        AND (${topicKey}::text IS NULL OR topic_key = ${topicKey})
        AND (${cursor}::bigint IS NULL OR seq < ${cursor})
      ORDER BY seq DESC
      LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const isDone = rows.length <= limit;
    const last = page.at(-1);
    return c.json({
      page: page.map(entryView),
      isDone,
      continueCursor:
        isDone || last === undefined
          ? ''
          : mintCursor(c, 'knowledge-entries', String(last.seq)),
    });
  });

  /** The one cap set the domain enforces (`validate`), so the schema
   * refuses with `INVALID_BODY` naming the field instead of the domain's
   * bare `KNOWLEDGE_ENTRY_TOPIC_TOO_LONG`; unknown keys are refused too. */
  const entryBody = z
    .object({
      // Trimmed before the checks, as the domain stores them: a
      // whitespace-only topic used to pass the door's `min(1)` and surface
      // as the domain's own `KNOWLEDGE_ENTRY_TOPIC_REQUIRED`, a code no
      // contract listed.
      topic: nonBlank(TOPIC_MAX_LENGTH),
      content: nonBlank(CONTENT_MAX_LENGTH),
    })
    .strict();

  /** The per-org `knowledge:mutate` budget the in-app entry writes share —
   * answered as the standard 429 (`RATE_LIMITED` + `Retry-After`): the
   * limiter's error carries no wire code, so left inside the domain-error
   * mapping it read as a 500 outage and landed in error reporting. */
  const chargeKnowledgeMutate = (c: Context<RestEnv>) =>
    restChargeOrg(deps.sql, c, 'knowledge:mutate', c.get('organizationId'));

  /** One entry the caller may read; null for a hidden one as for a missing
   * one, so both answer the same 404. */
  const loadEntry = async (
    c: Context<RestEnv>,
    entryId: string,
    reader: KnowledgeEntryReader,
  ): Promise<RestEntryRow | null> => {
    const rows = await deps.sql<RestEntryRow[]>`
      SELECT ${deps.sql.unsafe(ENTRY_VIEW_COLUMNS)}
      FROM app.knowledge_entries ke
      WHERE id = ${entryId}
        AND org_id = ${c.get('organizationId')}
        AND deleted_at_ms IS NULL
        AND ${entryReadableClause(deps.sql, reader)}
      LIMIT 1
    `;
    return rows[0] ?? null;
  };

  app.post('/knowledge-entries', async (c) => {
    const body = await parseBody(c, entryBody);
    if (body instanceof Response) return body;
    const limited = await chargeKnowledgeMutate(c);
    if (limited) return limited;
    try {
      // `{id, documentId}`: the document is what a caller polls for
      // `indexing`, so a create-then-poll is two calls, not three.
      const written = await createKnowledgeEntry(deps.sql, {
        organizationId: c.get('organizationId'),
        userId: c.get('userId'),
        ...(await entryReader(c)),
        topic: body.topic,
        content: body.content,
        // The lane the fact came through: an operator reading the table's
        // Source column used to see API-imported facts as hand-typed ones
        // (2026-09-19 evaluation, K5-3).
        source: 'api',
      });
      return c.json(written, 201, {
        location: `/api/v1/knowledge-entries/${written.id}`,
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/knowledge-entries/:id', noQuery, async (c) => {
    const entry = await loadEntry(c, c.req.param('id'), await entryReader(c));
    if (entry === null) {
      return notFound(c, 'Entry not found', 'KNOWLEDGE_ENTRY_NOT_FOUND');
    }
    return c.json(entryView(entry));
  });

  /** The whole version chain of the entry's topic, newest first — active
   * and superseded rows alike, keyed by the document every version
   * re-materializes onto (a topic rename keeps the chain together); pruned
   * versions are not listed. The same service the app's history panel
   * reads. */
  app.get('/knowledge-entries/:id/versions', noQuery, async (c) => {
    const reader = await entryReader(c);
    const entry = await loadEntry(c, c.req.param('id'), reader);
    if (entry === null) {
      return notFound(c, 'Entry not found', 'KNOWLEDGE_ENTRY_NOT_FOUND');
    }
    const versions = await getKnowledgeEntryVersions(
      deps.sql,
      c.get('organizationId'),
      entry.id,
      reader,
    );
    return c.json({ versions: versions.map(entryView) });
  });

  /** Replace an entry's topic/content. Answers with the NEW row's id — an
   * update INSERTS the next active version and supersedes this one. */
  app.patch('/knowledge-entries/:id', async (c) => {
    const body = await parseBody(c, entryBody);
    if (body instanceof Response) return body;
    const limited = await chargeKnowledgeMutate(c);
    if (limited) return limited;
    try {
      const written = await updateKnowledgeEntry(deps.sql, {
        organizationId: c.get('organizationId'),
        userId: c.get('userId'),
        ...(await entryReader(c)),
        entryId: c.req.param('id'),
        topic: body.topic,
        content: body.content,
        source: 'api',
      });
      return c.json(written);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.delete('/knowledge-entries/:id', async (c) => {
    const limited = await chargeKnowledgeMutate(c);
    if (limited) return limited;
    try {
      await deleteKnowledgeEntry(deps.sql, {
        organizationId: c.get('organizationId'),
        entryId: c.req.param('id'),
        ...(await entryReader(c)),
      });
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  // ---- skills (the file layer, reused) -------------------------------------
  /** The key acts as its user: team skills follow the user's own teams. */
  const skillCaller = async (c: Context<RestEnv>) => {
    const teamIds = await getUserTeamIds(
      deps.sql,
      c.get('organizationId'),
      c.get('userId'),
    );
    return {
      orgSlug:
        (await resolveOrgSlug(deps.sql, c.get('organizationId'))) ??
        c.get('orgSlug'),
      // Authorization subject; the common audit writer attributes key writes to the maker.
      actor: {
        id: c.get('userId'),
        email: c.get('userEmail'),
        role: c.get('role'),
      },
      viewer: {
        kind: 'user' as const,
        userId: c.get('userId'),
        teamIds,
        isOrgAdmin: defineAbilityFor(c.get('role')).can('write', 'orgSettings'),
      },
      // The audience rule for a team skill's `teams`, in the skill codes.
      assertTeamsAssignable: (
        ids: string[],
        reader: Sql | TransactionSql = deps.sql,
      ) =>
        assertSkillTeamsAssignable(reader, {
          organizationId: c.get('organizationId'),
          role: c.get('role'),
          teamIds,
        })(ids),
    };
  };

  /**
   * The conditional headers of a skill write, parsed for the file layer,
   * which evaluates them under the writer lock: absent stays absent;
   * anything present — `*`, a tag list, or a value that is neither — is
   * handed on as parsed. A malformed value matches nothing, so `If-Match`
   * refuses and `If-None-Match` lets the write through, as RFC 9110 has it.
   */
  const skillPrecondition = (c: Context<RestEnv>): SkillWritePrecondition => {
    const ifMatch = c.req.header('if-match');
    const ifNoneMatch = c.req.header('if-none-match');
    return {
      ...(ifMatch === undefined
        ? {}
        : { ifMatch: parseEntityTagList(ifMatch) }),
      ...(ifNoneMatch === undefined
        ? {}
        : { ifNoneMatch: parseEntityTagList(ifNoneMatch) }),
    };
  };

  app.get('/skills', noQuery, async (c) => {
    const listing = await listSkillsForViewer(await skillCaller(c));
    return c.json({
      ...listing,
      skills: await withSkillAttribution(
        deps.sql,
        c.get('organizationId'),
        listing.skills,
      ),
    });
  });

  // A slug that could never name a bundle reads as absent on the reads and
  // the delete — the 404 every family answers for a resource that is not
  // there — while a PUT, which would CREATE it, says what is wrong with it.
  app.get('/skills/:slug', noQuery, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSkillSlug(slug)) {
      return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
    }
    try {
      const skill = await readSkillForViewer({
        ...(await skillCaller(c)),
        slug,
      });
      if (!skill) return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
      const view = await withOneSkillAttribution(
        deps.sql,
        c.get('organizationId'),
        skill,
      );
      // The document's tag rides as `ETag` (RFC 9110 §8.8.3) so a client can
      // send it back as `If-Match` on its save. The 304 is NOT decided
      // here: the validated-read middleware outside the door
      // (lib/conditional-get.ts) keeps a route's own tag, compares
      // `If-None-Match` weakly — the edge's `-gzip`/`-zstd` suffix
      // included, which the strict matcher this route once ran never
      // matched — and answers the 304 with the `private, no-cache` the 200
      // carries. The route's own 304 said `no-store` about the very bytes
      // its 200 had told the client to keep.
      return c.json(view, 200, { etag: view.etag });
    } catch (error) {
      return codedRefusalResponse(c, error, SKILL_ERROR_STATUS);
    }
  });

  /**
   * One file of a bundle, raw — `files[].path` of the skill names it, `/`
   * raw or `%2F`. The bytes are whatever the author staged, so they never
   * render on this origin: `application/octet-stream`, an attachment
   * disposition carrying the file's own name, `nosniff`, private. A
   * validated read like the two sibling content routes: the `ETag` is the
   * file's bytes, `Last-Modified` its modification time, and `If-None-Match`
   * / `If-Modified-Since` answer 304 — a mirror used to re-download every
   * byte of a bundle on every poll (2026-09-14 evaluation, h8). A path the
   * bundle walk would never produce (`..`, a dot-entry, `node_modules/…`)
   * reads as a file the bundle does not have.
   */
  app.get('/skills/:slug/files/:path{.+}', noQuery, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSkillSlug(slug)) {
      return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
    }
    try {
      const asset = await readSkillAssetForViewer({
        ...(await skillCaller(c)),
        slug,
        path: c.req.param('path'),
      });
      if (asset.kind === 'no-skill') {
        return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
      }
      if (asset.kind === 'no-file') {
        return notFound(c, 'Skill file not found', 'SKILL_FILE_NOT_FOUND');
      }
      const etag = entityTagOf(new Uint8Array(asset.content));
      const lastModified = new Date(asset.mtimeMs).toUTCString();
      const ifNoneMatch = c.req.header('if-none-match');
      const ifModifiedSince = c.req.header('if-modified-since');
      const unchanged =
        ifNoneMatch !== undefined
          ? ifNoneMatchMatches(ifNoneMatch, etag)
          : ifModifiedSince !== undefined &&
            !modifiedSince(ifModifiedSince, asset.mtimeMs);
      if (unchanged) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            'last-modified': lastModified,
            'cache-control': 'private, no-cache',
          },
        });
      }
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'content-length': String(asset.content.byteLength),
        'content-disposition': attachmentDisposition(
          path.posix.basename(asset.path),
        ),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-cache',
        etag,
        'last-modified': lastModified,
      });
      return new Response(
        c.req.method === 'HEAD' ? null : new Uint8Array(asset.content),
        { status: 200, headers },
      );
    } catch (error) {
      return codedRefusalResponse(c, error, SKILL_ERROR_STATUS);
    }
  });

  app.put('/skills/:slug', async (c) => {
    const body = await parseBody(c, skillEditBodySchema, {
      maxBytes: SKILL_BODY_BYTES,
    });
    if (body instanceof Response) return body;
    // The file layer trusts team ids (the app's library only offers real
    // ones); a machine caller can send anything, so they are checked here —
    // a share with a team that does not exist is a 400 naming the ids.
    if (body.teams !== undefined && body.teams.length > 0) {
      const known = await deps.sql<{ id: string }[]>`
        SELECT "id" FROM "team"
        WHERE "organizationId" = ${c.get('organizationId')}
          AND "id" = ANY(${body.teams})
      `;
      const knownIds = new Set(known.map((row) => row.id));
      const unknown = body.teams.filter((id) => !knownIds.has(id));
      if (unknown.length > 0) {
        return c.json(
          {
            error: `Unknown team ids: ${unknown.join(', ')}`,
            code: 'SKILL_TEAM_UNKNOWN',
          },
          400,
        );
      }
    }
    // RFC 9110 §13.1.1 / §13.1.2: `If-Match` guards an update with the tag
    // the caller last read (412 `SKILL_STALE` when the document moved or
    // is not there), `If-None-Match: *` asks for a pure create (412
    // `SKILL_EXISTS` when the slug is taken). Both are evaluated by the
    // file layer inside the writer lock, against the document the save
    // would replace.
    const precondition = skillPrecondition(c);
    try {
      const who = await skillCaller(c);
      const slug = c.req.param('slug');
      const mayPublishOrgWide = await maySkillPublishOrgWide(deps.sql, {
        organizationId: c.get('organizationId'),
        userId: c.get('userId'),
        role: c.get('role'),
      });
      // Serialized with the upload lane and the app editor on the per-slug
      // writer lock (`writer-lock.ts`); the precondition runs inside it, so
      // two racing conditional saves cannot both find their tag current.
      const saved = await withSkillWriterLock(
        deps.sql,
        c.get('organizationId'),
        slug,
        async (tx) => {
          const result = await saveSkillForViewer({
            ...who,
            slug,
            precondition,
            ...body,
            assertTeamsAssignable: (ids) => who.assertTeamsAssignable(ids, tx),
            mayPublishOrgWide,
          });
          await auditSkillWrite(tx, {
            organizationId: c.get('organizationId'),
            slug,
            actor: who.actor,
            via: 'api',
            previous: result.previous,
            current: result.current,
          });
          return result;
        },
      );
      const view = await withOneSkillAttribution(
        deps.sql,
        c.get('organizationId'),
        saved.skill,
      );
      // 201 for the bundle this save created, 200 for one it updated: the
      // status is the create-or-update signal (the Tasks convention), so a
      // sync that mirrors bundles from elsewhere learns which it did
      // without a racy read first — it used to answer 200 either way.
      return saved.created
        ? c.json(view, 201, { location: `/api/v1/skills/${slug}` })
        : c.json(view, 200);
    } catch (error) {
      await auditIfPublishRefused(deps.sql, error, {
        organizationId: c.get('organizationId'),
        actor: {
          id: c.get('userId'),
          email: c.get('userEmail'),
          role: c.get('role'),
        },
        via: 'api',
      });
      return codedRefusalResponse(c, error, SKILL_ERROR_STATUS);
    }
  });

  app.delete('/skills/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSkillSlug(slug)) {
      return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
    }
    const precondition = skillPrecondition(c);
    try {
      const who = await skillCaller(c);
      const deleted = await withSkillWriterLock(
        deps.sql,
        c.get('organizationId'),
        slug,
        async (tx) => {
          const removed = await deleteSkillForViewer({
            ...who,
            slug,
            precondition,
          });
          if (!removed) return false;
          await unequipDeletedSkill(tx, {
            organizationId: c.get('organizationId'),
            slug,
            actor: { id: c.get('userId'), email: c.get('userEmail') },
          });
          return true;
        },
      );
      if (!deleted) return notFound(c, 'Skill not found', 'SKILL_NOT_FOUND');
      return c.body(null, 204);
    } catch (error) {
      return codedRefusalResponse(c, error, SKILL_ERROR_STATUS);
    }
  });

  return app;
}
