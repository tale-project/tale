/**
 * Real PostgreSQL, the real HTTP doors, the real credential store and the
 * real ctx shims two hosts run on; mounted by `backend/integration-check.ts`.
 * The gateway under test is a loopback server that lists its models only to
 * one key and answers every other listing, a keyless one included, with 401:
 * a hosted LLM gateway with virtual keys.
 *
 * A model listing a gateway wants a key for used to be read with the key by
 * the composer's picker and without it by everything that serves a turn, so
 * a process that had not listed the provider yet (the first run after a
 * restart) told a run its catalog was "unreachable" [PROV-R7]. The lane
 * forgets the process's catalog cache, as a restart does, and then asks the
 * way a chat turn and an automation's llm step ask. Each reads the key
 * through its own shim; what the gateway saw is the evidence.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Sql } from 'postgres';
import { z } from 'zod';

import { AppError } from '../../../lib/shared/errors/app-error.ts';
import type { ActionCtx } from '../../core/lib/ctx.ts';
import { invalidateCatalogFetchCache } from '../../core/lib/providers/catalog_fetch.ts';
import { resolveModel } from '../../core/lib/providers/resolve_model.ts';
import type { RecordCheck } from '../../integration-lane-helpers.ts';
import { createCtxShim } from '../../lib/ctx-shim.ts';
import { walkLlmServingForOrganization } from '../automations/llm-serving.ts';
import { chatShimHandlers } from '../chat/shim.ts';

const GOOD_KEY = 'sk-lane-gateway-good';
const REVOKED_KEY = 'sk-lane-gateway-revoked';
const MODEL = 'lane-chat';

/** What one gateway was asked, by kind of listing request. */
interface Seen {
  keyed: number;
  anonymous: number;
  refused: number;
}

const refusal = z.object({ code: z.string(), message: z.string() });

