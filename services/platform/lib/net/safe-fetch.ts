/**
 * SSRF-safe HTTP client for outbound calls from Convex actions.
 *
 * Rejects loopback, RFC1918 private ranges, link-local, and the
 * cloud metadata address (169.254.169.254). Follows redirects manually
 * and re-validates every hop. Enforces body size caps pre-read via
 * Content-Length and post-read while streaming. Refuses plaintext
 * `http://` to public hosts so bearer-bearing requests cannot cross
 * the open internet unencrypted; local self-hosted providers (private
 * IP or explicit `allowedHosts` entry) may still use `http://`, and so
 * may a `credentialless` request, which has no credential to leak.
 *
 * DNS rebinding is closed at the dial: before every hop the hostname is
 * resolved here, every address it answers is checked (loopback, private,
 * link-local, CGNAT, ULA, IPv4-mapped — and the cloud metadata addresses
 * whatever the caller admits), and the checked addresses are PINNED for
 * the connect through an undici dispatcher whose `lookup` hands them to
 * the socket. The hostname string policy stays (a name that is itself a
 * private literal, the allowlist, plaintext refusals); what it could not
 * see — a public-looking name whose record points inside the network, or
 * flips between the check and the dial — is refused with `private_ip`,
 * and a second resolution never happens.
 *
 * A request that reaches a website on someone's behalf (`outboundProxy`)
 * leaves through the deployment's outbound proxies when it lists any
 * (`OUTBOUND_PROXY_URLS`, taken in turn by `./outbound-proxy`). Every policy
 * above still applies, and the name is still resolved and checked here
 * first; the proxy then resolves it again and connects from its own
 * network, so the pin binds only a direct dial. A destination that resolves
 * to a private address (an intranet crawl the operator admitted) is dialed
 * directly, since no outside proxy reaches it.
 *
 * Extracted from images/http_actions.ts so chat-filter's moderation
 * provider and any future outbound caller share one audited implementation.
 */

import dns from 'node:dns';
import { open, rm } from 'node:fs/promises';
import type { LookupFunction } from 'node:net';

import { isMetadataAddress, isPrivateIp } from '@tale/shared/net/private-ip';
import { Agent, ProxyAgent } from 'undici';

import { stripRuntimeLocations } from './error-message-hygiene';
import {
  nextOutboundProxy,
  outboundProxyEntry,
  setOutboundProxyAside,
  type OutboundProxy,
} from './outbound-proxy';
import type { SafeFetchErrorKind } from './safe-fetch-kinds';

/** The refusal kinds, declared as a runtime list in `./safe-fetch-kinds` so
 * the surfaces that record or document them read the same set. */
export type { SafeFetchErrorKind };

/** Node error codes that mean the TLS handshake itself failed — permanent
 * until the operator fixes the certificate, never a transient blip. */
const TLS_ERROR_CODE =
  /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|HOSTNAME_MISMATCH)/;

/**
 * The refusal for a `fetch` rejection that is neither a policy refusal nor
 * a timeout. Under Node/undici the rejection is a bare `TypeError('fetch
 * failed')` and the cause — `CERT_HAS_EXPIRED`, `ECONNREFUSED`, … — sits
 * on `error.cause`; Bun puts the code on the error itself. The message used
 * to be the wrapper's own text, so an expired certificate read
 * `network_error: "fetch failed: fetch failed"` and was retried on every
 * scan like a transient blip (2026-09-14 evaluation, g4-4). A certificate
 * failure is its own kind; everything else names the underlying cause.
 */
function classifyFetchFailure(error: unknown): SafeFetchError {
  const cause: unknown =
    error instanceof Error && error.cause instanceof Error
      ? error.cause
      : error;
  // The human clause only: Node's TLS errors carry the OpenSSL handle and
  // the toolchain's source path (`rec_layer_s3.c:916`), which no reader of
  // a page row or a connector log needs (2026-09-14 evaluation, h5).
  const message = stripRuntimeLocations(
    cause instanceof Error
      ? cause.message
      : typeof cause === 'string' && cause.length > 0
        ? cause
        : 'unknown',
  );
  const rawCode: unknown =
    cause !== null && typeof cause === 'object'
      ? Reflect.get(cause, 'code')
      : undefined;
  const code = typeof rawCode === 'string' ? rawCode : undefined;
  if (code !== undefined && TLS_ERROR_CODE.test(code)) {
    return new SafeFetchError(
      'tls_error',
      `TLS handshake failed: ${message} (${code})`,
    );
  }
  return new SafeFetchError(
    'network_error',
    `Connection failed: ${message}${code === undefined ? '' : ` (${code})`}`,
  );
}

/**
 * The refusal for an abort during the exchange — the caller's own signal
 * (`aborted`) or the deadline (`timeout`) — or null when the error is not an
 * abort. `phase` says whether the deadline fired before the headers or while
 * the body was still arriving: the body read used to let the reader's
 * `AbortError` escape raw, so a page slower than its budget was recorded as
 * a `network_error` "This operation was aborted" instead of the `timeout`
 * it was (2026-09-14 evaluation, h5).
 */
