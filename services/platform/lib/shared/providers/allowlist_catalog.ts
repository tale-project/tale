/**
 * The availability set of a provider that ships NO catalog (`catalog.source:
 * none` — Azure deployment names, a subscription-routed marketplace like
 * Nous Portal): the credential's model allowlist IS the set, exactly as the
 * provider files and the docs state ("the allowlist stops being a filter and
 * becomes the availability set"). Each allowlisted id becomes one catalog
 * entry carrying NEUTRAL capability facts — nothing here knows what an Azure
 * deployment can do, and no fact is invented that a lane would then rely on:
 *
 *  - `chat`-tagged, tools assumed available (a deployment that refuses tools
 *    fails loudly on the wire, never silently);
 *  - `supportsVision: false` — unknown must read as "cannot", so the agent
 *    lanes arm their vision polyfill and the chat lane surfaces images as
 *    text instead of sending bytes a deployment may reject;
 *  - no `pricing` — an unknown price books as 0 (an honest under-count) rather
 *    than a fabricated rate;
 *  - `contextWindow` is an ASSUMED floor: the chat lane sizes the reply
 *    ceiling and the history slice from it, so it has to be a number every
 *    modern deployment clears rather than a per-model truth Tale cannot know.
 *
 * One thing is no guess: how LARGE a model is that Tale's own catalogs know by
 * that id (a gateway's `claude-opus-5-6`). Such an entry carries the model's
 * own window and reply limit instead of the floor ({@link allowlistSizes}):
 * an agent told 128,000 tokens where the model takes a million spends its time
 * summarising its own conversation. The SIZES alone are taken, unlike for a
 * row of a listing: whether the model sees images, can be told how hard to
 * think and what it costs would change how every agent and every budget of
 * such a provider works, which is a decision of its own.
 *
 * Pure — shared by the composer walk, the serving walks, and the title lane
 * through `getServableCatalog`, so the synthesized set can never differ
 * between what the picker offers and what a turn resolves.
 */

import type {
  ModelCatalogEntry,
  ProviderDefinition,
} from '@tale/shared/schemas/providers';

import {
  normalizeCatalogModel,
  type NormalizeCatalogOptions,
} from './catalog_normalize';

/** The context window assumed for a deployment Tale cannot describe. */
export const ALLOWLIST_CATALOG_CONTEXT_WINDOW = 128_000;

/** What Tale's catalogs know about a model, by id. */
type KnownModelLookup = NormalizeCatalogOptions['knownModel'];

/** How large the model behind one allowlisted id is: what a listing's row that
 * holds the id and nothing else gets, read by the same reader, so a model has
 * one window and one reply limit whether an endpoint lists it or an operator
 * typed it. */
function allowlistSizes(
  id: string,
  provider: string,
  knownModel: KnownModelLookup,
): Pick<ModelCatalogEntry, 'contextWindow' | 'maxOutputTokens'> {
  const row = normalizeCatalogModel({ id }, provider, {
    defaultContextWindow: ALLOWLIST_CATALOG_CONTEXT_WINDOW,
    ...(knownModel !== undefined ? { knownModel } : {}),
  });
  return {
    contextWindow: row?.contextWindow ?? ALLOWLIST_CATALOG_CONTEXT_WINDOW,
    ...(row?.maxOutputTokens !== undefined
      ? { maxOutputTokens: row.maxOutputTokens }
      : {}),
  };
}

/** One allowlisted id as a neutral catalog entry, as large as its model. */
function allowlistCatalogEntry(
  id: string,
  provider: string,
  knownModel: KnownModelLookup,
): ModelCatalogEntry {
  return {
    id,
    provider,
    tags: ['chat'],
    supportsTools: true,
    supportsVision: false,
    ...allowlistSizes(id, provider, knownModel),
  };
}

/**
 * The synthesized catalog for a `catalog: none` provider: the allowlist's ids
 * (trimmed, de-duplicated, blanks dropped — the field is free text an
 * operator types) in allowlist order. An absent or empty allowlist is an
 * EMPTY set — such a credential makes no model available, which is what the
 * docs tell the operator and what the wire would confirm. Without `knownModel`
 * every window is the assumed one.
 */
export function synthesizeAllowlistCatalog(
  provider: Pick<ProviderDefinition, 'name'>,
  allowlist: readonly string[] | undefined,
  knownModel?: KnownModelLookup,
): ModelCatalogEntry[] {
  if (allowlist === undefined) return [];
  const seen = new Set<string>();
  const entries: ModelCatalogEntry[] = [];
  for (const raw of allowlist) {
    const id = raw.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    entries.push(allowlistCatalogEntry(id, provider.name, knownModel));
  }
  return entries;
}
