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
import { answersChatTurns } from '../../../../lib/shared/providers/chat_turn_models';
import type { ActionCtx } from '../ctx';
import { internal } from '../handler_names';
import { catalogOutageDetail, listingWantsKey } from './catalog_outage';
import { directActiveCredential } from './direct_credential';
import { resolveProvidersForOrgId } from './org_providers';
import { getOrgServableCatalog } from './servable_catalog';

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
 * strict choice consults its connector alone, so it refuses. */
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
  const unreachable: string[] = [];
  const keyRefused: string[] = [];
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
      // With the organization's key, as the picker lists it: a gateway that
      // refuses an anonymous `/models` must not be "unreachable" to the one
      // turn that reaches a replica the picker never warmed.
      catalog = await getOrgServableCatalog(
        ctx,
        organizationId,
        connector,
        allowlist,
      );
    } catch (error) {
      // Catalog errors can contain response bytes or URL query values: only
      // the class of the failure is read, never its message.
      console.warn(
        `[resolve-model] could not resolve catalog for "${connector.name}"`,
      );
      unreachable.push(connector.name);
      if (listingWantsKey(error)) keyRefused.push(connector.name);
      continue;
    }
    // Explicit references cross the same conversational capability boundary
    // as the picker: an STT/embedding entry is not a chat token budget, and
    // an image generator that takes no tools cannot answer a turn.
    const entry = catalog.find(
      (candidate) => candidate.id === modelId && answersChatTurns(candidate),
    );
    if (entry) return { entry, connector };
  }
  const unreachableDetail = catalogOutageDetail({ unreachable, keyRefused });
  // A refused key is fixed in settings; an outage passes by itself.
  const retryAdvice =
    keyRefused.length > 0 ? 'Fix the credential, or' : 'Try again shortly, or';
  if (strict && providerSlug !== undefined) {
    throw new AppError({
      code: 'CHAT_PROVIDER_UNAVAILABLE',
      message:
        unreachable.length > 0
          ? `Provider "${providerSlug}" cannot serve model "${modelId}" right now${unreachableDetail}. ${retryAdvice} pick a pair GET /api/v1/models lists.`
          : `Provider "${providerSlug}" no longer serves model "${modelId}" in this organization. Pick a pair GET /api/v1/models lists.`,
    });
  }
  throw new AppError({
    code: 'CHAT_MODEL_UNKNOWN',
    message:
      unreachable.length > 0
        ? `No model "${modelId}" is available in this organization${unreachableDetail}. ${retryAdvice} pick a model the organization has configured.`
        : `No model "${modelId}" is available in this organization. Pick a model the organization has configured.`,
  });
}