function abortRefusal(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  phase: 'headers' | 'body',
): SafeFetchError | null {
  if (
    !(error instanceof Error) ||
    (error.name !== 'AbortError' && error.name !== 'TimeoutError')
  ) {
    return null;
  }
  if (callerSignal?.aborted) {
    return new SafeFetchError(
      'aborted',
      'Request aborted by the caller before it completed',
    );
  }
  return new SafeFetchError(
    'timeout',
    phase === 'body'
      ? `Request timed out after ${timeoutMs}ms while the body was still arriving`
      : `Request timed out after ${timeoutMs}ms`,
  );
}

/** A body read that failed: a refusal of its own passes through, an abort is
 * the caller's or the deadline's, anything else is the connection. */
function bodyRefusal(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): SafeFetchError {
  if (error instanceof SafeFetchError) return error;
  return (
    abortRefusal(error, callerSignal, timeoutMs, 'body') ??
    classifyFetchFailure(error)
  );
}

export class SafeFetchError extends Error {
  readonly kind: SafeFetchErrorKind;
  readonly status?: number;

  constructor(kind: SafeFetchErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'SafeFetchError';
    this.kind = kind;
    this.status = status;
  }
}

export interface SafeFetchOptions {
  /** The verb is forwarded to `fetch` unchanged; PATCH is here because
   * connector bodies issue partial updates (GitHub issue edits,
   * for one) through this same audited client, and PROPFIND because the
   * WebDAV file source lists a remote folder with it. A redirect keeps a
   * PROPFIND and its body: only a POST turns into a GET. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'PROPFIND';
  headers?: Record<string, string>;
  body?: string | FormData;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  allowedHosts?: string[];
  /** `allowedHosts` names exactly those hosts: `nas.lan` does not admit
   * `files.nas.lan`. Without it an entry also admits every subdomain of the
   * host it names, on a redirect hop as on the first request — what a lane
   * that dials one host an operator named must not leave. */
  exactHosts?: boolean;
  /** A caller's own deadline. When it fires the request is torn down at once
   * (kind `aborted`) instead of running on to `timeoutMs` — a caller that has
   * already given up on the reply must not keep the provider working. */
  signal?: AbortSignal;
  /** Admit a host that RESOLVES to a loopback, private-network, link-local
   * or CGNAT address — an intranet crawl, a self-hosted provider behind an
   * internal name. The hostname policy still applies, and the cloud
   * metadata addresses stay refused whatever this says. */
  allowPrivateAddresses?: boolean;
  /** Refuse every plaintext `http:` URL — the initial one and every
   * redirect hop, whatever `allowedHosts` admits — for a lane that never
   * needs cleartext (the crawler): a redirect onto port 80 is otherwise the
   * hop that reaches a metadata service. */
  httpsOnly?: boolean;
  /** The request carries no credential at all — the email image proxy
   * fetching whatever public URL a message names. With nothing to leak, a
   * plaintext `http:` public host and a redirect onto another host are
   * admitted; every hop is still resolved, checked and pinned, and private
   * and metadata addresses stay refused. A credential header on such a
   * request is a caller bug and throws. */
  credentialless?: boolean;
  /** More header names that carry a credential, such as an API key header a
   * caller named itself: dropped on a hop to another host or port, like
   * `Authorization`. */
  sensitiveHeaders?: readonly string[];
  /** The request reaches a website on someone's behalf — a crawl, a page an
   * agent asked for, an image a message names — so it goes out through the
   * deployment's outbound proxies (`OUTBOUND_PROXY_URLS`), the next one in
   * turn, when it lists any. A hop to a private address is still dialed
   * directly. Never set it on a call to a configured service (a provider, a
   * connector's API): those leave from the deployment's own address. */
  outboundProxy?: boolean;
}

/** Headers a credentialless request must never carry. */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
]);

/** One address a hostname resolved to. */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type SafeFetchResolver = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>;

/** The OS resolver — `/etc/hosts` and `nsswitch` included, exactly what
 * the socket would consult — every address, in answer order. */
async function lookupHostAddresses(
  hostname: string,
): Promise<readonly ResolvedAddress[]> {
  const found = await dns.promises.lookup(hostname, { all: true });
  return found.map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));
}

let resolver: SafeFetchResolver = lookupHostAddresses;

/** Test seam: answer resolutions from a script (null restores the OS
 * resolver) — the unit suites stub `fetch` and must not reach DNS; the
 * integration check names fixture hosts no resolver knows. */
export function setSafeFetchResolverForTests(
  override: SafeFetchResolver | null,
): void {
  resolver = override ?? lookupHostAddresses;
}

/** Every address `hostname` resolves to, through the seam above — for the
 * registration-time checks that want the same answer the dial will get. */
export function resolveHostAddresses(
  hostname: string,
): Promise<readonly ResolvedAddress[]> {
  return resolver(hostname);
}

function isIpLiteral(hostname: string): boolean {
  return (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
    hostname.includes(':') ||
    /^\[.*\]$/.test(hostname)
  );
}

