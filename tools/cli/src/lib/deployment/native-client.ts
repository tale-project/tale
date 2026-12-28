import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import {
  CliError,
  ExitCode,
  externalDepError,
  preconditionError,
} from '../../utils/fail';
import {
  provisionStatePath,
  admitsProvisionOrigin,
  readProvisionState,
  readProvisionStateProof,
  writeProvisionState,
} from './provision-state';

export const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x20\x7f]+(?![\s\S])/);
const redirectUri = z
  .string()
  .regex(/^[^\x00-\x20\x7f]+(?![\s\S])/)
  .url()
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' && !url.username && !url.password && !url.hash
    );
  });
export const nativeOriginSchema = redirectUri
  .refine((value) => {
    const url = new URL(value);
    return url.pathname === '/' && !url.search;
  })
  .transform((value) => new URL(value).origin);
export const clientSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9-]{0,63}(?![\s\S])/),
  name: z
    .string()
    .min(1)
    .max(100)
    .refine(
      (value) => value.trim() === value && !/[\x00-\x1f\x7f]/.test(value),
    ),
  clientId: identifier.optional(),
  managed: z.literal(true).optional(),
  redirectUris: z
    .array(redirectUri)
    .min(1)
    .max(16)
    .refine((values) => new Set(values).size === values.length),
});
export const nativeClientsSchema = z
  .array(clientSchema)
  .max(16)
  .refine(
    (clients) =>
      new Set(clients.map((client) => client.key)).size === clients.length &&
      new Set(
        clients.flatMap((client) => (client.clientId ? [client.clientId] : [])),
      ).size === clients.filter((client) => client.clientId).length &&
      clients.every(
        (client) =>
          (client.clientId === undefined) !== (client.managed === undefined),
      ),
  );
export type NativeClientInput = z.infer<typeof clientSchema>;
export interface NativeClientResult {
  key: string;
  clientId: string;
  changed: boolean;
  credentials?: { path: string; sha256: string };
}
export interface NativeClientContext {
  origin: string;
  migrateOriginFrom?: string;
  organization: { id: string; slug: string };
  request: (path: string, method?: string, body?: unknown) => Promise<Response>;
  requireJson: (response: Response, operation: string) => Promise<unknown>;
  headers: () => Headers;
  user?: { id: string };
}
const updateBodySchema = z.strictObject({
  client_id: identifier,
  update: z.strictObject({
    client_name: clientSchema.shape.name,
    redirect_uris: clientSchema.shape.redirectUris,
  }),
});
export interface NativeClientUpdateArgs {
  headers: Headers;
  body: z.infer<typeof updateBodySchema>;
}
export type NativeClientUpdate = (
  args: NativeClientUpdateArgs,
) => Promise<void>;

export const credentialSchema = z.strictObject({
  clientId: identifier,
  clientSecret: z.string().regex(/^[A-Za-z0-9_-]{43}(?![\s\S])/),
});
export type NativeClientCredentials = z.infer<typeof credentialSchema>;
const createBodySchema = z.strictObject({
  client_name: clientSchema.shape.name,
  software_id: clientSchema.shape.key,
  redirect_uris: clientSchema.shape.redirectUris,
  scope: z.literal('openid profile email tale:organization'),
  grant_types: z.tuple([z.literal('authorization_code')]),
  response_types: z.tuple([z.literal('code')]),
  token_endpoint_auth_method: z.literal('client_secret_post'),
  application_type: z.literal('web'),
  require_pkce: z.literal(true),
  skip_consent: z.literal(false),
  metadata: z.strictObject({ taleOrganizationId: identifier }),
});
export interface NativeClientCreateArgs {
  headers: Headers;
  body: z.infer<typeof createBodySchema>;
  credentials: NativeClientCredentials;
}
export type NativeClientCreate = (
  args: NativeClientCreateArgs,
) => Promise<void>;
export type NativeClientVerify = (
  credentials: NativeClientCredentials,
) => Promise<void>;
export interface ManagedClientOptions {
  stateDirectory?: string;
  /** Refuses a runtime whose provider policy this CLI does not support. */
  admit?: () => Promise<void>;
  create?: NativeClientCreate;
  verify?: NativeClientVerify;
}
/**
 * A retained intent this CLI wrote before Better Auth 1.7 carries the client's
 * application type under the provider's old key, `type`. The upgrade renamed it
 * to `application_type`, and the intent is durable operator state on disk — so
 * a half-provisioned deployment would otherwise hard-refuse with "does not
 * match its contract" the first time an upgraded CLI resumed it. The value is
 * never re-sent (the create already happened; resume only re-reads the intent
 * for its identity checks), so accepting the legacy spelling and normalizing it
 * costs nothing and keeps the resume path working across the upgrade. Every
 * WRITE uses the new key, so a rewritten intent carries only that.
 */
