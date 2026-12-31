/**
 * AI-provider system-config schemas — the shapes of the three shipped config
 * trees under `configs/platform/system/`:
 *
 *  - `providers/<name>/provider.yml`  → {@link providerDefinitionSchema} — a provider
 *    CONNECTOR: which wire dialect the endpoint speaks, where it lives, how
 *    its model catalog is sourced, and which credential auth methods it
 *    accepts. Credentials themselves are org data (the `providerCredentials`
 *    table), never part of the provider.
 *  - `models/<provider>/models.yml` → {@link modelCatalogFileSchema} — the static
 *    model catalog for providers with `catalog.source: static`; one
 *    normalized {@link modelCatalogEntrySchema} shape shared with the
 *    API-fetched catalogs (OpenRouter, models-endpoint), so everything
 *    downstream reads one model vocabulary.
 *  - `harnesses/<slug>/harness.yml`  → {@link harnessDefinitionSchema} — the
 *    declarative facts of a sandbox coding harness: credential policy,
 *    credential env keys, model-id dialect, prompt transport, capabilities,
 *    the `parser` stream-dialect family, and the full `exec` construction
 *    facts (argv slots, stdin envelope, env wiring, MCP mounting) that
 *    `lib/harnesses/exec-builder.ts` interprets. Only the genuinely stateful
 *    parts stay code: the stream parsers (`lib/harnesses/parsers/`, keyed by
 *    `parser`) and the few named transforms the exec facts reference.
 *
 * Every object is `.strict()`: these files ship with the image, so an
 * unknown key is a packaging defect to fail loudly on, never data to carry.
 *
 * Layer A: imports only `zod/v4` — no `node:*`, no `convex/_generated` — so
 * client code (settings UI), V8 Convex code, `'use node'` actions, and tests
 * can all share it. Filesystem loading lives in
 * `convex/lib/providers/load_system_config.ts`.
 */

import { z } from 'zod/v4';

import { isPrivateIp } from '../net/private-ip';
import { configurationHashSchema } from './configuration';

/**
 * Reserved prefix every provider-key environment-variable name must carry.
 * The env auth method is gated by this prefix rather than an operator
 * allowlist: a Convex Node action can read ALL deployment secrets via
 * `process.env` (`SOPS_AGE_KEY`, `BETTER_AUTH_SECRET`, …), so restricting
 * provider-key names to a dedicated namespace stops a config-write actor
 * from naming an arbitrary deployment secret and exfiltrating it via a
 * provider `baseUrl`. Fail-closed: any name outside the prefix is rejected.
 *
 * This is THE single definition — every checker (schema, resolver, UI)
 * imports it from here; never restate the string or the regex.
 */
export const SECRETS_ENV_PREFIX = 'TALE_PROVIDER_KEY_';

/** Validation regex for provider-key env names: the reserved prefix plus at
 * least one suffix character (letters, digits, underscores). */
export const SECRETS_ENV_REGEX = /^TALE_PROVIDER_KEY_[A-Za-z0-9_]+$/;

/**
 * A provider-key env-var name, prefix-gated — the SAVE-time checker the
 * credential admin service applies (the resolver's read-time gate is the
 * bare regex: a namespace check, not a length one). The 40-char cap is the
 * documented contract (self-hosted → configuration → environment reference).
 */
export const providerKeyEnvNameSchema = z
  .string()
  .max(40)
  .regex(
    SECRETS_ENV_REGEX,
    `must start with ${SECRETS_ENV_PREFIX} and contain only letters, digits, and underscores`,
  );

/** Lower-case kebab slug — provider names and harness slugs. */
const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'must be a lower-case kebab slug (letters, digits, single dashes)',
  );

const displayNameSchema = z.string().min(1).max(200);

/**
 * The wire format (request/response schema) the provider's endpoint speaks —
 * NOT the transport or the vendor: `openai` = OpenAI Chat Completions shape,
 * `anthropic` = Anthropic Messages shape. A vendor can appear under either
 * (Google ships an OpenAI-compatible endpoint).
 */
export const apiFormatSchema = z.enum(['openai', 'anthropic']);
export type ApiFormat = z.infer<typeof apiFormatSchema>;

/**
 * Optional refinement of the `openai` apiFormat for endpoints that speak the
 * CURRENT api.openai.com / Azure-v1 surface. `openai-modern` changes two wire
 * facts: the output cap is spelled `max_completion_tokens` (every chat model
 * there accepts it; reasoning models hard-reject `max_tokens`), and a custom
 * `temperature` is sent only for models known not to reason (reasoning models
 * 400 on any non-default value). Third-party OpenAI-compatible endpoints
 * (DeepSeek, DashScope, Z.ai, …) must NOT declare it — several silently
 * ignore `max_completion_tokens`, which would drop the output cap entirely.
 */
export const wireDialectSchema = z.enum(['openai-modern']);
export type WireDialect = z.infer<typeof wireDialectSchema>;

/**
 * Endpoint base URL. https for anything public; cleartext `http://` is
 * accepted ONLY when the host is private/loopback-shaped (`isPrivateIp` —
 * the same recognizer the request-time SSRF layers use), so a self-hosted
 * model server on localhost or a LAN (Ollama, vLLM, the e2e mock gateway)
 * can be configured while a bearer-bearing call can never be sent across
 * the open internet in the clear.
 *
 * The schema is deliberately PURE (no env reads): it validates the file's
 * shape. Whether a private host is actually reachable is a deployment
 * decision enforced at every request boundary — `checkProviderHostPolicy`
 * refuses private hosts unless the operator set
 * `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1`, and cloud-metadata endpoints are
 * refused unconditionally. A private-http provider file on a deployment
 * without the opt-in is inert, not a hole.
 * Exported for the per-credential endpoint validation (Azure-style providers)
 * and the broker `endpoint`, so the refusal names no field itself: the
 * formatter prefixes the path (`baseUrl: …`, `endpoint: …`) and the
 * credential service its own label.
 */
export const providerBaseUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'https:') return true;
      return parsed.protocol === 'http:' && isPrivateIp(parsed.hostname);
    } catch {
      return false;
    }
  }, 'must be an https:// URL (plain http:// is allowed only for private/loopback hosts, e.g. a self-hosted model server)');

/**
 * Where a provider's model catalog comes from. The four cases:
 *
 *  - `static`          → shipped file `models/<name>.yml` (Anthropic, OpenAI,
 *                        Gemini — vendors without a usable listing endpoint).
 *  - `openrouter-api`  → OpenRouter's own catalog API, normalized at fetch.
 *  - `models-endpoint` → the provider's `GET {baseUrl}/models` listing
 *                        (Vercel AI Gateway), normalized at fetch.
 *  - `none`            → the provider has no shippable catalog at all
 *                        (Azure: model ids are org-chosen deployment names;
 *                        Nous Portal: a subscription-routed marketplace) —
 *                        availability comes from each credential's own
 *                        `modelAllowlist`.
 *
 * A live source may ALSO ship a `models/<name>.yml` file: it acts as the
 * curated DEFAULT set, merged under the fetched listing (fetched wins by id)
 * and served alone when a cold fetch fails — an air-gapped install still
 * gets a working model picker.
 */
const catalogSourceSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('static') }).strict(),
  z.object({ source: z.literal('openrouter-api') }).strict(),
  z.object({ source: z.literal('models-endpoint') }).strict(),
  z.object({ source: z.literal('none') }).strict(),
]);

/**
 * Constraints a subscription-flavored auth method imposes on execution. A
 * vendor subscription (a brokered Claude OAuth pool, a GLM/Kimi coding plan
 * key, a Nous Portal key, a Gemini CLI OAuth blob) is only usable by the
 * vendor's sanctioned agent tooling, so the credential forces sandbox
 * execution with that one harness; the execution-resolution case split
 * (`lib/shared/providers/resolve_execution.ts`) enforces it.
 */
const executionConstraintsSchema = z
  .object({
    execution: z.literal('sandbox'),
    harness: slugSchema,
  })
  .strict();
export type ExecutionConstraints = z.infer<typeof executionConstraintsSchema>;

/**
 * The credential auth methods a provider accepts, discriminated on
 * `method`:
 *
 *  - `api-key` — a single secret stored (encrypted) on the credential row.
 *  - `env`     — a deployment environment variable; the credential stores
 *    only the variable NAME, which must pass the {@link SECRETS_ENV_PREFIX}
 *    gate. No provider-side fields.
 *  - `subscription-key` — a STATIC vendor subscription secret (a coding-plan
 *    key, a portal key, an OAuth credentials blob). Never usable for direct
 *    API calls: it carries forced-execution constraints binding it to one
 *    harness. May override the wire endpoint/format — subscriptions often
 *    ride a dedicated coding endpoint distinct from the provider's API base
 *    (Z.ai, Kimi expose anthropic-format coding endpoints).
 *  - `subscription-broker` — an external broker endpoint polled for ROTATING
 *    OAuth tokens (the credential row stores endpoint + mapping +
 *    selection); same forced-execution constraints.
 *  - `device-login` — NO secret at all: the credential turns this provider
 *    run on a connected sandbox device and uses that device's own harness
 *    sign-in (`tale sandbox login <harness>`; the token never leaves the
 *    device). Same forced-execution constraints and target variable as
 *    `subscription-key`; a turn hands the harness the sentinel
 *    `tale-device-login:<harness>` in that variable, which the device swaps
 *    for its own token.
 *
 * Both subscription flavors may declare `imageInputs`: what the endpoint the
 * subscription rides DOES with image content blocks. `forwarded` (the
 * default when absent) means the model's own `supportsVision` decides;
 * `dropped` means the endpoint strips them for EVERY model — the model
 * answers blind with a 200 (Z.ai's Anthropic-compatible coding door, live-
 * verified). The subscription lane has no vision polyfill to fall back on,
 * so this is the fact serving reads to refuse an image-bearing turn or tell
 * the agent it cannot see, instead of letting a screenshot vanish silently.
 */