/**
 * Resolve `hostname` and refuse what its record must not reach: the cloud
 * metadata addresses always, a private/loopback/link-local address unless
 * the caller admits them. Null for an IP literal — nothing to resolve, and
 * the string policy already judged it. What comes back is what the dial
 * pins.
 */
async function checkedAddresses(
  hostname: string,
  options: SafeFetchOptions,
): Promise<readonly ResolvedAddress[] | null> {
  if (isIpLiteral(hostname)) return null;
  let found: readonly ResolvedAddress[];
  try {
    found = await resolver(hostname);
  } catch (error) {
    throw new SafeFetchError(
      'dns_failed',
      `Host does not resolve: ${hostname} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (found.length === 0) {
    throw new SafeFetchError(
      'dns_failed',
      `Host does not resolve: ${hostname}`,
    );
  }
  for (const { address } of found) {
    if (isMetadataAddress(address)) {
      throw new SafeFetchError(
        'private_ip',
        `Host resolves to a cloud metadata address: ${hostname} → ${address}`,
      );
    }
    if (options.allowPrivateAddresses !== true && isPrivateIp(address)) {
      throw new SafeFetchError(
        'private_ip',
        `Host resolves to a private, loopback or link-local address: ${hostname} → ${address}`,
      );
    }
  }
  return found;
}

/**
 * The dispatcher every hop of one request goes through: its `lookup`
 * answers ONLY from the addresses `checkedAddresses` pinned for that
 * hostname, so the socket connects to what was checked and a record that
 * changed in between is never consulted. TLS keeps the hostname as
 * servername, so certificate verification is unchanged.
 */
function pinnedDispatcher(
  pinned: ReadonlyMap<string, readonly ResolvedAddress[]>,
): Agent {
  const lookup: LookupFunction = (hostname, options, callback) => {
    const addresses = pinned.get(hostname.toLowerCase());
    const [first] = addresses ?? [];
    if (first === undefined) {
      callback(
        new Error(`safeFetch: no pinned address for ${hostname}`),
        '',
        undefined,
      );
      return;
    }
    if (typeof options === 'object' && options.all) {
      callback(null, [...(addresses ?? [])], undefined);
      return;
    }
    callback(null, first.address, first.family);
  };
  return new Agent({ connect: { lookup } });
}

/**
 * The outbound proxy one request goes out through, and its dispatcher: made
 * when a hop first needs it, and swapped once for the next proxy in turn if
 * this one cannot carry the request.
 */
class ProxyRoute {
  private agent: ProxyAgent | null = null;
  private failedOver = false;

  private constructor(private proxy: OutboundProxy) {}

  /** The route for one request, or null when the deployment lists no proxy. */
  static next(): ProxyRoute | null {
    const proxy = nextOutboundProxy();
    return proxy === null ? null : new ProxyRoute(proxy);
  }

  /** `http://host:port` — what an error names; never the credentials. */
  get label(): string {
    return this.proxy.label;
  }

  /** The proxy this route is on now. */
  get target(): OutboundProxy {
    return this.proxy;
  }

  /** The proxy this route is on now, as a response names it. */
  get ref(): OutboundProxyRef {
    return { label: this.proxy.label, entry: outboundProxyEntry(this.proxy) };
  }

  dispatcher(): ProxyAgent {
    // A plain `http:` destination goes to the proxy as an absolute-form
    // request, the way a forward proxy serves it; an `https:` one is
    // tunnelled with CONNECT, so the proxy sees only its host and port.
    this.agent ??= new ProxyAgent({ uri: this.proxy.url, proxyTunnel: false });
    return this.agent;
  }

  /** After this proxy could not carry the request (`why`): pass over it and
   * move to the next one, once per request. False when there is none to
   * move to. */
  async failOver(why: string): Promise<boolean> {
    setOutboundProxyAside(this.proxy, why);
    if (this.failedOver) return false;
    this.failedOver = true;
    const next = nextOutboundProxy();
    if (next === null || next.url === this.proxy.url) return false;
    await this.close();
    this.proxy = next;
    return true;
  }

  async close(): Promise<void> {
    const agent = this.agent;
    this.agent = null;
    await agent?.destroy().catch((error: unknown) => {
      console.warn('[safe_fetch] closing the proxy dispatcher failed:', error);
    });
  }
}

/** Whether a hop to `hostname` leaves through the proxy: only a destination
 * on the public internet does. One that is, or resolved to, a private
 * address goes direct; `checkedAddresses` already decided it may be dialed. */
function proxiedHop(
  hostname: string,
  pinned: ReadonlyMap<string, readonly ResolvedAddress[]>,
): boolean {
  const addresses = pinned.get(hostname.toLowerCase());
  if (addresses === undefined) return !isPrivateIp(hostname);
  return addresses.every(({ address }) => !isPrivateIp(address));
}

/** Error codes of a connection that never reached the proxy. A proxied
 * request makes no other connection or lookup of its own, so these are the
 * proxy's, never the destination's. */
const UNREACHABLE_PROXY_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/**
 * Whether an undici connect timeout was the dial to `proxy`. The code also
 * covers the TLS handshake with an `https:` destination inside the tunnel,
 * and that one names the destination: a site that accepts the tunnel and then
 * never answers says nothing against the proxy. A dial names the addresses it
 * tried, or the proxy's own host and port.
 */
function proxyDialTimedOut(cause: Error, proxy: OutboundProxy): boolean {
  return (
    Reflect.get(cause, 'code') === 'UND_ERR_CONNECT_TIMEOUT' &&
    (cause.message.includes('(attempted addresses: ') ||
      cause.message.includes(
        `(attempted address: ${proxy.host}:${proxy.port},`,
      ))
  );
}

/** `error` and the causes under it, outermost first. undici nests a refused
 * tunnel two causes deep, under a bare "Request was cancelled.". */
function causeChain(error: unknown): Error[] {
  const chain: Error[] = [];
  let current: unknown = error;
  while (current instanceof Error && chain.length < 5) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/** How undici reports a proxy that answered a CONNECT with anything but 200. */
const TUNNEL_REFUSED =
  /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/;

/** The status a proxy answered a CONNECT with, when it refused the tunnel. */
function tunnelRefusal(error: unknown): number | null {
  for (const cause of causeChain(error)) {
    const status = TUNNEL_REFUSED.exec(cause.message)?.[1];
    if (status !== undefined) return Number(status);
  }
  return null;
}

/**
 * Why a failed proxied request never got past `proxy` — the proxy could not
 * be reached, or refused its credentials when asked for a tunnel (407) — or
 * null for any other failure, which is reported as it is: a proxy that could
 * not reach the destination says nothing against the proxy, and a 407 to a
 * forwarded `http:` request may be the destination's own answer.
 */
function proxyFailure(error: unknown, proxy: OutboundProxy): string | null {
  for (const cause of causeChain(error)) {
    const code: unknown = Reflect.get(cause, 'code');
    if (typeof code === 'string' && UNREACHABLE_PROXY_CODES.has(code)) {
      return code;
    }
    if (proxyDialTimedOut(cause, proxy)) return 'UND_ERR_CONNECT_TIMEOUT';
  }
  if (tunnelRefusal(error) === 407) return 'credentials refused (407)';
  return null;
}

/** The refusal for a failure of a request a proxy carried, or was to carry:
 * a refused tunnel by the status the proxy answered, anything else as
 * `classifyFetchFailure` names it. */
function proxiedFailure(error: unknown): SafeFetchError {
  const status = tunnelRefusal(error);
  if (status !== null) {
    return new SafeFetchError(
      'network_error',
      `The proxy answered ${status} instead of opening a tunnel to the destination`,
    );
  }
  return classifyFetchFailure(error);
}

/** A refusal raised while a proxy carried the request, naming the proxy. */
function through(
  refusal: SafeFetchError,
  route: ProxyRoute | null,
): SafeFetchError {
  if (route === null) return refusal;
  return new SafeFetchError(
    refusal.kind,
    `${refusal.message} (through the outbound proxy ${route.label})`,
    refusal.status,
  );
}

/** The outbound proxy a response came through, as a log or a caller may
 * name it: never its credentials. */
export interface OutboundProxyRef {
  /** `http://host:port`. */
  readonly label: string;
  /** Where it stands in `OUTBOUND_PROXY_URLS`, counted from 1: entries on
   * one host and port (a provider's per-address user names) share a label. */
  readonly entry: number;
}

export interface SafeFetchResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
  finalUrl: string;
  /** The outbound proxy the final hop went out through; absent when it
   * left directly. */
  outboundProxy?: OutboundProxyRef;
}

export interface SafeFetchBinaryResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: Blob;
  finalUrl: string;
  /** As on {@link SafeFetchResponse}. */
  outboundProxy?: OutboundProxyRef;
}

export interface SafeFetchFileResponse {
  status: number;
  statusText: string;
  headers: Headers;
  /** How many bytes of body the file holds. */
  size: number;
  finalUrl: string;
  /** As on {@link SafeFetchResponse}. */
  outboundProxy?: OutboundProxyRef;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576; // 1 MB
const DEFAULT_MAX_REDIRECTS = 5;

/**
 * Status codes that signal "follow the Location header" in HTTP semantics.
 * The previous `status >= 300 && status < 400` filter included 304 Not
 * Modified, 305 Use Proxy, and 306 (unused) — none carry a Location header,
 * so the loop fell into the missing-Location throw instead of returning
 * the response intact (round-2 #20).
 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

// `isPrivateIp` moved to `lib/shared/net/private-ip.ts` so the provider
// schema (Layer A) can share the SAME recognizer instead of a divergent
// copy; re-exported here because this module is where request-time callers
// (and their tests) have always imported it from.
export { isPrivateIp };

function hostMatchesEntry(
  hostname: string,
  entry: string,
  exact: boolean,
): boolean {
  const h = hostname.toLowerCase();
  const e = entry.toLowerCase();
  return h === e || (!exact && h.endsWith(`.${e}`));
}

/**
 * Reject the URL by hostname-string match against the IMDS / private ranges
 * and the optional `allowedHosts` allowlist. Does NOT pin DNS — `fetch` will
 * re-resolve and a short-TTL rebind from public to private IP between this
 * check and the request slips through. To pin against rebinding, an undici
 * Dispatcher with a `lookup` callback is required (not used here today).
 *
 * `callerAllowedHosts` is the list the caller explicitly passed (or
 * `undefined` if they passed none). `effectiveAllowedHosts` is that list
 * merged with the auto-derived initial-URL host (used to gate redirects).
 * The two are kept separate so the insecure-public-http refuse can ignore
 * the auto-derived entry: an operator who typed `http://api.example.com`
 * into a provider config didn't *explicitly* whitelist that host, they
 * just typed it as a baseUrl — and we want to surface the cleartext-bearer
 * risk instead of silently honoring it.
 */
function validateUrl(
  rawUrl: string,
  effectiveAllowedHosts: string[] | undefined,
  callerAllowedHosts: string[] | undefined,
  httpsOnly = false,
  credentialless = false,
  exactHosts = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeFetchError('invalid_url', `Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SafeFetchError(
      'unsupported_protocol',
      `Unsupported protocol: ${parsed.protocol}`,
    );
  }

  const hostname = parsed.hostname;
  if (parsed.protocol === 'http:' && httpsOnly) {
    throw new SafeFetchError(
      'insecure_public_http',
      `Plaintext http:// refused on this lane: ${hostname}`,
    );
  }
  // The metadata services by literal address, whatever the allowlist or
  // the private-range admission says — a crawl of an intranet must still
  // never read the instance's own credentials.
  if (isMetadataAddress(hostname)) {
    throw new SafeFetchError(
      'private_ip',
      `Host is a cloud metadata address: ${hostname}`,
    );
  }
  const effectivelyAllowed =
    effectiveAllowedHosts !== undefined &&
    effectiveAllowedHosts.some((entry) =>
      hostMatchesEntry(hostname, entry, exactHosts),
    );
  const callerExplicitlyAllowed =
    callerAllowedHosts !== undefined &&
    callerAllowedHosts.some((entry) =>
      hostMatchesEntry(hostname, entry, exactHosts),
    );
  const isPrivate = isPrivateIp(hostname);

  // Refuse plaintext `http://` to public hosts. Callers (notably the TTS
  // synthesize action) attach `Authorization: Bearer <apiKey>` to the
  // request; over `http://` the key would cross the open internet in the
  // clear. Self-hosted local TTS providers are commonly reached over
  // `http://` on a private network — they're still allowed because either
  // (a) the host is in a private/loopback range, or (b) the operator has
  // explicitly named it in `allowedHosts` (NOT just typed it as a baseUrl;
  // the auto-derived initial-host entry doesn't count). Public-internet
  // `http://` with a bearer header is never a legitimate provider call. A
  // credentialless request carries no bearer to leak.
  if (
    parsed.protocol === 'http:' &&
    !isPrivate &&
    !callerExplicitlyAllowed &&
    !credentialless
  ) {
    throw new SafeFetchError(
      'insecure_public_http',
      `Plaintext http:// to public host refused (would leak bearer credentials): ${hostname}`,
    );
  }

  if (isPrivate && !effectivelyAllowed) {
    throw new SafeFetchError(
      'private_ip',
      `Host resolves to private/loopback address: ${hostname}`,
    );
  }

  if (
    effectiveAllowedHosts &&
    effectiveAllowedHosts.length > 0 &&
    !effectivelyAllowed
  ) {
    throw new SafeFetchError(
      'host_not_allowed',
      `Host not in allowedHosts: ${hostname}`,
    );
  }

  return parsed;
}

async function readBinaryBodyWithCap(
  response: Response,
  maxBytes: number,
): Promise<{ buffer: ArrayBuffer; contentType: string }> {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SafeFetchError(
        'response_too_large',
        `Response Content-Length ${declared} exceeds limit ${maxBytes}`,
        response.status,
      );
    }
  }

  const reader = response.body?.getReader();
  const contentType = response.headers.get('Content-Type') ?? '';
  if (!reader) return { buffer: new ArrayBuffer(0), contentType };

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new SafeFetchError(
        'response_too_large',
        `Response body exceeded limit ${maxBytes}`,
        response.status,
      );
    }
    chunks.push(value);
  }

  const buffer = new ArrayBuffer(total);
  const view = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { buffer, contentType };
}

