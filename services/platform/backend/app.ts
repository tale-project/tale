import { existsSync } from 'node:fs';

import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import {
  createServingIdentity,
  SERVING_IDENTITY_HEADER,
} from '@tale/ui/server/serving-identity';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import type { Sql } from 'postgres';

import {
  agentOAuthOptionsFromEnv,
  agentSignInOn,
} from './auth/agent-oauth-config.ts';
import {
  PROTECTED_RESOURCE_METADATA_PATH,
  protectedResourceMetadataAnswer,
  withAgentOAuth,
} from './auth/agent-oauth.ts';
import { agentIssuer } from './auth/agent-token.ts';
import { API_KEY_HEADER, loadTrustedProxies, type Auth } from './auth/auth.ts';
import { createIdentityRoutes } from './auth/identity-routes.ts';
import { requestWithMintedCookie } from './auth/minted-cookie.ts';
import {
  oauthTokenPrecheck,
  withDiscoveryConformance,
  withOAuthConformance,
} from './auth/oauth-conformance.ts';
import {
  authEndpointOpenWhilePending,
  passwordChangeRequiredResponse,
} from './auth/password-change-gate.ts';
import {
  requireSession,
  sessionOfRequest,
  type AuthEnv,
} from './auth/session.ts';
import { getClientIp, nodePeerAddress } from './core/lib/utils/client_ip.ts';
import { runWithSwallowedDatabaseErrors } from './db/unavailable.ts';
import { createAgentConnectionRoutes } from './domains/agent_connections/routes.ts';
import { createAgentSecretRoutes } from './domains/agent_secrets/routes.ts';
import { createApiKeyRoutes } from './domains/api_keys/routes.ts';
import { createApprovalRoutes } from './domains/approvals/routes.ts';
import { createAuditLogRoutes } from './domains/audit_logs/routes.ts';
import {
  createAutomationRoutes,
  createAutomationTemplateRoutes,
} from './domains/automations/routes.ts';
import { createWebhookRoutes } from './domains/automations/triggers.ts';
import { createBrandingRoutes } from './domains/branding/routes.ts';
import { createChangelogRoutes } from './domains/changelog/routes.ts';
import { createChatRoutes } from './domains/chat/routes.ts';
import {
  createCloudImportOauthRoutes,
  createCloudImportRoutes,
} from './domains/cloud_import/routes.ts';
import { createCollabRoutes } from './domains/collab/routes.ts';
import { createConnectorCredentialRoutes } from './domains/connector_credentials/routes.ts';
import { createConnectorBridgeRoutes } from './domains/connectors/bridge-routes.ts';
import { createConnectorOauthAppRoutes } from './domains/connectors/oauth-app-routes.ts';
import { createConnectorOauthRoutes } from './domains/connectors/oauth-routes.ts';
import { createSlackEventRoutes } from './domains/connectors/slack-events.ts';
import { createContactRoutes } from './domains/contacts/routes.ts';
import { createControlRoutes } from './domains/control/routes.ts';
import { isBackendDraining, replicaColour } from './domains/control/service.ts';
import { createConversationRoutes } from './domains/conversations/routes.ts';
import { createDeploymentRoutes } from './domains/deployment/routes.ts';
import { createDocumentRoutes } from './domains/documents/routes.ts';
import { createErasureRoutes } from './domains/erasure/routes.ts';
import { createFeedbackRoutes } from './domains/feedback/routes.ts';
import { createFileRoutes } from './domains/files/routes.ts';
import { createSandboxBlobRoutes } from './domains/files/sandbox-blob-routes.ts';
import { createFolderRoutes } from './domains/folders/routes.ts';
import { createGoogleDriveRoutes } from './domains/google_drive/routes.ts';
import { createGovernanceRoutes } from './domains/governance/routes.ts';
import { createImageProxyRoutes } from './domains/image_proxy/routes.ts';
import { createKnowledgeRoutes } from './domains/knowledge/routes.ts';
import { createKnowledgeEntryRoutes } from './domains/knowledge_entries/routes.ts';
import { createLegalHoldRoutes } from './domains/legal_holds/routes.ts';
import { createMcpRoutes } from './domains/mcp/routes.ts';
import { createMemberRoutes } from './domains/members/routes.ts';
import { createMetricsRoutes } from './domains/metrics/routes.ts';
import {
  modelApiKeyHeaderHint,
  modelApiWireErrors,
} from './domains/model_api/wire-errors.ts';
import { createNotificationRoutes } from './domains/notifications/routes.ts';
import { createObjectStorageRoutes } from './domains/object_storage/routes.ts';
import { createOneDriveRoutes } from './domains/onedrive/routes.ts';
import { createOrganizationRoutes } from './domains/organizations/routes.ts';
import { createProductRoutes } from './domains/products/routes.ts';
import { createProjectRoutes } from './domains/projects/routes.ts';
import { createProviderCredentialRoutes } from './domains/provider_credentials/routes.ts';
import { createProviderSettingRoutes } from './domains/providers/routes.ts';
import { createRetentionRoutes } from './domains/retention/routes.ts';
import { createToolDispatchRoutes } from './domains/sandbox/dispatch-routes.ts';
import { createSandboxRoutes } from './domains/sandbox/routes.ts';
import { createSandboxDeviceDoorRoutes } from './domains/sandbox_devices/door-routes.ts';
import { createSandboxDeviceRoutes } from './domains/sandbox_devices/routes.ts';
import {
  createScimAdminRoutes,
  createScimRoutes,
} from './domains/scim/routes.ts';
import { createSkillRoutes } from './domains/skills/routes.ts';
import { createSsoAdminRoutes } from './domains/sso/admin-routes.ts';
import { createSsoRoutes } from './domains/sso/routes.ts';
import {
  createTrustedHeadersRoutes,
  trustedHeadersSessionMint,
} from './domains/sso/trusted-headers.ts';
import { createTaskRoutes } from './domains/tasks/routes.ts';
import { createTeamRoutes } from './domains/teams/routes.ts';
import { createTrustedHeaderAdminRoutes } from './domains/trusted_headers/routes.ts';
import { createTtsRoutes } from './domains/tts/routes.ts';
import { createTwoFactorRoutes } from './domains/two_factor/routes.ts';
import { createUserPreferenceRoutes } from './domains/user_preferences/routes.ts';
import { createUserRoutes } from './domains/users/routes.ts';
import { createVideoLinkRoutes } from './domains/video_links/routes.ts';
import {
  createWebdavAdminRoutes,
  createWebdavProtocolRoutes,
} from './domains/webdav/routes.ts';
import { createWebdavSourceRoutes } from './domains/webdav_source/routes.ts';
import { createWebsiteRoutes } from './domains/websites/routes.ts';
import { appErrorHandler, outageInsteadOf } from './error-reporting.ts';
import { appJsonBody } from './lib/app-json-body.ts';
import { conditionalGet } from './lib/conditional-get.ts';
import {
  apiKeyHeaderGuard,
  apiNotFound,
  apiPathWithoutTrailingSlash,
  backendSecureHeaders,
  nulUrlGuard,
  restDoorHeaders,
  uriLengthGuard,
} from './lib/http-hygiene.ts';
import { createSseAuthRoutes } from './realtime/oracle-routes.ts';
import {
  createEventsHandler,
  type EventsHandlerOptions,
} from './realtime/sse.ts';
import { mountRestV1Routes } from './rest/v1.ts';
import { probeAppDatabase, probeStores } from './store-health.ts';
import { backendMetricsResponse, initBackendTelemetry } from './telemetry.ts';
import { requestTelemetry } from './tracing.ts';

