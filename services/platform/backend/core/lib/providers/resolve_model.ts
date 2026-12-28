'use node';

/**
 * The catalog entry an explicit model id resolves to in an organization —
 * the one lookup behind a turn's model facts. The chat turn reads its wire
 * and its context window from it; a managed harness turn reads the same
 * context window from it, and its output limit beside it
 * (`resolveHarnessTurnModelLimits`), so both lanes mean the same thing by
 * "the model's window".
 */

import type {
  ModelCatalogEntry,
  ProviderDefinition,
} from '@tale/shared/schemas/providers';

import { AppError } from '../../../../lib/shared/errors/app-error';
import {
  MODEL_TOOLS_UNSUPPORTED_CODE,
  modelToolsRefusal,
  relaysChatRequests,
  statesNoTools,
} from '../../../../lib/shared/providers/chat_turn_models';
import type { ActionCtx } from '../ctx';
import { internal } from '../handler_names';
import { directActiveCredential } from './direct_credential';
import { resolveProvidersForOrgId } from './org_providers';
import { getServableCatalog } from './servable_catalog';

interface ResolvedModel {
  readonly entry: ModelCatalogEntry;
  readonly connector: ProviderDefinition;
}

/** Find the catalog entry for an explicit model id in the org's connectors.
 * The connector that lists it is the one whose wire the turn will speak.
 * A provider hint (the composer's picked section) is tried first, so two
 * providers serving the same id resolve to the copy the user chose; an
 * unmatched hint falls back to the id-only walk rather than refusing. With
 * `strict` (the REST door, where the provider is a CHOICE the caller was
 * promised) only the named connector is consulted, and a pair that no
 * longer resolves — the connector removed or renamed, the model gone from
 * its catalog between the 202 and the run — refuses the turn instead of
 * sending the conversation to a provider the caller never named. A
 * catalog-less connector (Azure deployment names) serves its DEFAULT
 * credential's allowlist — the same credential the direct wire resolves.
 *
 * A connector whose catalog cannot be read — nothing cached and no shipped
 * defaults to serve, as for a live listing that fails cold, or while that
 * failure is remembered — is skipped and named in the refusal, never
 * thrown: one connector's outage must not decide a lookup another can
 * answer, and its raw error (hosts, addresses) is not a sentence for the
 * caller. A hint whose catalog cannot be read is an unmatched hint; a
 * strict choice consults its connector alone, so it refuses.
 *
 * A model whose listing says it takes no tools cannot answer a turn, which
 * always offers them: it is refused by that reason. The provider the caller
 * named decides at once; without one, another provider may still list the
 * same id with tools. */
export async function resolveModel(
  ctx: ActionCtx,
  organizationId: string,
  modelId: string,
  providerSlug?: string,
  strict = false,
): Promise<ResolvedModel> {
  const connectors = await resolveProvidersForOrgId(ctx, organizationId);
  const ordered =
    providerSlug === undefined
      ? connectors
      : strict
        ? connectors.filter((connector) => connector.name === providerSlug)
        : [
            ...connectors.filter(
              (connector) => connector.name === providerSlug,
            ),
            ...connectors.filter(
              (connector) => connector.name !== providerSlug,
            ),
          ];
  const toolsRefused = (): AppError =>
    new AppError({
      code: MODEL_TOOLS_UNSUPPORTED_CODE,
      message: modelToolsRefusal(modelId),
    });
  let withoutTools = false;
  const unreachable: string[] = [];
  for (const connector of ordered) {
    let allowlist: readonly string[] | undefined;
    if (connector.catalog.source === 'none') {
      const row: unknown = await ctx.runQuery(
        internal.provider_credentials.queries.getDefaultCredentialInternal,
        { organizationId, providerSlug: connector.name },
      );
      const credential = directActiveCredential(row);
      if (credential === null) continue;
      allowlist = credential.modelAllowlist;
    }
    let catalog: readonly ModelCatalogEntry[];
    try {
      catalog = await getServableCatalog(connector, allowlist);
    } catch {
      // Catalog errors can contain response bytes or URL query values.
      console.warn(
        `[resolve-model] could not resolve catalog for "${connector.name}"`,
      );
      unreachable.push(connector.name);
      continue;
    }
    // Explicit references cross the same conversational capability boundary
    // as the picker: an STT/embedding entry is not a chat token budget, and
    // an image generator that takes no tools cannot answer a turn.
    const entry = catalog.find(
      (candidate) => candidate.id === modelId && relaysChatRequests(candidate),
    );
    if (entry === undefined) continue;
    if (!statesNoTools(entry)) return { entry, connector };
    if (connector.name === providerSlug) throw toolsRefused();
    withoutTools = true;
  }
  if (withoutTools) throw toolsRefused();
  const unreachableDetail =
    unreachable.length > 0
      ? ` (the catalog for ${unreachable.map((name) => `"${name}"`).join(', ')} was unreachable)`
      : '';
  if (strict && providerSlug !== undefined) {
    throw new AppError({
      code: 'CHAT_PROVIDER_UNAVAILABLE',
      message:
        unreachable.length > 0
          ? `Provider "${providerSlug}" cannot serve model "${modelId}" right now${unreachableDetail}. Try again shortly, or pick a pair GET /api/v1/models lists.`
          : `Provider "${providerSlug}" no longer serves model "${modelId}" in this organization. Pick a pair GET /api/v1/models lists.`,
    });
  }
  throw new AppError({
    code: 'CHAT_MODEL_UNKNOWN',
    message:
      unreachable.length > 0
        ? `No model "${modelId}" is available in this organization${unreachableDetail}. Try again shortly, or pick a model the organization has configured.`
        : `No model "${modelId}" is available in this organization. Pick a model the organization has configured.`,
  });
}