const subscriptionImageInputsSchema = z.enum(['forwarded', 'dropped']);

/** Environment-variable name as a credential env key (`ANTHROPIC_API_KEY`). */
const envKeyNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Z][A-Z0-9_]*$/,
    'must be an environment-variable name (upper-case letters, digits, underscores)',
  );

const providerAuthMethodSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('api-key') }).strict(),
  z.object({ method: z.literal('env') }).strict(),
  z
    .object({
      method: z.literal('subscription-key'),
      baseUrl: providerBaseUrlSchema.optional(),
      apiFormat: apiFormatSchema.optional(),
      /** The harness env var the secret is delivered under, when it is not
       * the harness's default token variable (Anthropic's OAuth token rides
       * `CLAUDE_CODE_OAUTH_TOKEN`, not the bearer channel). The harness must
       * list it in its `subscription.tokenVarOverrides`. */
      targetEnvVar: envKeyNameSchema.optional(),
      /** Vendor account identity required by subscription runtimes such as Codex. */
      accountIdVar: envKeyNameSchema.optional(),
      imageInputs: subscriptionImageInputsSchema.optional(),
      constraints: executionConstraintsSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal('device-login'),
      /** The harness env var the device sign-in sentinel is delivered under,
       * mirroring the `subscription-key` entry (Anthropic's OAuth token rides
       * `CLAUDE_CODE_OAUTH_TOKEN`). */
      targetEnvVar: envKeyNameSchema.optional(),
      constraints: executionConstraintsSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal('subscription-broker'),
      baseUrl: providerBaseUrlSchema.optional(),
      imageInputs: subscriptionImageInputsSchema.optional(),
      constraints: executionConstraintsSchema,
    })
    .strict(),
]);
export type ProviderAuthMethod = z.infer<typeof providerAuthMethodSchema>;

/** The auth-method discriminant values — the credential-side vocabulary. */
export type ProviderAuthMethodName = ProviderAuthMethod['method'];

/**
 * Whether this provider can serve embeddings — declared, not inferred.
 *
 * It used to be inferred from whether the shipped model catalog happened to
 * carry an `embedding`-tagged entry with curated `embedding.dimensions`. That
 * conflates two different answers, and the embedding form could only show one
 * empty state for both:
 *
 *  - `unsupported` — the provider serves no embeddings at all, so the
 *    embedding form refuses it at the point of choosing instead of letting it
 *    fail at index time. It is a claim about a vendor's API, so it is set
 *    only with the vendor's own docs cited beside it in `provider.yml`
 *    (Anthropic's, today); a guard holds every shipped declaration to that.
 *  - `unknown` — it may well embed, but no vector width is known here. Live
 *    catalogs publish none, and a guessed width poisons a corpus invisibly,
 *    so the operator has to supply the model and dimensions themselves.
 *  - `supported` — a curated width ships with it, so the form can recommend.
 *
 * Absent reads as `unknown`, and so does every connector whose shipped
 * catalog carries no curated width and whose vendor docs say nothing either
 * way. That is the honest state: `supported` is established by the catalog,
 * and the absence of an entry establishes nothing about the vendor — only
 * that this deployment has no width to offer. A connector must never be
 * refused for want of evidence.
 */
const providerEmbeddingSupportSchema = z.enum([
  'supported',
  'unsupported',
  'unknown',
]);
/** See {@link providerEmbeddingSupportSchema}. */
export type ProviderEmbeddingSupport = z.infer<
  typeof providerEmbeddingSupportSchema
>;

/** The shape of one `configs/platform/system/providers/<name>/provider.yml`. */
export const providerDefinitionSchema = z
  .object({
    name: slugSchema,
    displayName: displayNameSchema,
    apiFormat: apiFormatSchema,
    /** See {@link wireDialectSchema} — only meaningful for `apiFormat:
     * openai`, refused elsewhere. Absent keeps the classic dialect. */
    wireDialect: wireDialectSchema.optional(),
    /** Absent only for `endpointMode: per-credential` providers (Azure) —
     * each credential then carries its own resource endpoint. */
    baseUrl: providerBaseUrlSchema.optional(),
    /**
     * Where the wire endpoint lives: `fixed` (default — the provider's
     * `baseUrl`) or `per-credential` (Azure-style resource endpoints — each
     * credential row stores its own `endpointUrl`).
     */
    endpointMode: z.enum(['fixed', 'per-credential']).optional(),
    /**
     * An alternate endpoint for the SANDBOX HARNESS (gateway) lane only — never
     * the direct API lane. A provider whose direct/API lane is OpenAI-format
     * may expose a native Anthropic-compatible endpoint that a Claude Code
     * session (which speaks the Anthropic wire to the gateway) should ride, so
     * the gateway forwards Anthropic natively instead of down-converting
     * Anthropic→OpenAI — a conversion some upstreams (DeepSeek) mishandle for
     * multi-turn `reasoning_content` replay. Consulted when the requesting
     * harness's gateway wire matches this `apiFormat`, and for a Responses-wire
     * harness (Codex) on a connector the gateway would otherwise serve as a
     * chat-only custom upstream (the Responses→Chat translation loses the
     * thinking round-trip); chat-wire harnesses keep the provider's
     * `baseUrl`/`apiFormat`. Realistically `apiFormat: anthropic`.
     * A connector the gateway implements natively (OpenRouter) may declare one
     * as well: that lane then rides an org-scoped custom record instead of the
     * gateway's shared one, whose built-in implementation speaks OpenAI only.
     */
    harnessEndpoint: z
      .object({ baseUrl: providerBaseUrlSchema, apiFormat: apiFormatSchema })
      .strict()
      .optional(),
    catalog: catalogSourceSchema,
    /** See {@link providerEmbeddingSupportSchema}. Absent = `unknown`. */
    embedding: providerEmbeddingSupportSchema.optional(),
    auth: z
      .array(providerAuthMethodSchema)
      .min(1)
      .refine(
        (methods) =>
          new Set(methods.map((entry) => entry.method)).size === methods.length,
        { message: 'auth methods must be unique per provider' },
      ),
  })
  .strict()
  .refine(
    (provider) =>
      provider.endpointMode === 'per-credential' ||
      provider.baseUrl !== undefined,
    { message: 'baseUrl is required unless endpointMode is per-credential' },
  )
  .refine(
    (provider) =>
      provider.wireDialect === undefined || provider.apiFormat === 'openai',
    { message: 'wireDialect refines the openai apiFormat only' },
  )
  .refine(
    (provider) =>
      provider.catalog.source !== 'models-endpoint' ||
      provider.baseUrl !== undefined,
    { message: 'a models-endpoint catalog needs a fixed baseUrl to list from' },
  );
export type ProviderDefinition = z.infer<typeof providerDefinitionSchema>;

/** Public desired state for an environment credential; never secret material. */
export const providerEnvironmentCredentialSchema = z.strictObject({
  providerSlug: slugSchema,
  authMethod: z.literal('env'),
  name: z.string().trim().min(1).max(120),
  envName: providerKeyEnvNameSchema,
  endpointUrl: providerBaseUrlSchema.nullable().default(null),
  modelAllowlist: z
    .array(z.string().max(200))
    .max(200)
    .nullable()
    .default(null),
  status: z.enum(['active', 'disabled']).default('active'),
  isDefault: z.boolean().default(true),
});

/** Existing native HTTP input shapes; shared with adapters, not new storage. */
export const providerCredentialCreateSchema = z.object({
  providerSlug: z.string().min(1).max(100),
  authMethod: z.enum([
    'api-key',
    'env',
    'subscription-key',
    'subscription-broker',
    'device-login',
  ]),
  name: z.string().min(1).max(120),
  secret: z.string().max(100_000).optional(),
  accountId: z.string().trim().min(1).max(200).optional(),
  envName: z.string().max(80).optional(),
  endpointUrl: z.string().max(2048).optional(),
  modelAllowlist: z.array(z.string().max(200)).max(200).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  isDefault: z.boolean().optional(),
});
export const providerCredentialUpdateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  isDefault: z.boolean().optional(),
  modelAllowlist: z.array(z.string().max(200)).max(200).nullable().optional(),
  endpointUrl: z.string().max(2048).nullable().optional(),
  envName: z.string().max(80).optional(),
  secret: z.string().max(100_000).optional(),
  accountId: z.string().trim().min(1).max(200).optional(),
});

/** The settings that can name a provider's models by the provider — what the
 * delete dialog lists for the provider's last active credential. */
export type CredentialSettingDependentKind =
  | 'default-models'
  | 'vision-model'
  | 'transcription-model'
  | 'image-generation'
  | 'standard-agent'
  | 'project-agents';

/** Hash projection excludes masked previews, ciphertext and secret values. */
export const providerCredentialMetadataSchema = z.object({
  id: z.string(),
  providerSlug: z.string(),
  authMethod: z.string(),
  name: z.string(),
  envName: z.string().nullable(),
  endpointUrl: z.string().nullable(),
  accountId: z.string().nullable().default(null),
  modelAllowlist: z.array(z.string()).nullable(),
  isDefault: z.boolean(),
  status: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  hash: configurationHashSchema,
});

