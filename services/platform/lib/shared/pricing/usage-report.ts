/**
 * What one piece of work used, per model: a managed turn (its subagents may
 * run on another model than the agent itself), a request through the model
 * endpoints, an automation's `llm` step. It is kept on the work's op row
 * (`app.sandbox_session_ops.usage_report`) until its spend is booked, so a
 * settlement that has to be tried again books the same figures.
 */

import { z } from 'zod/v4';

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

/** The work's tokens, whichever model used them. */
export function totalUsage(report: UsageReport): TokenCounts {
  return report.models.reduce<TokenCounts>(addTokenCounts, {
    inputTokens: 0,
    outputTokens: 0,
  });
}

export function isEmptyUsage(usage: TokenCounts): boolean {
  return usage.inputTokens + usage.outputTokens === 0;
}

/** The counts alone, without what names or prices them. */
export function countsOf(usage: ModelUsage): TokenCounts {
  return addTokenCounts(usage, { inputTokens: 0, outputTokens: 0 });
}
