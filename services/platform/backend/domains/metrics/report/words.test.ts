// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHAT_ERROR_CODES } from '../../../../lib/shared/chat-errors.ts';
import { USAGE_SOURCES } from '../../../../lib/shared/constants/usage.ts';
import {
  METRICS_FACETS,
  USAGE_BILLINGS,
} from '../../../../lib/shared/metrics-filter.ts';
import {
  chatCards,
  chatCharts,
  chatTables,
} from '../../../../lib/shared/metrics-views/chats.ts';
import {
  overviewCards,
  troublesOf,
} from '../../../../lib/shared/metrics-views/overview.ts';
import {
  deliveryCards,
  deliveryChart,
  projectCards,
  projectCharts,
  projectTable,
} from '../../../../lib/shared/metrics-views/projects.ts';
import {
  agentRunCards,
  automationRunCards,
  runCharts,
  runTables,
} from '../../../../lib/shared/metrics-views/runs.ts';
import type { MetricsNames } from '../../../../lib/shared/metrics-views/types.ts';
import {
  priceNote,
  usageCards,
  usageCharts,
  usageNotes,
  usageTables,
} from '../../../../lib/shared/metrics-views/usage.ts';
import {
  CHATS,
  PROJECT,
  PROJECTS,
  RUNS,
  USAGE,
} from '../../../../tests/utils/metrics.ts';
import { messageCatalog } from '../../../core/i18n/catalog.ts';
import { reportLocale, reportWords } from './words.ts';

const LOCALES = ['en', 'de', 'de-CH', 'fr'] as const;
const names: MetricsNames = {
  provider: (slug) => (slug === 'openai' ? 'OpenAI' : slug),
  runtime: (slug) => (slug === 'claude-code' ? 'Claude Code' : slug),
};

let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('the words of the metrics, on the pages and in the report [MET-R7]', () => {
  it.each(LOCALES)(
    'say everything a page can show in %s, with every value filled in',
    (locale) => {
      const words = reportWords(locale);
      const shown = {
        overview: overviewCards(words, {
          usage: USAGE,
          chats: CHATS,
          runs: RUNS,
          projects: PROJECTS,
        }),
        troubles: troublesOf(words, { runs: RUNS, chats: CHATS }, 10),
        usage: [
          usageCards(words, USAGE),
          usageCharts(words, USAGE.series),
          usageTables(words, USAGE, { filter: {}, names }),
          usageNotes(words, { ...USAGE, olderUsage: { detailedSince: null } }),
          usageNotes(words, {
            ...USAGE,
            olderUsage: { detailedSince: '2026-12-01' },
          }),
          priceNote(words, USAGE.prices),
          priceNote(words, { ...USAGE.prices, failed: true }),
          priceNote(words, {
            ...USAGE.prices,
            capturedAt: null,
            automatic: false,
          }),
        ],
        chats: [
          chatCards(words, CHATS),
          chatCards(words, { ...CHATS, guardrails: null }),
          chatCharts(words, CHATS),
          chatTables(words, CHATS, names),
        ],
        runs: [
          agentRunCards(words, RUNS.agents),
          automationRunCards(words, RUNS.automations ?? undefined),
          runCharts(words, RUNS),
          runTables(words, RUNS, names),
        ],
        projects: [
          deliveryCards(words, PROJECTS.summary, PROJECTS.previous),
          deliveryChart(words, PROJECTS.series),
          projectTable(words, PROJECTS),
          projectCards(words, PROJECT),
          projectCharts(words, PROJECT),
        ],
      };
      // A text that is missing warns and shows its key; a value that is
      // missing leaves its placeholder.
      expect(warned).not.toHaveBeenCalled();
      const texts: string[] = [];
      JSON.stringify(shown, (_key, value: unknown) => {
        if (typeof value === 'string') texts.push(value);
        return value;
      });
      expect(texts.length).toBeGreaterThan(300);
      expect(texts.filter((text) => /[{}]/u.test(text))).toEqual([]);
    },
  );

  it.each(['en', 'de', 'fr'])(
    'name every source, billing, facet and reason in %s, and none that is gone',
    (locale) => {
      const metrics = messageCatalog(locale).metrics as Record<
        string,
        Record<string, unknown>
      >;
      const keys = (value: unknown) =>
        Object.keys(value as object).toSorted((a, b) => a.localeCompare(b));
      const sorted = (values: readonly string[]) =>
        values.toSorted((a, b) => a.localeCompare(b));
      expect(keys(metrics.sources)).toEqual(
        sorted([...USAGE_SOURCES, 'unknown']),
      );
      expect(keys(metrics.billing)).toEqual(sorted(USAGE_BILLINGS));
      expect(keys(metrics.filter?.facets)).toEqual(sorted(METRICS_FACETS));
      expect(keys(metrics.chats?.errors)).toEqual(sorted(CHAT_ERROR_CODES));
    },
  );

  it('answer in the nearest language there is', () => {
    expect(reportLocale('de-CH')).toBe('de-CH');
    expect(reportLocale('de-DE')).toBe('de');
    expect(reportLocale('fr-CA')).toBe('fr');
    expect(reportLocale('pt-BR')).toBe('en');
    expect(reportLocale('not a locale')).toBe('en');
  });

  it('warn about a text that is missing instead of failing the report', () => {
    expect(reportWords('de').t('nothing.like.this')).toBe(
      'metrics.nothing.like.this',
    );
    expect(warned).toHaveBeenCalledOnce();
  });

  it('take a task’s status and a guardrail by the names the app has for them', () => {
    const { named } = reportWords('de');
    expect(named('taskStatus', 'in_review')).toBe('In Prüfung');
    expect(named('guardrail', 'pii')).toBe('PII');
    expect(named('guardrailEvent', 'blocked')).toBe('Blockiert');
    // One the app has no word for is shown as it is stored.
    expect(named('guardrail', 'new_filter')).toBe('new_filter');
  });
});