/**
 * How hard a reasoning model can be told to think — the two control surfaces
 * in the wild: `effort` (a named level — `reasoning_effort` on an
 * OpenAI-compatible wire, `output_config.effort` on the Anthropic one) and
 * `budget-tokens` (an explicit thinking-token budget, which only the
 * Anthropic wire can spell). A knob names a WIRE PARAMETER, so it must be one
 * the connector's `apiFormat` carries; the shipped catalogs are held to that
 * pairing by a guard, and the wire builder warns when a custom one is not.
 */
const reasoningKnobSchema = z.enum(['effort', 'budget-tokens']);

/**
 * What the Default step (no effort picked) sends on an `effort`-knob model to
 * switch reasoning OFF. Providers differ in the lowest level they accept —
 * `none` where thinking can be disabled outright, `minimal`/`low` where that
 * is the floor. ABSENT means the parameter stays off the wire entirely and
 * the provider's own default applies — the safe state, and the only honest
 * one for a model whose thinking cannot be turned off. Declared per model in
 * the static catalog, and only after the provider was probed to accept the
 * value: a wrong declaration breaks every default-effort turn on that model.
 */
const reasoningOffSchema = z.enum(['none', 'minimal', 'low']);
/** The off literals a turn may send in place of an effort step. */
export type ReasoningOff = z.infer<typeof reasoningOffSchema>;

/**
 * One normalized model-catalog entry — the single shape every catalog source
 * (static file, OpenRouter API, models endpoint) is normalized into, and the
 * only model vocabulary downstream code reads.
 */
/** Audio container/codec a TTS model can answer with. */
export const audioFormatLiterals = [
  'mp3',
  'opus',
  'aac',
  'flac',
  'wav',
  'pcm',
] as const;
export type AudioFormat = (typeof audioFormatLiterals)[number];

/** BCP-47 subset the voice map is keyed by (`en`, `de`, `fr`, `de-CH`). */
const voiceLocaleKeySchema = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/);

/**
 * The text-to-speech facts of a catalog entry, grouped so a chat model's
 * shape stays untouched. A `text-to-speech`-tagged entry MUST declare at
 * least one voice (see the refinement on the schema below) — a TTS model
 * without a voice cannot be synthesized against.
 */
const modelCatalogTtsSchema = z
  .object({
    /** The voice used when no locale-specific one matches. */
    defaultVoice: z.string().min(1).max(100).optional(),
    /** Locale → voice, tried exact (`de-CH`) then base (`de`). */
    voicesByLocale: z
      .record(voiceLocaleKeySchema, z.string().min(1).max(100))
      .optional(),
    /** Optional per-request speaking instructions, same cascade. */
    defaultInstructions: z.string().max(2000).optional(),
    instructionsByLocale: z
      .record(voiceLocaleKeySchema, z.string().max(2000))
      .optional(),
    /** Wire format requested from the provider; the audio route serves it
     * with the matching MIME type. */
    audioFormat: z.enum(audioFormatLiterals).default('mp3'),
    /** Synthesis price, for the usage ledger's estimate. */
    centsPerMillionCharacters: z.number().nonnegative().finite().optional(),
  })
  .strict();

/** The catalog tag of a model that GENERATES images — derived from a live
 * listing's output modalities, declared by hand in a static catalog. The
 * image-generation resolver and its settings picker select on it. */
export const IMAGE_GENERATION_TAG = 'image-generation';

/** An aspect ratio as image APIs spell it, `width:height` (`3:2`,
 * `9:19.5`); the two groups capture the width and the height. */
export const IMAGE_ASPECT_RATIO_PATTERN =
  /^(\d{1,3}(?:\.\d{1,2})?):(\d{1,3}(?:\.\d{1,2})?)$/;

/**
 * What an image generator accepts, where its source publishes it (OpenRouter
 * lists it per model at `/api/v1/images/models`). The image wire asks for a
 * shape the model draws, a call the model would refuse is refused before
 * anything is spent, and the image-model admission skips a model that
 * returns no image the platform stores. Every fact is optional: an absent
 * one is unknown, and the wire keeps its defaults.
 */
export const modelCatalogImageGenerationSchema = z
  .object({
    /** The aspect ratios the model draws, as `width:height` (`3:2`). */
    aspectRatios: z
      .array(z.string().regex(IMAGE_ASPECT_RATIO_PATTERN))
      .min(1)
      .max(64)
      .optional(),
    /** How many reference images one request may carry. A `min` above 0
     * marks an edit model, which cannot draw from a prompt alone; an absent
     * `max` is unknown. */
    referenceImages: z
      .object({
        min: z.number().int().nonnegative().max(1000),
        max: z.number().int().nonnegative().max(1000).optional(),
      })
      .strict()
      .refine((range) => range.max === undefined || range.min <= range.max, {
        message: 'referenceImages.min must not exceed referenceImages.max',
      })
      .optional(),
    /** The file formats the model can return (`png`, `jpeg`, `webp`,
     * `svg`); a model that returns only `svg` draws vectors. */
    outputFormats: z.array(z.string().min(1).max(32)).min(1).max(16).optional(),
  })
  .strict();
export type ModelCatalogImageGeneration = z.infer<
  typeof modelCatalogImageGenerationSchema
>;

const centsPerMillionSchema = z.number().nonnegative().finite();

/** The per-token prices a long prompt can change: a tier names every price
 * it moves, and one it leaves out stays at the base price. */
const modelPricingTierSchema = z
  .object({
    /** The tier prices a call whose whole prompt — cached tokens included —
     * is longer than this many tokens. */
    abovePromptTokens: z.number().int().positive(),
    inputCentsPerMillion: centsPerMillionSchema.optional(),
    outputCentsPerMillion: centsPerMillionSchema.optional(),
    cacheReadCentsPerMillion: centsPerMillionSchema.optional(),
    cacheWriteCentsPerMillion: centsPerMillionSchema.optional(),
    cacheWrite1hCentsPerMillion: centsPerMillionSchema.optional(),
  })
  .strict();

/**
 * What a model's tokens cost, in cents per million. The cache prices are
 * what the vendor charges a prompt-cache HIT (`cacheRead`) and a cache WRITE
 * (`cacheWrite`, and `cacheWrite1h` for an entry kept an hour, which
 * Anthropic prices apart) — absent, a cached token bills at the plain input
 * rate, which overstates every vendor that discounts hits (DeepSeek 2%,
 * Anthropic 10%, OpenAI 10%, Kimi 10%…). No cross-field refine: a live
 * listing's odd cache figure must never drop the model from the catalog.
 * `lib/shared/pricing/token-cost.ts` is the one formula that reads it.
 */
export const modelPricingSchema = z
  .object({
    inputCentsPerMillion: centsPerMillionSchema,
    outputCentsPerMillion: centsPerMillionSchema,
    cacheReadCentsPerMillion: centsPerMillionSchema.optional(),
    cacheWriteCentsPerMillion: centsPerMillionSchema.optional(),
    cacheWrite1hCentsPerMillion: centsPerMillionSchema.optional(),
    /** What an image generator charges per million IMAGE input tokens
     * (the reference images of an edit), where the vendor prices them
     * apart from text input — OpenAI's GPT image models do. Absent, an
     * image input token bills at the plain input rate. For such a model
     * `input` is the text-input price and `output` the image-output
     * price. Static-catalog sources only. */
    imageInputCentsPerMillion: centsPerMillionSchema.optional(),
    /** Dearer prices for long prompts, shortest prompt first. */
    tiers: z.array(modelPricingTierSchema).min(1).max(8).optional(),
  })
  .strict();
export type ModelPricing = z.infer<typeof modelPricingSchema>;

