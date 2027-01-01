import { modelCatalogEntrySchema } from '@tale/shared/schemas/providers';
import { describe, expect, it } from 'vitest';

import {
  ALLOWLIST_CATALOG_CONTEXT_WINDOW,
  synthesizeAllowlistCatalog,
} from './allowlist_catalog';
import type { KnownModel } from './catalog_normalize';

describe('synthesizeAllowlistCatalog', () => {
  it('turns each allowlisted id into a neutral, schema-valid chat entry', () => {
    const entries = synthesizeAllowlistCatalog({ name: 'azure' }, [
      'gpt-5-prod',
      'o4-mini-eu',
    ]);
    expect(entries.map((entry) => entry.id)).toEqual([
      'gpt-5-prod',
      'o4-mini-eu',
    ]);
    for (const entry of entries) {
      expect(modelCatalogEntrySchema.safeParse(entry).success).toBe(true);
      expect(entry).toMatchObject({
        provider: 'azure',
        tags: ['chat'],
        supportsTools: true,
        supportsVision: false,
        contextWindow: ALLOWLIST_CATALOG_CONTEXT_WINDOW,
      });
      // No invented price: an unknown rate must book as an honest zero.
      expect(entry.pricing).toBeUndefined();
    }
  });

  it('trims, drops blanks, and de-duplicates the free-text ids', () => {
    const entries = synthesizeAllowlistCatalog({ name: 'nous-portal' }, [
      ' hermes-4 ',
      '',
      'hermes-4',
      '  ',
      'hermes-4-mini',
    ]);
    expect(entries.map((entry) => entry.id)).toEqual([
      'hermes-4',
      'hermes-4-mini',
    ]);
  });

  it('yields an empty set for an absent or empty allowlist', () => {
    expect(synthesizeAllowlistCatalog({ name: 'azure' }, undefined)).toEqual(
      [],
    );
    expect(synthesizeAllowlistCatalog({ name: 'azure' }, [])).toEqual([]);
  });
});

describe('synthesizeAllowlistCatalog — how large an allowlisted model is', () => {
  const KNOWN: Record<string, KnownModel> = {
    'claude-opus-5-6': {
      tags: ['chat'],
      supportsTools: true,
      supportsVision: true,
      reasoning: { knob: 'effort' },
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    },
    // A reply limit as large as the window leaves no room for the prompt.
    'all-output': {
      tags: ['chat'],
      supportsTools: true,
      supportsVision: false,
      contextWindow: 200_000,
      maxOutputTokens: 200_000,
    },
    // An entry without a window says nothing about how large the model is.
    'no-window': {
      tags: ['transcription'],
      supportsTools: false,
      supportsVision: false,
      contextWindow: 0,
    },
  };
  const sizesOf = (id: string) => {
    const [entry] = synthesizeAllowlistCatalog(
      { name: 'gateway' },
      [id],
      (asked) => KNOWN[asked],
    );
    return [entry?.contextWindow, entry?.maxOutputTokens];
  };

  it('takes the window and the reply limit Tale knows for the model, and nothing else [PROV-R12]', () => {
    const entries = synthesizeAllowlistCatalog(
      { name: 'gateway' },
      [' claude-opus-5-6 ', 'gpt-5-eu-prod'],
      (id) => KNOWN[id],
    );
    // Not that it sees images, can be told how hard to think or what it
    // costs: those would change how every agent of the provider works.
    expect(entries).toStrictEqual([
      {
        id: 'claude-opus-5-6',
        provider: 'gateway',
        tags: ['chat'],
        supportsTools: true,
        supportsVision: false,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
      },
      {
        id: 'gpt-5-eu-prod',
        provider: 'gateway',
        tags: ['chat'],
        supportsTools: true,
        supportsVision: false,
        contextWindow: ALLOWLIST_CATALOG_CONTEXT_WINDOW,
      },
    ]);
    for (const entry of entries)
      expect(modelCatalogEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('judges the reply limit against the window as it does for a listed model', () => {
    expect(sizesOf('all-output')).toEqual([200_000, 100_000]);
  });

  it('assumes the floor where Tale knows the model and no window of it', () => {
    expect(sizesOf('no-window')).toEqual([
      ALLOWLIST_CATALOG_CONTEXT_WINDOW,
      undefined,
    ]);
  });
});
