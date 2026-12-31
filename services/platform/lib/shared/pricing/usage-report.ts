/**
 * What one piece of work used, per model: a managed turn (its subagents may
 * run on another model than the agent itself), a request through the model
 * endpoints, an automation's `llm` step. It is kept on the work's op row
 * (`app.sandbox_session_ops.usage_report`) until its spend is booked, so a
 * settlement that has to be tried again books the same figures.
 */

import { z } from 'zod/v4';

import { modelKey } from './model-key';
import { addTokenCounts, type TokenCounts } from './token-cost';

/** Whole and never below zero, whatever a harness prints. */
const count = z.number().transform((value) => Math.max(0, Math.round(value)));

export const tokenCountsSchema = z.object({
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count.optional(),
  cacheWriteInputTokens: count.optional(),
  cacheWrite1hInputTokens: count.optional(),
  reasoningTokens: count.optional(),
});

export const modelUsageSchema = tokenCountsSchema.extend({
  /** The provider and the model as its catalog names it. Left out, the
   * op's own. */
  provider: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(300).optional(),
});

const usageReportSchema = z.object({
  models: z.array(modelUsageSchema).max(200),
  estimated: z.literal(true).optional(),
});

/** One model's share of the work. */
export interface ModelUsage extends TokenCounts {
  provider?: string;
  model?: string;
  /** The calls the counts add up, where the source knows them: each is
   * priced at its own prompt's length. Not kept on the op row. */
  calls?: readonly TokenCounts[];
  /** What the calls cost, in cents, where the source says so. Not kept. */
  costCents?: number;
}

export interface UsageReport {
  models: ModelUsage[];
  /** Some of the counts are the platform's own. */
  estimated?: true;
}

/** A report as an op row keeps it: whole counts, no single calls. */
export function storedUsageReport(report: UsageReport): UsageReport {
  return usageReportSchema.parse(report);
}

/** A report read back from an op row; `undefined` for none, or one this
 * release cannot read. */
export function readUsageReport(value: unknown): UsageReport | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = usageReportSchema.safeParse(value);
  if (!parsed.success) {
    console.warn(
      '[usage] an op row carries a usage report that cannot be read; its counts are left out:',
      parsed.error.issues[0]?.message,
    );
    return undefined;
  }
  return parsed.data;
}

const NOTHING: TokenCounts = { inputTokens: 0, outputTokens: 0 };

/** The work's tokens, whichever model used them. */
export function totalUsage(report: UsageReport): TokenCounts {
  return report.models.reduce<TokenCounts>(addTokenCounts, NOTHING);
}

export function isEmptyUsage(usage: TokenCounts): boolean {
  return usage.inputTokens + usage.outputTokens === 0;
}

/** The counts alone, without what names or prices them. */
export function countsOf(usage: ModelUsage): TokenCounts {
  return addTokenCounts(usage, NOTHING);
}

/** How many tokens a list of models adds up to: which of two accounts of the
 * same work is the fuller one. */
export function tokensIn(models: readonly TokenCounts[]): number {
  return models.reduce(
    (sum, usage) => sum + usage.inputTokens + usage.outputTokens,
    0,
  );
}

/** What two entries of one model share, whichever name each source gave it
 * (`model-key.ts`). Empty for the op's own model, left unnamed. */
export function modelKeyOf(usage: ModelUsage): string {
  return usage.model === undefined ? '' : modelKey(usage.model);
}

/** These counts, under the model an entry names. */
function named(
  { provider, model }: ModelUsage,
  counts: TokenCounts,
): ModelUsage {
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...counts,
  };
}

/** One entry per model, under the first name and provider it came with. */
export function mergeModels(models: readonly ModelUsage[]): ModelUsage[] {
  const byKey = new Map<string, ModelUsage>();
  for (const usage of models) {
    const key = modelKeyOf(usage);
    const known = byKey.get(key);
    byKey.set(
      key,
      known === undefined
        ? named(usage, countsOf(usage))
        : named(known, addTokenCounts(known, usage)),
    );
  }
  return [...byKey.values()];
}

/** One set of counts without what another holds, never below zero. A share of
 * which nothing is left is no share. */
function less(from: TokenCounts, counted: TokenCounts): TokenCounts {
  const rest: TokenCounts = {
    inputTokens: Math.max(0, from.inputTokens - counted.inputTokens),
    outputTokens: Math.max(0, from.outputTokens - counted.outputTokens),
  };
  for (const share of [
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'cacheWrite1hInputTokens',
    'reasoningTokens',
  ] as const) {
    const left = (from[share] ?? 0) - (counted[share] ?? 0);
    if (left > 0) rest[share] = left;
  }
  return rest;
}

/**
 * What a running total holds beyond what of it was counted, model by model.
 * Every counted call is in the total, so what stands there under no name the
 * two share — a harness that gives one figure for all its models, an alias —
 * comes off whatever is left, the largest first: a model may then be named
 * wrongly, but nothing is counted twice.
 */
export function usageBeyond(
  total: readonly ModelUsage[],
  counted: readonly ModelUsage[],
): ModelUsage[] {
  const known = new Map(
    mergeModels(counted).map((usage) => [modelKeyOf(usage), usage]),
  );
  const rests = mergeModels(total)
    .map((usage) => {
      const own = known.get(modelKeyOf(usage));
      known.delete(modelKeyOf(usage));
      return { usage, left: less(usage, own ?? NOTHING) };
    })
    .toSorted((a, b) => tokensIn([b.left]) - tokensIn([a.left]));
  for (const stray of known.values()) {
    let open: TokenCounts = stray;
    for (const rest of rests) {
      const left = less(rest.left, open);
      open = less(open, rest.left);
      rest.left = left;
    }
  }
  return rests.flatMap(({ usage, left }) =>
    isEmptyUsage(left) ? [] : [named(usage, left)],
  );
}
