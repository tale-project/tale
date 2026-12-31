import { Hono, type Context, type Env } from 'hono';
import type { Sql } from 'postgres';

import { withRunnerTenant } from '../../lib/engine/runners/tenant.ts';
import {
  isValidOrgSlug,
  MAX_ORG_SLUG_LENGTH,
} from '../../lib/shared/constants/org-slug.ts';
import { PASSWORD_CHANGE_REQUIRED } from '../../lib/shared/constants/password-change.ts';
import { mcpChallenge } from '../auth/agent-challenge.ts';
import {
  type AgentOAuthOptions,
  agentSignInOn,
} from '../auth/agent-oauth-config.ts';
import { agentIssuer, looksLikeJwt } from '../auth/agent-token.ts';
import {
  apiKeyNotAdmittedMessage,
  mayHoldApiKeyIn,
} from '../auth/api-key-create-gate.ts';
import {
  API_KEY_RATE_LIMIT,
  loadTrustedProxies,
  type Auth,
} from '../auth/auth.ts';
import { findOrganizationMember } from '../auth/membership.ts';
import {
  apiKeyCreatedAt,
  madeWithPendingPassword,
} from '../auth/pending-credentials.ts';
import { getClientIp, nodePeerAddress } from '../core/lib/utils/client_ip.ts';
import { isApiKeyHolderBlockedInOrg } from '../domains/api_keys/block-check.ts';
import { readApiKeyOwner } from '../domains/api_keys/owners.ts';
import { withApiKeyAuditActor } from '../domains/audit_logs/request-actor.ts';
import { isModelApiDoorPath } from '../domains/model_api/wire.ts';
import {
  listSelectableOrganizations,
  resolveUserOrganization,
} from '../domains/organizations/service.ts';
import {
  clientAbortResponse,
  databaseUnavailableResponse,
  reportRequestError,
  requestIdOf,
  writeConflictResponse,
} from '../error-reporting.ts';
import { noStoreByDefault } from '../lib/http-hygiene.ts';
import {
  RateLimitExceededError,
  checkIpRateLimit,
  checkUserRateLimit,
} from '../lib/rate-limit.ts';
import { admitAgentBearer, isMcpRoute } from './agent-door.ts';
import { projectKeyReaches } from './api-key-scope.ts';
import { resolveBoundKeyCaller } from './bound-key.ts';
import {
  domainErrorResponse,
  restRateLimited,
  type RestEnv,
} from './shared.ts';
import { createAutomationRestRoutes } from './v1-automations.ts';
import { createRestBrowserSessionRoutes } from './v1-browser-sessions.ts';
import { createConversationRestRoutes } from './v1-conversations.ts';
import { createCoreRoutes } from './v1-core.ts';
import { createRestMcpRoutes } from './v1-mcp.ts';
import { createMetricsRestRoutes } from './v1-metrics.ts';
import { createModelApiRestRoutes } from './v1-model-api.ts';
import { createNotificationRestRoutes } from './v1-notifications.ts';
import { createProjectRestRoutes } from './v1-projects.ts';
import { createTaskRestRoutes } from './v1-tasks.ts';
import { createThreadRestRoutes } from './v1-threads.ts';
import { createRestWebsiteRoutes } from './v1-websites.ts';