const retainedBodySchema = z.preprocess((value) => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('type' in value) ||
    'application_type' in value
  )
    return value;
  const { type, ...rest } = value as Record<string, unknown>;
  return { ...rest, application_type: type };
}, createBodySchema);

export const intentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  phase: z.enum(['pending', 'ready']),
  origin: nativeOriginSchema,
  organizationId: identifier,
  operatorUserId: identifier,
  body: retainedBodySchema,
  credentials: credentialSchema,
});
export type ClientIntent = z.infer<typeof intentSchema>;

export const existingSchema = z.object({
  software_id: z.string(),
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()),
  disabled: z.boolean(),
  require_pkce: z.boolean(),
  skip_consent: z.boolean(),
  token_endpoint_auth_method: z.string(),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  scope: z.string(),
  application_type: z.string(),
  taleOrganizationId: z.string(),
});
type ExistingClient = z.infer<typeof existingSchema>;
// Managed application clients request only this OIDC subset (createBodySchema),
// whatever else the runtime's provider offers.
const applicationScopes = [
  'openid',
  'profile',
  'email',
  'tale:organization',
].sort();
// Since v0.5.87 the hosted provider also exposes the coding-agent scopes from
// the same Better Auth plugin.
const agentProviderScopes = [
  ...applicationScopes,
  'offline_access',
  'tale:mcp',
  'tale:automations.write',
  'tale:automations.deploy',
  'tale:settings.read',
  'tale:settings.write',
  'tale:subscriptions.connect',
].sort();

/** The runtime's provider policy is none this CLI knows. It carries setting
 * names only, so callers that redact native failures may pass it on. */
export class NativeProviderPolicyError extends CliError {
  constructor(settings: string[]) {
    super({
      summary: `The runtime's sign-in provider policy differs from every policy this CLI supports (${settings.join(', ')}); retained credentials were not changed.`,
      next: 'Use a CLI and a runtime whose releases support each other, then run the deployment again.',
      code: ExitCode.Precondition,
    });
    this.name = 'NativeProviderPolicyError';
  }
}

/** Shared native OAuth security policy for reconciliation and read-only export. */
export function assertNativeClientPolicy(
  client: ExistingClient,
  organizationId: string,
): void {
  if (
    client.disabled ||
    !client.require_pkce ||
    client.skip_consent ||
    client.token_endpoint_auth_method !== 'client_secret_post' ||
    client.grant_types.join(' ') !== 'authorization_code' ||
    client.response_types.join(' ') !== 'code' ||
    client.application_type !== 'web' ||
    JSON.stringify(client.scope.split(' ').sort()) !==
      JSON.stringify(applicationScopes) ||
    client.taleOrganizationId !== organizationId
  )
    throw preconditionError(
      'Existing native client security policy does not match.',
    );
}
function matches(client: ExistingClient, desired: NativeClientInput): boolean {
  return (
    client.client_name === desired.name &&
    JSON.stringify(client.redirect_uris) ===
      JSON.stringify(desired.redirectUris)
  );
}

