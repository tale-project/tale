// @vitest-environment node

import { readFileSync } from 'node:fs';

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';

import type { MetricsFilter } from '../../../../lib/shared/metrics-filter.ts';
import {
  CHATS,
  PREVIOUS,
  PROJECT,
  PROJECTS,
  RANGE,
  RUNS,
  USAGE,
  usageFigures,
} from '../../../../tests/utils/metrics.ts';
import { axisSteps, TONES } from './chart.ts';
import { printReport, sectionsFor, type ReportInput } from './index.ts';
import { fontFiles, textRuns, unpackWoff } from './letters.ts';

const NAMES: ReportInput['filterNames'] = {
  team: new Map([['team-growth', 'Growth']]),
  provider: new Map([
    ['openai', 'OpenAI'],
    ['anthropic', 'Anthropic'],
  ]),
  runtime: new Map([['claude-code', 'Claude Code']]),
};

const EVERYTHING: ReportInput = {
  organization: 'Northlight Labs',
  range: RANGE,
  filter: {},
  filterNames: NAMES,
  sections: ['usage', 'chats', 'runs', 'projects'],
  data: {
    usage: USAGE,
    chats: CHATS,
    runs: RUNS,
    projects: PROJECTS,
    project: null,
  },
  locale: 'en',
  now: Date.UTC(2026, 11, 30, 15),
};

/** What a reader finds in the document, page by page: its words in the order
 * they are drawn, and what a screen reader is told about them. */
async function read(input: Partial<ReportInput> = {}) {
  const pdf = await printReport({ ...EVERYTHING, ...input });
  const document = await getDocument({
    data: new Uint8Array(pdf),
    verbosity: 0,
  }).promise;
  const pages: string[] = [];
  const roles = new Set<string>();
  const alts: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const { role, alt, children } = node as {
      role?: string;
      alt?: string;
      children?: unknown[];
    };
    if (role !== undefined) roles.add(role);
    if (alt !== undefined) alts.push(alt);
    children?.forEach(visit);
  };
  for (let number = 1; number <= document.numPages; number += 1) {
    const page = await document.getPage(number);
    const { items } = await page.getTextContent();
    pages.push(
      items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .replace(/\s+/gu, ' '),
    );
    visit(await page.getStructTree());
  }
  const { info } = await document.getMetadata();
  return {
    pages,
    text: pages.join('\n'),
    roles,
    alts,
    info: info as Record<string, unknown>,
    marked: (await document.getMarkInfo())?.Marked,
  };
}