/** Write a response's body to a new file as it arrives, under the same cap
 * and with the same refusals as {@link readBinaryBodyWithCap}; answers how
 * many bytes it wrote. A body that fails leaves no file. */
async function writeBodyWithCap(
  response: Response,
  filePath: string,
  maxBytes: number,
): Promise<number> {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SafeFetchError(
        'response_too_large',
        `Response Content-Length ${declared} exceeds limit ${maxBytes}`,
        response.status,
      );
    }
  }

  // `wx`: a path that exists is somebody else's file, never overwritten.
  const file = await open(filePath, 'wx', 0o600);
  let total = 0;
  try {
    const reader = response.body?.getReader();
    if (reader !== undefined) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new SafeFetchError(
            'response_too_large',
            `Response body exceeded limit ${maxBytes}`,
            response.status,
          );
        }
        // The whole chunk, from where the last one ended.
        await file.writeFile(value);
      }
    }
  } catch (error) {
    await file.close();
    await rm(filePath, { force: true }).catch((cause: unknown) => {
      console.warn(
        `[safe_fetch] a half-written ${filePath} could not be removed:`,
        cause,
      );
    });
    throw error;
  }
  await file.close();
  return total;
}

async function readBodyWithCap(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SafeFetchError(
        'response_too_large',
        `Response Content-Length ${declared} exceeds limit ${maxBytes}`,
        response.status,
      );
    }
  }

  const reader = response.body?.getReader();
  if (!reader) return '';

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new SafeFetchError(
        'response_too_large',
        `Response body exceeded limit ${maxBytes}`,
        response.status,
      );
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/**
 * Header names that carry credentials and must be stripped on cross-host
 * redirects. Browsers do this automatically; Node `fetch` does not, so an
 * attacker who controls a redirect target on an allowlisted-but-different
 * host can otherwise harvest the upstream provider's `Authorization`
 * bearer token. Comparison is case-insensitive.
 */
