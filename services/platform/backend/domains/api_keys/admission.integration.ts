/** Real HTTP + Postgres proof; mounted by backend/integration-check.ts. */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';
import { z } from 'zod';

import {
  grantKeyCompetence,
  type RecordCheck,
  signUpUser,
} from '../../integration-lane-helpers.ts';

const refusalSchema = z.looseObject({
  code: z.string().optional(),
  data: z
    .looseObject({
      organizations: z.array(z.looseObject({ slug: z.string() })),
    })
    .optional(),
});
const wireRefusalSchema = z.looseObject({
  error: z.looseObject({ code: z.string() }),
});

/**
 * Where a person's own key works (APIKEY-R14, `mayHoldApiKeyIn`): an Admin
 * of one organization who is a plain Member of the suite's makes a key. It
 * opens their own organization and is refused in the suite's with
 * `API_KEY_NOT_ADMITTED` on the REST routes, the MCP endpoint and the model
 * endpoints, listing the organization where it works. A grant there lets the
 * next call in, and revoking the grant refuses the next one. A key the
 * suite's Owner makes for the same person takes no such right.
 *
 * `ctx` is the suite's owner. The lane makes its own holder and the holder's
 * organization, and removes the organization, the seats and the grant at the
 * end.
 */
export async function checkApiKeyAdmission(
  sql: Sql,
  base: string,
  ctx: { cookie: string; orgId: string; userId: string },
  record: RecordCheck,
): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const { orgId } = ctx;
  const [org] = await sql<{ slug: string }[]>`
    SELECT "slug" FROM "organization" WHERE "id" = ${orgId}
  `;
  const orgSlug = org?.slug ?? '';
  const homeOrg = `itest-key-admission-${suffix}`;
  const holder = await signUpUser(base, `apikey-admission-${suffix}`);
  let boundKeyId = '';

  try {
    await sql`
      INSERT INTO "organization" ("id", "name", "slug", "createdAt")
      VALUES (${homeOrg}, 'Key admission fixture', ${homeOrg}, ${new Date()})
    `;
    for (const [organizationId, role] of [
      [homeOrg, 'admin'],
      [orgId, 'member'],
    ] as const) {
      await sql`
        INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
        VALUES (${randomUUID()}, ${organizationId}, ${holder.userId}, ${role}, ${new Date()})
      `;
    }

    const createKey = async (
      route: string,
      cookie: string,
      body: Record<string, unknown>,
    ) => {
      const response = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify(body),
      });
      const parsed = z
        .looseObject({ id: z.string(), key: z.string() })
        .safeParse(await response.json().catch(() => null));
      return parsed.success ? parsed.data : { id: '', key: '' };
    };
    const own = await createKey('/api/auth/api-key/create', holder.cookie, {
      name: `itest-admission-${suffix}`,
    });
    const me = async (key: string, slug: string) => {
      const response = await fetch(`${base}/api/v1/me`, {
        headers: {
          authorization: `Bearer ${key}`,
          'x-organization-slug': slug,
        },
      });
      const body = refusalSchema.safeParse(
        await response.json().catch(() => null),
      );
      return {
        status: response.status,
        code: body.success ? body.data.code : undefined,
        slugs: body.success
          ? body.data.data?.organizations.map((o) => o.slug)
          : undefined,
      };
    };

    const home = await me(own.key, homeOrg);
    const here = await me(own.key, orgSlug);
    record(
      'api key admission: an Admin elsewhere who is a Member here without a grant cannot use their key here (APIKEY-R14)',
      own.key !== '' &&
        home.status === 200 &&
        here.status === 403 &&
        here.code === 'API_KEY_NOT_ADMITTED' &&
        JSON.stringify(here.slugs) === JSON.stringify([homeOrg]),
      `made=${own.key !== ''} home=${home.status} here=${JSON.stringify(here)} (want 200, 403 API_KEY_NOT_ADMITTED listing ${homeOrg})`,
    );

    const headers = {
      authorization: `Bearer ${own.key}`,
      'x-organization-slug': orgSlug,
    };
    const mcp = await fetch(`${base}/api/v1/mcp`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const mcpBody = refusalSchema.safeParse(await mcp.json().catch(() => null));
    const mcpCode = mcpBody.success ? mcpBody.data.code : undefined;
    const models = await fetch(`${base}/api/v1/openai/models`, { headers });
    const modelsBody = wireRefusalSchema.safeParse(
      await models.json().catch(() => null),
    );
    const modelsCode = modelsBody.success
      ? modelsBody.data.error.code
      : undefined;
    record(
      'api key admission: the MCP endpoint and the model endpoints refuse the key here too',
      mcp.status === 403 &&
        mcpCode === 'API_KEY_NOT_ADMITTED' &&
        models.status === 403 &&
        modelsCode === 'API_KEY_NOT_ADMITTED',
      `mcp=${mcp.status}/${mcpCode ?? '?'} models=${models.status}/${modelsCode ?? '?'}`,
    );

    const bound = await createKey(
      `/api/app/api-keys?orgId=${orgId}`,
      ctx.cookie,
      {
        name: `itest-admission-bound-${suffix}`,
        owner: { kind: 'member', userId: holder.userId },
      },
    );
    boundKeyId = bound.id;
    const boundHere = await me(bound.key, orgSlug);
    record(
      'api key admission: a key an Owner made for the same Member needs no such right',
      bound.key !== '' && boundHere.status === 200,
      `made=${bound.key !== ''} here=${boundHere.status}/${boundHere.code ?? '-'} (want 200)`,
    );

    const grantId = await grantKeyCompetence(sql, {
      orgId,
      userId: holder.userId,
    });
    const granted = await me(own.key, orgSlug);
    await sql`
      UPDATE app.competence_records
      SET revoked_at_ms = ${Date.now()}, revoked_by = ${ctx.userId}
      WHERE id = ${grantId}
    `;
    const revoked = await me(own.key, orgSlug);
    const homeStill = await me(own.key, homeOrg);
    record(
      'api key admission: a grant here lets the next call in, and revoking it refuses the next one',
      granted.status === 200 &&
        revoked.status === 403 &&
        revoked.code === 'API_KEY_NOT_ADMITTED' &&
        homeStill.status === 200,
      `granted=${granted.status} revoked=${revoked.status}/${revoked.code ?? '-'} home=${homeStill.status} (want 200, 403 API_KEY_NOT_ADMITTED, 200)`,
    );
  } finally {
    if (boundKeyId !== '') {
      await fetch(`${base}/api/app/api-keys/${boundKeyId}?orgId=${orgId}`, {
        method: 'DELETE',
        headers: { cookie: ctx.cookie, origin: base },
      });
    }
    await sql`
      DELETE FROM app.competence_records
      WHERE org_id = ${orgId} AND user_id = ${holder.userId}
    `;
    await sql`DELETE FROM "member" WHERE "userId" = ${holder.userId}`;
    await sql`DELETE FROM "organization" WHERE "id" = ${homeOrg}`;
  }
}