export const modelCatalogEntrySchema = z
  .object({
    /** The id requested on the wire, in the CONNECTOR's own dialect (an
     * aggregator's `anthropic/claude-fable-5`, a vendor's `claude-fable-5`). */
    id: z.string().min(1).max(200),
    /** The provider this entry belongs to (`providers/<name>.yml`). */
    provider: slugSchema,
    /** Role/capability tags for grouping and filtering (`chat`, `vision`,
     * `embedding`, `text-to-speech`, …) — open vocabulary, additive. */
    tags: z.array(z.string().min(1).max(64)),
    supportsTools: z.boolean(),
    /** Whether `supportsTools` is a fact somebody stated (the listing
     * publishes the model's parameters, or Tale's own catalogs describe the
     * model) rather than an assumption about a listing that does not say.
     * Only a stated `supportsTools: false` keeps a model out of chat; absent
     * reads as "not said". Set by the catalog loaders, never by hand. */
    toolSupportStated: z.boolean().optional(),
    /** Function tools require this API even when the model also accepts
     * plain text through Chat Completions. Absent preserves the provider's
     * existing tool wire. This is a model capability, not an auth method:
     * direct chat then calls the model on the provider's Responses API
     * (`<baseUrl>/responses`, OpenAI-compatible providers only), and an agent
     * harness serves it only when it speaks that wire. */
    toolCallingApi: z.literal('responses').optional(),
    supportsVision: z.boolean(),
    /** The model GENERATES media (its output modalities include audio, image,
     * or video — e.g. music or image generators). Such listings often carry a
     * token price of 0 because the real billing is per artifact, so price-
     * sorted auto-selection must never read them as "cheap chat models". */
    outputsMedia: z.boolean().optional(),
    /** Present only for models with a controllable reasoning depth. */
    reasoning: z
      .object({
        knob: reasoningKnobSchema,
        off: reasoningOffSchema.optional(),
        /**
         * The endpoint refuses function tools combined with any effort above
         * `off` (OpenAI: "Function tools with reasoning_effort are not
         * supported … in /v1/chat/completions"). Chat turns always carry
         * tools, so an effort pick for such a model is unusable: the picker
         * stops offering levels and the sampling resolver sends `off`
         * regardless of a (sticky) pick. Requires `off`, or there would be
         * nothing to send.
         */
        toolsRequireOff: z.boolean().optional(),
      })
      .strict()
      .refine((r) => r.off === undefined || r.knob === 'effort', {
        message:
          'reasoning.off applies to the effort knob only — a budget-tokens ' +
          'model switches thinking off by omitting the budget',
      })
      .refine((r) => r.toolsRequireOff !== true || r.off !== undefined, {
        message:
          'reasoning.toolsRequireOff needs a declared reasoning.off value to send',
      })
      .optional(),
    /** Total context window in tokens. Pure transcription and pure image
     * generation may publish none: 0 records that absence, never an invented
     * token budget. Other model kinds still require a positive window
     * (validated below). */
    contextWindow: z.number().int().nonnegative().default(0),
    maxOutputTokens: z.number().int().positive().optional(),
    /** Omitted when the source publishes no reliable price
     * ({@link modelPricingSchema}). */
    pricing: modelPricingSchema.optional(),
    /** OpenRouter's id for this model, where the model's own id does not
     * name it there (DeepSeek's `deepseek-flash` is OpenRouter's
     * `deepseek/deepseek-v4.1-flash`): the price book asks by it. */
    openRouterId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/)
      .max(200)
      .optional(),
    /** Text-to-speech facts; static-catalog sources only. */
    tts: modelCatalogTtsSchema.optional(),
    /** Transcription facts; static-catalog sources only. A transcription
     * model bills by the minute of audio, which `pricing`'s per-token
     * figures cannot express. */
    transcription: z
      .object({
        /** What a minute of audio costs: the usage ledger's estimate, and
         * the hold a transcription takes while it runs. */
        centsPerAudioMinute: z.number().nonnegative().finite().optional(),
      })
      .strict()
      .optional(),
    /** Embedding facts for an embedding-tagged entry: a static catalog's, or
     * the width alone on a gateway's row for a model a static catalog
     * curates (live listings publish no vector width — this is exactly the
     * fact an operator otherwise has to look up by hand). `recommended`
     * marks the entry the one-click knowledge setup offers. */
    embedding: z
      .object({
        dimensions: z.number().int().min(1).max(16_000),
        recommended: z.boolean().optional(),
        /** An OpenRouter entry's endpoints, by OpenRouter's provider slug,
         * that accept only the listed widths for this model (SiliconFlow
         * serves Qwen3 Embedding 8B at a fixed set of widths, while its other
         * endpoints shorten to any). OpenRouter balances a request across a
         * model's endpoints, so the embedder of an organization whose width
         * is not in an endpoint's set tells OpenRouter to skip that endpoint
         * (`provider.ignore`); an organization at a listed width keeps it. */
        fixedWidthEndpoints: z
          .record(
            z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
            z.array(z.number().int().min(1).max(16_000)).nonempty(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /** Image-generation facts for an `image-generation`-tagged entry. */
    imageGeneration: modelCatalogImageGenerationSchema.optional(),
  })
  .strict()
  .refine(
    (entry) =>
      entry.contextWindow > 0 ||
      (entry.tags.length === 1 &&
        entry.tags[0] === 'transcription' &&
        !entry.supportsTools &&
        !entry.supportsVision &&
        entry.outputsMedia !== true) ||
      // An image generator that writes no text: the prompt is all it reads,
      // and a listing may publish no token window for it (OpenRouter lists
      // Seedream 5.0 with a window of 0).
      (entry.tags.includes(IMAGE_GENERATION_TAG) &&
        entry.tags.every(
          (tag) => tag === IMAGE_GENERATION_TAG || tag === 'vision',
        ) &&
        !entry.supportsTools &&
        entry.outputsMedia === true),
    {
      message:
        'only pure transcription and pure image generation models may omit a positive contextWindow',
    },
  )
  .refine(
    (entry) =>
      !entry.tags.includes('text-to-speech') ||
      entry.tts?.defaultVoice !== undefined ||
      Object.keys(entry.tts?.voicesByLocale ?? {}).length > 0,
    {
      message:
        'a text-to-speech-tagged model must declare tts.defaultVoice or tts.voicesByLocale',
    },
  );
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

/**
 * The shape of one `configs/platform/system/models/<provider>.yml` — a YAML
 * sequence of catalog entries. Ids are unique per file; the loader
 * additionally pins every entry's `provider` to the file name.
 */
export const modelCatalogFileSchema = z
  .array(modelCatalogEntrySchema)
  .min(1)
  .refine(
    (entries) => new Set(entries.map((e) => e.id)).size === entries.length,
    { message: 'model ids must be unique within a catalog file' },
  );

/**
 * Which model-id dialect the harness's own credential backend speaks when it
 * talks to a provider directly: `vendor-native` requests the vendor's own id
 * (`claude-fable-5`); `catalog` requests the aggregator-style vendor-prefixed
 * id (`anthropic/claude-fable-5`).
 */
const modelIdDialectSchema = z.enum(['vendor-native', 'catalog']);

/**
 * How the turn prompt reaches the harness process. Never argv for secrets or
 * long prompts where avoidable — process lists leak argv — but Cursor and
 * OpenCode expose no stdin prompt channel, hence `argv`.
 */
const promptTransportSchema = z.enum(['stdin-ndjson', 'stdin-text', 'argv']);

/**
 * Reserved prefix for an env-var holding a BROKER's own auth secret (the
 * secret the platform presents TO the token broker — not a provider API key,
 * hence a namespace separate from {@link SECRETS_ENV_PREFIX}). Same
 * fail-closed rationale: a Node action reads every deployment secret via
 * `process.env`, so broker env-refs are confined to a dedicated namespace.
 * The prefix is unchanged from the retired token-source config format so
 * operator-provisioned env-refs keep resolving after migration.
 */
export const BROKER_SECRET_ENV_PREFIX = 'TALE_TOKEN_SOURCE_';

/** Validation regex for broker-secret env names: reserved prefix + suffix. */
export const BROKER_SECRET_ENV_REGEX = /^TALE_TOKEN_SOURCE_[A-Za-z0-9_]+$/;

const brokerSecretEnvSchema = z
  .string()
  .max(60)
  .regex(
    BROKER_SECRET_ENV_REGEX,
    `must start with ${BROKER_SECRET_ENV_PREFIX} and contain only letters, digits, and underscores`,
  );

/**
 * How to extract the token list from a broker's JSON response. `tokensPath`
 * is a minimal JSONPath (`$.a.b[0].c`) to the array; the remaining fields
 * are plain property names read off each array item.
 */
export const brokerResponseMappingSchema = z
  .object({
    /** JSONPath to the token array, e.g. `$.tokens`. Must start with `$`,
     * as the reader (`json_path.ts`) requires — refused here so a path
     * without the root never reaches a turn as an uncoded `JsonPathError`. */
    tokensPath: z
      .string()
      .min(1)
      .max(200)
      .refine((path) => path.startsWith('$'), 'must start with $'),
    /** Field on each item holding the token value, e.g. `access_token`. */
    tokenField: z.string().min(1).max(80),
    /** Optional field naming the item's status, e.g. `status`. */
    statusField: z.string().min(1).max(80).optional(),
    /** The status value that counts as usable, e.g. `active`. Only
     * meaningful together with `statusField`. */
    activeValue: z.string().min(1).max(80).optional(),
    /** Optional field holding the expiry (ISO string or epoch ms/s). */
    expiresField: z.string().min(1).max(80).optional(),
  })
  .strict();
export type BrokerResponseMapping = z.infer<typeof brokerResponseMappingSchema>;

/**
 * How the broker request is authenticated. The secret VALUE never sits in a
 * plain config field: it rides the same encrypted envelope as the rest of
 * the broker data (`authSecret` below), or — for operator-provisioned
 * setups — in the env var named by the optional `secretEnv` (the resolver
 * prefers the stored secret, then falls back to the env-ref).
 */
export const brokerAuthSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('none') }).strict(),
  z
    .object({
      method: z.literal('bearer'),
      secretEnv: brokerSecretEnvSchema.optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal('header'),
      headerName: z.string().min(1).max(64),
      secretEnv: brokerSecretEnvSchema.optional(),
    })
    .strict(),
]);
export type BrokerAuth = z.infer<typeof brokerAuthSchema>;

/**
 * Pool selection strategy. `random` picks uniformly per resolution; `first`
 * follows response order; `round-robin` persists the least recently selected
 * eligible account across workers. These balance selections, not token spend
 * or the number of turns still running. Retry exclusions never bypass quota
 * unavailability or a shared rate-limit cooldown.
 */
export const brokerSelectionSchema = z.enum(['random', 'first', 'round-robin']);

/**
 * The data of one `subscription-broker` provider credential: an external
 * HTTP broker polled for a POOL of rotating OAuth tokens, with a
 * config-driven response mapping (no hardcoded vendor shape). This is the
 * retired token-source config folded into the credential row — field for
 * field, so existing broker configs convert losslessly:
 * `method`→`httpMethod`, `responseMapping.statusActiveValue`→`activeValue`,
 * `responseMapping.expiryField`→`expiresField`; everything else keeps its
 * name and bounds.
 *
 * The WHOLE object — including the optional `authSecret` — is stored only
 * inside the credential row's `encryptedData` ciphertext (secret_box), never
 * as plaintext config; parse it only after decryption inside `'use node'`
 * code and never log the parsed value.
 */
