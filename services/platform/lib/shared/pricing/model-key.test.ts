import { describe, expect, it } from 'vitest';

import { modelKey } from './model-key';

describe('modelKey', () => {
  it.each([
    'claude-haiku-4-5',
    'claude-haiku-4.5',
    'claude-haiku-4-5-20251001',
    'claude-haiku-4-5[1m]',
    'anthropic/claude-haiku-4.5',
    'openrouter/anthropic/claude-haiku-4.5',
    ' Anthropic/Claude-Haiku-4.5 ',
  ])('is one for every spelling of a model: %s', (name) => {
    expect(modelKey(name)).toBe('claude-haiku-4.5');
  });

  it('tells models apart that are two', () => {
    const names = [
      'claude-haiku-4-5',
      'claude-haiku-5-5',
      'claude-sonnet-4-5',
      'gpt-5.6-sol',
      'gpt-5.6-luna',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ];
    expect(new Set(names.map(modelKey)).size).toBe(names.length);
  });

  it('knows a release dated the other way', () => {
    expect(modelKey('gpt-5.5-2026-04-12')).toBe(modelKey('openai/gpt-5.5'));
  });
});
