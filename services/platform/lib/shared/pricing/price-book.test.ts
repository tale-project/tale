import { describe, expect, it } from 'vitest';

import {
  createPriceBook,
  listedPricing,
  openRouterPricing,
  type PriceSnapshot,
  vendorPricing,
} from './price-book';

const cents = (
  inputCentsPerMillion: number,
  outputCentsPerMillion: number,
) => ({
  inputCentsPerMillion,
  outputCentsPerMillion,
});

/** Entries as OpenRouter had them on 2026-12-29. */
const SNAPSHOT: PriceSnapshot = {
  source: 'openrouter',
  capturedAt: '2026-12-29T12:00:00.000Z',
  models: {
    'anthropic/claude-haiku-4.5': {
      pricing: cents(100, 500),
      vendorServed: true,
    },
    'anthropic/claude-opus-5.5': {
      pricing: cents(400, 2000),
      vendorServed: true,
    },
    'deepseek/deepseek-v4-pro': { pricing: cents(87.894, 150.69) },
    'deepseek/deepseek-v4.1-flash': { pricing: cents(5, 24) },
    'google/gemini-3.6-flash': {
      pricing: cents(75, 375),
      vendorServed: true,
      vendorPricing: cents(150, 750),
    },
    'moonshotai/kimi-k3': {
      pricing: cents(300, 1500),
      vendorServed: true,
      listedPricing: cents(19.2, 1590),
    },
    'openai/gpt-4o': { pricing: cents(250, 1000), vendorServed: true },
    'openai/gpt-4o-2024-11-20': {
      pricing: cents(240, 990),
      vendorServed: true,
    },
    'openai/gpt-oss-120b': { pricing: cents(4, 20) },
    'x-ai/grok-4.5': { pricing: cents(200, 600), vendorServed: true },
    // Two authors, one name.
    'nvidia/twin-1': { pricing: cents(1, 2) },
    'perplexity/twin-1': { pricing: cents(3, 4) },
  },
};
const book = createPriceBook(
  SNAPSHOT,
  new Map([['deepseek/deepseek-flash', 'deepseek/deepseek-v4.1-flash']]),
);

describe('the price book finds the model a provider means', () => {
  it.each([
    // The vendor's own spelling, a dated release, Claude Code's window mark.
    ['anthropic', 'claude-opus-5-5', 'anthropic/claude-opus-5.5'],
    ['anthropic', 'claude-opus-5-5[1m]', 'anthropic/claude-opus-5.5'],
    ['anthropic', 'claude-haiku-4-5-20251001', 'anthropic/claude-haiku-4.5'],
    ['xai', 'grok-4.5', 'x-ai/grok-4.5'],
    ['moonshot', 'kimi-k3', 'moonshotai/kimi-k3'],
    ['gemini', 'gemini-3.6-flash', 'google/gemini-3.6-flash'],
    // OpenRouter's own id, and the same one behind a gateway's prefix.
    ['openrouter', 'anthropic/claude-opus-5.5', 'anthropic/claude-opus-5.5'],
    [
      'my-gateway',
      'openrouter/anthropic/claude-haiku-4.5',
      'anthropic/claude-haiku-4.5',
    ],
    // An endpoint that serves anybody's models, by name alone.
    ['my-gateway', 'claude-opus-5-5', 'anthropic/claude-opus-5.5'],
    ['vllm', 'gpt-oss-120b', 'openai/gpt-oss-120b'],
    [undefined, 'deepseek-v4-pro', 'deepseek/deepseek-v4-pro'],
    // A dated id OpenRouter offers itself is that one, not its family.
    ['openai', 'gpt-4o-2024-11-20', 'openai/gpt-4o-2024-11-20'],
    ['openai', 'gpt-4o-2024-08-06', 'openai/gpt-4o'],
    // A name the two do not share.
    ['deepseek', 'deepseek-flash', 'deepseek/deepseek-v4.1-flash'],
  ])('%s calls it %s: %s', (provider, modelId, expected) => {
    expect(book.match(provider, modelId)).toBe(expected);
  });

  it('answers nothing for a model OpenRouter does not offer', () => {
    expect(book.match('vllm', 'our-own-finetune')).toBeUndefined();
    expect(openRouterPricing(book, 'vllm', 'our-own-finetune')).toBeUndefined();
  });

  it('answers nothing for a name two vendors share, unless the call says which', () => {
    expect(book.match('my-gateway', 'twin-1')).toBeUndefined();
    expect(book.match('my-gateway', 'nvidia/twin-1')).toBe('nvidia/twin-1');
    expect(book.match('my-gateway', 'gw/perplexity/twin-1')).toBe(
      'perplexity/twin-1',
    );
  });

  it('follows an alias only to a model the snapshot prices', () => {
    const stale = createPriceBook(
      SNAPSHOT,
      new Map([['deepseek/deepseek-flash', 'deepseek/gone']]),
    );
    expect(stale.match('deepseek', 'deepseek-flash')).toBeUndefined();
  });
});

describe('what a price is asked for', () => {
  it('OpenRouter: the vendor’s endpoint there, not another host’s listed price', () => {
    expect(openRouterPricing(book, 'moonshot', 'kimi-k3')).toEqual(
      cents(300, 1500),
    );
    // On sale at OpenRouter: that is what it would have cost there.
    expect(openRouterPricing(book, 'gemini', 'gemini-3.6-flash')).toEqual(
      cents(75, 375),
    );
  });

  it('the vendor: its own price, before OpenRouter’s discount', () => {
    expect(vendorPricing(book, 'gemini', 'gemini-3.6-flash')).toEqual(
      cents(150, 750),
    );
    expect(vendorPricing(book, 'moonshot', 'kimi-k3')).toEqual(
      cents(300, 1500),
    );
  });

  it('the vendor: nothing when only other hosts serve its model there', () => {
    expect(vendorPricing(book, 'deepseek', 'deepseek-v4-pro')).toBeUndefined();
    // Nor when the provider is not the model's vendor.
    expect(vendorPricing(book, 'qwen', 'claude-opus-5-5')).toBeUndefined();
  });

  it('OpenRouter’s catalog: the price OpenRouter lists', () => {
    expect(listedPricing(book, 'moonshotai/kimi-k3')).toEqual(
      cents(19.2, 1590),
    );
    expect(listedPricing(book, 'x-ai/grok-4.5')).toEqual(cents(200, 600));
    expect(listedPricing(book, 'nobody/none')).toBeUndefined();
  });
});