/** Existing exact IDs retain their adoption behavior. Explicit managed clients
 * additionally bind one prewritten credential intent; uncertain creates never
 * repeat, and only authenticated native readback can complete their handoff. */
export async function reconcileNativeClients(
  context: NativeClientContext,
  input: unknown,
  update?: NativeClientUpdate,
  managed: ManagedClientOptions = {},
): Promise<NativeClientResult[]> {
  const parsed = nativeClientsSchema.safeParse(input);
  if (!parsed.success)
    throw preconditionError('Invalid managed native client input.');
  const desiredClients = parsed.data;
  if (!desiredClients.length) return [];
  const fresh =
    managed.stateDirectory &&
    managed.create &&
    managed.verify &&
    context.user?.id
      ? {
          directory: managed.stateDirectory,
          create: managed.create,
          verify: managed.verify,
          admit: managed.admit,
          userId: context.user.id,
        }
      : undefined;
  if (desiredClients.some((client) => client.managed) && !fresh)
    throw preconditionError(
      'Fresh native clients require private managed state and backend-local adapters.',
    );
  const states = desiredClients.map((desired) => {
    if (!desired.managed) return undefined;
    if (!fresh)
      throw preconditionError('Fresh native client adapters are missing.');
    const file = provisionStatePath(
      fresh.directory,
      `client-${desired.key}.json`,
    );
    const intent = readProvisionState(file, intentSchema);
    if (context.migrateOriginFrom && !intent)
      throw preconditionError(
        'Origin migration requires retained native client credentials.',
      );
    if (
      intent &&
      (!admitsProvisionOrigin(
        intent,
        context.origin,
        context.migrateOriginFrom,
      ) ||
        intent.organizationId !== context.organization.id ||
        intent.operatorUserId !== context.user?.id ||
        intent.body.software_id !== desired.key ||
        intent.body.metadata.taleOrganizationId !== context.organization.id ||
        (intent.phase === 'pending' &&
          (intent.body.client_name !== desired.name ||
            JSON.stringify(intent.body.redirect_uris) !==
              JSON.stringify(desired.redirectUris))))
    )
      throw preconditionError(
        'Private native client intent differs from the verified target.',
      );
    return { file, intent };
  });
  const path = `/api/app/identity/clients?orgId=${encodeURIComponent(context.organization.id)}`;
  async function read(
    allowFresh = false,
  ): Promise<(ExistingClient | undefined)[]> {
    const raw = await context.requireJson(
      await context.request(path),
      'Native client lookup',
    );
    const list = z
      .object({ clients: z.array(z.unknown()).max(100) })
      .safeParse(raw);
    if (!list.success)
      throw preconditionError('Invalid native client response.');
    let missing = 0;
    const found = desiredClients.map((desired, index) => {
      const candidates = list.data.clients.filter(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          'software_id' in value &&
          value.software_id === desired.key,
      );
      const intent = states[index]?.intent;
      if (!candidates.length && desired.managed && allowFresh && !intent) {
        missing++;
        return undefined;
      }
      const checked =
        candidates.length === 1
          ? existingSchema.safeParse(candidates[0])
          : null;
      if (
        !checked?.success ||
        checked.data.client_id !==
          (intent?.credentials.clientId ?? desired.clientId)
      )
        throw preconditionError(
          'Existing native client identity does not match the configured client.',
        );
      const client = checked.data;
      assertNativeClientPolicy(client, context.organization.id);
      return client;
    });
    if (list.data.clients.length + missing > 100)
      throw preconditionError('Native client limit would be exceeded.');
    return found;
  }
  const before = await read(true);
  if (
    !update &&
    before.some(
      (client, index) => client && !matches(client, desiredClients[index]),
    )
  )
    throw preconditionError(
      'Native client changes require the managed backend-local compatibility adapter.',
    );
  async function verifySecret(intent: ClientIntent) {
    try {
      if (!fresh) throw new Error('Missing native credential verifier');
      await fresh.verify(intent.credentials);
    } catch (error) {
      if (error instanceof NativeProviderPolicyError) throw error;
      throw preconditionError(
        'Native client credential verification failed; retained credentials were not changed.',
      );
    }
  }
  // Admit the runtime before a new intent is written: an intent whose create was
  // refused has no client to read back, so every later run would hold on it.
  if (fresh?.admit && before.some((client) => !client)) {
    try {
      await fresh.admit();
    } catch (error) {
      if (error instanceof NativeProviderPolicyError) throw error;
      throw externalDepError(
        'Native client provider check failed; no native client was changed.',
      );
    }
  }
  // Admit every retained identity and credential before creating/updating any client.
  for (const state of states)
    if (state?.intent) await verifySecret(state.intent);
  const results: NativeClientResult[] = [];
  let after = before;
  for (const [index, desired] of desiredClients.entries()) {
    const state = states[index];
    let changed = !before[index] || !matches(before[index], desired);
    if (!before[index]) {
      if (!fresh || !state)
        throw preconditionError('Fresh native client state is missing.');
      const body = createBodySchema.parse({
        client_name: desired.name,
        software_id: desired.key,
        redirect_uris: desired.redirectUris,
        scope: 'openid profile email tale:organization',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'web',
        require_pkce: true,
        skip_consent: false,
        metadata: { taleOrganizationId: context.organization.id },
      });
      const intent = intentSchema.parse({
        schemaVersion: 1,
        phase: 'pending',
        origin: context.origin,
        organizationId: context.organization.id,
        operatorUserId: fresh.userId,
        body,
        credentials: {
          clientId: randomBytes(32).toString('base64url'),
          clientSecret: randomBytes(32).toString('base64url'),
        },
      });
      provisionStatePath(fresh.directory, `client-${desired.key}.json`, true);
      writeProvisionState(state.file, intent, true);
      state.intent = intent;
      try {
        await fresh.create({
          headers: context.headers(),
          body,
          credentials: intent.credentials,
        });
      } catch (error) {
        if (error instanceof NativeProviderPolicyError) throw error;
        throw externalDepError(
          'Native client creation did not complete; retained intent requires exact readback before recovery.',
        );
      }
      after = await read(true);
      if (!after[index] || !matches(after[index], desired))
        throw preconditionError('Native client creation did not converge.');
      await verifySecret(intent);
    } else if (changed) {
      if (!update)
        throw preconditionError('Native client update adapter is missing.');
      try {
        await update({
          headers: context.headers(),
          body: {
            client_id: before[index].client_id,
            update: {
              client_name: desired.name,
              redirect_uris: desired.redirectUris,
            },
          },
        });
      } catch {
        throw externalDepError('Native client update failed.');
      }
      after = await read(true);
      if (!after[index] || !matches(after[index], desired))
        throw preconditionError(
          'Native client callback update did not converge.',
        );
    }
    let credentials: NativeClientResult['credentials'];
    if (state?.intent) {
      if (state.intent.phase === 'pending') {
        changed = true;
        state.intent = { ...state.intent, phase: 'ready' };
        credentials = writeProvisionState(state.file, state.intent);
      } else {
        // The receipt proves exact existing bytes without changing the journal.
        const retained = readProvisionStateProof(state.file, intentSchema);
        if (
          !retained ||
          JSON.stringify(retained.value) !== JSON.stringify(state.intent)
        )
          throw preconditionError(
            'Private native client intent changed during verification.',
          );
        if (state.intent.origin !== context.origin) {
          state.intent = { ...state.intent, origin: context.origin };
          credentials = writeProvisionState(state.file, state.intent);
          changed = true;
        } else {
          credentials = { path: state.file, sha256: retained.sha256 };
        }
      }
    }
    const client = after[index];
    if (!client)
      throw preconditionError('Native client creation did not converge.');
    results.push({
      key: desired.key,
      clientId: client.client_id,
      changed,
      ...(credentials ? { credentials } : {}),
    });
  }
  if (
    after.some(
      (client, index) => !client || !matches(client, desiredClients[index]),
    )
  )
    throw preconditionError('Native client callback update did not converge.');
  for (const state of states)
    if (state?.intent) await verifySecret(state.intent);
  return results;
}