describe('the PDF report [MET-R6]', () => {
  it('says whose it is, of which days, compared with which, and what it covers', async () => {
    const { pages, info } = await read();
    const [cover = ''] = pages;
    expect(cover).toContain('Northlight Labs');
    expect(cover).toContain('Metrics report');
    expect(cover).toMatch(
      /Dec 29 – 30, 2026, compared with Dec 27 – 28, 2026/u,
    );
    expect(cover).toContain('The report covers the whole organization');
    expect(String(info.Title).replace(/\s/gu, ' ')).toBe(
      'Metrics report · Northlight Labs · Dec 29 – 30, 2026',
    );
    // Every page names the document and its own place in it.
    pages.forEach((page, index) => {
      expect(page).toContain(`Page ${index + 1} of ${pages.length}`);
      expect(page).toContain('Northlight Labs · Metrics report');
    });
    expect(PREVIOUS.from).toBe('2026-12-27');
  });

  it('prints every part with the figures its page shows', async () => {
    const { text } = await read();
    for (const heading of ['Overview', 'Usage', 'Chats', 'Runs', 'Projects']) {
      expect(text).toContain(heading);
    }
    // A figure with the one of the days before it.
    expect(text).toContain('1,234,567');
    expect(text).toContain('1,000,000 before');
    for (const name of [
      'Growth',
      'Deleted team',
      'Claude Code',
      'OpenAI',
      'gpt-4o-mini-tts',
      'Rate limited',
      'PII: Detected',
      'weekly-report',
      'Website relaunch',
    ]) {
      expect(text, name).toContain(name);
    }
    expect(text).toContain('OpenRouter has no price for 215,000 tokens');
  });

  it('names the filter by what people call its values', async () => {
    const { pages } = await read({
      filter: {
        team: ['team-growth', 'team-gone'],
        provider: ['openai'],
        source: ['agent'],
        billing: ['subscription'],
      },
      sections: ['usage'],
    });
    const [cover = ''] = pages;
    expect(cover).toContain('Team: Growth, Deleted team');
    expect(cover).toContain('Source: Agents on tasks');
    expect(cover).toContain('AI provider: OpenAI');
    expect(cover).toContain('Billing: Subscription or device sign-in');
  });

  it('starts a report of one part with that part, without an overview', async () => {
    const { text } = await read({
      sections: ['chats'],
      data: { ...EVERYTHING.data, usage: null, runs: null, projects: null },
    });
    expect(text).toContain('Chats');
    expect(text).not.toContain('Overview');
    expect(text).not.toContain('Usage');
  });

  it('prints one project as its own page does, with a word that its history is cut', async () => {
    const { text, alts } = await read({
      sections: ['projects'],
      filter: { project: ['project-site'] },
      data: {
        usage: null,
        chats: null,
        runs: null,
        projects: null,
        project: PROJECT,
      },
    });
    expect(text).toContain('Website relaunch');
    expect(text).toContain('People stepped in');
    expect(text).toContain("This project's history is longer");
    expect(alts.some((alt) => alt.includes('Open tasks'))).toBe(true);
  });

  it('is tagged for screen readers: headings, lists, tables with their headers, and a text for every chart', async () => {
    const { roles, alts, marked } = await read();
    expect(marked).toBe(true);
    for (const role of ['H1', 'H2', 'H3', 'L', 'Table', 'TR', 'TH', 'TD']) {
      expect(roles, role).toContain(role);
    }
    expect(alts.length).toBeGreaterThanOrEqual(8);
    expect(alts).toContainEqual(
      expect.stringMatching(
        /^Usage over time: Tokens, per day: New input [\d,]+, Input from cache [\d,]+, Output [\d,]+$/u,
      ),
    );
  });

  it.each([
    ['de', 'Metrik-Bericht', 'Seite 1 von', '1.234.567'],
    [
      'de-CH',
      'Metrik-Bericht',
      'Seite 1 von',
      // A typographic apostrophe up to CLDR 47, a straight one from 48 on.
      new Intl.NumberFormat('de-CH').format(1_234_567),
    ],
    ['fr', 'Rapport de métriques', 'Page 1 sur', '1 234 567'],
  ] as const)('speaks %s', async (locale, title, page, tokens) => {
    const { text } = await read({ locale });
    expect(text).toContain(title);
    expect(text).toContain(page);
    expect(text.replace(/\s/gu, ' ')).toContain(tokens);
    expect(text).not.toMatch(/metrics\.|[{}]/u);
  });

  it('repeats a long table’s header on every page and says how many rows it left out', async () => {
    const teams = Array.from({ length: 60 }, (_, index) => ({
      teamId: `team-${index}`,
      name: `Team number ${index}`,
      ...usageFigures(1_000 - index, 10),
    }));
    const { pages, text } = await read({
      sections: ['usage'],
      data: { ...EVERYTHING.data, usage: { ...USAGE, teams } },
    });
    expect(text).toContain('Team number 24');
    expect(text).not.toContain('Team number 25');
    expect(text).toContain('35 more rows are in Tale and in the API.');
    expect(
      pages.filter((page) => /Team .*Tokens/u.test(page)).length,
    ).toBeGreaterThan(1);
  });

  it('cuts a name that is too long and keeps every figure', async () => {
    const name = 'A very long team name that goes on and on '.repeat(4);
    const { text } = await read({
      sections: ['usage'],
      data: {
        ...EVERYTHING.data,
        usage: {
          ...USAGE,
          teams: [{ teamId: 't', name, ...usageFigures(4_321, 10) }],
        },
      },
    });
    expect(text).toContain('A very long team name');
    expect(text).not.toContain(name.trim());
    expect(text).toContain('…');
    expect(text).toContain('4,321');
  });

  it('prints names in Greek, Cyrillic and every Latin language, and says so when a letter is missing', async () => {
    const named = (name: string) => ({
      sections: ['usage' as const],
      data: {
        ...EVERYTHING.data,
        usage: {
          ...USAGE,
          teams: [{ teamId: 't', name, ...usageFigures(10, 10) }],
        },
      },
    });
    const european = await read(named('Łódź Αθήνα Киев Đà Nẵng'));
    expect(european.text.replace(/\s/gu, '')).toContain('ŁódźΑθήναКиевĐàNẵng');
    expect(european.text).not.toContain('letters its font cannot print');
    const chinese = await read(named('客户支持 🚀'));
    expect(chinese.text).toContain('????');
    expect(chinese.text).toContain('letters its font cannot print');
  });

  it('prints an organization that has nothing yet', async () => {
    const none = usageFigures(0, 0);
    const { pages, text } = await read({
      sections: ['usage'],
      data: {
        ...EVERYTHING.data,
        usage: {
          ...USAGE,
          summary: {
            ...none,
            requests: 0,
            activeUsers: 0,
            subscriptionTokens: 0,
            subscriptionListCostCents: 0,
            unpricedTokens: 0,
            estimatedTokens: 0,
          },
          previous: { ...none, requests: 0, activeUsers: 0 },
          series: USAGE.series.map(({ day }) =>
            Object.assign({ day }, none, { requests: 0 }),
          ),
          teams: [],
          projects: [],
          people: [],
          sources: [],
          providers: [],
          models: [],
          voiceModels: [],
          assistants: [],
        },
      },
    });
    expect(pages).toHaveLength(1);
    expect(text).toContain(
      'No AI usage was recorded for these days and this filter.',
    );
  });
});