export const brokerCredentialDataSchema = z
  .object({
    /** The broker endpoint to fetch the token pool from. https-only: the
     * pool response carries live credentials. */
    endpoint: providerBaseUrlSchema,
    httpMethod: z.enum(['GET', 'POST']),
    auth: brokerAuthSchema,
    responseMapping: brokerResponseMappingSchema,
    /** Sandbox env var the picked token is injected under,
     * e.g. `CLAUDE_CODE_OAUTH_TOKEN`. */
    targetEnvVar: z
      .string()
      .max(80)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    selection: brokerSelectionSchema,
    /** Broker request timeout. */
    timeoutMs: z.number().int().min(500).max(30_000).default(10_000),
    /** Response size cap for the pool fetch. */
    maxResponseBytes: z
      .number()
      .int()
      .min(1024)
      .max(1_048_576)
      .default(262_144),
    /** Drop tokens expiring within this many ms of now (clock + handoff
     * slack). */
    expirySkewMs: z.number().int().min(0).max(3_600_000).default(300_000),
    /** The broker's own auth secret. Meaningful only when `auth.method` is
     * not `none`; encrypted-at-rest with the rest of this object. */
    authSecret: z.string().min(1).optional(),
  })
  .strict();
export type BrokerCredentialData = z.infer<typeof brokerCredentialDataSchema>;

// ---------------------------------------------------------------------------
// Harness exec facts — the declarative construction vocabulary
// ---------------------------------------------------------------------------
// The `exec` section of a harness YAML describes, slot by slot, how one
// sandbox turn's process invocation is assembled from a `HarnessRunSpec`.
// `lib/harnesses/exec-builder.ts` is the single interpreter; there is no
// per-harness build code. The vocabulary is CLOSED: fixed slot kinds, fixed
// condition atoms, and a fixed placeholder set — never a general template
// language.
//
// Placeholders. Literal strings in argv chunks, env maps, templates, and doc
// trees (values AND map keys) may reference exactly these spec fields:
//
//   ${gateway.baseUrl}  managed gateway root (no trailing slash)
//   ${gateway.token}    session virtual key (env values only in practice —
//                       the hygiene tests enforce where it may land)
//   ${gateway.streamIdleTimeoutMs}
//                       the gateway's per-stream idle budget in milliseconds
//                       (what a CLI's own client-side idle watchdog must wait)
//   ${gateway.requestTimeoutMs}
//                       the gateway's per-request timeout in milliseconds
//                       (what a CLI's own request timeout must wait)
//   ${model}            the model id AS DELIVERED to the CLI (after the model
//                       slot's declared transform, when any)
//   ${model.raw}        the caller-resolved model id verbatim
//   ${model.contextWindow}
//                       the model's effective context window in tokens, or
//                       '' when it is unknown or not below the exec's
//                       `contextWindow.below` gate (never an error: a CLI
//                       reads the empty value as unset)
//   ${model.maxOutputTokens}
//                       the most tokens one answer of the model may take, as
//                       its catalog entry says (never more than its effective
//                       context window), or '' when the catalog names none
//                       (never an error, like the window)
//   ${workdir}          the session working directory
//   ${workdir.toml}     the session working directory as a TOML string
//   ${execId}           the platform exec id of the turn
//   ${conversation}     the conversation family the turn works for: one name
//                       per task, or per agent step of an automation run,
//                       the same for every turn of it
//   ${prompt}           the turn prompt
//   ${vision.model}     the vision lane's gateway model (the in-image
//                       tale-vision tools call it)
//   ${vision.polyfill}  '1' when the harness must polyfill the serving
//                       model's own image reads (text-only), else ''
//   ${bridgeUrl}        the capability-dispatch bridge base URL
//   ${subscription.baseUrlToml} the subscription API base as a TOML string
//
// Substitution is SINGLE-PASS and closed over that set: replacement values
// are never rescanned (a prompt containing `${gateway.token}` stays those
// literal characters), and any other `${…}` or `{env:…}` sequence passes
// through byte-identically — several CLIs resolve their own env templates
// from staged config (`${TALE_GATEWAY_TOKEN}`, `{env:TALE_GATEWAY_TOKEN}`,
// `$TALE_GATEWAY_TOKEN`), and those must reach them untouched.

/** The stream-parser families under `lib/harnesses/parsers/` — the one
 * genuinely stateful per-harness part that stays code. Every harness YAML
 * names the family that parses its stdout dialect; families are reusable
 * (qwen-code's headless stream is the Claude dialect, so it shares
 * `claude-stream-json`). */
export const parserFamilySchema = z.enum([
  'claude-stream-json',
  'codex-jsonl',
  'cursor-jsonl',
  'gemini-stream',
  'hermes-jsonl',
  'openclaw-jsonl',
  'opencode-jsonl',
  'pi-jsonl',
]);
export type ParserFamily = z.infer<typeof parserFamilySchema>;

/** One literal argv token (placeholders allowed). Length-capped: argv is a
 * process list, not a document sink. */
const argvTokenSchema = z.string().min(1).max(4096);

/** A literal argv chunk emitted verbatim (after placeholder substitution). */
const argvChunkSchema = z.array(argvTokenSchema).min(1);

/** A flag token a slot emits before its value (`--model`, `-c`, or a bare
 * subcommand word like codex's `resume`). */
const flagSchema = z.string().min(1).max(64);

/** Env map whose values are placeholder templates. Empty string is a valid
 * value (claude-code blanks `ANTHROPIC_API_KEY` so it never conflicts with
 * the bearer token). */
const envTemplateMapSchema = z.record(envKeyNameSchema, z.string().max(4096));

/**
 * Condition atoms gating a conditional doc fragment, envelope doc or value
 * (`$when`); a `when` list is an AND over its atoms. `managed`/`byo` follow
 * the spec's credential mode; `model`/`no-model` whether a model was
 * resolved; `model-images` whether the serving model reads images itself
 * (no vision polyfill reads them for it); `model-reasoning` whether it can
 * be told how hard to think on a turn that carries tools (its catalog entry
 * declares a reasoning knob, and the endpoint does not refuse one with
 * tools).
 */
const execConditionSchema = z.enum([
  'managed',
  'byo',
  'model',
  'no-model',
  'model-images',
  'model-reasoning',
]);
type ExecCondition = z.infer<typeof execConditionSchema>;
const whenSchema = z.array(execConditionSchema).min(1);

/** Dotted key path inside a config document (`model.maxSessionTurns`,
 * `mcp.servers`). Path segments never contain dots in this vocabulary. */
const docPathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z_$][A-Za-z0-9_$-]*(?:\.[A-Za-z_$][A-Za-z0-9_$-]*)*$/,
    'must be a dotted key path',
  );

/** A number a CLI's config takes from the build, as a placeholder template:
 * `{ $number: '${model.contextWindow}' }` is the model's context window. It
 * becomes the whole number its template resolves to, and nothing when that
 * is empty (an unknown window): its key, or its array slot, is left out, so
 * the CLI keeps its own default. With a `default`
 * (`{ $number: '${model.contextWindow}', default: 200000 }`) an empty
 * template becomes that number instead, for a CLI whose own default must not
 * apply. Any other text is a config defect. */
type DocNumberTemplate = { $number: string; default?: number };
const docNumberTemplateSchema = z
  .object({
    $number: z.string().min(1).max(4096),
    /** A whole number, as the template's own text must be. */
    default: z.number().int().nonnegative().optional(),
  })
  .strict();

/** A key of a `set` tree. `$number` and `$when` are templates' alone. */
const docKeySchema = z
  .string()
  .min(1)
  .max(200)
  .refine((key) => key !== '$number' && key !== '$when', {
    message: '`$number` and `$when` are templates, not keys',
  });

/** A value a CLI's config takes only when the build meets conditions:
 * `{ $when: [model-images], value: [text, image], else: [text] }` becomes
 * `value` when every atom of `$when` holds, and `else` when one does not —
 * without an `else`, nothing: its key, or its array slot, is left out, so
 * the CLI keeps its own default. Both are trees like any other. */
type DocWhenValue = {
  $when: ExecCondition[];
  value: DocValue;
  else?: DocValue;
};

/** JSON-shaped literal tree for `set` fragments. Strings — keys included —
 * go through placeholder substitution; a number template
 * ({@link DocNumberTemplate}) becomes the number it resolves to, and a
 * conditional value ({@link DocWhenValue}) the branch its conditions pick;
 * everything else is verbatim. */
type DocValue =
  | string
  | number
  | boolean
  | null
  | DocNumberTemplate
  | DocWhenValue
  | DocValue[]
  | { [key: string]: DocValue };
const docValueSchema: z.ZodType<DocValue> = z.lazy(() =>
  z.union([
    z.string().max(4096),
    z.number(),
    z.boolean(),
    z.null(),
    docNumberTemplateSchema,
    z
      .object({
        $when: whenSchema,
        value: docValueSchema,
        else: docValueSchema.optional(),
      })
      .strict(),
    z.array(docValueSchema),
    z.record(docKeySchema, docValueSchema),
  ]),
);