const backendModules = {
  auth: '/app/backend/auth/auth.ts',
  sql: '/app/backend/db/sql.ts',
  api: '/app/node_modules/better-auth/dist/api/index.mjs',
  context: '/app/node_modules/@better-auth/core/dist/context/index.mjs',
} as const;
type BackendModulePath = (typeof backendModules)[keyof typeof backendModules];
interface Pool {
  end: () => Promise<unknown>;
}
interface NativeAuth {
  api: {
    adminUpdateOAuthClient: (args: NativeClientUpdateArgs) => Promise<unknown>;
  };
  options: { database: Pool; plugins?: unknown[] };
  $context?: Promise<unknown>;
}
interface AuthOptions {
  databaseUrl: string;
  secret: string;
  baseUrl: string;
  sql: Pool;
}
export interface BackendAdapterOptions {
  origin: string;
  env?: { DATABASE_URL?: string; BETTER_AUTH_SECRET?: string };
  /** Dependency injection for isolated tests, never read from private input. */
  loadModule?: (id: BackendModulePath) => Promise<unknown>;
}
const poolSchema = z.object({
  end: z.custom<Pool['end']>((value) => typeof value === 'function'),
});

/** Only fixed in-container modules are loaded. Each operation owns an isolated
 * auth instance; no running server singleton, public route, or raw SQL changes. */