/**
 * /api/v1 — the REST machine door: Bearer API key (the Better Auth apiKey
 * plugin verifies it through the same session surface the dashboard uses),
 * org resolution honouring `X-Organization-Slug` (membership-checked; a
 * multi-org key without the header is refused on EVERY route, reads
 * included, rather than guessed from the dashboard's last-active pointer —
 * a machine's answer must never depend on what a person last clicked),
 * attributable rate limiting, and coded JSON errors.
 *
 * Rate limiting is keyed on WHO is calling, never on a header the caller
 * writes: an authenticated request charges the key holder's `rest:api`
 * budget (`user:<id>` — the key acts as its user, and the lane top-ups in
 * shared.ts key the same way); a Bearer key that fails to authenticate
 * charges the pre-auth `rest:auth-fail-ip` lane on the client IP derived
 * through the deployment's trusted-proxy list (the same `getClientIp` walk
 * the login and Slack lanes use — right-to-left from the TCP peer, so the
 * spoofable leftmost `X-Forwarded-For` entry never keys anything). A
 * request without a Bearer header costs nothing and charges nothing, so a
 * stranger cannot drain any key holder's budget.
 *
 * The resource families are thin adapters over the SAME domain services
 * the app surface uses; `public/openapi.json` documents their contract.
 * Project-owned resources take their project from the URL. Families live beside
 * this door: v1-core (contacts, products, documents, knowledge, agents,
 * skills), v1-automations (+ runs), v1-projects (folders, uploads, files),
 * v1-tasks (external-ref intake, comments, start), v1-threads (chat).
 * `/metrics` is the plain data behind Settings → Metrics (v1-metrics).
 * `/websites` rides the crawler family (v1-websites), `/browser-sessions`
 * is the operator door to the video-ingest cookie pool
 * (v1-browser-sessions), `/api/v1/mcp` rides automations_builder
 * (v1-mcp), and `/api/v1/openai` + `/api/v1/anthropic` are the model
 * endpoints for API keys (v1-model-api: vendor wires, answered in their own
 * error shapes); the automation webhook trigger lives at
 * `/api/automations/webhook/:token` for org-only automations and
 * `/api/projects/:id/automations/webhook/:token` for installed project
 * automations (app.ts). The token is their sole credential.
 */

/**
 * A header value as the UTF-8 text the caller sent: the Fetch API hands a
 * header over as a byte string, one code unit per byte, so any non-ASCII
 * byte sequence is read back through a strict UTF-8 decoder — and a value
 * that is not UTF-8 (or already carries characters above U+00FF, so was
 * decoded upstream) is kept as it arrived.
 */
function headerAsUtf8(value: string): string {
  if (!/[\u0080-\u00ff]/.test(value) || /[\u0100-\uffff]/.test(value)) {
    return value;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.from(value, 'latin1'),
    );
  } catch {
    return value;
  }
}

/**
 * The door's 401: the flat envelope plus the `WWW-Authenticate` challenge
 * RFC 9110 §11.6.1 requires of every 401 — naming the Bearer scheme, with
 * RFC 6750 §3's `error="invalid_token"` when a key was presented and
 * refused (a request that presented nothing gets the bare challenge). On
 * the MCP endpoint, where coding agents may sign in, the challenge also
 * says where the endpoint's metadata is and which scopes to ask for
 * (`agentSignIn`), so an agent that arrives with nothing learns how to get
 * in.
 */
function unauthorized(
  c: Context<RestEnv>,
  message: string,
  challenge: 'bearer' | 'invalid_token' = 'bearer',
  agentSignIn = false,
): Response {
  const refused = challenge === 'invalid_token';
  return c.json({ error: message, code: 'UNAUTHORIZED' }, 401, {
    'www-authenticate': agentSignIn
      ? mcpChallenge(
          c.req.raw,
          refused ? { error: 'invalid_token', description: message } : {},
        )
      : refused
        ? 'Bearer error="invalid_token"'
        : 'Bearer',
  });
}

/** The plugin's own per-key window, answered in the one 429 shape every
 * door speaks — the window is a refusal the limiter never threw. */
function rateLimited(c: Context<RestEnv>, retryAfterMs: number): Response {
  return restRateLimited(
    c,
    new RateLimitExceededError('API key rate limit exceeded', retryAfterMs),
  );
}

/**
 * Better Auth's apiKey plugin enforces its own per-key window
 * (`API_KEY_RATE_LIMIT`) inside `getSession` and reports it as a thrown
 * `TOO_MANY_REQUESTS` APIError — a throttled key is not an invalid one.
 */
function isKeyWindowExceeded(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  return (
    Reflect.get(error, 'statusCode') === 429 ||
    Reflect.get(error, 'status') === 'TOO_MANY_REQUESTS'
  );
}