describe('the parts a filter leaves [MET-R6]', () => {
  const all = ['usage', 'chats', 'runs', 'projects'] as const;
  const leftOut = (filter: MetricsFilter) => sectionsFor(all, filter).leftOut;

  it('are the ones it can narrow, when several were asked for', () => {
    expect(leftOut({ team: ['a'], provider: ['openai'] })).toEqual([
      'projects',
    ]);
    expect(leftOut({ runtime: ['codex'] })).toEqual(['chats', 'projects']);
    expect(leftOut({ project: ['p'] })).toEqual([]);
  });

  it('are named in the report, with the filter that does not fit them', async () => {
    const { pages } = await read({ filter: { billing: ['metered'] } });
    expect(pages[0]).toContain(
      'Not in this report, because the filter by Billing does not apply to them: Chats, Runs, Projects',
    );
  });

  it('are the one that was asked for by itself, with a word that the filter does not fit', async () => {
    expect(sectionsFor(['projects'], { provider: ['openai'] })).toEqual({
      shown: ['projects'],
      leftOut: [],
    });
    const { text } = await read({
      sections: ['projects'],
      filter: { provider: ['openai'] },
      data: { ...EVERYTHING.data, usage: null, chats: null, runs: null },
    });
    expect(text).toContain("can't be filtered by these");
  });
});

describe('how the report is set', () => {
  it('takes each letter from the file that has it, and drops only what decorates', () => {
    const whole = (text: string) =>
      textRuns(text, 'regular')
        .runs.map((run) => run.text)
        .join('');
    expect(textRuns('Łódź', 'regular').runs.map((run) => run.font)).toEqual([
      'latin-ext-regular',
      'latin-regular',
      'latin-ext-regular',
    ]);
    // A narrow no-break space is a space: the font has none.
    expect(whole('1\u202f234 €')).toBe('1\u00a0234 €');
    expect(whole('🚀 Launch ❤️')).toBe('Launch');
    expect(textRuns('🚀 Launch', 'regular').complete).toBe(true);
    expect(whole('客户 A')).toBe('?? A');
    expect(textRuns('客户 A', 'regular').complete).toBe(false);
  });

  it('unpacks its fonts into files a document takes as they are', () => {
    for (const { data } of [...fontFiles('regular'), ...fontFiles('strong')]) {
      // TrueType, every table inside the file.
      expect(data.readUInt32BE(0)).toBe(0x00010000);
      const tables = data.readUInt16BE(4);
      expect(tables).toBeGreaterThan(8);
      for (let index = 0; index < tables; index += 1) {
        const entry = 12 + index * 16;
        const [offset, length] = [8, 12].map((field) =>
          data.readUInt32BE(entry + field),
        ) as [number, number];
        expect(offset % 4).toBe(0);
        expect(offset + length).toBeLessThanOrEqual(data.length);
      }
    }
    expect(() => unpackWoff(Buffer.from('wOF2, as it happens'))).toThrow(
      'not a WOFF font',
    );
  });

  it.each([
    [7, true, [0, 2, 4, 6, 8]],
    [1, true, [0, 1]],
    [0, true, [0, 1]],
    [4_567_890, true, [0, 2_000_000, 4_000_000, 6_000_000]],
    [100, true, [0, 25, 50, 75, 100]],
    [0.8, false, [0, 0.2, 0.4, 0.6000000000000001, 0.8]],
  ])('climbs an axis to %d in round steps', (largest, isWhole, steps) => {
    expect(axisSteps(largest, isWhole)).toEqual(steps);
  });

  it('paints the charts in the light theme’s own colors', () => {
    const css = readFileSync(
      new URL('../../../../../../packages/ui/src/globals.css', import.meta.url),
      'utf8',
    );
    // The first of each is `:root`, the light theme.
    const hex = (token: string): string => {
      const found = new RegExp(
        `--${token}: ([\\d.]+) ([\\d.]+)% ([\\d.]+)%;`,
      ).exec(css);
      const [h = 0, s = 0, l = 0] = (found ?? []).slice(1).map(Number);
      const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
      const channel = (n: number) => {
        const k = (n + h / 30) % 12;
        const value = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(value * 255)
          .toString(16)
          .padStart(2, '0');
      };
      return `#${channel(0)}${channel(8)}${channel(4)}`;
    };
    expect(TONES).toEqual({
      success: hex('chart-success'),
      failure: hex('chart-failure'),
      warning: hex('chart-warning'),
      neutral: hex('chart-neutral'),
      primary: hex('chart-primary'),
      first: hex('chart-1'),
      second: hex('chart-2'),
      third: hex('chart-3'),
      fourth: hex('chart-4'),
    });
  });
});
