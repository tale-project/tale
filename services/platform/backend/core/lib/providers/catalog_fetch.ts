'use node';

/**
 * Model-catalog resolution per provider — the one place that turns
 * a provider's declared `catalog.source` into normalized `ModelCatalogEntry`
 * lists:
 *
 *  - `static`          — the shipped `configs/platform/system/models/<name>.yml`
 *                        (mtime-cached by the system-config loader), at the
 *                        prices in use (`price_overlay.ts`).
 *  - `openrouter-api`  — OpenRouter's public `/api/v1/models`.
 *  - `models-endpoint` — the provider's own OpenAI-compatible `/models`
 *                        listing (e.g. the Vercel AI Gateway).
 *
 * Live sources are fetched at most once a day per provider (in-process
 * cache); an explicit user-triggered refresh bypasses the window. There is no
 * background merge into org config — the catalog is a read-through cache, and
 * the fetched facts never overwrite anything an operator wrote.
 *
 * On a fetch failure the last good result keeps serving (with a logged
 * warning): a flaky egress path or an upstream outage must degrade model
 * listings, not blank them. A cold failure (nothing cached yet) surfaces to
 * the caller. `readProviderCatalog` says when a fallback serves, and why, so
 * settings can. The failure itself is REMEMBERED for a short back-off and
 * concurrent fetches of one catalog share a single request, so an outage
 * degrades content once instead of stalling every listing, Auto pick, and
 * voice resolution for the full retry ladder — latency degrades with the
 * content, not instead of it. A forced refresh bypasses the back-off and
 * surfaces its own failure: an operator pressed the button to learn the
 * truth, not to be shown the stale count as success.
 *
 * OpenRouter's listing is public and goes out without a key. A provider's
 * own `/models` may want one: its callers pass the organization's key for it
 * as the bearer, which is never logged, never part of an error, and keys the
 * failure memory and the shared in-flight fetch only through a keyed
 * fingerprint ({@link bearerFingerprint}) — an anonymous refusal never
 * answers a caller with a key, nor one key's refusal another key.
 */

import { createHmac, randomBytes } from 'node:crypto';

import { isPrivateIp } from '@tale/shared/net/private-ip';
import {
  IMAGE_GENERATION_TAG,
  type ModelCatalogEntry,
  type ProviderDefinition,
} from '@tale/shared/schemas/providers';
import { modelIdMatchKey } from '@tale/shared/utils/model-ref';

import {
  checkProviderHostPolicy,
  privateProviderHostsAllowed,
} from '../../../../lib/net/host-policy';
import {
  safeFetch,
  SafeFetchError,
  type SafeFetchErrorKind,
} from '../../../../lib/net/safe-fetch';
import { ALLOWLIST_CATALOG_CONTEXT_WINDOW } from '../../../../lib/shared/providers/allowlist_catalog';
import {
  normalizeCatalogPayload,
  readImageGenerationFactsListing,
  type NormalizeCatalogOptions,
} from '../../../../lib/shared/providers/catalog_normalize';
import {
  loadProviderDefinitions,
  loadStaticCatalogs,
  type LoadSystemConfigOptions,
} from './load_system_config';
import { withCurrentPrices } from './price_overlay';

const OPENROUTER_CATALOG_URL = 'https://openrouter.ai/api/v1/models';
/** OpenRouter EXCLUDES embedding models from its default listing — they are
 * served only behind this filter (verified against the live API: the default
 * listing's `output_modalities` vocabulary is text/image/audio only). Without
 * this second listing no embedding model can ever enter the catalog. */
const OPENROUTER_EMBEDDINGS_CATALOG_URL =
  'https://openrouter.ai/api/v1/models?output_modalities=embeddings';
/** The default listing also carries TEXT-output models only, so an image
 * generator that writes no text (FLUX, Recraft, gpt-image-1) is served only
 * behind this filter (verified against the live API, 2026-09-29). Without
 * it the image-generation picker could offer only the few image models that
 * also write text. A supplement like the embeddings listing: a failed fetch
 * narrows image coverage, never the chat catalog. */
const OPENROUTER_IMAGE_CATALOG_URL =
  'https://openrouter.ai/api/v1/models?output_modalities=image';
/** What each image model accepts — the aspect ratios it draws, how many
 * reference images it takes, the formats it returns — is published only in
 * OpenRouter's image API listing (verified against the live API,
 * 2026-10-27: Recraft refuses the 3:2 every other model draws, and five
 * edit models refuse a request without a reference image). A FACTS listing:
 * merged into the image entries the listings above name, never a source of
 * entries. When it fails, the previous fetch's facts keep serving, and with
 * none the facts stay unknown and the image wire keeps its defaults. */
const OPENROUTER_IMAGE_FACTS_URL = 'https://openrouter.ai/api/v1/images/models';
/** STT is another separately published population. Keep its cache/failure
 * state separate so audio discovery outages neither blank chat nor become
 * a successful chat-only catalog that claims no transcription is configured. */