export function createRestV1Routes(deps: {
  sql: Sql;
  auth: Auth;
  /** Whether coding agents may sign in to the MCP endpoint; the door takes
   * an agent's access token there only when they may. Absent: they may
   * not. */
  agentOAuth?: AgentOAuthOptions;
}): Hono<RestEnv> {
  const app = new Hono<RestEnv>();
  // The sign-in server's signing keys, kept for the few minutes the verifier
  // trusts them (`auth/agent-token.ts`).
  const agentKeyCache = {};

  // Every non-2xx on this door is the one flat JSON envelope — including
  // the 500 an escaped error answers. The app-level handler's text/plain
  // `Internal Server Error` broke every client that read the body as JSON;
  // the error is still reported the same way, and the response carries the
  // request id a caller can quote. A thrown HTTPException (a body-size
  // middleware's 413, say) keeps its status but speaks the envelope too,
  // and an unavailable database answers its unreported 503 with
  // `Retry-After`, as on the app doors: `DATABASE_UNAVAILABLE` for the
  // platform's, `KNOWLEDGE_DATABASE_UNAVAILABLE` for a knowledge database.
  // The one answer without the envelope is the unreported 499 of a caller
  // that hung up mid-body: nobody is left to read it.
  app.onError((err, c) => {
    const requestId = requestIdOf(c);
    if ('getResponse' in err) {
      const refused = err.getResponse();
      // The exception's own headers ride along (a challenge, a wait) — its
      // text/plain body framing does not.
      const headers: Record<string, string> = {};
      refused.headers.forEach((value, name) => {
        if (name !== 'content-type' && name !== 'content-length') {
          headers[name] = value;
        }
      });
      return c.json(
        {
          error: err.message || refused.statusText || 'Request refused',
          code: refused.status === 413 ? 'BODY_TOO_LARGE' : 'HTTP_ERROR',
          ...(requestId === undefined ? {} : { requestId }),
        },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an HTTPException carries a valid status
        refused.status as 400,
        headers,
      );
    }
    const unavailable = databaseUnavailableResponse(err, c);
    if (unavailable !== undefined) return unavailable;
    const conflict = writeConflictResponse(err, c);
    if (conflict !== undefined) return conflict;
    const abandoned = clientAbortResponse(err, c);
    if (abandoned !== undefined) return abandoned;
    reportRequestError(err, c);
    return c.json(
      {
        error: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
        ...(requestId === undefined ? {} : { requestId }),
      },
      500,
    );
  });

  // Every answer on this door is per-caller and per-moment — a key holder's
  // own rows, a signed handoff, a turn's state — so nothing between the
  // caller and the door may cache it. Routes that set their own directive
  // (the attachment lane's `private, no-store`) keep it. Stamped here, on
  // the door itself, so the door proves it wherever it is mounted; the
  // validated-read middleware outside it replaces exactly this default.
  app.use(noStoreByDefault());

  // ---- the door: API key → key holder's budget → org resolution → role ---
  app.use(async (c, next) => {
    // A preflight or a method probe needs no key: the families register no
    // OPTIONS handler, so the catch-all below answers 204 with the `Allow`
    // list of a served path and 404 for the rest — the same inventory
    // `/openapi.json` publishes to anyone. (No CORS headers are issued:
    // the surface is server-to-server, and a browser page cannot call it.)
    if (c.req.method === 'OPTIONS') return next();
    // The MCP endpoint is where a coding agent may sign in instead of using
    // a key, when the operator lets agents in: its 401 says how.
    const agentSignIn =
      deps.agentOAuth !== undefined &&
      agentSignInOn(deps.agentOAuth) &&
      isMcpRoute(c.req.path);
    // RFC 9110 §11.1: the authentication scheme is case-insensitive —
    // `bearer` and `BEARER` name the same scheme as `Bearer`.
    const scheme = /^bearer\s+(.*)$/i.exec(c.req.header('authorization') ?? '');
    if (scheme === null) {
      return unauthorized(
        c,
        'Missing or invalid Authorization header',
        'bearer',
        agentSignIn,
      );
    }
    const apiKey = (scheme[1] ?? '').trim();
    if (apiKey === '') {
      return unauthorized(c, 'Empty API key', 'bearer', agentSignIn);
    }

    // The client IP the trusted-proxy walk vouches for — from the TCP peer
    // when the runtime exposes it, never the caller's leftmost XFF entry.
    const ip = getClientIp(c.req.raw.headers, await loadTrustedProxies(), {
      peer: nodePeerAddress(c.env),
    });

    // A signed token on the MCP endpoint is a coding agent's: its own
    // proof, its own checks, and the request goes on as that agent's person
    // in the organization it was connected to (`agent-door.ts`).
    if (agentSignIn && looksLikeJwt(apiKey)) {
      const refused = await admitAgentBearer(c, apiKey, ip, {
        sql: deps.sql,
        issuer: agentIssuer(deps.auth),
        jwks: () => deps.auth.api.getJwks(),
        keyCache: agentKeyCache,
      });
      return refused ?? next();
    }

    const syntheticHeaders = new Headers();
    syntheticHeaders.set('x-api-key', apiKey);
    let session: Awaited<ReturnType<Auth['api']['getSession']>> = null;
    try {
      session = await deps.auth.api.getSession({ headers: syntheticHeaders });
    } catch (error) {
      if (isKeyWindowExceeded(error)) {
        // The plugin's window is fixed and resets `timeWindow` after the last
        // request — the honest upper bound on the wait.
        return rateLimited(c, API_KEY_RATE_LIMIT.timeWindow);
      }
      // A key the database could not look up is not an invalid key: a 401
      // tells the caller to give up on a key that works once the database
      // is back. The lookup touches nothing but the database.
      const unavailable = databaseUnavailableResponse(error, c, {
        fromDatabase: true,
      });
      if (unavailable !== undefined) return unavailable;
      // Anything else that stops the key from verifying reads as invalid.
      session = null;
    }
    if (!session?.user) {
      // A key that failed to authenticate is charged to its source IP —
      // never to any key holder. Over the failure budget the door answers
      // 429 before 401, so an abusive source learns to back off.
      try {
        await checkIpRateLimit(deps.sql, 'rest:auth-fail-ip', ip);
      } catch (error) {
        if (error instanceof RateLimitExceededError) {
          return restRateLimited(c, error);
        }
        throw error;
      }
      return unauthorized(c, 'Invalid API key', 'invalid_token', agentSignIn);
    }

    // The api-key plugin verifies the bearer into a session whose id IS
    // the key row's id (`@better-auth/api-key`: `session.id = apiKey.id`);
    // `/me` reads the key's name and expiry from it.
    const sessionKeyId: unknown = session.session?.id;
    const apiKeyId = typeof sessionKeyId === 'string' ? sessionKeyId : '';
    const owner = await readApiKeyOwner(deps.sql, apiKeyId);

    // A key made with a password an admin set is refused until its maker has
    // replaced that password, which revokes it (`auth/pending-credentials.ts`).
    if (
      await madeWithPendingPassword(
        deps.sql,
        owner?.createdBy ?? session.user.id,
        async () => owner?.createdAt ?? apiKeyCreatedAt(deps.sql, apiKeyId),
      )
    ) {
      return c.json(
        {
          error:
            'This API key was made with a temporary password that has not been changed yet',
          code: PASSWORD_CHANGE_REQUIRED,
          data: { reason: 'admin_set' },
        },
        403,
      );
    }

    // Authenticated: the shared `rest:api` budget belongs to the key holder,
    // charged before org resolution so a misdirected request still counts.
    // A key a person made for themselves after a sign-in that covers one
    // organization (`APIKEY-R13`) is theirs like every key of theirs, and
    // shares their budget: making more of them buys no more requests. A key
    // an Owner or Admin made for someone has a budget of its own.
    const budgetHolder =
      owner?.kind === 'member' && owner.createdBy === owner.principalUserId
        ? owner.principalUserId
        : session.user.id;
    try {
      await checkUserRateLimit(deps.sql, 'rest:api', budgetHolder);
    } catch (error) {
      if (error instanceof RateLimitExceededError) {
        return restRateLimited(c, error);
      }
      throw error;
    }

    // Slugs are stored lowercase, so folding the header is lossless — an
    // integrator that sends the organization's display case (`TALE`) is
    // routed rather than told the organization does not exist.
    const orgSlugRaw = c.req.header('x-organization-slug')?.trim();
    const orgSlugHeader = orgSlugRaw?.toLowerCase();

    // A key bound to ONE organization — made for a member, or a team's, a
    // project's or the organization's own — works there and nowhere else,
    // with no header needed; a header naming another organization is
    // refused with its own organization listed (`bound-key.ts`).
    if (owner !== null) {
      const bound = await resolveBoundKeyCaller(deps.sql, {
        owner,
        userId: session.user.id,
        orgSlugHeader: orgSlugRaw ? orgSlugHeader : undefined,
      });
      if (!bound.ok) {
        if (bound.status === 401) {
          return unauthorized(c, bound.message, 'invalid_token', agentSignIn);
        }
        return c.json(
          {
            error: bound.message,
            code: bound.code,
            data: { organizations: bound.organizations },
          },
          403,
        );
      }
      // The key authenticates as its own identity; it acts as the member a
      // member's key was made for, or as that identity. A key that is not a
      // person has no address of its own to report.
      c.set('userId', bound.userId);
      c.set('userEmail', bound.email);
      c.set('organizationId', bound.organizationId);
      c.set('orgSlug', bound.orgSlug);
      c.set('role', bound.role);
      c.set('orgExplicit', Boolean(orgSlugRaw));
      c.set('clientIp', ip);
      c.set('apiKeyId', apiKeyId);
      c.set('apiKeyOwner', owner);
      return next();
    }
    // A header that cannot be a slug at all names no organization: the
    // domain's own 404, answered here without looking the value up and
    // without echoing an unbounded value back (the message used to quote
    // whatever arrived) — but, like every slug refusal, listing the slugs
    // the key holder may send.
    if (orgSlugRaw && orgSlugHeader && !isValidOrgSlug(orgSlugHeader)) {
      // A header value reaches the handler as a byte string (one code unit
      // per byte), so a UTF-8 `tälé` echoed as `tã¤lã©`; the bytes are
      // read back as the UTF-8 the caller sent before they are quoted
      // (2026-09-19 evaluation, K1-6).
      const echoed = headerAsUtf8(orgSlugRaw).toLowerCase();
      const shown =
        echoed.length > MAX_ORG_SLUG_LENGTH
          ? `${echoed.slice(0, MAX_ORG_SLUG_LENGTH)}…`
          : echoed;
      return c.json(
        {
          error: `Organization not found: ${shown}`,
          code: 'ORG_SLUG_INVALID',
          data: {
            organizations: await listSelectableOrganizations(
              deps.sql,
              session.user.id,
              { forPersonalKey: true },
            ),
          },
        },
        404,
      );
    }
    let resolved;
    try {
      resolved = await resolveUserOrganization(deps.sql, {
        userId: session.user.id,
        forPersonalKey: true,
        ...(orgSlugHeader ? { orgSlug: orgSlugHeader } : {}),
        // A machine call must never follow the dashboard's last-active
        // pointer across tenants — multi-org keys say which org they mean,
        // on reads as on writes. (Reads used to fall back to the pointer
        // outside the project, task and conversation families, so a plain
        // `GET /contacts` answered whichever organization a person had last
        // opened in a browser — a tenancy hazard no client could defend
        // against, and one the contract denied.)
        requireExplicitOrgSlug: true,
      });
    } catch (error) {
      // The domain's own status: 400 when a multi-org key named no org, 403
      // for a foreign slug, 404 for an unknown one. Anything else — a
      // driver failure — is an outage for the app-level handler to report,
      // never a 400 with the driver's text on the wire.
      return domainErrorResponse(c, error);
    }

    const member = await findOrganizationMember(
      deps.sql,
      resolved.organizationId,
      session.user.id,
    );
    if (member === null || member.role === 'disabled') {
      // The membership went away after resolution (a concurrent removal):
      // the same 403 the resolver answers, with the same list.
      return c.json(
        {
          error: `Not a member of organization "${resolved.orgSlug}".`,
          code: 'ORG_FORBIDDEN',
          data: {
            organizations: await listSelectableOrganizations(
              deps.sql,
              session.user.id,
              { forPersonalKey: true },
            ),
          },
        },
        403,
      );
    }
    // An Owner or Admin may block a person's own keys in their organization
    // and only there (APIKEY-R11), keys made after the block included: they
    // keep working in the holder's other organizations, which the refusal
    // lists.
    if (
      await isApiKeyHolderBlockedInOrg(
        deps.sql,
        resolved.organizationId,
        session.user.id,
      )
    ) {
      return c.json(
        {
          error: `Organization "${resolved.orgSlug}" has blocked this API key; it works only in the organizations listed.`,
          code: 'API_KEY_BLOCKED',
          data: {
            organizations: await listSelectableOrganizations(
              deps.sql,
              session.user.id,
              { forPersonalKey: true },
            ),
          },
        },
        403,
      );
    }

    // A person's own key works only where its holder may hold one, judged
    // for this organization on every call (APIKEY-R14): a role or grant in
    // another organization never lets it in here. Asked after the block, so
    // a blocked key hears of the block.
    if (
      !(await mayHoldApiKeyIn(deps.sql, {
        organizationId: resolved.organizationId,
        userId: session.user.id,
        role: member.role,
      }))
    ) {
      return c.json(
        {
          error: `${apiKeyNotAdmittedMessage(resolved.orgSlug)} The key works only in the organizations listed.`,
          code: 'API_KEY_NOT_ADMITTED',
          data: {
            organizations: await listSelectableOrganizations(
              deps.sql,
              session.user.id,
              { forPersonalKey: true },
            ),
          },
        },
        403,
      );
    }

    c.set('userId', session.user.id);
    c.set('userEmail', session.user.email ?? '');
    c.set('organizationId', resolved.organizationId);
    c.set('orgSlug', resolved.orgSlug);
    c.set('role', member.role);
    c.set('orgExplicit', Boolean(orgSlugHeader));
    c.set('clientIp', ip);
    c.set('apiKeyId', apiKeyId);
    c.set('apiKeyOwner', null);
    return next();
  });

  // Automation code a request evaluates queues as its organization's, so the
  // runner serves organizations in turn (`runners/tenant.ts`).
  app.use((c, next) => withRunnerTenant(c.get('organizationId'), next));

  // Authorization stays with the member; every audit append made during
  // this verified request instead names the key and its maker. A person's
  // own key has no binding row: that verified user is also its maker.
  app.use(async (c, next) => {
    const apiKeyId = c.get('apiKeyId');
    if (!apiKeyId) return next();
    return withApiKeyAuditActor(
      {
        organizationId: c.get('organizationId'),
        apiKeyId,
        makerUserId: c.get('apiKeyOwner')?.createdBy ?? c.get('userId'),
        subjectUserId: c.get('userId'),
      },
      next,
    );
  });

  // A project's own key reaches its project and nothing else: every other
  // route is refused here, before a handler could answer it from the
  // audience the key sees inside its project (`api-key-scope.ts`).
  app.use(async (c, next) => {
    const owner = c.get('apiKeyOwner');
    if (owner?.kind !== 'project' || owner.projectId === null) return next();
    if (projectKeyReaches(c.req.method, c.req.path, owner.projectId)) {
      return next();
    }
    return c.json(
      {
        error: 'This key belongs to one project and reaches only that project.',
        code: 'API_KEY_SCOPE_FORBIDDEN',
      },
      403,
    );
  });

  // No write on this door reads a query parameter — every argument of a
  // write is in its body, which is strict — so a query string on one is a
  // mistake to name (`DELETE /contacts/1?force=true` used to delete with
  // `force` silently ignored). Reads declare theirs route by route
  // (`readQuery`, `noQuery`).
  app.use(async (c, next) => {
    if (
      c.req.method === 'GET' ||
      c.req.method === 'HEAD' ||
      c.req.method === 'OPTIONS'
    ) {
      return next();
    }
    // The model endpoints speak vendor wires whose SDKs add their own query
    // parameters — an Anthropic SDK sends `POST /v1/messages?beta=true` —
    // and the door reads no query there and relays none.
    if (isModelApiDoorPath(c.req.path)) return next();
    const [stray] = Object.keys(c.req.queries());
    if (stray === undefined) return next();
    return c.json(
      {
        error: `invalid query: "${stray}" — this route takes no query parameters`,
        code: 'INVALID_QUERY',
        data: {
          issues: Object.keys(c.req.queries()).map((path) => ({
            path,
            message: 'this route takes no query parameters',
          })),
        },
      },
      400,
    );
  });

  app.route('/', createCoreRoutes({ sql: deps.sql }));
  app.route('/', createNotificationRestRoutes({ sql: deps.sql }));
  app.route('/', createConversationRestRoutes({ sql: deps.sql }));
  app.route('/', createProjectRestRoutes({ sql: deps.sql }));
  app.route('/', createTaskRestRoutes({ sql: deps.sql }));
  app.route('/', createThreadRestRoutes({ sql: deps.sql }));
  app.route('/', createAutomationRestRoutes({ sql: deps.sql }));
  app.route('/', createRestWebsiteRoutes({ sql: deps.sql }));
  app.route('/', createRestBrowserSessionRoutes({ sql: deps.sql }));
  app.route('/', createMetricsRestRoutes({ sql: deps.sql }));
  app.route('/', createRestMcpRoutes({ sql: deps.sql }));
  app.route('/', createModelApiRestRoutes({ sql: deps.sql }));

  return app;
}