const CROSS_HOST_SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
]);

function stripCrossHostSensitiveHeaders(
  headers: Record<string, string>,
  extra: readonly string[] = [],
): Record<string, string> {
  const named = new Set(extra.map((name) => name.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (CROSS_HOST_SENSITIVE_HEADERS.has(lower) || named.has(lower)) continue;
    out[name] = value;
  }
  return out;
}

/** Request headers that describe a body; they leave with it. */
const BODY_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'content-encoding',
]);

function stripBodyHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (BODY_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Whether following this redirect switches the request to GET (RFC 9110
 * §15.4): a 303 always does (except for HEAD, which stays HEAD), and a
 * 301/302 answered to a POST does — the convention every mainstream client
 * (browsers, undici, curl) implements. 307/308 keep method and body by
 * definition.
 */
function redirectSwitchesToGet(status: number, method: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'HEAD') return false;
  if (status === 303) return true;
  return (status === 301 || status === 302) && upper === 'POST';
}

/**
 * The shared request loop of `safeFetch` and `safeFetchBinary`: derive the
 * allowlist, validate the URL, follow redirects manually re-validating every
 * hop, and hand back the final non-redirect response with the URL it came
 * from. `signal` is the caller's abort controller (timeout + the caller's
 * own `options.signal`; it also covers the body read that follows).
 *
 * A redirect may rewrite the request, not only its URL: credential headers
 * are dropped on cross-host hops, and a 303 (or 301/302 to a POST) is
 * followed with GET and no body — replaying a POST body against the
 * Location would perform the mutation twice, or hand a JSON body to a read
 * endpoint with the Authorization header still attached.
 *
 * With a proxy `route`, each hop to a public destination goes through it,
 * and one the proxy could not carry is tried once more through the next
 * proxy; the route of the final hop comes back with the response.
 */