/**
 * One ordered fragment of a config DOCUMENT (a staged/stdin/env-borne JSON
 * config such as gemini's settings, openclaw's config, pi's models, or
 * opencode's `OPENCODE_CONFIG_CONTENT`). Fragments deep-merge in list order
 * — objects merge recursively, arrays and scalars replace — and JSON key
 * order is first-insertion order, which the byte-exact golden fixtures pin.
 *
 *  - `set`: merge a literal tree (optionally gated by `when`), its number
 *    templates and conditional values resolved first.
 *  - `maxTurns`: set the fixed runaway backstop (`DEFAULT_MAX_TURNS`) as a
 *    number at `path`.
 *  - `mcpServers`: mount the requested MCP servers at `path` — the
 *    in-container Playwright browser server (headless or CDP-attach; shapes
 *    are interpreter constants shared by every harness) plus, on managed
 *    runs with a bridge URL, the capability-dispatch bridge whose child env
 *    is `bridgeEnv` under the CLI's field name (`env`/`environment`).
 *    `serverShape`: `command-args` = `{command, args}` objects;
 *    `opencode-local` = `{type: "local", command: [bin, …args], enabled}`.
 *    `bridgeCallTimeout`: the field (and its unit) under which the CLI takes
 *    one MCP call's timeout, for a CLI whose default gives up before the
 *    bridge's longest tool can answer and whose calls are not kept alive by
 *    the bridge's progress reports. The value is the platform's bridge call
 *    bound, never the YAML's.
 *    `serverFields`: fields every mounted server takes besides its launch
 *    shape, for a CLI that needs a setting of its own to offer a server's
 *    tools to the model at all (Pi's `exposure: direct`; its default keeps
 *    them inside its code-mode scripts).
 *  - `instructionsRef`: when instructions are staged as a file
 *    (`stagedInstructions`), set `path` to `[prefix + stagedPath]` so the
 *    CLI discovers the staged file, followed by the `also` files (placeholder
 *    templates), which are listed even when nothing is staged.
 */
