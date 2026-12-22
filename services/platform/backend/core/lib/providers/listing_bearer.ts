'use node';

/**
 * The bearer a live model listing is fetched with: the organization's
 * default api-key/env credential for the provider, when the provider
 * discovers its models from its own `/models` endpoint. Most hosted
 * OpenAI-compatible APIs refuse an anonymous listing, and an organization's
 * custom provider (an LLM gateway) is exactly such an endpoint.
 *
 * ONE implementation for every reader of an organization's catalog: the
 * composer's picker and the settings listings reach it through
 * `resolveCatalogBearer` (domains/provider_credentials), and every serving
 * path — an agent run's start, a chat turn's model lookup, a title, an llm
 * node — through `getOrgServableCatalog`. A reader that listed anonymously
 * while the picker listed with the key worked only while the process's
 * catalog cache happened to be warm: the first run after a restart, or on a
 * replica nobody had opened the composer on, was told the provider's catalog
 * was unreachable.
 *
 * `undefined` when the provider lists nothing live, or the organization
 * holds no usable default credential for it — the listing then goes out
 * anonymously, as it always did. Never logged, never part of an error.
 */

import type { ProviderDefinition } from '@tale/shared/schemas/providers';

import { AppError } from '../../../../lib/shared/errors/app-error';
import { resolveProviderCredential } from '../../provider_credentials/resolve_credential';
import type { ActionCtx } from '../ctx';
import { internal } from '../handler_names';
import { directActiveCredential } from './direct_credential';

export async function resolveListingBearer(
  ctx: ActionCtx,
  organizationId: string,
  provider: ProviderDefinition,
): Promise<string | undefined> {
  if (provider.catalog.source !== 'models-endpoint') return undefined;
  try {
    // The default credential's own facts decide whether there is a key to
    // send, before anything is resolved: a subscription is no bearer for a
    // listing, and resolving a broker would spend one of its pool's accounts
    // for nothing. Only an active api-key/env default is asked for its secret.
    const row: unknown = await ctx.runQuery(
      internal.provider_credentials.queries.getDefaultCredentialInternal,
      { organizationId, providerSlug: provider.name },
    );
    if (directActiveCredential(row) === null) return undefined;
    const resolved = await resolveProviderCredential(ctx, {
      organizationId,
      providerSlug: provider.name,
    });
    return resolved.authMethod === 'api-key' || resolved.authMethod === 'env'
      ? resolved.secret
      : undefined;
  } catch (error) {
    // A refusal that names why the key cannot be read (a rotated secret, an
    // unset environment variable) is worth a line, never a failed listing:
    // the listing then goes out anonymously, and the endpoint says whether
    // that is enough.
    const data: unknown = error instanceof AppError ? error.data : undefined;
    const code =
      data !== null &&
      typeof data === 'object' &&
      'code' in data &&
      typeof data.code === 'string'
        ? data.code
        : undefined;
    console.warn(
      `[catalog] could not resolve a listing credential for "${provider.name}"; listing anonymously${code === undefined ? '' : ` (${code})`}:`,
      error instanceof Error ? error.message : error,
    );
    return undefined;
  }
}