async function fetchFollowingRedirects(
  rawUrl: string,
  options: SafeFetchOptions,
  signal: AbortSignal,
  timeoutMs: number,
  pinned: Map<string, readonly ResolvedAddress[]>,
  dispatcher: Agent,
  route: ProxyRoute | null,
): Promise<{
  response: Response;
  finalUrl: string;
  carried: ProxyRoute | null;
}> {
  const {
    method = 'GET',
    headers = {},
    body,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    allowedHosts: callerAllowedHosts,
    signal: callerSignal,
  } = options;

  // When the caller doesn't supply an allowlist, auto-derive it from the
  // initial URL's host. Rationale: admins typically configure a single
  // endpoint URL and the duplication of also typing the hostname into an
  // `allowedHosts` list is pure ceremony. Redirects to a *different* host
  // still get rejected because `validateUrl` re-checks with the same
  // list. Callers that truly want to allow cross-host redirects (rare)
  // pass a non-empty `allowedHosts` explicitly.
  let allowedHosts = callerAllowedHosts;
  // A credentialless request may follow a redirect onto any public host —
  // an image CDN behind a mailer's tracking link — so nothing is derived.
  if (options.credentialless === true) {
    for (const name of Object.keys(headers)) {
      if (CREDENTIAL_HEADERS.has(name.toLowerCase())) {
        throw new Error(
          `safeFetch: a credentialless request must not send ${name}`,
        );
      }
    }
  } else if (allowedHosts === undefined) {
    try {
      const ownHost = new URL(rawUrl).hostname.toLowerCase();
      if (ownHost) allowedHosts = [ownHost];
    } catch (err) {
      // Intentional swallow: `validateUrl` below produces the canonical
      // `invalid_url` SafeFetchError for malformed URLs. The debug log
      // keeps a forensic trail per CLAUDE.md's no-silent-swallow rule
      // without trying to recover here.
      console.debug(
        '[safe_fetch] auto-allowlist URL parse failed; deferring to validateUrl',
        err,
      );
    }
  }

  const initial = validateUrl(
    rawUrl,
    allowedHosts,
    callerAllowedHosts,
    options.httpsOnly,
    options.credentialless,
    options.exactHosts,
  );
  // Resolve, check and pin BEFORE the dial — the address the socket gets is
  // the one that passed, on this hop and on every redirect hop below.
  const pinHost = async (url: URL): Promise<void> => {
    const addresses = await checkedAddresses(url.hostname, options);
    if (addresses !== null) pinned.set(url.hostname.toLowerCase(), addresses);
  };
  await pinHost(initial);

  if (callerSignal?.aborted) {
    throw new SafeFetchError(
      'aborted',
      'Request aborted by the caller before it started',
    );
  }

  let currentUrl = rawUrl;
  let currentMethod: string = method;
  let currentHeaders = headers;
  let currentBody = body;
  let redirectsFollowed = 0;

  while (true) {
    const hopRoute =
      route !== null && proxiedHop(new URL(currentUrl).hostname, pinned)
        ? route
        : null;
    let response: Response;
    try {
      // `@types/node` augments the global RequestInit with the older
      // undici-types Dispatcher, while this process deliberately uses the
      // pinned current `undici.Agent`. The dispatcher is a Node-only fetch
      // extension; cast only this handoff and keep the browser-facing options
      // above on the standard RequestInit shape.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node fetch dispatcher boundary uses the runtime undici version
      const init = {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
        signal,
        dispatcher: hopRoute === null ? dispatcher : hopRoute.dispatcher(),
      } as unknown as RequestInit;
      response = await fetch(currentUrl, init);
    } catch (error) {
      if (error instanceof SafeFetchError) throw error;
      const aborted = abortRefusal(error, callerSignal, timeoutMs, 'headers');
      if (aborted !== null) throw through(aborted, hopRoute);
      if (hopRoute !== null) {
        // The proxy never carried the request to its destination, so asking
        // the next proxy repeats nothing the destination saw.
        const why = proxyFailure(error, hopRoute.target);
        if (why !== null && (await hopRoute.failOver(why))) continue;
        throw through(proxiedFailure(error), hopRoute);
      }
      throw classifyFetchFailure(error);
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      // 304/305/306 land here too — they carry no Location header, so
      // returning them to the caller is correct.
      return { response, finalUrl: currentUrl, carried: hopRoute };
    }

    const location = response.headers.get('Location');
    if (!location) {
      throw new SafeFetchError(
        'redirect_missing_location',
        `Redirect ${response.status} missing Location header`,
        response.status,
      );
    }

    redirectsFollowed += 1;
    if (redirectsFollowed > maxRedirects) {
      throw new SafeFetchError(
        'redirect_limit_exceeded',
        `Exceeded ${maxRedirects} redirects`,
      );
    }

    const nextUrl = new URL(location, currentUrl);
    validateUrl(
      nextUrl.toString(),
      allowedHosts,
      callerAllowedHosts,
      options.httpsOnly,
      options.credentialless,
      options.exactHosts,
    );
    await pinHost(nextUrl);
    // Drop credential-carrying headers on cross-host hops so an
    // attacker who controls a redirect target on a second allowlisted
    // host can't harvest the upstream provider's bearer token.
    if (nextUrl.host.toLowerCase() !== new URL(currentUrl).host.toLowerCase()) {
      currentHeaders = stripCrossHostSensitiveHeaders(
        currentHeaders,
        options.sensitiveHeaders,
      );
    }
    if (redirectSwitchesToGet(response.status, currentMethod)) {
      currentMethod = 'GET';
      currentBody = undefined;
      currentHeaders = stripBodyHeaders(currentHeaders);
    }
    currentUrl = nextUrl.toString();
  }
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    signal,
  } = options;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const pinned = new Map<string, readonly ResolvedAddress[]>();
  const dispatcher = pinnedDispatcher(pinned);
  const route = options.outboundProxy === true ? ProxyRoute.next() : null;

  try {
    const { response, finalUrl, carried } = await fetchFollowingRedirects(
      rawUrl,
      options,
      controller.signal,
      timeoutMs,
      pinned,
      dispatcher,
      route,
    );
    let bodyText: string;
    try {
      bodyText = await readBodyWithCap(response, maxResponseBytes);
    } catch (error) {
      throw through(bodyRefusal(error, signal, timeoutMs), carried);
    }

    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: bodyText,
      finalUrl,
      ...(carried !== null ? { outboundProxy: carried.ref } : {}),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onCallerAbort);
    // The pinned sockets are this exchange's alone: never reused by a
    // request with another policy (the body has been read by now).
    await dispatcher.destroy().catch((error: unknown) => {
      console.warn('[safe_fetch] closing the pinned dispatcher failed:', error);
    });
    await route?.close();
  }
}

