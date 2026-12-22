/**
 * How a serving walk names the catalogs it could not read, so a person who
 * meets "cannot serve model" learns what to do about it: a provider that was
 * not reached is a wait-and-retry, a provider that answered that it wants a
 * working key is a credential to fix, and the two must not read alike. The
 * sentences ride run reasons and REST refusals; they name providers, never
 * an address, a body or a key.
 */

import { catalogFailureCode } from './catalog_errors';

/** Whether a listing failed because the provider's `/models` wants a key, or
 * refused the one it was sent (HTTP 401/403). Read off the failure's class,
 * never its message, which can carry what the endpoint answered. */
export function listingWantsKey(error: unknown): boolean {
  const code = catalogFailureCode(error);
  return (
    code === 'PROVIDER_CATALOG_KEY_REQUIRED' ||
    code === 'PROVIDER_CATALOG_KEY_REFUSED'
  );
}

const quoted = (names: readonly string[]): string =>
  names.map((name) => `"${name}"`).join(', ');

/**
 * The parenthesis a refusal appends once a walk skipped catalogs: the
 * providers that were unreachable, then the ones that refused the
 * organization's key (each provider in `keyRefused` is also in
 * `unreachable`, which stays the whole list of catalogs not read). Empty
 * when every catalog was read.
 */
export function catalogOutageDetail(walk: {
  readonly unreachable: readonly string[];
  readonly keyRefused?: readonly string[];
}): string {
  const refused = walk.keyRefused ?? [];
  const unreachable = walk.unreachable.filter(
    (name) => !refused.includes(name),
  );
  const parts = [
    ...(unreachable.length > 0
      ? [`the catalog for ${quoted(unreachable)} was unreachable`]
      : []),
    ...(refused.length > 0
      ? [
          `the catalog for ${quoted(refused)} answered that it needs a working key — check the credential in Settings → AI providers`,
        ]
      : []),
  ];
  return parts.length > 0 ? ` (${parts.join('; ')})` : '';
}
