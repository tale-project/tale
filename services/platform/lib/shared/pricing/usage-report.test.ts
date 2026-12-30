import { describe, expect, it, vi } from 'vitest';

import {
  countsOf,
  isEmptyUsage,
  mergeModels,
  readUsageReport,
  storedUsageReport,
  tokensIn,
  totalUsage,
  usageBeyond,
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

describe('a running total', () => {
  const used = (inputTokens: number, model?: string) => ({
    ...(model !== undefined ? { model } : {}),
    inputTokens,
    outputTokens: inputTokens / 10,
  });

  it('knows a model by each of its names, and keeps the first', () => {
    const merged = mergeModels([
      { provider: 'openrouter', ...used(100, 'anthropic/claude-haiku-4.5') },
      { ...used(50, 'claude-haiku-4-5-20251001'), cachedInputTokens: 40 },
      used(7),
    ]);
    expect(merged).toEqual([
      {
        provider: 'openrouter',
        model: 'anthropic/claude-haiku-4.5',
        inputTokens: 150,
        outputTokens: 15,
        cachedInputTokens: 40,
      },
      used(7),
    ]);
    expect(tokensIn(merged)).toBe(150 + 15 + 7.7);
  });

  it('is worth what it holds beyond what was counted, model by model', () => {
    expect(
      usageBeyond(
        [
          {
            ...used(500, 'sonnet'),
            cachedInputTokens: 400,
            reasoningTokens: 5,
          },
          used(300, 'haiku'),
          used(80, 'opus'),
        ],
        [
          { ...used(200, 'sonnet'), cachedInputTokens: 400 },
          // As far as it goes: a total that was started over says less.
          used(900, 'haiku'),
        ],
      ),
    ).toEqual([
      { ...used(300, 'sonnet'), reasoningTokens: 5 },
      used(80, 'opus'),
    ]);
  });

  it('never counts a call again that it holds under another name', () => {
    const total = [used(1_000, 'large'), used(100, 'small')];
    // Nobody knows which it was: the largest first, then the next.
    expect(usageBeyond(total, [used(400, 'alias')])).toEqual([
      used(600, 'large'),
      used(100, 'small'),
    ]);
    expect(usageBeyond(total, [used(1_050, 'alias')])).toEqual([
      used(50, 'small'),
    ]);
    expect(usageBeyond(total, [used(5_000, 'alias')])).toEqual([]);
    // One figure for whatever ran, and one for what was counted.
    expect(usageBeyond([used(900)], [used(200, 'a'), used(300, 'b')])).toEqual([
      used(400),
    ]);
  });
});