export async function withBackendAuth(
  options: BackendAdapterOptions,
  operation: (auth: NativeAuth) => Promise<void>,
): Promise<void> {
  const env = options.env ?? process.env;
  const origin = nativeOriginSchema.safeParse(options.origin);
  if (!origin.success)
    throw preconditionError(
      'Native client changes require a valid managed origin.',
    );
  if (!env.DATABASE_URL || !env.BETTER_AUTH_SECRET)
    throw preconditionError(
      'Native client changes require the managed backend environment.',
    );
  const load =
    options.loadModule ?? (async (id) => import(id) as Promise<unknown>);
  let sql: Pool | undefined;
  let auth: NativeAuth | undefined;
  let failed = false;
  let policyError: NativeProviderPolicyError | undefined;
  try {
    const sqlModule = z
      .object({
        createSql: z.custom<(url: string) => Pool>(
          (value) => typeof value === 'function',
        ),
      })
      .parse(await load(backendModules.sql));
    const authModule = z
      .object({
        createAuth: z.custom<(input: AuthOptions) => NativeAuth>(
          (value) => typeof value === 'function',
        ),
      })
      .parse(await load(backendModules.auth));
    const createdSql = sqlModule.createSql(env.DATABASE_URL);
    if (typeof createdSql?.end !== 'function')
      throw new Error('Invalid backend pool');
    sql = createdSql;
    auth = authModule.createAuth({
      databaseUrl: env.DATABASE_URL,
      secret: env.BETTER_AUTH_SECRET,
      baseUrl: origin.data,
      sql,
    });
    if (
      !z
        .object({
          options: z.object({ database: poolSchema }),
          api: z.object({}),
        })
        .safeParse(auth).success
    )
      throw new Error('Invalid backend auth');
    await operation(auth);
  } catch (error) {
    failed = true;
    if (error instanceof NativeProviderPolicyError) policyError = error;
  } finally {
    const sqlPool = sql;
    const authPool = auth?.options?.database;
    const cleanup = await Promise.allSettled([
      ...(sqlPool ? [Promise.resolve().then(() => sqlPool.end())] : []),
      ...(authPool && typeof authPool.end === 'function' && authPool !== sqlPool
        ? [Promise.resolve().then(() => authPool.end())]
        : []),
    ]);
    if (cleanup.some((result) => result.status === 'rejected')) failed = true;
  }
  if (policyError) throw policyError;
  if (failed) throw externalDepError('Native client update failed.');
}