export interface AppDeps {
  sql: Sql;
  auth: Auth;
  /**
   * The withdrawal marker `/admission` reads. Production: the file a
   * blue/green runtime sets to take this replica out of its traffic switch.
   */
  withdrawnMarker?: string;
  /** The intervals of the `/events` stream, where they are not its own. */
  events?: EventsHandlerOptions;
}

/** Set by the Incus runtime's `withdraw`; Docker never sets it. */
const WITHDRAWN_MARKER = '/tmp/backend-withdrawn';

export function createApp(deps: AppDeps): Hono<AuthEnv> {
  const servingIdentity = createServingIdentity('backend-api');
  // One trailing slash under /api/v1/ routes like its absence
  // (lib/http-hygiene.ts) — the path is normalised once, here, so every
  // door and the 405/OPTIONS probe read the same value.
  const app = new Hono<AuthEnv>({ getPath: apiPathWithoutTrailingSlash });
  // Idempotent (guarded by the module's own flag): `main.ts` already
  // initializes at boot for every role, and this covers hosts that build the
  // app directly — an app with a `/metrics` route that renders an empty
  // registry is worse than no route at all.
  initBackendTelemetry(deps.sql);
  // Hono's default 500 behavior plus Sentry capture (no-op without a DSN);
  // sub-app errors bubble up here unless a sub-app registers its own.
  app.onError(appErrorHandler);
  // A database error a library swallows on the way — Better Auth's session
  // read throws a bare 500 in its place — is noted for the request, so the
  // error handlers still answer a database restart with a 503 instead of
  // reporting a defect (db/unavailable.ts).
  app.use((_c, next) => runWithSwallowedDatabaseErrors(next));
  // The JSON 404 for the API prefix (lib/http-hygiene.ts).
  app.notFound(apiNotFound);
  // One id per request, echoed as `X-Request-Id` on every response and
  // carried into error reports — the handle a caller quotes in a ticket.
  // An inbound id (a client's or the proxy's) is kept when it is a sane
  // token; anything else is replaced. The middleware stamps the header
  // BEFORE the handler runs, onto headers Hono merges only into responses
  // it builds itself (`c.json`, `c.body`) — a handler that returns a raw
  // `Response` (the MCP endpoint, an attachment's bytes) dropped it, so
  // the id is set again on whatever response came back.
  const stampRequestId = requestId();
  app.use(async (c, next) => {
    await stampRequestId(c, next);
    const id = c.get('requestId');
    if (typeof id === 'string' && !c.res.headers.has('x-request-id')) {
      c.res.headers.set('x-request-id', id);
    }
  });
  // The REST door's contract headers — `X-Tale-Api-Version`, `no-store`
  // by default, the HEAD length — on every `/api/v1` answer, the guards'
  // own refusals included: mounted here, ahead of them, rather than inside
  // the door behind them (lib/http-hygiene.ts).
  app.use('/api/v1/*', restDoorHeaders());
  // The model endpoints answer every refusal in their vendor wire's error
  // shape — the pre-route guards' and the door's own included, so this
  // wraps them all (domains/model_api/wire-errors.ts).
  app.use('/api/v1/openai/*', modelApiWireErrors());
  app.use('/api/v1/anthropic/*', modelApiWireErrors());
  // The two inbound webhook doors live outside `/api/v1` but inside the
  // OpenAPI document, whose every operation promises `X-Tale-Api-Version`
  // — a webhook sender pinning to a contract version read no header at all
  // (2026-09-13 round-e evaluation, E4-06). Same stamper, same placement
  // ahead of the guards.
  app.use('/api/automations/webhook/*', restDoorHeaders());
  app.use('/api/projects/:id/automations/webhook/*', restDoorHeaders());
  // The transport-security headers every response carries — registered
  // ahead of the guards below so a pre-route refusal (a 401, a 414, a NUL
  // 400) wears them too (lib/http-hygiene.ts).
  // The trusted-headers hand-off renders inside a host application's frame
  // when the organization's `embedding` policy admits it, so that door owns
  // its framing headers per response (`domains/sso/trusted-headers.ts`);
  // every other response keeps the fixed DENY.
  const secure = backendSecureHeaders<AuthEnv>(process.env.SITE_URL);
  const secureFrameable = backendSecureHeaders<AuthEnv>(process.env.SITE_URL, {
    frameable: true,
  });
  app.use((c, next) =>
    c.req.path.startsWith('/api/trusted-headers/') ||
    c.req.path.startsWith('/http_api/api/trusted-headers/')
      ? secureFrameable(c, next)
      : secure(c, next),
  );
  // The api-key plugin's header is the REST door's internal hand-off, never
  // a client credential: carried by a client it would open every session
  // gate below with the key holder's identity (lib/http-hygiene.ts).
  app.use(
    apiKeyHeaderGuard([API_KEY_HEADER], { hintFor: modelApiKeyHeaderHint }),
  );
  // The URL budget the contract documents (414), then the NUL-byte refusal
  // (400) — both before any door decodes the path into a lookup.
  app.use(uriLengthGuard());
  app.use(nulUrlGuard());
  // LIVENESS: the process is up. Docker's HEALTHCHECK reads this, so it must
  // stay 200 while a replica drains — a draining container is doing exactly
  // what it was asked to; killing it mid-drain cuts the generations the drain
  // is waiting for.
  app.get('/ping', (c) => c.json({ ok: true, service: 'backend' }));
  // ADMISSION: whether a traffic switch in front of the replicas (the Incus
  // runtime's) may send this replica new requests. 503 only while the runtime
  // has withdrawn it, which it does before a drain. No database call: a slow
  // query must not cut every replica out of the switch at once (`/ready` asks
  // the database), and `/ping` stays 200 while draining by design. Not proxied
  // by the edge.
  const withdrawnMarker = deps.withdrawnMarker ?? WITHDRAWN_MARKER;
  app.get('/admission', (c) => {
    c.header('Cache-Control', 'no-store');
    return existsSync(withdrawnMarker)
      ? c.json({ ok: false, reason: 'withdrawn' }, 503)
      : c.json({ ok: true });
  });
  // The browser's availability check must reach the API and its database,
  // rather than the independently healthy web process or an FRP error page.
  // A draining replica still serves reads: drain is not an application outage.
  // Share only concurrent checks, never a cached verdict. Reuse the store
  // probe's five-second bound so idle browsers cannot pile up SQL on an outage.
  let readinessProbe: ReturnType<typeof probeAppDatabase> | undefined;
  app.get('/api/health/ready', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header(SERVING_IDENTITY_HEADER, servingIdentity);
    readinessProbe ??= probeAppDatabase(deps.sql).finally(() => {
      readinessProbe = undefined;
    });
    const { up } = await readinessProbe;
    return c.json({ ok: up, service: 'backend' }, up ? 200 : 503);
  });
  // STORES: whether the three stores this process depends on answer — the
  // app database, the deployment-default knowledge database and the
  // deployment-default object store — from the cached probe the metrics
  // gauge reads (store-health.ts, one round every 30 s). The public status
  // page projects its `database` and `object-store` components from this;
  // `/ping` alone stays green while a wedged database fails every
  // document read. 503 with the same body once any store is down, so a
  // plain monitor gets the verdict from the status alone. Deliberately
  // not `/ready`: a flapping external bucket must not cut a colour out of
  // DNS. Not proxied — the platform tier reads it on the Docker network.
  app.get('/health/stores', async (c) => {
    const probed = await probeStores(deps.sql);
    // A store the probe did not report is not known to be up.
    const up = (name: string): boolean =>
      probed.find((store) => store.name === name)?.up ?? false;
    const stores = {
      app_db: up('app_db'),
      knowledge_db: up('knowledge_db'),
      object_store: up('object_store'),
    };
    const ok = stores.app_db && stores.knowledge_db && stores.object_store;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok, service: 'backend', stores }, ok ? 200 : 503);
  });
  // READINESS: this replica accepts NEW work. 503 once the deploy has aimed
  // a drain at it, which is what lets `tale deploy` watch a colour stop
  // taking turns before it cuts that colour out of DNS. Deliberately
  // separate from `/ping` and deliberately not proxied: it is the deploy's
  // question, not the internet's.
  app.get('/ready', async (c) => {
    const draining = await isBackendDraining(deps.sql);
    return c.json(
      {
        ok: !draining,
        service: 'backend',
        colour: replicaColour(),
        ...(draining ? { reason: 'draining' } : {}),
      },
      draining ? 503 : 200,
    );
  });
  // Prometheus scrape. Reachable publicly only through the proxy's
  // token-gated `/metrics/backend` lane; inside the network it is the plain
  // pull endpoint every sidecar expects.
  app.get('/metrics', () => backendMetricsResponse());
  // Request counters/histograms for everything below, labelled by a BOUNDED
  // route class (never the raw path — ids would make the label set
  // unbounded). Declared before the routes so it wraps them all.
  app.use(requestTelemetry());
  // Validated reads on both JSON surfaces (lib/conditional-get.ts): every
  // 200 JSON GET/HEAD carries an ETag, a matching If-None-Match answers 304
  // without the body, and `private, no-cache` lets the client keep what it
  // must revalidate. The REST door stamps `no-store` on every answer by
  // default; that default — never a route's own directive — is what the
  // validated-read directive replaces there.
  app.use('/api/app/*', conditionalGet());
  app.use('/api/v1/*', conditionalGet({ replaceDoorDefault: 'no-store' }));
  // The app door's JSON bodies read through one reader: an empty or
  // truncated body answers 400 `INVALID_JSON` instead of a reported 500
  // (lib/app-json-body.ts). Ahead of every `/api/app` route.
  app.use('/api/app/*', appJsonBody());
  // Better Auth owns everything under its basePath (sign-up/in/out, session,
  // organization plugin endpoints, api-key/two-factor/passkey, …).
  // The OAuth/OIDC answers under /api/auth/oauth2/* in their RFC envelopes
  // (401 + challenge for a bad bearer, `invalid_request` for a schema
  // refusal); every other auth route passes through as the library made it.
  // The realm is the issuer — the auth instance's own base URL, the one
  // discovery and the tokens name.
  // Transparent sign-in from an authenticating proxy's headers: a GET the
  // app makes for itself with the organization's key and identity header
  // but no session cookie is answered signed in, the cookie minted on the
  // spot (`domains/sso/trusted-headers.ts`). Registered ahead of the session
  // gates and of Better Auth's own handler, both of which read the request
  // as if the browser had sent that cookie (`auth/minted-cookie.ts`).
  app.use('/api/app/*', trustedHeadersSessionMint({ sql: deps.sql }));
  app.use(
    '/api/auth/get-session',
    trustedHeadersSessionMint({ sql: deps.sql }),
  );
  const oidcRealm = () => agentIssuer(deps.auth);
  // How coding agents may sign in to the MCP endpoint, read once like the
  // provider's own configuration (`auth/agent-oauth-config.ts`).
  const agentOAuth = agentOAuthOptionsFromEnv();
  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    // Ahead of everything below, the coding agents' consent included: a
    // person who must change their password first reaches only what signs
    // them in, out, or resets it (`auth/password-change-gate.ts`).
    if (!authEndpointOpenWhilePending(c.req.path)) {
      const session = await sessionOfRequest(deps.auth, c.req.raw);
      const pending =
        session === null
          ? null
          : await deps.auth.pendingPasswordChange(session.user.id);
      if (pending !== null) return passwordChangeRequiredResponse(pending);
    }
    // A token request without a grant_type is judged on a clone of the
    // request BEFORE the handler consumes its body (RFC 6749 §5.2:
    // `invalid_request`, where the library's schema reads the absence as
    // an unsupported grant).
    const early = await oauthTokenPrecheck(c.req.raw);
    if (early !== null) return early;
    // A coding agent's registration, authorization and consent are checked
    // before the provider sees them, and a failed token request is charged
    // to its source (`auth/agent-oauth.ts`); everything else passes as it
    // came.
    const answer = await withAgentOAuth(
      requestWithMintedCookie(c.req.raw),
      {
        sql: deps.sql,
        options: agentOAuth,
        session: (headers) => deps.auth.api.getSession({ headers }),
        clientIp: async () =>
          getClientIp(c.req.raw.headers, await loadTrustedProxies(), {
            peer: nodePeerAddress(c.env),
          }),
      },
      (request) => deps.auth.handler(request),
    );
    return outageInsteadOf(
      await withOAuthConformance(c.req.raw, answer, oidcRealm()),
      c,
    );
  });
  app.route('/api/app/identity', createIdentityRoutes(deps));
  // RFC 8414 §3.1: the issuer's metadata at the issuer's path inserted after
  // the well-known prefix — under a subpath deployment that path carries
  // the base path, and the edge routes the host root here.
  const issuer = oidcRealm();
  app.get(
    `/.well-known/oauth-authorization-server${URL.canParse(issuer) ? new URL(issuer).pathname : '/api/auth'}`,
    async (c) =>
      withDiscoveryConformance(
        await oauthProviderAuthServerMetadata(deps.auth)(c.req.raw),
      ),
  );
  // RFC 9728: where a coding agent learns that the MCP endpoint signs in
  // with this issuer — at the endpoint's own path and at the root.
  app.get(PROTECTED_RESOURCE_METADATA_PATH, (c) =>
    protectedResourceMetadataAnswer(c.req.raw, oidcRealm(), agentOAuth),
  );
  app.get(`${PROTECTED_RESOURCE_METADATA_PATH}/*`, (c) =>
    protectedResourceMetadataAnswer(c.req.raw, oidcRealm(), agentOAuth),
  );
  app.get(
    '/events',
    requireSession(deps.auth),
    createEventsHandler(deps.sql, deps.events),
  );
  // The remote images an email draws, fetched by the backend so the sender
  // never sees the reader (`EmailPreview` rewrites every one to this door).
  app.route('/api/image-proxy', createImageProxyRoutes(deps));
  // Oracle for the platform web tier's own browser connection — it forwards
  // the request Cookie and acts on the verdict (realtime/oracle-routes.ts).
  app.route('/api/sse', createSseAuthRoutes(deps));
  // In-sandbox workspace-tool dispatch (session-token bearer auth, not a
  // browser session) — the container-facing machine door.
  app.route('/api/tools', createToolDispatchRoutes({ sql: deps.sql }));
  app.route('/api/connectors', createConnectorBridgeRoutes({ sql: deps.sql }));
  // Org-bucket blob staging for sandbox sessions (HMAC stage-token gated,
  // not session auth) — the container-facing twin of the bridge above.
  app.route('/api/sandbox-blob', createSandboxBlobRoutes({ sql: deps.sql }));
  // Connected sandbox devices (`tale sandbox connect`): the join token or the
  // device secret is the credential, never a browser session.
  app.route(
    '/api/sandbox-devices',
    createSandboxDeviceDoorRoutes({ sql: deps.sql }),
  );
  // Connector OAuth2 consent flow — browser-facing: `start` is
  // session-gated, `callback` is authorized by its single-use state row (the
  // vendor redirects the browser back with no cookie guarantee).
  app.route(
    '/api/connectors/oauth2',
    createConnectorOauthRoutes({ sql: deps.sql, auth: deps.auth }),
  );

  // Slack Events API — one deployment-wide Request URL for every connected
  // workspace; authorized by the request signature, never a session.
  app.route('/api/connectors/slack', createSlackEventRoutes({ sql: deps.sql }));

  // Automation webhook triggers — the token in the path is the credential.
  app.route(
    '/api/automations/webhook',
    createWebhookRoutes({ sql: deps.sql, trustedProxies: loadTrustedProxies }),
  );
  app.route(
    '/api/projects/:id/automations/webhook',
    createWebhookRoutes({ sql: deps.sql, trustedProxies: loadTrustedProxies }),
  );

  // Enterprise SSO — pre-auth by nature (it CREATES the session). Mounted on
  // the 0.5-native path and on the 0.4 proxy-era alias: IdP registrations
  // (redirect URIs, SP entity ids, ACS URLs) carry `/http_api/api/sso/...`,
  // and re-registering every IdP at cutover is not an option.
  const ssoRoutes = createSsoRoutes({ sql: deps.sql });
  app.route('/api/sso', ssoRoutes);
  app.route('/api/app/sso', createSsoAdminRoutes(deps));
  app.route('/http_api/api/sso', ssoRoutes);

  // SCIM 2.0 provisioning — bearer-token auth (the matched token row IS the
  // tenant); same 0.4 proxy-era alias story as SSO.
  const scimRoutes = createScimRoutes({ sql: deps.sql });
  app.route('/scim/v2', scimRoutes);
  app.route('/http_api/scim/v2', scimRoutes);

  // Trusted-headers hand-off — an application's authenticating proxy
  // presents the organization's key and the identity headers; the key row
  // IS the tenant (the SCIM posture). Same alias story.
  const trustedRoutes = createTrustedHeadersRoutes({ sql: deps.sql });
  app.route('/api/trusted-headers', trustedRoutes);
  app.route('/http_api/api/trusted-headers', trustedRoutes);
  // The REST machine door (Bearer API key), with its JSON 404 catch-all.
  mountRestV1Routes(app, { ...deps, agentOAuth });
  // Internal app API (the surface the web app consumes); one sub-app per
  // ported domain.
  app.route('/api/app/agent-secrets', createAgentSecretRoutes(deps));
  app.route('/api/app/api-keys', createApiKeyRoutes(deps));
  app.route(
    '/api/app/agent-connections',
    createAgentConnectionRoutes({
      ...deps,
      signInOn: agentSignInOn(agentOAuth),
    }),
  );
  app.route('/api/app/audit-logs', createAuditLogRoutes(deps));
  app.route('/api/app/branding', createBrandingRoutes(deps));
  app.route('/api/app/deployment', createDeploymentRoutes(deps));
  app.route('/api/app/object-storage', createObjectStorageRoutes(deps));
  app.route('/api/app/automations', createAutomationRoutes(deps));
  app.route(
    '/api/app/automation-templates',
    createAutomationTemplateRoutes(deps),
  );
  app.route('/api/app/chat', createChatRoutes(deps));
  app.route('/api/app/changelog', createChangelogRoutes(deps));
  app.route('/api/app/collab', createCollabRoutes(deps));
  app.route(
    '/api/app/connector-credentials',
    createConnectorCredentialRoutes(deps),
  );
  // Org-level OAuth app registry (Settings > Connectors, admin-gated writes).
  app.route(
    '/api/app/connector-oauth-apps',
    createConnectorOauthAppRoutes(deps),
  );
  app.route('/api/app/contacts', createContactRoutes(deps));
  app.route('/api/app/approvals', createApprovalRoutes(deps));
  app.route('/api/control', createControlRoutes(deps));
  app.route('/api/app/tts', createTtsRoutes(deps));
  // Cloud-import OAuth: the wire path is registered with the vendors, so
  // it keeps the 0.4 identity (+ the proxy-era alias, like SSO).
  const cloudImportOauth = createCloudImportOauthRoutes(deps);
  app.route('/api/cloud-import/oauth2', cloudImportOauth);
  app.route('/http_api/api/cloud-import/oauth2', cloudImportOauth);
  app.route('/api/app/cloud-import', createCloudImportRoutes(deps));
  // WebDAV (/dav/<orgSlug>/…): HTTP Basic app-password auth lives inside the
  // reused dispatch; the raw request URL carries the /dav prefix the parser
  // expects, so the mount path only scopes routing.
  app.route('/dav', createWebdavProtocolRoutes(deps));
  app.route('/api/app/webdav', createWebdavAdminRoutes(deps));
  app.route('/api/app/webdav-source', createWebdavSourceRoutes(deps));
  app.route('/api/app/conversations', createConversationRoutes(deps));
  app.route('/api/app/documents', createDocumentRoutes(deps));
  app.route('/api/app/files', createFileRoutes(deps));
  app.route('/api/app/folders', createFolderRoutes(deps));
  app.route('/api/app/erasure', createErasureRoutes(deps));
  app.route('/api/app/feedback', createFeedbackRoutes(deps));
  app.route('/api/app/knowledge', createKnowledgeRoutes(deps));
  app.route('/api/app/legal-holds', createLegalHoldRoutes(deps));
  app.route('/api/app/scim', createScimAdminRoutes(deps));
  app.route('/api/app/trusted-headers', createTrustedHeaderAdminRoutes(deps));
  app.route('/api/app/knowledge-entries', createKnowledgeEntryRoutes(deps));
  app.route('/api/app/members', createMemberRoutes(deps));
  app.route('/api/app/mcp', createMcpRoutes(deps));
  app.route('/api/app/metrics', createMetricsRoutes(deps));
  app.route('/api/app/google-drive', createGoogleDriveRoutes(deps));
  app.route('/api/app/governance', createGovernanceRoutes(deps));
  app.route('/api/app/notifications', createNotificationRoutes(deps));
  app.route('/api/app/onedrive', createOneDriveRoutes(deps));
  app.route('/api/app/organizations', createOrganizationRoutes(deps));
  app.route('/api/app/products', createProductRoutes(deps));
  app.route('/api/app/projects', createProjectRoutes(deps));
  app.route('/api/app/retention', createRetentionRoutes(deps));
  app.route('/api/app/providers', createProviderSettingRoutes(deps));
  app.route(
    '/api/app/provider-credentials',
    createProviderCredentialRoutes(deps),
  );
  app.route('/api/app/sandbox', createSandboxRoutes(deps));
  app.route('/api/app/sandbox-devices', createSandboxDeviceRoutes(deps));
  app.route('/api/app/skills', createSkillRoutes(deps));
  app.route('/api/app/tasks', createTaskRoutes(deps));
  app.route('/api/app/teams', createTeamRoutes(deps));
  app.route('/api/app/two-factor', createTwoFactorRoutes(deps));
  app.route('/api/app/video-links', createVideoLinkRoutes(deps));
  app.route('/api/app/user-preferences', createUserPreferenceRoutes(deps));
  app.route('/api/app/users', createUserRoutes(deps));
  app.route('/api/app/websites', createWebsiteRoutes(deps));
  return app;
}