const REST_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * Which methods the door's families serve on a path — from the routes
 * they registered (middleware, registered as `ALL`, names no method). The
 * probe router matches the families' own patterns, so `/documents/:id`
 * and `/automations/:name` answer for any id without listing them.
 */
function methodsServedOn(door: Hono<RestEnv>): (path: string) => string[] {
  const probe = new Hono();
  for (const route of door.routes) {
    if (route.method === 'ALL') continue;
    probe.on(route.method, route.path, () => new Response(null));
  }
  return (path) => {
    const served = REST_METHODS.filter(
      (method) => (probe.router.match(method, path)[0] ?? []).length > 0,
    );
    // Hono answers HEAD with the GET handler, body dropped; the catch-all
    // below answers OPTIONS on every served path (and nothing at all on a
    // path nobody serves, which stays the 404).
    if (served.length === 0) return [];
    return served.includes('GET')
      ? [...served, 'HEAD', 'OPTIONS']
      : [...served, 'OPTIONS'];
  };
}

/**
 * Mount the door at `/api/v1`, followed by the JSON catch-all for a
 * request no family serves — every non-2xx on this door is the one flat
 * envelope, never the app's text/plain `404 Not Found`. A path a family
 * does serve, asked with a method it does not take, answers 405 with the
 * `Allow` list RFC 9110 §15.5.6 requires (an `OPTIONS` on it answers 204
 * with the same list); a path nobody serves answers 404. The catch-all
 * lives on the PARENT, registered after the families, so a served route
 * always wins and the door middleware (401 first) still runs ahead of it.
 */
export function mountRestV1Routes<E extends Env>(
  app: Hono<E>,
  deps: { sql: Sql; auth: Auth; agentOAuth?: AgentOAuthOptions },
): void {
  const door = createRestV1Routes(deps);
  const servedOn = methodsServedOn(door);
  // What every /api/v1 answer carries — the contract version, `no-store`
  // by default, the HEAD length — is stamped by `restDoorHeaders()`
  // (lib/http-hygiene.ts), which `createApp` mounts on `/api/v1/*` ahead
  // of the pre-route guards, so their refusals carry it too; the catch-all
  // below sits inside that mount like every family.
  app.route('/api/v1', door);
  app.all('/api/v1/*', (c) => {
    const path = c.req.path.slice('/api/v1'.length) || '/';
    const allowed = servedOn(path);
    if (allowed.length === 0) {
      return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    }
    const allow = allowed.join(', ');
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204, { allow });
    }
    return c.json(
      {
        error: `Method ${c.req.method} is not allowed here — this path takes ${allow}`,
        code: 'METHOD_NOT_ALLOWED',
      },
      405,
      { allow },
    );
  });
}