export function createBackendNativeUpdate(
  options: BackendAdapterOptions,
): NativeClientUpdate {
  return async (args) => {
    const body = updateBodySchema.safeParse(args.body);
    if (!body.success)
      throw preconditionError('Invalid managed native client update.');
    await withBackendAuth(options, async (auth) => {
      if (typeof auth.api.adminUpdateOAuthClient !== 'function')
        throw new Error('Missing native update');
      await auth.api.adminUpdateOAuthClient({
        headers: args.headers,
        body: body.data,
      });
    });
  };
}

interface ProviderOptions {
  generateClientId?: () => string;
  generateClientSecret?: () => string;
}
const exactScopes = (expected: string[]) =>
  z
    .array(z.string())
    .refine(
      (values) =>
        JSON.stringify([...values].sort()) === JSON.stringify(expected),
    );
/** What every supported runtime release declares alike. */
const commonProviderPolicy = z.looseObject({
  disableJwtPlugin: z.literal(false),
  storeClientSecret: z.literal('hashed'),
  // Better Auth omits the option when no audience override is configured;
  // accept that canonical absence and an explicit empty tuple, while still
  // refusing any configured audience.
  validAudiences: z.tuple([]).optional(),
  // The platform signs its login and consent continuation with this same
  // lifetime, so it is also how long a person has to sign in before the
  // request expires (services/platform/backend/auth/oidc.ts).
  codeExpiresIn: z.literal(300),
  accessTokenExpiresIn: z.literal(300),
  idTokenExpiresIn: z.literal(300),
  prefix: z.undefined().optional(),
  generateClientId: z.undefined().optional(),
  generateClientSecret: z.undefined().optional(),
  clientReference: z.custom((value) => typeof value === 'function'),
  clientPrivileges: z.custom((value) => typeof value === 'function'),
});
/** v0.5.33 to v0.5.86: organization applications only. */
const applicationProviderPolicy = commonProviderPolicy.extend({
  allowDynamicClientRegistration: z.literal(false),
  allowUnauthenticatedClientRegistration: z.literal(false),
  grantTypes: z.tuple([z.literal('authorization_code')]),
  scopes: exactScopes(applicationScopes),
});
/** Since v0.5.87: coding agents too. The operator decides whether they may
 * register themselves (TALE_MCP_DYNAMIC_CLIENT_REGISTRATION sets both flags);
 * managed clients come from the administrator call, never from registration. */
const agentProviderPolicy = commonProviderPolicy
  .extend({
    allowDynamicClientRegistration: z.boolean(),
    allowUnauthenticatedClientRegistration: z.boolean(),
    grantTypes: z.tuple([
      z.literal('authorization_code'),
      z.literal('refresh_token'),
    ]),
    scopes: exactScopes(agentProviderScopes),
  })
  .refine(
    (value) =>
      value.allowDynamicClientRegistration ===
      value.allowUnauthenticatedClientRegistration,
    { path: ['allowUnauthenticatedClientRegistration'] },
  );

/** The CLI deploys runtimes older than itself, so it admits each provider policy
 * Tale released. Each is matched whole: a provider that mixes two of them, such
 * as one that lost part of the agent capability, is refused. */