const OPENROUTER_TRANSCRIPTION_CATALOG_URL =
  'https://openrouter.ai/api/v1/models?output_modalities=transcription';

/** Live catalogs refresh at most daily unless a user forces it. */
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
/** After a failed fetch the source is not retried (the stale catalog or the
 * shipped defaults serve, or the remembered failure is rethrown) until this
 * back-off lapses; a forced refresh ignores it. */
export const CATALOG_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

const FETCH_TIMEOUT_MS = 20_000;
/** The full OpenRouter catalog (hundreds of models with rich metadata) is
 * well past safeFetch's 1 MB default and keeps growing. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ATTEMPTS = 3;
/** The wait before a listing's second attempt; the third waits twice that. */
let retryBaseDelayMs = 2_000;

/**
 * Test seam: a listing's attempts follow each other at `ms`, until the
 * returned restore is called. A suite whose stand-in provider has closed
 * otherwise waits six seconds whenever its listing is read.
 */
export function setCatalogRetryDelayForTests(ms: number): () => void {
  const previous = retryBaseDelayMs;
  retryBaseDelayMs = ms;
  return () => {
    retryBaseDelayMs = previous;
  };
}

interface CachedCatalog {
  fetchedAt: number;
  entries: ModelCatalogEntry[];
}

/** Keyed by provider name + the exact listing URLs; lives for the Node
 * action runtime's lifetime. The URLs matter: two organizations may declare
 * the same provider name against different baseUrls (self-hosted gateways),
 * and a name-only key would hand one org the other's catalog. */
const liveCatalogCache = new Map<string, CachedCatalog>();

interface RememberedFailure {
  failedAt: number;
  error: Error;
}

/** The last failed fetch per cache key AND bearer fingerprint, honoured
 * until the back-off lapses. Per bearer, because the failure is an answer
 * to that question: an anonymous 401 from an endpoint that wants a key says
 * nothing of the first attempt that brings one, and a refused key nothing
 * of the key typed in its place. */
const liveCatalogFailures = new Map<string, Map<string, RememberedFailure>>();

/** Fetches currently in flight per cache key and bearer fingerprint — a
 * second caller asking the same question joins the first's promise instead
 * of starting its own retry ladder; a caller with another key (or none)
 * never gets the answer to someone else's. */
const liveCatalogInFlight = new Map<string, Promise<ModelCatalogEntry[]>>();

function liveCatalogCacheKey(
  providerName: string,
  urls: readonly string[],
): string {
  return `${providerName}\n${urls.join('\n')}`;
}

/** The per-process key the bearer fingerprints are made with: a fingerprint
 * names a key in this process's maps and nowhere else, and holds nothing a
 * dump of them could be checked against offline. */
const FINGERPRINT_KEY = randomBytes(32);

/**
 * What tells one listing bearer from another in the failure memory and the
 * in-flight map: `anonymous` without one, else a keyed digest of it. Never
 * the bearer itself, never logged.
 */
function bearerFingerprint(bearerToken: string | undefined): string {
  if (bearerToken === undefined) return 'anonymous';
  return `key:${createHmac('sha256', FINGERPRINT_KEY).update(bearerToken).digest('hex').slice(0, 32)}`;
}

/** Test seam: drop every cached live catalog and remembered failure. */
export function invalidateCatalogFetchCache(): void {
  liveCatalogCache.clear();
  liveCatalogFailures.clear();
  liveCatalogInFlight.clear();
}

