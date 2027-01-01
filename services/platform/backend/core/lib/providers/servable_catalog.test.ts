// @vitest-environment node

/**
 * What a credential can serve on a provider that ships no catalog, read with
 * the catalogs Tale really ships: an allowlisted id of a model they know is as
 * large as that model, whichever way a gateway spells it, and any other id
 * keeps the assumed window.
 */

import { providerDefinitionSchema } from '@tale/shared/schemas/providers';
import { describe, expect, it } from 'vitest';

import { ALLOWLIST_CATALOG_CONTEXT_WINDOW } from '../../../../lib/shared/providers/allowlist_catalog';
import { loadStaticCatalogs } from './load_system_config';
import { getServableCatalog } from './servable_catalog';

/** A gateway declared without a model list. */
const GATEWAY = providerDefinitionSchema.parse({
  name: 'gateway',
  displayName: 'Gateway',
  apiFormat: 'openai',
  baseUrl: 'https://gateway.example.test/v1',
  catalog: { source: 'none' },
  auth: [{ method: 'api-key' }],
});

describe('getServableCatalog — a provider without a catalog', () => {
  it.each(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'])(
    "serves %s with the window and the reply limit of its vendor's catalog, in either spelling [PROV-R12]",
    async (id) => {
      const shipped = loadStaticCatalogs()
        .get('anthropic')
        ?.find((entry) => entry.id === id);
      // OpenRouter's spelling of the same model: `anthropic/claude-opus-5.6`.
      const dotted = `anthropic/${id.replace(/-(\d)-(\d)$/, '-$1.$2')}`;
      const entries = await getServableCatalog(GATEWAY, [id, dotted]);
      expect(shipped).toMatchObject({
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
      });
      expect(entries).toStrictEqual(
        [id, dotted].map((spelled) => ({
          id: spelled,
          provider: 'gateway',
          tags: ['chat'],
          supportsTools: true,
          // The sizes alone: not its eyes, its effort control or its price.
          supportsVision: false,
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
        })),
      );
    },
  );

  it('keeps the assumed window for an id nobody knows, such as an Azure deployment name [PROV-R12]', async () => {
    const entries = await getServableCatalog(GATEWAY, [
      'gpt-5-eu-prod',
      'claude-opus-9-9',
    ]);
    for (const entry of entries) {
      expect(entry.contextWindow).toBe(ALLOWLIST_CATALOG_CONTEXT_WINDOW);
      expect(entry).not.toHaveProperty('maxOutputTokens');
    }
    expect(entries).toHaveLength(2);
  });

  it('makes no model available without an allowlist', async () => {
    expect(await getServableCatalog(GATEWAY, undefined)).toEqual([]);
  });
});