function providerOptions(auth: NativeAuth): ProviderOptions {
  const candidates = (auth.options.plugins ?? []).filter(
    (plugin) =>
      typeof plugin === 'object' &&
      plugin !== null &&
      'id' in plugin &&
      plugin.id === 'oauth-provider',
  );
  const found = z
    .looseObject({ options: z.looseObject({ grantTypes: z.unknown() }) })
    .safeParse(candidates[0]);
  if (candidates.length !== 1 || !found.success)
    throw new NativeProviderPolicyError(['oauth-provider']);
  const { grantTypes } = found.data.options;
  // The refresh grant arrived with the agent scopes, so it tells which policy
  // the runtime means and which settings to name when it misses it.
  const policy =
    Array.isArray(grantTypes) && grantTypes.includes('refresh_token')
      ? agentProviderPolicy
      : applicationProviderPolicy;
  const checked = policy.safeParse(found.data.options);
  if (!checked.success)
    throw new NativeProviderPolicyError([
      ...new Set(checked.error.issues.map((issue) => String(issue.path[0]))),
    ]);
  // Return the actual exposed opts object, not Zod's copy. The maintained
  // provider factory captures this very object in its endpoint closures.
  return (candidates[0] as { options: ProviderOptions }).options;
}
const freshApiSchema = z.object({
  adminCreateOAuthClient: z.custom<
    (args: {
      headers: Headers;
      body: z.infer<typeof createBodySchema>;
    }) => Promise<unknown>
  >((value) => typeof value === 'function'),
  oauth2Introspect: z.custom<
    (args: {
      body: {
        client_id: string;
        client_secret: string;
        token: string;
        token_type_hint: 'access_token';
      };
    }) => Promise<unknown>
  >((value) => typeof value === 'function'),
});

/** The supported generator callbacks bind stored credentials to a durable intent.
 * Introspection authenticates that exact secret using a nonexistent opaque token:
 * no token is issued, and native OAuth validation owns the hash comparison. */
export function createBackendNativeClients(
  options: BackendAdapterOptions,
): Required<Pick<ManagedClientOptions, 'admit' | 'create' | 'verify'>> {
  return {
    admit: () =>
      withBackendAuth(options, async (auth) => {
        providerOptions(auth);
        freshApiSchema.parse(auth.api);
      }),
    create: async (args) => {
      const body = createBodySchema.safeParse(args.body);
      const credentials = credentialSchema.safeParse(args.credentials);
      if (!body.success || !credentials.success)
        throw preconditionError('Invalid managed native client creation.');
      await withBackendAuth(options, async (auth) => {
        const native = freshApiSchema.parse(auth.api);
        const policy = providerOptions(auth);
        policy.generateClientId = () => credentials.data.clientId;
        policy.generateClientSecret = () => credentials.data.clientSecret;
        const created = z
          .object({ client_id: identifier, client_secret: z.string() })
          .parse(
            await native.adminCreateOAuthClient({
              headers: args.headers,
              body: body.data,
            }),
          );
        if (
          created.client_id !== credentials.data.clientId ||
          created.client_secret !== credentials.data.clientSecret
        )
          throw new Error('Native generated identity differs');
      });
    },
    verify: async (value) => {
      const credentials = credentialSchema.safeParse(value);
      if (!credentials.success)
        throw preconditionError('Invalid retained native credentials.');
      await withBackendAuth(options, async (auth) => {
        providerOptions(auth);
        const native = freshApiSchema.parse(auth.api);
        let proof: unknown;
        try {
          proof = await native.oauth2Introspect({
            body: {
              client_id: credentials.data.clientId,
              client_secret: credentials.data.clientSecret,
              token: `tale-provision-verification-${randomBytes(32).toString('base64url')}`,
              token_type_hint: 'access_token',
            },
          });
        } catch (error) {
          // Maintained OAuth provider versions authenticate first, but represent
          // an unknown opaque token as this exact APIError instead of active:false.
          // Never accept invalid_client, generic HTTP 400, or arbitrary failures.
          if (
            !z
              .object({
                status: z.literal('BAD_REQUEST'),
                statusCode: z.literal(400),
                body: z.strictObject({
                  error: z.literal('invalid_request'),
                  error_description: z.literal('Invalid access token'),
                }),
              })
              .safeParse(error).success
          )
            throw error;
          proof = { active: false };
        }
        if (
          !z.strictObject({ active: z.literal(false) }).safeParse(proof).success
        )
          throw new Error('Native credential verification did not converge');
      });
    },
  };
}
