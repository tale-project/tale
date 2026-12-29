import { describe, expect, it, vi } from 'vitest';

import {
  countsOf,
  isEmptyUsage,
  readUsageReport,
  storedUsageReport,
  totalUsage,
} from './usage-report';

describe('a usage report on an op row', () => {
  it('keeps whole counts per model, and neither single calls nor costs', () => {
    const stored = storedUsageReport({
      models: [
        {
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          inputTokens: 1_000.4,
          outputTokens: -3,
          cachedInputTokens: 600,
          costCents: 12,
          calls: [{ inputTokens: 1_000, outputTokens: 0 }],
        },
        { inputTokens: 5, outputTokens: 6 },
      ],
      estimated: true,
    });
    expect(stored).toEqual({
      models: [
        {
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          inputTokens: 1_000,
          outputTokens: 0,
          cachedInputTokens: 600,
        },
        { inputTokens: 5, outputTokens: 6 },
      ],
      estimated: true,
    });
    // It reads back as it was written.
    expect(readUsageReport(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

  it('is no report when the row has none, and says so when it cannot be read', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(readUsageReport(null)).toBeUndefined();
    expect(readUsageReport(undefined)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(readUsageReport({ models: 'many' })).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('a report’s counts', () => {
  it('add up over its models, a share only where one knows it', () => {
    const report = {
      models: [
        { model: 'a', inputTokens: 100, outputTokens: 10, reasoningTokens: 4 },
        { model: 'b', inputTokens: 50, outputTokens: 5 },
      ],
    };
    expect(totalUsage(report)).toEqual({
      inputTokens: 150,
      outputTokens: 15,
      reasoningTokens: 4,
    });
    expect(totalUsage({ models: [] })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it('stand without what names or prices them', () => {
    expect(
      countsOf({
        provider: 'openai',
        model: 'gpt-5.6-sol',
        inputTokens: 7,
        outputTokens: 1,
        cachedInputTokens: 2,
        costCents: 3,
      }),
    ).toEqual({ inputTokens: 7, outputTokens: 1, cachedInputTokens: 2 });
    expect(isEmptyUsage({ inputTokens: 0, outputTokens: 0 })).toBe(true);
    expect(isEmptyUsage({ inputTokens: 0, outputTokens: 1 })).toBe(false);
  });
});