const docFragmentSchema = z.union([
  z
    .object({
      when: whenSchema.optional(),
      set: z.record(docKeySchema, docValueSchema),
    })
    .strict(),
  z.object({ maxTurns: z.object({ path: docPathSchema }).strict() }).strict(),
  z
    .object({
      mcpServers: z
        .object({
          path: docPathSchema,
          serverShape: z.enum(['command-args', 'opencode-local']),
          bridgeEnvField: z.enum(['env', 'environment']),
          bridgeEnv: envTemplateMapSchema,
          bridgeCallTimeout: z
            .object({
              field: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
              unit: z.enum(['ms', 's']),
            })
            .strict()
            .optional(),
          serverFields: z
            .record(
              z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
              docValueSchema,
            )
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      instructionsRef: z
        .object({
          path: docPathSchema,
          prefix: z.string().min(1).max(200),
          also: z.array(z.string().min(1).max(200)).max(8).optional(),
        })
        .strict(),
    })
    .strict(),
]);

const docFragmentsSchema = z.array(docFragmentSchema).min(1);

/**
 * One ordered argv slot. The list IS the argv assembly order (after `bin`),
 * so per-harness flag ordering is data, not code. Literal-chunk slots
 * (`args`/`managedArgs`/`byoArgs`/`subscriptionArgs`) may repeat; every semantic slot appears
 * at most once (refined below).
 *
 *  - `args`: unconditional literal chunk.
 *  - `managedArgs` / `byoArgs`: chunk only for that credential mode (codex
 *    carries its gateway/OpenAI provider config and its managed native
 *    web-search disable here).
 *  - `subscriptionArgs`: chunk only for a subscription turn, after the
 *    managed shell's provider configuration when it replaces that provider.
 *  - `posture`: the plan/act chunk pair — plan is the read-only exploration
 *    posture; only a `capabilities.planMode` harness declares this.
 *  - `maxTurns`: flag + the fixed `DEFAULT_MAX_TURNS` backstop.
 *  - `additionalDirs`: flag repeated per out-of-workdir grant.
 *  - `resume`: flag + the resume handle (codex's bare `resume` subcommand
 *    word works because the slot sits between its `exec` and flags chunks).
 *    `instructions` states which instructions a resumed conversation reads
 *    on the pinned CLI: `recorded` = the ones its session recorded when it
 *    started (again only when it compacts), whatever a later exec hands it,
 *    so the task host restates the exec's instructions at the head of every
 *    resumed turn (codex, claude); `current` = the ones each exec hands it.
 *    Stated exactly when the harness has an instructions channel (refined
 *    below), so a new harness or a new CLI pin is classified, never inferred
 *    from how its instructions travel.
 *  - `model`: flag + the delivered model id. `value` templates the flag
 *    value (opencode's `tale/${model}`); `omitValues` skips the flag for
 *    sentinel ids (cursor's `default`); `transform` names the in-code model
 *    rewrite applied before delivery (claude's 1M-context marker);
 *    `managedPrefixArgs` is emitted before the flag on managed runs with a
 *    model (pi pins its staged gateway provider); `env`/`managedEnv` are
 *    env maps applied whenever a model is set (claude's `ANTHROPIC_MODEL`
 *    and its managed default-slot pins).
 *  - `instructions`: argv-flag delivery of the composed addendum. With
 *    `configKey`, the value is emitted as `<configKey>=<TOML string>` (codex
 *    `-c developer_instructions="…"`); `transform` names the in-code
 *    instructions rewrite (claude's baseline house rules, which also make
 *    the flag unconditional).
 *  - `mcp`: argv-borne MCP mounting. `config-json-flag` = one flag carrying
 *    the merged `{mcpServers}` JSON plus `trailingArgs` (claude's
 *    `--strict-mcp-config`); `omitImagesOnVision` appends the browser
 *    server's save-to-disk image flags when the vision polyfill is armed.
 *    `codex-config-flags` = `-c mcp_servers.*` TOML pairs; the bridge child
 *    env rides codex's `env_vars` whitelist and `bridgeEnv` lands in the
 *    EXEC env instead of argv.
 *  - `toolDeny`: one flag + comma-joined tool names — `always` denies in
 *    both modes (interaction dead-ends like AskUserQuestion), `managed`
 *    adds the governance denials byo lifts (native web tools).
 *  - `prompt`: the prompt as a positional argv token — only for CLIs with
 *    no stdin prompt channel (cursor, opencode); process lists leak argv.
 */
const argvSlotSchema = z.union([
  z.object({ args: argvChunkSchema }).strict(),
  z.object({ managedArgs: argvChunkSchema }).strict(),
  z.object({ byoArgs: argvChunkSchema }).strict(),
  z.object({ subscriptionArgs: argvChunkSchema }).strict(),
  z
    .object({
      posture: z
        .object({ plan: argvChunkSchema, act: argvChunkSchema })
        .strict(),
    })
    .strict(),
  z.object({ maxTurns: z.object({ flag: flagSchema }).strict() }).strict(),
  z
    .object({ additionalDirs: z.object({ flag: flagSchema }).strict() })
    .strict(),
  z
    .object({
      resume: z
        .object({
          flag: flagSchema,
          instructions: z.enum(['recorded', 'current']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      model: z
        .object({
          flag: flagSchema,
          value: z.string().min(1).max(200).optional(),
          omitValues: z.array(z.string().min(1).max(200)).min(1).optional(),
          transform: z.enum(['claude-max-context']).optional(),
          managedPrefixArgs: argvChunkSchema.optional(),
          env: envTemplateMapSchema.optional(),
          managedEnv: envTemplateMapSchema.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      instructions: z
        .object({
          flag: flagSchema,
          configKey: z.string().min(1).max(128).optional(),
          transform: z
            .enum(['claude-house-rules', 'workspace-agents-md'])
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      mcp: z.discriminatedUnion('delivery', [
        z
          .object({
            delivery: z.literal('config-json-flag'),
            flag: flagSchema,
            trailingArgs: argvChunkSchema.optional(),
            omitImagesOnVision: z.boolean().optional(),
            bridgeEnv: envTemplateMapSchema,
          })
          .strict(),
        z
          .object({
            delivery: z.literal('codex-config-flags'),
            bridgeEnv: envTemplateMapSchema,
          })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      toolDeny: z
        .object({
          flag: flagSchema,
          always: z.array(z.string().min(1).max(80)).optional(),
          managed: z.array(z.string().min(1).max(80)).optional(),
        })
        .strict()
        .refine((deny) => (deny.always ?? deny.managed) !== undefined, {
          message: 'toolDeny needs an always or managed list',
        }),
    })
    .strict(),
  z.object({ prompt: z.object({}).strict() }).strict(),
]);

/**
 * One ordered stdin-envelope entry (`json-envelope` mode): the envelope's
 * JSON keys in emission order. `prompt` = the turn prompt under the key
 * `prompt`; `instructions` = the composed addendum under `key` (omitted
 * when none); `doc` = an assembled config document under `key`, optionally
 * gated by `when` (pi's managed-only `models`).
 */
const stdinEnvelopeEntrySchema = z.union([
  z.object({ prompt: z.object({}).strict() }).strict(),
  z
    .object({
      instructions: z.object({ key: z.string().min(1).max(64) }).strict(),
    })
    .strict(),
  z
    .object({
      doc: z
        .object({
          key: z.string().min(1).max(64),
          when: whenSchema.optional(),
          fragments: docFragmentsSchema,
        })
        .strict(),
    })
    .strict(),
]);

/**
 * The stdin channel. `none` = no stdin (argv-prompt CLIs); `prompt-text` =
 * the raw prompt piped and closed (codex's `-` sentinel reads it);
 * `json-envelope` = one JSON object built from `envelope`, piped and closed
 * (the tale-*-run wrappers read it to EOF); `ndjson-user-message` = the
 * prompt as one stream-json user-message line with stdin HELD OPEN — the
 * mid-turn steering channel (claude); `promptTransform` names the in-code
 * prompt rewrite applied first (claude's ultrathink keyword).
 */
const execStdinSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }).strict(),
  z.object({ mode: z.literal('prompt-text') }).strict(),
  z
    .object({
      mode: z.literal('ndjson-user-message'),
      promptTransform: z.enum(['claude-ultrathink']).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('json-envelope'),
      envelope: z.array(stdinEnvelopeEntrySchema).min(1),
    })
    .strict(),
]);

/**
 * The file a CLI keeps its conversations in, for a CLI whose default is ONE
 * file for every conversation of its home (OpenCode's `opencode.db`). A
 * workspace that is kept works task after task, so that file only grows, and
 * once it reaches the largest file a sandbox may write, no turn of the
 * workspace starts any more. `fileVar` is the variable the CLI takes the
 * file's name from; `file` names it per conversation family, inside
 * `folder` (session-relative): the CLI's own data folder, which it makes
 * itself. `sharedFile` is its default in the same folder, where
 * conversations begun without the variable are still found.
 */
const conversationStoreSchema = z
  .object({
    fileVar: envKeyNameSchema,
    folder: z
      .string()
      .max(300)
      .regex(
        /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/,
        'must be a session-relative folder',
      )
      .refine(
        (folder) => !folder.split('/').includes('..'),
        'must not leave the session',
      ),
    /** What stands before the name keeps the file apart from `sharedFile`,
     * and the dot after it ends the name: a database's side files
     * (`….db-wal`) are its family's too. */
    file: z
      .string()
      .max(100)
      .regex(
        /^[A-Za-z0-9_-]+\$\{conversation\}\.[A-Za-z0-9]+$/,
        'must read <prefix>${conversation}.<extension>',
      ),
    sharedFile: z
      .string()
      .max(100)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/, 'must be a bare file name'),
  })
  .strict();
export type ConversationStoreFacts = z.infer<typeof conversationStoreSchema>;

/**
 * The full exec construction facts. `bin` + the ordered `argv` slots build
 * the process argv; `stdin` the prompt channel; `env.base` is always set,
 * `env.managed` only on managed runs (the ONLY place `${gateway.token}` may
 * reach the raw environment — byo credentials merge verbatim from the
 * caller-built env map, which is interpreter behavior, not a YAML slot);
 * `envDocs` assembles config documents into env variables (opencode);
 * `stagedInstructions` stages the composed addendum as a per-exec file
 * (`${execId}` falls back to `default` in its path); `vision.env` applies
 * on managed runs that resolved a vision lane model; `steering.env` applies
 * when the turn has an exec id (the per-exec steer queue dir);
 * `conversationStore` names the file a CLI keeps its conversations in, one
 * per conversation family (see its schema);
 * `contextWindow.below` gates `${model.contextWindow}` to windows below the
 * one the CLI assumes on its own, so a larger known window leaves the CLI's
 * own sizing alone.
 */
const harnessExecSchema = z
  .object({
    bin: z.string().min(1).max(128),
    argv: z.array(argvSlotSchema).min(1),
    stdin: execStdinSchema,
    env: z
      .object({
        base: envTemplateMapSchema.optional(),
        managed: envTemplateMapSchema.optional(),
      })
      .strict()
      .optional(),
    envDocs: z
      .record(
        envKeyNameSchema,
        z.object({ fragments: docFragmentsSchema }).strict(),
      )
      .optional(),
    stagedInstructions: z
      .object({ pathTemplate: z.string().min(1).max(300) })
      .strict()
      .optional(),
    vision: z.object({ env: envTemplateMapSchema }).strict().optional(),
    steering: z.object({ env: envTemplateMapSchema }).strict().optional(),
    conversationStore: conversationStoreSchema.optional(),
    contextWindow: z
      .object({ below: z.number().int().positive() })
      .strict()
      .optional(),
  })
  .strict();
export type HarnessExecFacts = z.infer<typeof harnessExecSchema>;

/**
 * How a subscription key or broker token reaches the CLI. The interpreter
 * applies it when a spec carries `subscription`. `env` injects the secret under
 * `tokenVar` (or an explicitly allowed broker override) and the
 * subscription's base URL under `baseUrlVar`, when both are present, after
 * the credential env, so it overrides the same-named auth var. `staged-file`
 * writes the secret verbatim as the session-relative file the CLI reads its
 * subscription state from (gemini's `~/.gemini/oauth_creds.json`).
 */
const harnessSubscriptionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('env'),
      tokenVar: envKeyNameSchema,
      /** Other token channels this CLI understands, selected by a broker or
       * by a provider's `subscription-key` entry (`targetEnvVar`). */
      tokenVarOverrides: z.array(envKeyNameSchema).min(1).max(16).optional(),
      /** Blanked before delivery, including inherited per-session values. */
      clearEnv: z.array(envKeyNameSchema).min(1).max(16).optional(),
      baseUrlVar: envKeyNameSchema.optional(),
      /** Required vendor account identity (distinct from the broker row id). */
      accountIdVar: envKeyNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('staged-file'),
      path: z.string().min(1).max(300),
    })
    .strict(),
]);

/** Slot-kind key of an argv entry (each entry is a single-key object). */
function argvSlotKind(slot: Record<string, unknown>): string {
  return Object.keys(slot)[0] ?? '';
}

/** A named opt-in to different base env values on the SAME executable.
 * Nested under its owning fact: no cross-file inheritance, chains, command,
 * parser, credential-policy or tool overrides. The loader shallowly merges
 * env.base and validates the resulting full definition again. */
const harnessVariantSchema = z
  .object({
    slug: slugSchema,
    displayName: displayNameSchema,
    env: z
      .object({
        base: envTemplateMapSchema.refine(
          (values) => Object.keys(values).length > 0,
          { message: 'a harness variant needs at least one env.base override' },
        ),
      })
      .strict(),
  })
  .strict();

/**
 * The wire a harness speaks to the platform gateway on the managed lane —
 * what the gateway has to translate from, and so which upstream door serves
 * the session best:
 *
 *  - `anthropic`: the Anthropic Messages API (`/anthropic`) — Claude Code.
 *  - `openai-chat`: OpenAI chat completions (`/openai/v1/chat/completions`)
 *    — the native wire of every OpenAI-format upstream.
 *  - `openai-responses`: the OpenAI Responses API (`/openai/v1/responses`) —
 *    Codex. A chat-only upstream only sees it through the gateway's
 *    Responses→Chat translation, which cannot round-trip a thinking model's
 *    reasoning (the CLI echoes only `summary`/`encrypted_content`, the
 *    translation emits neither), so such a session rides the connector's
 *    Anthropic harness endpoint when it declares one.
 */
export const harnessGatewayWireSchema = z.enum([
  'anthropic',
  'openai-chat',
  'openai-responses',
]);
export type HarnessGatewayWire = z.infer<typeof harnessGatewayWireSchema>;

/** The shape of one `configs/platform/system/harnesses/<slug>/harness.yml`. */
export const harnessDefinitionSchema = z
  .object({
    slug: slugSchema,
    displayName: displayNameSchema,
    /**
     * Which credential modes the harness accepts: `managed` = routed through
     * the platform gateway with a session-scoped virtual key; `byo` =
     * user-owned credentials injected into the session environment. At least
     * one must hold, or no credential could ever run the harness.
     */
    credentialPolicy: z
      .object({
        managed: z.boolean(),
        byo: z.boolean(),
      })
      .strict()
      .refine((policy) => policy.managed || policy.byo, {
        message: 'credentialPolicy must accept managed or byo (or both)',
      }),
    /** Env vars this harness reads credentials from (scrubbed on switch). */
    credentialEnvKeys: z
      .array(envKeyNameSchema)
      .refine((keys) => new Set(keys).size === keys.length, {
        message: 'credentialEnvKeys must be unique',
      }),
    /**
     * The program of the exec that takes the turn's keys on a descriptor
     * instead of in its environment, by the name of its executable
     * (`/proc/self/exe`): the CLI itself, past any wrapper or interpreter
     * shebang that runs first. Where the runtime image carries the harness
     * guard (`services/sandbox-runtime/daemon/harness-guard`), runnerd moves
     * the exec's key variables onto a descriptor, and the guard, loaded into
     * that program alone, makes it non-dumpable before it puts them in its
     * environment: no other process of the session's uid reads them from
     * its `/proc` entries. Its children still inherit them.
     *
     * `script`, for a CLI an interpreter runs (`node`), names the script it
     * must run: the end of the real path of the interpreter's first
     * argument, past the launcher's links and the few options the guard
     * knows (`SCRIPT_OPTIONS` in tale-harness-guard.c: Python's `-I`, node's
     * `--disable-sigusr1` and Qwen Code's two WebAssembly options). Any other
     * program of that interpreter, run
     * before or beside the CLI, does not get them. A CLI that loads no guard
     * (a static binary) or takes other options before its script is run by a
     * launcher that takes the keys and becomes it; the image then makes that
     * program execute-only, which keeps it non-dumpable.
     *
     * `via` names the wrappers the exec runs before the CLI, which carry the
     * keys' descriptor on to it: an executable's name, or the name of the
     * script an interpreter runs (Pi's `tale-pi-run`). The guard makes each
     * non-dumpable as it starts, and closes the descriptor in any program it
     * finds holding it that is neither a carrier nor the CLI; runnerd then
     * ends the exec, as it ends one whose CLI never took the keys.
     */
    keysGuard: z
      .object({
        exe: z
          .array(z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/))
          .min(1)
          .max(4),
        script: z
          .string()
          .max(256)
          .regex(/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/)
          .refine(
            (path) =>
              path.split('/').every((part) => part !== '.' && part !== '..'),
            'A script path names no . or .. segment',
          )
          .optional(),
        via: z
          .array(z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/))
          .min(1)
          .max(4)
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * The wire the CLI speaks to the platform gateway on the managed lane
     * (see {@link harnessGatewayWireSchema}). Absent = derived: a harness
     * that reads `ANTHROPIC_BASE_URL` speaks `anthropic`, every other one
     * `openai-chat`. Declare it where the derivation is wrong — Codex reads
     * an OpenAI-style key but speaks the Responses API, whose translation
     * onto a chat-only upstream loses the model's thinking between calls.
     */
    gatewayWire: harnessGatewayWireSchema.optional(),
    /**
     * Whether the harness runs a model served through Anthropic's Messages
     * API: one a connector with `apiFormat: anthropic` serves, or a Claude
     * model, which an OpenAI-compatible upstream also translates onto that
     * API. Absent = it does. `false` for a CLI whose tool definitions do not
     * survive the translation: the pickers leave such a model out for it and
     * its turns refuse one, as a Responses-only model is kept off the other
     * wires.
     */
    anthropicModels: z.boolean().optional(),
    modelIdDialect: modelIdDialectSchema,
    promptTransport: promptTransportSchema,
    capabilities: z
      .object({
        /** Read-only exploration turns that end in a proposed plan. */
        planMode: z.boolean(),
        /** Mid-turn user-message injection into a running turn. */
        steering: z.boolean(),
        /** Whether the harness can mount MCP servers at all. */
        mcp: z.boolean(),
        /**
         * Whether the platform continues a previous turn's conversation
         * (`resume`) on the next kick of the same task or node. `false`
         * means every kick is a FRESH conversation over the preserved
         * workspace — declared for a CLI whose resume path is broken, so no
         * planner ever hands the exec a handle it cannot honour.
         */
        resume: z.boolean(),
      })
      .strict(),
    /** The stdout stream dialect (`lib/harnesses/parsers/<family>`). */
    parser: parserFamilySchema,
    /** The declarative exec construction facts (see the section header). */
    exec: harnessExecSchema,
    /** Subscription-key delivery, for harnesses a subscription credential
     * can force (absent = no subscription path). */
    subscription: harnessSubscriptionSchema.optional(),
    /** Additional explicit harness choices inheriting this complete fact. */
    variants: z.array(harnessVariantSchema).min(1).max(16).optional(),
  })
  .strict()
  .superRefine((provider, ctx) => {
    // The declared capabilities/transport facts and the exec facts describe
    // one process — the schema holds them coherent, replacing the retired
    // behavior-probing registry validator.
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message });
    const slugs = new Set([provider.slug]);
    for (const variant of provider.variants ?? []) {
      if (slugs.has(variant.slug)) {
        issue(`duplicate harness slug "${variant.slug}" in variants`);
      }
      slugs.add(variant.slug);
    }
    const slots = provider.exec.argv;
    const counts = new Map<string, number>();
    for (const slot of slots) {
      const kind = argvSlotKind(slot);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    for (const kind of [
      'posture',
      'maxTurns',
      'additionalDirs',
      'resume',
      'model',
      'instructions',
      'mcp',
      'toolDeny',
      'prompt',
    ]) {
      if ((counts.get(kind) ?? 0) > 1) {
        issue(`argv slot "${kind}" may appear at most once`);
      }
    }

    // Plan mode ⇔ a posture slot exists.
    if (provider.capabilities.planMode !== (counts.get('posture') ?? 0) > 0) {
      issue(
        'capabilities.planMode must match the presence of an argv posture slot',
      );
    }

    // Resume ⇔ a resume slot exists: a harness the platform never resumes
    // carries no slot, so a stray handle cannot reach its argv; one it does
    // resume must have somewhere to put the handle.
    if (provider.capabilities.resume !== (counts.get('resume') ?? 0) > 0) {
      issue(
        'capabilities.resume must match the presence of an argv resume slot',
      );
    }

    // Steering ⇔ the held-open NDJSON stdin channel.
    const holdsStdin = provider.exec.stdin.mode === 'ndjson-user-message';
    if (provider.capabilities.steering !== holdsStdin) {
      issue(
        'capabilities.steering must match the ndjson-user-message stdin mode (the held-open steering channel)',
      );
    }
    if (provider.exec.steering && !provider.capabilities.steering) {
      issue('a steering env section requires capabilities.steering');
    }

    // Prompt transport ⇔ the stdin mode / argv prompt slot.
    const stdinMode = provider.exec.stdin.mode;
    const hasArgvPrompt = (counts.get('prompt') ?? 0) > 0;
    const envelope =
      provider.exec.stdin.mode === 'json-envelope'
        ? provider.exec.stdin.envelope
        : [];
    const envelopeHasPrompt = envelope.some((e) => 'prompt' in e);
    switch (provider.promptTransport) {
      case 'argv':
        if (stdinMode !== 'none' || !hasArgvPrompt) {
          issue(
            'promptTransport argv requires stdin mode none and an argv prompt slot',
          );
        }
        break;
      case 'stdin-text':
        if (stdinMode !== 'prompt-text' || hasArgvPrompt) {
          issue('promptTransport stdin-text requires stdin mode prompt-text');
        }
        break;
      case 'stdin-ndjson':
        if (
          hasArgvPrompt ||
          (stdinMode !== 'ndjson-user-message' &&
            !(stdinMode === 'json-envelope' && envelopeHasPrompt))
        ) {
          issue(
            'promptTransport stdin-ndjson requires an ndjson-user-message or prompt-carrying json-envelope stdin',
          );
        }
        break;
    }

    // Managed-only surfaces require the managed credential policy (and byo
    // chunks the byo policy) — a policy-false mode must build inert.
    const modelSlot = slots.find((slot) => 'model' in slot)?.model;
    const toolDenySlot = slots.find((slot) => 'toolDeny' in slot)?.toolDeny;
    const usesManaged =
      (counts.get('managedArgs') ?? 0) > 0 ||
      provider.exec.env?.managed !== undefined ||
      provider.exec.vision !== undefined ||
      modelSlot?.managedPrefixArgs !== undefined ||
      modelSlot?.managedEnv !== undefined ||
      toolDenySlot?.managed !== undefined;
    if (usesManaged && !provider.credentialPolicy.managed) {
      issue('managed-only exec sections require credentialPolicy.managed true');
    }
    if ((counts.get('byoArgs') ?? 0) > 0 && !provider.credentialPolicy.byo) {
      issue('byoArgs requires credentialPolicy.byo true');
    }
    if ((counts.get('subscriptionArgs') ?? 0) > 0 && !provider.subscription) {
      issue('subscriptionArgs requires a subscription delivery');
    }

    // Instructions have at most ONE delivery channel.
    const envelopeInstructions = envelope.filter(
      (e) => 'instructions' in e,
    ).length;
    const instructionDeliveries =
      (counts.get('instructions') ?? 0) +
      envelopeInstructions +
      (provider.exec.stagedInstructions ? 1 : 0);
    if (instructionDeliveries > 1) {
      issue('instructions may use at most one delivery channel');
    }

    // What a resumed conversation reads of a later exec's instructions is a
    // stated fact of the pinned CLI: a harness that resumes and delivers
    // instructions says it, and one that delivers none has nothing to say.
    const resumeSlot = slots.find((slot) => 'resume' in slot)?.resume;
    if (resumeSlot !== undefined) {
      const stated = resumeSlot.instructions !== undefined;
      if (instructionDeliveries > 0 && !stated) {
        issue(
          'a resume slot must state its instructions (recorded or current) when the harness delivers instructions',
        );
      }
      if (instructionDeliveries === 0 && stated) {
        issue(
          'a resume slot states its instructions only when the harness delivers instructions',
        );
      }
    }

    // Collect doc fragments across every document sink.
    const fragmentLists: ReadonlyArray<Record<string, unknown>>[] = [];
    for (const entry of envelope) {
      if ('doc' in entry) fragmentLists.push(entry.doc.fragments);
    }
    for (const doc of Object.values(provider.exec.envDocs ?? {})) {
      fragmentLists.push(doc.fragments);
    }
    const fragments = fragmentLists.flat();
    const mcpFragmentCount = fragments.filter((f) => 'mcpServers' in f).length;
    const instructionsRefCount = fragments.filter(
      (f) => 'instructionsRef' in f,
    ).length;

    // Staged instructions and their doc reference come as a pair.
    if (
      (provider.exec.stagedInstructions !== undefined) !==
      instructionsRefCount > 0
    ) {
      issue(
        'stagedInstructions and an instructionsRef doc fragment require each other',
      );
    }
    if (instructionsRefCount > 1) {
      issue('at most one instructionsRef doc fragment');
    }

    // MCP capability ⇔ exactly one mounting channel (argv slot or doc
    // fragment); a capability-false harness must ignore MCP requests.
    const mcpChannels = (counts.get('mcp') ?? 0) + mcpFragmentCount;
    if (mcpChannels > 1) {
      issue('at most one MCP mounting channel');
    }
    if (provider.capabilities.mcp !== (mcpChannels === 1)) {
      issue(
        'capabilities.mcp must match the presence of an MCP mounting channel',
      );
    }
  });
export type HarnessDefinition = z.infer<typeof harnessDefinitionSchema>;
