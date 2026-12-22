'use node';

/**
 * The models ONE credential can serve on a provider — the single read every
 * serving lane and the composer's picker go through, so "what the picker
 * offers" and "what a turn resolves" are the same set by construction:
 *
 *  - a provider with a catalog (static, OpenRouter, models endpoint) serves
 *    its catalog — the caller applies the credential's allowlist as a FILTER,
 *    exactly as before;
 *  - a `catalog: none` provider (Azure deployment names, a subscription
 *    marketplace) has nothing to filter: the credential's allowlist IS its
 *    availability set, synthesized into neutral entries. Without this every
 *    lane gated on an empty catalog and such a provider — configured exactly
 *    as documented — could never serve anything.
 */

import type {
  ModelCatalogEntry,
  ProviderDefinition,
} from '@tale/shared/schemas/providers';

import { synthesizeAllowlistCatalog } from '../../../../lib/shared/providers/allowlist_catalog';
import type { ActionCtx } from '../ctx';
import { getProviderCatalog, type CatalogFetchOptions } from './catalog_fetch';
import { resolveListingBearer } from './listing_bearer';

export async function getServableCatalog(
  provider: ProviderDefinition,
  allowlist: readonly string[] | undefined,
  options: CatalogFetchOptions = {},
): Promise<readonly ModelCatalogEntry[]> {
  if (provider.catalog.source === 'none') {
    return synthesizeAllowlistCatalog(provider, allowlist);
  }
  return getProviderCatalog(provider, options);
}

/**
 * `options` for an organization's own read of `provider`'s catalog: a
 * provider that lists its models from its own `/models` endpoint is asked
 * with the key the organization saved for it, exactly as the composer's
 * picker asks. An anonymous listing of a gateway that wants a key answers
 * 401, which the serving walks used to report as "the catalog was
 * unreachable" whenever the process's catalog cache was cold (the first run
 * after a restart, or on a replica nobody had opened the composer on). A
 * caller that already holds a bearer passes it in `options` and it is used
 * as given.
 */
async function withListingBearer(
  ctx: ActionCtx,
  organizationId: string,
  provider: ProviderDefinition,
  options: CatalogFetchOptions | undefined,
): Promise<CatalogFetchOptions | undefined> {
  if (
    provider.catalog.source !== 'models-endpoint' ||
    options?.bearerToken !== undefined
  ) {
    return options;
  }
  const bearerToken = await resolveListingBearer(ctx, organizationId, provider);
  return bearerToken === undefined ? options : { ...options, bearerToken };
}

/**
 * {@link getServableCatalog} for an organization's own read. Every serving
 * path that needs to know what a provider serves (an agent run's start, a
 * chat turn's model lookup, a title, an llm node) reads through here, so
 * the key goes with the listing wherever the provider wants one.
 */
export async function getOrgServableCatalog(
  ctx: ActionCtx,
  organizationId: string,
  provider: ProviderDefinition,
  allowlist: readonly string[] | undefined,
  options?: CatalogFetchOptions,
): Promise<readonly ModelCatalogEntry[]> {
  const keyed = await withListingBearer(ctx, organizationId, provider, options);
  return keyed === undefined
    ? getServableCatalog(provider, allowlist)
    : getServableCatalog(provider, allowlist, keyed);
}

/** {@link getProviderCatalog} for an organization's own read — the catalog
 * as the provider lists it, for the readers that look up one model's facts
 * (its price, whether it reasons) rather than what a credential may serve. */
export async function getOrgProviderCatalog(
  ctx: ActionCtx,
  organizationId: string,
  provider: ProviderDefinition,
  options?: CatalogFetchOptions,
): Promise<readonly ModelCatalogEntry[]> {
  const keyed = await withListingBearer(ctx, organizationId, provider, options);
  return keyed === undefined
    ? getProviderCatalog(provider)
    : getProviderCatalog(provider, keyed);
}