/**
 * Binary sibling of `safeFetch`. Returns the response body as a `Blob` and
 * enforces `maxResponseBytes` during streaming reads (not after the body
 * fully materialises), so a `Transfer-Encoding: chunked` response with no
 * `Content-Length` header cannot OOM the action by buffering gigabytes
 * before the size check fires.
 *
 * The body's MIME type prefers the response `Content-Type` header but falls
 * back to a caller-supplied `defaultContentType` (typically derived from the
 * caller's expected audio format) so the resulting Blob can be stored or
 * served with a usable type even when the upstream omits the header.
 */
export async function safeFetchBinary(
  rawUrl: string,
  options: SafeFetchOptions & { defaultContentType?: string } = {},
): Promise<SafeFetchBinaryResponse> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    defaultContentType,
    signal,
  } = options;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const pinned = new Map<string, readonly ResolvedAddress[]>();
  const dispatcher = pinnedDispatcher(pinned);
  const route = options.outboundProxy === true ? ProxyRoute.next() : null;

  try {
    const { response, finalUrl, carried } = await fetchFollowingRedirects(
      rawUrl,
      options,
      controller.signal,
      timeoutMs,
      pinned,
      dispatcher,
      route,
    );
    let buffer: ArrayBuffer;
    let contentType: string;
    try {
      ({ buffer, contentType } = await readBinaryBodyWithCap(
        response,
        maxResponseBytes,
      ));
    } catch (error) {
      throw through(bodyRefusal(error, signal, timeoutMs), carried);
    }
    const blobType =
      contentType || defaultContentType || 'application/octet-stream';
    const blob = new Blob([buffer], { type: blobType });

    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: blob,
      finalUrl,
      ...(carried !== null ? { outboundProxy: carried.ref } : {}),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onCallerAbort);
    await dispatcher.destroy().catch((error: unknown) => {
      console.warn('[safe_fetch] closing the pinned dispatcher failed:', error);
    });
    await route?.close();
  }
}

