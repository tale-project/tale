/**
 * The failure taxonomy of a live model listing — pure data and a classifier,
 * so a reader that only needs to name why a listing failed (the serving
 * walks' refusals, settings' localized sentences) depends on this file and
 * not on the fetch, its caches and its network layer. `catalog_fetch.ts`
 * re-exports everything here, so existing imports keep working.
 */

import {
  SafeFetchError,
  type SafeFetchErrorKind,
} from '../../../../lib/net/safe-fetch';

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