export async function checkGatewayListingKey(
  sql: Sql,
  base: string,
  ctx: { cookie: string; orgId: string },
  record: RecordCheck,
): Promise<void> {
  const seen: Seen = { keyed: 0, anonymous: 0, refused: 0 };
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (!(req.url ?? '').endsWith('/models')) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    const bearer = req.headers.authorization;
    if (bearer === undefined) seen.anonymous += 1;
    else seen.keyed += 1;
    if (bearer !== `Bearer ${GOOD_KEY}`) {
      seen.refused += 1;
      res.statusCode = 401;
      res.end(
        JSON.stringify({ error: { message: 'a valid key is required' } }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        object: 'list',
        data: [
          {
            id: MODEL,
            object: 'model',
            context_length: 32_768,
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a server listening on a port answers an AddressInfo
  const address = server.address() as AddressInfo;
  const gatewayUrl = `http://127.0.0.1:${address.port}/v1`;
  const hostPolicy = process.env.TALE_ALLOW_PRIVATE_PROVIDER_HOSTS;
  process.env.TALE_ALLOW_PRIVATE_PROVIDER_HOSTS = '1';

  const send = (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    route: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(
      `${base}/api/app${route}${route.includes('?') ? '&' : '?'}orgId=${ctx.orgId}`,
      {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: ctx.cookie,
          origin: base,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
    );

  /** A custom provider on the gateway with one api-key default credential,
   * made through the doors the settings dialog uses. What the doors answered
   * is recorded, so a set-up that failed is named, not mistaken for the
   * behaviour under test. */
  const connect = async (slug: string, key: string): Promise<string> => {
    const defined = await send('PUT', `/providers/definitions/${slug}`, {
      config: {
        name: slug,
        displayName: `Lane gateway ${slug}`,
        apiFormat: 'openai',
        baseUrl: gatewayUrl,
        catalog: { source: 'models-endpoint' },
        auth: [{ method: 'api-key' }],
      },
      expectedHash: null,
    });
    const credentialResponse = await send('POST', '/provider-credentials', {
      providerSlug: slug,
      authMethod: 'api-key',
      name: `Gateway key ${slug}`,
      secret: key,
    });
    const credentialBody: unknown = await credentialResponse
      .clone()
      .json()
      .catch(() => null);
    const created = z
      .object({ credentialId: z.string() })
      .safeParse(credentialBody);
    const ready = defined.ok && created.success;
    record(
      `listing key: ${slug} is set up through the doors`,
      ready,
      `definition → ${defined.status}, credential → ${credentialResponse.status}${created.success ? '' : ` ${JSON.stringify(credentialBody)}`} (want 200 and 200)`,
    );
    return ready ? created.data.credentialId : '';
  };
  const disconnect = (credentialId: string) =>
    credentialId === ''
      ? Promise.resolve()
      : send(
          'DELETE',
          `/provider-credentials/${credentialId}?retireUnusedCustomProvider=1`,
        ).then(() => undefined);

  /** What a host runs on: a shim over the real database, as the turn's is.
   * One per request, as in production: it keeps its default-credential read
   * for as long as it lives, so a ctx built before a credential was added
   * would never see it. */
  const freshChatCtx = (): ActionCtx =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reused action; every ctx facility it touches is covered by chatShimHandlers
    createCtxShim(chatShimHandlers(sql)) as unknown as ActionCtx;
  const reasonOf = (error: unknown): { code: string; message: string } => {
    const data: unknown = error instanceof AppError ? error.data : null;
    const parsed = refusal.safeParse(data);
    return parsed.success
      ? parsed.data
      : {
          code: 'not an AppError',
          message: error instanceof Error ? error.message : String(error),
        };
  };

  const suffix = Date.now() % 1_000_000;
  const goodSlug = `lane-gw-good-${suffix}`;
  const revokedSlug = `lane-gw-revoked-${suffix}`;
  const credentials: string[] = [];
  try {
    credentials.push(await connect(goodSlug, GOOD_KEY));

    // 1. A process that has not listed the gateway yet, asked as a chat turn
    // asks (a REST send names the pair, strictly).
    invalidateCatalogFetchCache();
    const before = { ...seen };
    let chatOutcome: string;
    try {
      const resolved = await resolveModel(
        freshChatCtx(),
        ctx.orgId,
        MODEL,
        goodSlug,
        true,
      );
      chatOutcome = `${resolved.connector.name}/${resolved.entry.id}`;
    } catch (error) {
      const why = reasonOf(error);
      chatOutcome = `refused ${why.code}: ${why.message}`;
    }
    record(
      'listing key: a chat turn on a cold process finds a model a key-gated gateway lists',
      chatOutcome === `${goodSlug}/${MODEL}` &&
        seen.keyed - before.keyed === 1 &&
        seen.anonymous === before.anonymous,
      `resolved ${chatOutcome}; the gateway saw ${seen.keyed - before.keyed} keyed and ${seen.anonymous - before.anonymous} anonymous listing(s) (want a resolution, 1 keyed, 0 anonymous)`,
    );

    // 2. The same, as an automation's llm step asks, through its own shim.
    invalidateCatalogFetchCache();
    const beforeLlm = { ...seen };
    let walk: Awaited<ReturnType<typeof walkLlmServingForOrganization>> | Error;
    try {
      walk = await walkLlmServingForOrganization(sql, ctx.orgId, MODEL);
    } catch (error) {
      walk = error instanceof Error ? error : new Error(String(error));
    }
    const llmServed =
      walk instanceof Error
        ? `threw ${walk.message}`
        : `${walk.target?.providerSlug ?? 'nothing'}, unreachable [${walk.unreachable.join(', ')}]`;
    record(
      'listing key: an llm step on a cold process finds the same model',
      !(walk instanceof Error) &&
        walk.target?.providerSlug === goodSlug &&
        walk.target.modelId === MODEL &&
        !walk.unreachable.includes(goodSlug) &&
        seen.anonymous === beforeLlm.anonymous,
      `served by ${llmServed}; the gateway saw ${seen.keyed - beforeLlm.keyed} keyed and ${seen.anonymous - beforeLlm.anonymous} anonymous listing(s) (want ${goodSlug} served, this gateway not unreachable, 0 anonymous)`,
    );

    // 3. A key the gateway has revoked: the refusal says the gateway wants a
    // working key, not that it was unreachable, and the key still went. Its
    // provider exists only for this step: the llm step above walks every
    // provider of the organization.
    credentials.push(await connect(revokedSlug, REVOKED_KEY));
    invalidateCatalogFetchCache();
    const beforeRevoked = { ...seen };
    let revokedWhy = { code: 'resolved', message: '' };
    try {
      await resolveModel(freshChatCtx(), ctx.orgId, MODEL, revokedSlug, true);
    } catch (error) {
      revokedWhy = reasonOf(error);
    }
    record(
      'listing key: a gateway that refuses the saved key is named as needing a working key, not as unreachable',
      revokedWhy.code === 'CHAT_PROVIDER_UNAVAILABLE' &&
        revokedWhy.message.includes(
          `the catalog for "${revokedSlug}" answered that it needs a working key`,
        ) &&
        !revokedWhy.message.includes('was unreachable') &&
        seen.keyed - beforeRevoked.keyed >= 1 &&
        seen.anonymous === beforeRevoked.anonymous,
      `refused ${revokedWhy.code}: ${revokedWhy.message}; the gateway saw ${seen.keyed - beforeRevoked.keyed} keyed and ${seen.anonymous - beforeRevoked.anonymous} anonymous listing(s) (want CHAT_PROVIDER_UNAVAILABLE naming the key, no "unreachable")`,
    );
  } finally {
    for (const credentialId of credentials) await disconnect(credentialId);
    invalidateCatalogFetchCache();
    if (hostPolicy === undefined) {
      delete process.env.TALE_ALLOW_PRIVATE_PROVIDER_HOSTS;
    } else {
      process.env.TALE_ALLOW_PRIVATE_PROVIDER_HOSTS = hostPolicy;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