/**
 * `safeFetchBinary` for a body that is read elsewhere or passed on: it is
 * written to `filePath` as it arrives and never held whole, so a caller
 * takes a download of a hundred megabytes at the cost of none of them
 * (tale-project/tale#4942). The same request, redirects, pinning and cap;
 * the file is created here and must not exist, and a fetch that fails
 * leaves none.
 */
export async function safeFetchToFile(
  rawUrl: string,
  filePath: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchFileResponse> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    signal,
  } = options;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const pinned = new Map<string, readonly ResolvedAddress[]>();
  const dispatcher = pinnedDispatcher(pinned);
  const route = options.outboundProxy === true ? ProxyRoute.next() : null;

  try {
    const { response, finalUrl, carried } = await fetchFollowingRedirects(
      rawUrl,
      options,
      controller.signal,
      timeoutMs,
      pinned,
      dispatcher,
      route,
    );
    let size: number;
    try {
      size = await writeBodyWithCap(response, filePath, maxResponseBytes);
    } catch (error) {
      throw through(bodyRefusal(error, signal, timeoutMs), carried);
    }

    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      size,
      finalUrl,
      ...(carried !== null ? { outboundProxy: carried.ref } : {}),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onCallerAbort);
    await dispatcher.destroy().catch((error: unknown) => {
      console.warn('[safe_fetch] closing the pinned dispatcher failed:', error);
    });
    await route?.close();
  }
}

export interface SafeFetchStreamResponse {
  status: number;
  statusText: string;
  headers: Headers;
  /** The body as it arrives, never held whole. Null for an answer with none. */
  body: ReadableStream<Uint8Array> | null;
  finalUrl: string;
  /**
   * Let go of the exchange: stop the deadline, close the pinned connection.
   * The caller reads (or cancels) the body, then calls this once — in a
   * `finally`, so a body that was never read still frees its socket. Safe to
   * call again.
   */
  close(): Promise<void>;
}

/**
 * `safeFetch` for a body that is passed on as it arrives (a remote file
 * going into the blob store) and is far too large to hold: the same request,
 * redirects, pinning and refusals, with the cap left to the reader that
 * consumes the stream. `timeoutMs` bounds the whole exchange, body included:
 * a transfer still running at the deadline is torn down and the stream
 * errors. A refusal before the headers throws, as everywhere; nothing is left
 * open then.
 */
export async function safeFetchStream(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchStreamResponse> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const pinned = new Map<string, readonly ResolvedAddress[]>();
  const dispatcher = pinnedDispatcher(pinned);
  const route = options.outboundProxy === true ? ProxyRoute.next() : null;

  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= (async () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onCallerAbort);
      await dispatcher.destroy().catch((error: unknown) => {
        console.warn(
          '[safe_fetch] closing the pinned dispatcher failed:',
          error,
        );
      });
      await route?.close();
    })();
    return closed;
  };

  try {
    const { response, finalUrl } = await fetchFollowingRedirects(
      rawUrl,
      options,
      controller.signal,
      timeoutMs,
      pinned,
      dispatcher,
      route,
    );
    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: response.body,
      finalUrl,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