export interface CatalogFetchOptions extends LoadSystemConfigOptions {
  /** Bypass the daily window and refetch a live source now. */
  readonly forceRefresh?: boolean;
  /** Fetch attempts before giving up (tests dial this down to 1). */
  readonly maxAttempts?: number;
  /** Require this capability's catalog coverage. OpenRouter can answer STT
   * independently of chat; a cold STT failure must reach the audio resolver
   * instead of degrading to unrelated shipped chat defaults. */
  readonly requiredCapability?: 'transcription';
  /**
   * Sent as the listing request's bearer. Most hosted OpenAI-compatible APIs
   * refuse an anonymous `/models` (a custom provider is exactly such an
   * endpoint), so the callers that hold the organization's credential for
   * the provider list with it. Never logged. The served catalog is the
   * provider's whoever fetched it; the failure memory and the in-flight
   * fetch are per bearer ({@link bearerFingerprint}).
   */
  readonly bearerToken?: string;
  /**
   * List once, outside every shared memory: the cached catalog is neither
   * read nor written, no failure is remembered and no fetch in flight is
   * joined. For a key the organization has not saved — the one a dialog
   * holds while its provider is being set up — whose listing answers that
   * dialog alone and never another caller.
   */
  readonly uncached?: boolean;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Why a listing failed, for the failures settings names in the reader's
 * language (a localized sentence per code):
 *
 * - `PROVIDER_CATALOG_NOT_JSON`, `PROVIDER_CATALOG_NOT_FOUND`: the listing
 *   URL reached a server that answered, but not with a model list — a body
 *   that is not JSON (most often a web page — a gateway's dashboard answers
 *   its root path) or HTTP 404. Both usually mean the base URL is not the
 *   API root, so each code names that fix to whoever reads it. The server
 *   answers the same way every time, so neither is retried.
 * - `PROVIDER_CATALOG_KEY_REQUIRED`: HTTP 401 or 403 to a listing that
 *   carried NO key — the endpoint wants one. Not retried: the same question
 *   gets the same answer.
 * - `PROVIDER_CATALOG_KEY_REFUSED`: HTTP 401 or 403 to a listing that
 *   carried a key — the endpoint refused that key. Not retried either.
 * - `PROVIDER_CATALOG_UPSTREAM_ERROR`: HTTP 5xx — the endpoint failed on
 *   its side, which the next attempt may not; retried.
 * - `PROVIDER_CATALOG_UNREACHABLE`: no answer at all — the host does not
 *   resolve, the connection or its TLS handshake failed, or the deadline
 *   passed ({@link UNREACHABLE_KINDS}); retried.
 *
 * The message of a failure with one of the last three codes names neither
 * the listing URL nor anything the endpoint answered — the status, or what
 * safeFetch says of the connection — so settings shows it beside the
 * sentence as the detail.
 */
export type CatalogListingFailureCode =
  | 'PROVIDER_CATALOG_NOT_JSON'
  | 'PROVIDER_CATALOG_NOT_FOUND'
  | 'PROVIDER_CATALOG_KEY_REQUIRED'
  | 'PROVIDER_CATALOG_KEY_REFUSED'
  | 'PROVIDER_CATALOG_UPSTREAM_ERROR'
  | 'PROVIDER_CATALOG_UNREACHABLE';

export class CatalogListingError extends Error {
  readonly code: CatalogListingFailureCode;
  /** Whether another attempt may get another answer: an endpoint's own
   * failure may pass, an answer about the URL or the key does not. */
  readonly transient: boolean;
  constructor(
    code: CatalogListingFailureCode,
    message: string,
    options: { readonly transient?: boolean } = {},
  ) {
    super(message);
    this.name = 'CatalogListingError';
    this.code = code;
    this.transient = options.transient ?? false;
  }
}

/** The safeFetch refusals that mean the listing got no answer at all. The
 * others refuse the URL itself (a policy, a redirect, a size) and keep no
 * code. */
const UNREACHABLE_KINDS: ReadonlySet<SafeFetchErrorKind> = new Set([
  'dns_failed',
  'network_error',
  'tls_error',
  'timeout',
]);

/** The code of a listing failure that has one, for the readers that pass a
 * failure on to settings beside its message. Read off the error itself, so
 * a remembered failure keeps its code. */
export function catalogFailureCode(
  error: unknown,
): CatalogListingFailureCode | undefined {
  if (error instanceof CatalogListingError) return error.code;
  if (error instanceof SafeFetchError && UNREACHABLE_KINDS.has(error.kind)) {
    return 'PROVIDER_CATALOG_UNREACHABLE';
  }
  return undefined;
}

/**
 * Fetch + parse one live listing with bounded linear-backoff retries.
 * Self-hosted instances can sit behind flaky egress, so a transient failure
 * gets a couple of retries with each attempt logged (including an explicit
 * offline hint) before the last error propagates. An answer the next
 * attempt would get again (a {@link CatalogListingError} that is not
 * transient: no model list, a refused key) propagates at once. The daily
 * price reading goes out through it too (`domains/providers/model-prices.ts`).
 */
export async function fetchListingPayload(
  url: string,
  provider: string,
  maxAttempts: number,
  allowedHosts?: readonly string[],
  bearerToken?: string,
): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await safeFetch(url, {
        allowPrivateAddresses: privateProviderHostsAllowed(),
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(bearerToken !== undefined
            ? { authorization: `Bearer ${bearerToken}` }
            : {}),
        },
        timeoutMs: FETCH_TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        ...(allowedHosts !== undefined
          ? { allowedHosts: [...allowedHosts] }
          : {}),
      });
      if (response.status === 404) {
        throw new CatalogListingError(
          'PROVIDER_CATALOG_NOT_FOUND',
          `catalog fetch returned HTTP 404: ${url} lists no models`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        // Whether a key went with the listing is the whole diagnosis: none
        // means the endpoint wants one, one means it refused that key.
        throw bearerToken === undefined
          ? new CatalogListingError(
              'PROVIDER_CATALOG_KEY_REQUIRED',
              `catalog fetch returned HTTP ${response.status} without an API key`,
            )
          : new CatalogListingError(
              'PROVIDER_CATALOG_KEY_REFUSED',
              `catalog fetch returned HTTP ${response.status} for the API key sent`,
            );
      }
      if (response.status >= 500) {
        throw new CatalogListingError(
          'PROVIDER_CATALOG_UPSTREAM_ERROR',
          `catalog fetch returned HTTP ${response.status}`,
          { transient: true },
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`catalog fetch returned HTTP ${response.status}`);
      }
      return parseListingBody(response.body, response.headers, url);
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      const offlineHint =
        err instanceof SafeFetchError
          ? ' — the instance may be offline or the catalog host unreachable'
          : '';
      console.warn(
        `[catalog] ${provider} fetch attempt ${attempt}/${maxAttempts} failed: ${message}${offlineHint}`,
      );
      if (err instanceof CatalogListingError && !err.transient) break;
      if (attempt < maxAttempts) await sleep(retryBaseDelayMs * attempt);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** A listing body as JSON, or the {@link CatalogListingError} that says the
 * URL answered with something else — what it answered with is named by its
 * content type, never by its contents. */
function parseListingBody(
  body: string,
  headers: Headers,
  url: string,
): unknown {
  try {
    return JSON.parse(body);
  } catch {
    // The parser's own message quotes the body, so it is not passed on.
    const contentType = headers.get('content-type') ?? 'no content type';
    throw new CatalogListingError(
      'PROVIDER_CATALOG_NOT_JSON',
      `catalog fetch got ${contentType} instead of JSON from ${url}`,
    );
  }
}

/** The facts of an image model listing, set on the image entries it names
 * (in place). An entry that already carries facts keeps them. Answers
 * whether the listing held any facts at all: one that held none was read
 * in a shape the reader no longer knows, not as "no model takes anything". */
function mergeImageFacts(
  entries: ModelCatalogEntry[],
  payload: unknown,
): boolean {
  const facts = readImageGenerationFactsListing(payload);
  for (const [index, entry] of entries.entries()) {
    if (!entry.tags.includes(IMAGE_GENERATION_TAG)) continue;
    if (entry.imageGeneration !== undefined) continue;
    const published = facts.get(entry.id);
    if (published !== undefined) {
      entries[index] = { ...entry, imageGeneration: published };
    }
  }
  return facts.size > 0;
}

/** `entries` with the image facts of `previous` — the last catalog that was
 * served — on every image entry this fetch left without any: a facts
 * listing that failed once must not ask a model again for a shape it
 * refuses. */
function withPreviousImageFacts(
  entries: readonly ModelCatalogEntry[],
  previous: readonly ModelCatalogEntry[] | undefined,
): ModelCatalogEntry[] {
  const facts = new Map(
    (previous ?? []).flatMap((entry) =>
      entry.imageGeneration !== undefined
        ? [[entry.id, entry.imageGeneration] as const]
        : [],
    ),
  );
  return entries.map((entry) => {
    if (entry.imageGeneration !== undefined) return entry;
    const kept = facts.get(entry.id);
    return kept !== undefined ? { ...entry, imageGeneration: kept } : entry;
  });
}

/** One live catalog as fetched, and whether every supplement answered. */
interface LiveCatalogFetch {
  entries: ModelCatalogEntry[];
  /** False when a supplement failed or the image facts listing held no
   * facts: the catalog is then served only until the failure back-off
   * lapses, not for the whole day. */
  complete: boolean;
}

/** Fetch → normalize → validate one live catalog; an empty usable set is a
 * failure (never cached — a blank catalog would silently empty the model
 * picker while the stale one is strictly better).
 *
 * The FIRST listing is the primary population and must yield; any further
 * listings are supplements (a source that segregates model kinds behind
 * filters, like OpenRouter's embeddings listing) fetched best-effort and at
 * once, so a slow one holds up none of the others — a missing supplement
 * degrades coverage with a warning, never the catalog, and marks the fetch
 * incomplete. Duplicate ids resolve primary-first, then in listing order. */
async function fetchLiveCatalog(
  urls: readonly [string, ...string[]],
  provider: string,
  maxAttempts: number,
  allowedHosts?: readonly string[],
  bearerToken?: string,
  normalizeOptions: NormalizeCatalogOptions = {},
): Promise<LiveCatalogFetch> {
  const [primaryUrl, ...supplementUrls] = urls;
  const payload = await fetchListingPayload(
    primaryUrl,
    provider,
    maxAttempts,
    allowedHosts,
    bearerToken,
  );
  const normalized = normalizeCatalogPayload(
    payload,
    provider,
    normalizeOptions,
  );
  // A filtered response that accidentally returns the ordinary chat
  // population is not evidence that no audio model exists.
  const entries =
    primaryUrl === OPENROUTER_TRANSCRIPTION_CATALOG_URL
      ? normalized.entries.filter((entry) =>
          entry.tags.includes('transcription'),
        )
      : normalized.entries;
  const droppedCount = normalized.droppedCount;
  if (droppedCount > 0) {
    console.warn(
      `[catalog] ${provider}: dropped ${droppedCount} unusable listing entr${droppedCount === 1 ? 'y' : 'ies'} (missing id/context window or invalid shape)`,
    );
  }
  if (entries.length === 0) {
    throw new Error(
      `catalog for ${provider} yielded no usable models from ${primaryUrl}`,
    );
  }

  const seen = new Set(entries.map((entry) => entry.id));
  const supplements = await Promise.allSettled(
    supplementUrls.map((url) =>
      fetchListingPayload(
        url,
        provider,
        maxAttempts,
        allowedHosts,
        bearerToken,
      ),
    ),
  );
  let complete = true;
  for (const [index, url] of supplementUrls.entries()) {
    const outcome = supplements[index];
    if (outcome === undefined) continue;
    if (outcome.status === 'rejected') {
      complete = false;
      const reason: unknown = outcome.reason;
      console.warn(
        `[catalog] ${provider}: supplementary listing ${url} failed; serving the primary listing without it:`,
        reason instanceof Error ? reason.message : reason,
      );
      continue;
    }
    if (url === OPENROUTER_IMAGE_FACTS_URL) {
      if (!mergeImageFacts(entries, outcome.value)) {
        complete = false;
        console.warn(
          `[catalog] ${provider}: the image model listing ${url} held no facts it could read; image requests keep their defaults`,
        );
      }
      continue;
    }
    const supplement = normalizeCatalogPayload(
      outcome.value,
      provider,
      normalizeOptions,
    );
    for (const entry of supplement.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
  }
  return { entries, complete };
}

/** Fetched entries win by id; shipped defaults fill in whatever the live
 * listing doesn't carry (curated flagships pinned even when a listing drops
 * or renames them). CURATED BLOCKS are the exception: `tts` and `embedding`
 * facts exist only in the shipped files (no live listing publishes voices or
 * vector widths), so when a live entry shadows a default of the same id
 * those blocks are carried over — otherwise every refresh would erase the
 * very facts the one-click setup depends on. `reasoning.off` is curated the
 * same way (it is probe-verified per model, and no listing publishes it),
 * but rides over ONLY while the live entry still declares the same knob — a
 * model whose control surface changed must not inherit a stale off value. */
function mergeWithDefaults(
  fetched: readonly ModelCatalogEntry[],
  defaults: readonly ModelCatalogEntry[] | undefined,
): readonly ModelCatalogEntry[] {
  if (!defaults || defaults.length === 0) return fetched;
  const defaultsById = new Map(defaults.map((entry) => [entry.id, entry]));
  const enriched = fetched.map((entry) => {
    const fallback = defaultsById.get(entry.id);
    if (!fallback) return entry;
    return {
      ...entry,
      ...(entry.tts === undefined && fallback.tts !== undefined
        ? { tts: fallback.tts }
        : {}),
      ...(entry.embedding === undefined && fallback.embedding !== undefined
        ? { embedding: fallback.embedding }
        : {}),
      ...(entry.reasoning !== undefined &&
      entry.reasoning.off === undefined &&
      fallback.reasoning?.off !== undefined &&
      entry.reasoning.knob === fallback.reasoning.knob
        ? { reasoning: { ...entry.reasoning, off: fallback.reasoning.off } }
        : {}),
    };
  });
  const fetchedIds = new Set(fetched.map((entry) => entry.id));
  return [
    ...enriched,
    ...defaults.filter((entry) => !fetchedIds.has(entry.id)),
  ];
}

/** One provider's catalog, and what it stands in for when its live listing
 * could not be fetched. */
export interface ServedCatalog {
  readonly models: readonly ModelCatalogEntry[];
  /** Absent when the models are what the provider's source answers. */
  readonly degraded?: {
    /** `cached`: the last list fetched, past its day. `shipped-defaults`:
     * the list Tale ships, as none was ever fetched by this process. */
    readonly servedFrom: 'cached' | 'shipped-defaults';
    /** Why the live listing failed; {@link catalogFailureCode} reads it. */
    readonly cause: unknown;
  };
}

async function cachedLiveCatalog(
  providerName: string,
  urls: readonly [string, ...string[]],
  options: CatalogFetchOptions,
  allowedHosts?: readonly string[],
  normalizeOptions: NormalizeCatalogOptions = {},
): Promise<ServedCatalog> {
  // A live source may ship a curated default set (`models/<name>.yml`) —
  // the offline floor and the guaranteed-flagships overlay.
  const catalog = loadStaticCatalogs(options).get(providerName);
  const shipped =
    catalog === undefined ? undefined : withCurrentPrices(catalog, options);
  const requiredCapability = options.requiredCapability;
  const defaults =
    requiredCapability === undefined
      ? shipped
      : shipped?.filter((entry) => entry.tags.includes(requiredCapability));
  if (options.uncached) {
    const { entries } = await fetchLiveCatalog(
      urls,
      providerName,
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      allowedHosts,
      options.bearerToken,
      normalizeOptions,
    );
    return { models: mergeWithDefaults(entries, defaults) };
  }
  const cacheKey = liveCatalogCacheKey(providerName, urls);
  // The failure memory and the in-flight fetch answer one bearer's question.
  const fingerprint = bearerFingerprint(options.bearerToken);
  const questionKey = `${cacheKey}\u0000${fingerprint}`;
  const cached = liveCatalogCache.get(cacheKey);
  const fresh =
    cached !== undefined && Date.now() - cached.fetchedAt < CATALOG_TTL_MS;
  if (fresh && !options.forceRefresh) {
    return { models: mergeWithDefaults(cached.entries, defaults) };
  }

  // A remembered failure is served as the failure it was — stale catalog,
  // shipped defaults, or the error — without another retry ladder, until
  // the back-off lapses. A forced refresh is the operator asking anew.
  const remembered = liveCatalogFailures.get(cacheKey)?.get(fingerprint);
  if (
    remembered !== undefined &&
    !options.forceRefresh &&
    Date.now() - remembered.failedAt < CATALOG_FAILURE_BACKOFF_MS
  ) {
    return serveDegraded(cached, defaults, remembered.error);
  }

  let inFlight = liveCatalogInFlight.get(questionKey);
  if (inFlight === undefined) {
    inFlight = fetchLiveCatalog(
      urls,
      providerName,
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      allowedHosts,
      options.bearerToken,
      normalizeOptions,
    )
      .then(({ entries: fetched, complete }) => {
        const entries = complete
          ? fetched
          : withPreviousImageFacts(fetched, cached?.entries);
        liveCatalogCache.set(cacheKey, {
          // An incomplete catalog is fetched again once the failure
          // back-off lapses, not a day later.
          fetchedAt: complete
            ? Date.now()
            : Date.now() - CATALOG_TTL_MS + CATALOG_FAILURE_BACKOFF_MS,
          entries,
        });
        // A listing that answered settles every bearer's remembered failure:
        // the catalog it serves is the provider's whoever asked.
        liveCatalogFailures.delete(cacheKey);
        return entries;
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        let failures = liveCatalogFailures.get(cacheKey);
        if (failures === undefined) {
          failures = new Map();
          liveCatalogFailures.set(cacheKey, failures);
        }
        failures.set(fingerprint, { failedAt: Date.now(), error });
        warnRememberedFailure(providerName, cached, defaults, error);
        throw error;
      })
      .finally(() => {
        liveCatalogInFlight.delete(questionKey);
      });
    liveCatalogInFlight.set(questionKey, inFlight);
  }

  try {
    return { models: mergeWithDefaults(await inFlight, defaults) };
  } catch (err) {
    if (options.forceRefresh) {
      // The operator pressed refresh to learn whether the source answers;
      // the stale catalog keeps serving every OTHER caller, but this one
      // gets the truth, not a count that reads as success.
      console.warn(
        `[catalog] ${providerName}: forced refresh failed (the previous catalog, if any, keeps serving):`,
        err,
      );
      throw err;
    }
    return serveDegraded(cached, defaults, err);
  }
}

/** Logged ONCE, when a failed fetch is remembered — not on every read the
 * back-off answers from memory: what the degraded reads serve meanwhile. */
function warnRememberedFailure(
  providerName: string,
  cached: CachedCatalog | undefined,
  defaults: readonly ModelCatalogEntry[] | undefined,
  error: Error,
): void {
  const backoff = `for the next ${Math.round(CATALOG_FAILURE_BACKOFF_MS / 1000)}s`;
  if (cached !== undefined) {
    console.warn(
      `[catalog] ${providerName}: refresh failed, serving the previous catalog (${cached.entries.length} models) ${backoff}:`,
      error,
    );
    return;
  }
  if (defaults !== undefined && defaults.length > 0) {
    console.warn(
      `[catalog] ${providerName}: fetch failed with nothing cached; serving the shipped defaults (${defaults.length} models) ${backoff}:`,
      error,
    );
    return;
  }
  console.warn(
    `[catalog] ${providerName}: fetch failed with nothing cached and no shipped defaults; refusing ${backoff}:`,
    error,
  );
}

/** What a failed fetch serves: the previous catalog, else the shipped
 * defaults, else the failure itself. The result says which, and why; nothing
 * is logged here — the failure was when it was remembered
 * ({@link warnRememberedFailure}). */
function serveDegraded(
  cached: CachedCatalog | undefined,
  defaults: readonly ModelCatalogEntry[] | undefined,
  err: unknown,
): ServedCatalog {
  if (cached !== undefined) {
    return {
      models: mergeWithDefaults(cached.entries, defaults),
      degraded: { servedFrom: 'cached', cause: err },
    };
  }
  if (defaults !== undefined && defaults.length > 0) {
    return {
      models: defaults,
      degraded: { servedFrom: 'shipped-defaults', cause: err },
    };
  }
  throw err;
}

/** `<base>/models` with exactly one joining slash whatever the YAML wrote. */
function modelsEndpointUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/models`;
}

/** Tale's shipped catalogs, each provider's entries, in the order a lookup
 * over them answers: a vendor's own catalog before an aggregator's shipped
 * defaults, then by provider name. */
function shippedCatalogsVendorFirst(
  options: LoadSystemConfigOptions,
): (readonly [string, readonly ModelCatalogEntry[]])[] {
  const vendorOwn = new Set(
    loadProviderDefinitions(options)
      .filter((provider) => provider.catalog.source === 'static')
      .map((provider) => provider.name),
  );
  const rank = (name: string) => (vendorOwn.has(name) ? 0 : 1);
  return [...loadStaticCatalogs(options).entries()].sort(
    ([a], [b]) => rank(a) - rank(b) || a.localeCompare(b),
  );
}

/**
 * Tale's shipped catalogs as one lookup by model: what Tale knows about a
 * model a custom provider's listing names without describing it, or that the
 * allowlist of a credential names (`servable_catalog.ts`). The id dialects
 * meet through `modelIdMatchKey` (a gateway's `openai/gpt-5.6-luna` is the
 * vendor's `gpt-5.6-luna`, `claude-haiku-4-5` is `claude-haiku-4.5`), and a
 * vendor's own catalog answers before an aggregator's shipped defaults.
 * Built on first use, so a catalog read from the cache never pays for it.
 */
export function knownModelLookup(
  options: LoadSystemConfigOptions,
): (id: string) => ModelCatalogEntry | undefined {
  let index: Map<string, ModelCatalogEntry> | undefined;
  return (id) => {
    if (index === undefined) {
      const built = new Map<string, ModelCatalogEntry>();
      for (const [, entries] of shippedCatalogsVendorFirst(options)) {
        for (const entry of entries) {
          const key = modelIdMatchKey(entry.id);
          if (!built.has(key)) built.set(key, entry);
        }
      }
      index = built;
    }
    return index.get(modelIdMatchKey(id));
  };
}

/**
 * The vector widths Tale's shipped catalogs curate, by the ids a listing can
 * name those very models by: the catalog's own id (`text-embedding-3-small`)
 * and that id behind its provider's name (`openai/text-embedding-3-small`),
 * as a gateway names the provider a row is served by. Exact ids only, never
 * matched across spellings the way {@link knownModelLookup} matches: a
 * curated width may be one the model gives only when a request asks for it
 * (Qwen3 Embedding 8B answers 4096 dimensions, and OpenRouter's catalog
 * curates 1536), and only the provider whose catalog curates it is known to
 * honour that. Built on first use, in that lookup's order.
 */
function curatedEmbeddingWidthLookup(
  options: LoadSystemConfigOptions,
): (id: string) => number | undefined {
  let index: Map<string, number> | undefined;
  return (id) => {
    if (index === undefined) {
      const built = new Map<string, number>();
      for (const [, entries] of shippedCatalogsVendorFirst(options)) {
        for (const entry of entries) {
          if (!entry.tags.includes('embedding')) continue;
          if (entry.embedding === undefined) continue;
          for (const key of [entry.id, `${entry.provider}/${entry.id}`]) {
            if (!built.has(key)) built.set(key, entry.embedding.dimensions);
          }
        }
      }
      index = built;
    }
    return index.get(id);
  };
}

/** What Tale's shipped catalogs know about one model, by id, through the
 * same lookup: the whole entry, the vendor's wire facts included. A gateway's
 * listing row never takes those facts; the direct chat call reads them to
 * pick the API it asks a gateway on (`chat/gateway_wire.ts`). */
export function knownModel(
  id: string,
  options: LoadSystemConfigOptions = {},
): ModelCatalogEntry | undefined {
  return knownModelLookup(options)(id);
}

/**
 * The OpenRouter endpoints, by provider slug, that would refuse (or not
 * honour) an embedding request for `id` at `width`: those Tale's shipped
 * OpenRouter catalogs list in the model's `embedding.fixedWidthEndpoints`
 * without that width. Exact ids only, like the curated widths. Empty when
 * no shipped catalog knows of one — the request then goes unrouted.
 */
export function openRouterEndpointsRefusingWidth(
  id: string,
  width: number,
  options: LoadSystemConfigOptions = {},
): string[] {
  const openRouterCatalogs = new Set(
    loadProviderDefinitions(options)
      .filter((provider) => provider.catalog.source === 'openrouter-api')
      .map((provider) => provider.name),
  );
  const refusing = new Set<string>();
  for (const [name, entries] of loadStaticCatalogs(options)) {
    if (!openRouterCatalogs.has(name)) continue;
    const fixed = entries.find((entry) => entry.id === id)?.embedding
      ?.fixedWidthEndpoints;
    if (fixed === undefined) continue;
    for (const [slug, widths] of Object.entries(fixed)) {
      if (!widths.includes(width)) refusing.add(slug);
    }
  }
  return [...refusing].toSorted();
}

/** The models of one provider's catalog, for the callers that serve with
 * them: a degraded catalog serves like any other ({@link readProviderCatalog}
 * says when it is one). */
export async function getProviderCatalog(
  provider: ProviderDefinition,
  options: CatalogFetchOptions = {},
): Promise<readonly ModelCatalogEntry[]> {
  return (await readProviderCatalog(provider, options)).models;
}

/**
 * The catalog for one provider, per its declared source, and whether it is a
 * fallback. The exhaustive switch is the case list: static file, OpenRouter
 * API, own models endpoint, or no shippable catalog at all.
 */
export async function readProviderCatalog(
  provider: ProviderDefinition,
  options: CatalogFetchOptions = {},
): Promise<ServedCatalog> {
  const source = provider.catalog.source;
  switch (source) {
    case 'static': {
      const catalog = loadStaticCatalogs(options).get(provider.name);
      if (!catalog) {
        console.warn(
          `[catalog] provider "${provider.name}" declares a static catalog but ships no models/${provider.name}.yml`,
        );
        return { models: [] };
      }
      return { models: withCurrentPrices(catalog, options) };
    }
    case 'openrouter-api': {
      const transcription = cachedLiveCatalog(
        provider.name,
        [OPENROUTER_TRANSCRIPTION_CATALOG_URL],
        { ...options, requiredCapability: 'transcription' },
      );
      if (options.requiredCapability === 'transcription')
        return await transcription;
      // Both refresh even when one fails; the shared cache machinery keeps
      // each last-good population and records its own short retry back-off.
      const [primary, speech] = await Promise.allSettled([
        cachedLiveCatalog(
          provider.name,
          [
            OPENROUTER_CATALOG_URL,
            OPENROUTER_EMBEDDINGS_CATALOG_URL,
            OPENROUTER_IMAGE_CATALOG_URL,
            // Last: its facts land on the entries every listing above named.
            OPENROUTER_IMAGE_FACTS_URL,
          ],
          options,
        ),
        transcription,
      ]);
      if (primary.status === 'rejected') throw primary.reason;
      if (speech.status === 'rejected') {
        if (options.forceRefresh) throw speech.reason;
        return primary.value;
      }
      const { models } = primary.value;
      const primaryIds = new Set(models.map((entry) => entry.id));
      // Whether the catalog is a fallback is the main listing's to say: a
      // speech listing that failed alone leaves the rest live.
      return {
        ...primary.value,
        models: [
          ...models,
          ...speech.value.models.filter((entry) => !primaryIds.has(entry.id)),
        ],
      };
    }
    case 'models-endpoint': {
      // The schema refuses a models-endpoint catalog without a fixed
      // baseUrl; this guard keeps the invariant visible at the use site.
      if (provider.baseUrl === undefined) {
        throw new Error(
          `[catalog] provider "${provider.name}" declares a models-endpoint catalog but no baseUrl`,
        );
      }
      // A custom provider may sit on a private host (self-hosted model
      // server, e2e mock gateway). The policy layer decides whether this
      // deployment reaches private space (TALE_ALLOW_PRIVATE_PROVIDER_HOSTS
      // opt-in; metadata endpoints always refused); when it passes, the host
      // must ALSO be named in safeFetch's allowlist or its own private-IP
      // gate would refuse what the policy just allowed.
      const endpointHost = checkProviderHostPolicy(provider.baseUrl).hostname;
      return await cachedLiveCatalog(
        provider.name,
        [modelsEndpointUrl(provider.baseUrl)],
        options,
        isPrivateIp(endpointHost) ? [endpointHost] : undefined,
        {
          // An OpenAI-style `/v1/models` names its models and nothing else
          // (api.openai.com, DashScope, DeepSeek, Ollama): an entry of a
          // model the lookup below does not know gets the same assumed
          // window an allowlist entry carries instead of being dropped —
          // otherwise a custom provider's whole listing would normalize to
          // nothing.
          defaultContextWindow: ALLOWLIST_CATALOG_CONTEXT_WINDOW,
          // A gateway names the vendor models it routes without describing
          // them; what Tale's own catalogs know about each fills the gap.
          knownModel: knownModelLookup(options),
          // A listing carries no vector width Tale reads; the width a shipped
          // catalog curates for the very model a row names saves the lookup.
          embeddingWidth: curatedEmbeddingWidthLookup(options),
        },
      );
    }
    case 'none':
      // Model availability comes entirely from each credential's own
      // allowlist (Azure deployment names, subscription marketplaces).
      return { models: [] };
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}
