/** Real-Postgres proof that an entry follows the teams of its document: the
 * service's reads and the REST routes, with real team memberships. Every
 * fixture rolls back, including when an assertion fails. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { Hono } from 'hono';
import type { Sql } from 'postgres';

import type { RestEnv } from '../../rest/shared.ts';
import { createCoreRoutes } from '../../rest/v1-core.ts';
import { updateDocument } from '../documents/service.ts';
import {
  countKnowledgeEntries,
  deleteKnowledgeEntry,
  getKnowledgeEntryVersions,
  listEntriesForAgent,
  listKnowledgeEntries,
  upsertKnowledgeEntryByTopic,
} from './service.ts';

export async function checkKnowledgeEntryAccess(sql: Sql): Promise<void> {
  const rollback = new Error('roll back access fixtures');
  try {
    await sql.begin(async (tx) => {
      const orgId = `access-${randomUUID()}`;
      const now = new Date();
      await tx`
        INSERT INTO "organization" ("id", "name", "slug", "createdAt")
        VALUES (${orgId}, 'Access check', ${orgId}, ${now})
      `;
      const team = async (): Promise<string> => {
        const id = randomUUID();
        await tx`
          INSERT INTO "team" ("id", "name", "organizationId", "createdAt", "updatedAt")
          VALUES (${id}, ${`Team ${id}`}, ${orgId}, ${now}, ${now})
        `;
        return id;
      };
      const legal = await team();
      const sales = await team();
      const person = async (teamId: string | null): Promise<string> => {
        const id = randomUUID();
        await tx`
          INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
          VALUES (${id}, 'Reader', ${`${id}@access.test`}, true, ${now}, ${now})
        `;
        if (teamId !== null) {
          await tx`
            INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
            VALUES (${randomUUID()}, ${teamId}, ${id}, ${now})
          `;
        }
        return id;
      };
      const insider = await person(legal);
      const outsider = await person(sales);
      const admin = await person(null);

      const document = async (teamIds: string[]): Promise<string> => {
        const id = randomUUID();
        await tx`
          INSERT INTO app.documents (
            id, org_id, title, file_ref, source_provider, team_id, team_tags,
            created_at_ms, updated_at_ms
          ) VALUES (
            ${id}, ${orgId}, 'entry.md', ${`s3:${orgId}/${id}`}, 'knowledge',
            ${teamIds[0] ?? null}, ${teamIds}, ${now.getTime()}, ${now.getTime()}
          )
        `;
        return id;
      };
      const entry = async (
        topic: string,
        documentId: string | null,
        status = 'active',
      ): Promise<string> => {
        const rows = await tx<{ id: string }[]>`
          INSERT INTO app.knowledge_entries (
            org_id, topic, topic_key, content, status, document_id, source,
            created_by, created_at_ms
          ) VALUES (
            ${orgId}, ${topic}, ${topic.toLowerCase()}, ${`Text of ${topic}`},
            ${status}, ${documentId}, 'manual', 'access-check', ${now.getTime()}
          ) RETURNING id
        `;
        const id = rows[0]?.id;
        assert.ok(id);
        return id;
      };
      // Restricted rows sit between the open ones, newest last.
      const openDocument = await document([]);
      const legalDocument = await document([legal]);
      const legacy = await entry('Legacy', null);
      const replaced = await entry('Contract', legalDocument, 'superseded');
      const restricted = await entry('Contract', legalDocument);
      const open = await entry('Refunds', openDocument);
      const both = await entry('Terms', await document([legal, sales]));

      // The writes open a transaction of their own; here it is a savepoint,
      // so the fixtures stay uncommitted.
      const nested = new Proxy(tx, {
        get: (target, key) =>
          key === 'begin'
            ? target.savepoint.bind(target)
            : Reflect.get(target, key, target),
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a transaction handle with `begin` covers all these paths use
      const scoped = nested as unknown as Sql;
      const readers = [
        {
          userId: insider,
          role: 'member',
          reader: { isAdmin: false, teamIds: [legal] },
          visible: [both, open, restricted, legacy],
        },
        {
          userId: outsider,
          role: 'member',
          reader: { isAdmin: false, teamIds: [sales] },
          visible: [both, open, legacy],
        },
        {
          userId: admin,
          role: 'admin',
          reader: { isAdmin: true, teamIds: [] },
          visible: [both, open, restricted, legacy],
        },
      ];
      const rest = (userId: string, role: string) => {
        const app = new Hono<RestEnv>();
        app.use(async (c, next) => {
          c.set('userId', userId);
          c.set('userEmail', `${userId}@access.test`);
          c.set('organizationId', orgId);
          c.set('orgSlug', orgId);
          c.set('role', role);
          c.set('orgExplicit', false);
          c.set('clientIp', '203.0.113.9');
          c.set('apiKeyId', 'access-check');
          c.set('apiKeyOwner', null);
          return next();
        });
        app.route('/', createCoreRoutes({ sql: scoped }));
        return (path: string) =>
          app.request(`http://localhost/knowledge-entries${path}`);
      };

      for (const { userId, role, reader, visible } of readers) {
        const seen: string[] = [];
        let cursor: number | null = null;
        do {
          const page = await listKnowledgeEntries(scoped, orgId, reader, {
            limit: 1,
            ...(cursor !== null ? { cursor } : {}),
          });
          assert.equal(page.rows.length, 1, 'no page comes back short');
          seen.push(...page.rows.map((row) => row.id));
          cursor = page.nextCursor;
        } while (cursor !== null);
        assert.deepEqual(seen, visible);
        assert.equal(
          await countKnowledgeEntries(scoped, orgId, reader),
          visible.length,
        );
        const found = await listEntriesForAgent(scoped, {
          organizationId: orgId,
          reader,
          numItems: 10,
          cursor: null,
        });
        assert.deepEqual(
          found.page.map((row) => row.id),
          visible,
        );

        const request = rest(userId, role);
        const listed = await request('');
        assert.equal(listed.status, 200);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the listing's own shape
        const body = (await listed.json()) as { page: { id: string }[] };
        assert.deepEqual(
          body.page.map((row) => row.id),
          visible,
        );
        const allowed = visible.includes(restricted);
        for (const id of [restricted, replaced]) {
          const versions = await getKnowledgeEntryVersions(
            scoped,
            orgId,
            id,
            reader,
          );
          assert.deepEqual(
            versions.map((row) => row.id),
            allowed ? [restricted, replaced] : [],
          );
          for (const suffix of ['', '/versions']) {
            const answer = await request(`/${id}${suffix}`);
            const unknown = await request(`/${randomUUID()}${suffix}`);
            assert.equal(unknown.status, 404);
            assert.equal(answer.status, allowed ? 200 : 404);
            if (!allowed) {
              assert.equal(await answer.text(), await unknown.text());
            }
          }
        }
      }

      // Writes outside the reach: nothing is changed and nothing is told.
      const outside = { isAdmin: false, teamIds: [sales] };
      assert.deepEqual(
        await upsertKnowledgeEntryByTopic(scoped, {
          organizationId: orgId,
          actorId: 'access-check',
          reader: outside,
          topic: 'contract',
          content: 'Text of Contract',
          expectedVersionId: restricted,
        }),
        { outcome: 'refused', reason: 'topic_taken', current: null },
      );
      await assert.rejects(
        deleteKnowledgeEntry(scoped, {
          organizationId: orgId,
          role: 'editor',
          teamIds: [sales],
          entryId: restricted,
        }),
        { code: 'KNOWLEDGE_ENTRY_NOT_FOUND' },
      );

      // A move into a team folder applies to the entry at once.
      const folder = await tx<{ id: string }[]>`
        INSERT INTO app.folders (org_id, name, team_id, team_tags, created_by, created_at_ms)
        VALUES (${orgId}, 'Legal', ${legal}, ${[legal]}, 'access-check', ${now.getTime()})
        RETURNING id
      `;
      const folderId = folder[0]?.id;
      assert.ok(folderId);
      await updateDocument(
        tx,
        {
          organizationId: orgId,
          userId: admin,
          email: `${admin}@access.test`,
          role: 'admin',
          teamIds: [],
        },
        { documentId: openDocument, folderId },
      );
      const after = await listKnowledgeEntries(scoped, orgId, outside, {});
      assert.deepEqual(
        after.rows.map((row) => row.id),
        [both, legacy],
      );
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}
