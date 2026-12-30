import { describe, expect, it } from 'vitest';

import {
  CHATS,
  PROJECT,
  PROJECTS,
  RUNS,
  USAGE,
  usageFigures,
} from '../../../tests/utils/metrics.ts';
import { metricsFormat } from '../metrics-format.ts';
import { chatCards, chatCharts, chatTables } from './chats.ts';
import { overviewCards, troublesOf } from './overview.ts';
import { projectCards, projectCharts, projectTable } from './projects.ts';
import {
  agentRunCards,
  automationRunCards,
  runCharts,
  runTables,
} from './runs.ts';
import {
  isComparable,
  isEmptyChart,
  type MetricsCard,
  type MetricsNames,
  type MetricsTableView,
  type MetricsWords,
} from './types.ts';
import { usageCards, usageCharts, usageTables } from './usage.ts';

/** Texts as their keys, so what is tested is which one is said, and of what. */
const words: MetricsWords = {
  t: (key, values) =>
    values === undefined ? key : `${key} ${Object.values(values).join('|')}`,
  named: (_kind, value) => `<${value}>`,
  format: metricsFormat('en'),
};
const names: MetricsNames = {
  provider: (slug) => slug.toUpperCase(),
  runtime: (slug) => slug.toUpperCase(),
};
const usage = (filter = {}) => usageTables(words, USAGE, { filter, names });

function tableNamed(
  tables: readonly MetricsTableView[],
  value: string,
): MetricsTableView {
  const table = tables.find((entry) => entry.value === value);
  if (table === undefined) throw new Error(`no table ${value}`);
  return table;
}

function cardNamed(cards: readonly MetricsCard[], id: string): MetricsCard {
  const card = cards.find((entry) => entry.id === id);
  if (card === undefined) throw new Error(`no card ${id}`);
  return card;
}

describe('what the usage page shows', () => {
  it('compares each figure with the days before, colored only where a way is the good one', () => {
    const cards = usageCards(words, USAGE);
    expect(cards.map((card) => card.id)).toEqual([
      'tokens',
      'cost',
      'listCost',
      'requests',
      'cached',
      'people',
    ]);
    expect(cardNamed(cards, 'cost')).toMatchObject({
      value: '$21.54',
      change: {
        value: 2_154,
        previous: 1_024,
        better: 'less',
        before: '$10.24',
      },
    });
    // More tokens are neither good nor bad.
    expect(cardNamed(cards, 'tokens').change).not.toHaveProperty('better');
    expect(cardNamed(cards, 'listCost').detail).toBe(
      'usage.cards.subscriptionDetail $48.55',
    );
  });

  it('keeps its cards while there is nothing to show in them yet', () => {
    const cards = usageCards(words, undefined);
    expect(cards).toHaveLength(6);
    expect(cardNamed(cards, 'tokens')).toMatchObject({
      value: '0',
      change: { value: 0, previous: undefined },
    });
  });

  it('splits the input into the parts that cost different prices', () => {
    const [tokens] = usageCharts(words, USAGE.series);
    const [first] = tokens.bars('day');
    const { inputTokens, cachedInputTokens, outputTokens } = usageFigures(
      600_000,
      0,
    );
    expect(first).toMatchObject({
      day: '2026-12-29',
      newInput: inputTokens - cachedInputTokens,
      cachedInput: cachedInputTokens,
      output: outputTokens,
    });
    expect(tokens.series.map((series) => series.stackId)).toEqual([
      'tokens',
      'tokens',
      'tokens',
    ]);
  });

  it('has a table for whoever and whatever used it, each row narrowing the page to itself', () => {
    const tables = usage();
    expect(tables.map((table) => table.value)).toEqual([
      'team',
      'project',
      'person',
      'provider',
      'model',
      'source',
      'agent',
      'voice',
    ]);
    const teams = tableNamed(tables, 'team');
    expect(teams.rows.map(({ name, narrows }) => [name, narrows])).toEqual([
      ['Growth', { team: 'team-growth' }],
      ['filter.gone.team', { team: 'team-gone' }],
      // What no filter names narrows nothing.
      ['usage.tabs.team.none', undefined],
    ]);
    const people = tableNamed(tables, 'person');
    expect(people.rows.map(({ name, detail }) => [name, detail])).toEqual([
      ['Ada', undefined],
      ['usage.tabs.person.automations', undefined],
      ['key-team', 'usage.keys.team Growth'],
      ['key-project', 'usage.keys.project Website relaunch'],
      ['key-organization', 'usage.keys.organization'],
    ]);
    // A source on a runtime sets both; one without clears the runtime.
    expect(
      tableNamed(tables, 'source').rows.map(({ detail, narrows }) => [
        detail,
        narrows,
      ]),
    ).toEqual([
      ['CLAUDE-CODE', { source: 'agent', runtime: 'claude-code' }],
      [undefined, { source: 'chat', runtime: undefined }],
      [undefined, undefined],
    ]);
    // An assistant that is none is listed and cannot be filtered by.
    expect(
      tableNamed(tables, 'agent').rows.map(({ name, narrows }) => [
        name,
        narrows?.agent,
      ]),
    ).toEqual([
      ['usage.assistants.chat', 'assistant'],
      ['Content editor', 'agent-1'],
      ['usage.assistants.api', undefined],
      ['usage.assistants.transcription', undefined],
      ['usage.assistants.voice', undefined],
      ['usage.assistants.knowledge', undefined],
    ]);
  });

  it('draws a row by its worth at OpenRouter’s prices, so subscriptions compare', () => {
    const { rows } = tableNamed(usage(), 'provider');
    expect(rows.map((row) => row.share)).toEqual([1, 2_154 / 4_855]);
  });

  it('leaves out the table of what it is narrowed to, but for the sources', () => {
    const values = (filter: object) => usage(filter).map((row) => row.value);
    expect(values({ team: ['team-growth'] })).not.toContain('team');
    expect(values({ team: ['team-growth', 'team-gone'] })).toContain('team');
    expect(values({ provider: ['openai'] })).not.toContain('provider');
    expect(values({ source: ['agent'] })).toContain('source');
  });

  it('has a table of voices only where something was read aloud', () => {
    const silent = usageTables(
      words,
      { ...USAGE, voiceModels: [] },
      { filter: {}, names },
    );
    expect(silent.map((table) => table.value)).not.toContain('voice');
  });
});

describe('what the chats page shows', () => {
  it('counts a failed or withheld reply as a reply, and draws the rest as what went well', () => {
    const [replies] = chatCharts(words, {
      series: [
        {
          day: '2026-12-30',
          replies: 10,
          failed: 2,
          blocked: 1,
          helpful: 0,
          notHelpful: 0,
        },
      ],
      guardrails: null,
    });
    expect(replies.bars('day')).toEqual([
      { day: '2026-12-30', ok: 7, failed: 2, blocked: 1 },
    ]);
  });

  it('says that guardrails cannot be narrowed to a model instead of showing everybody’s', () => {
    const narrowed = { ...CHATS, guardrails: null };
    const card = cardNamed(chatCards(words, narrowed), 'guardrails');
    expect(card).toMatchObject({
      value: '—',
      detail: 'chats.cards.guardrailsNotFiltered',
    });
    expect(card).not.toHaveProperty('change');
    expect(chatCharts(words, narrowed).map((view) => view.value)).toEqual([
      'replies',
      'ratings',
    ]);
    expect(
      chatTables(words, narrowed, names).map((table) => table.value),
    ).toEqual(['assistants', 'models', 'errors', 'comparisons']);
  });

  it('sorts an assistant nobody rated below the worst rated one', () => {
    const table = tableNamed(chatTables(words, CHATS, names), 'assistants');
    const helpful = table.columns.findIndex(({ id }) => id === 'helpful');
    expect(table.rows.map((row) => row.cells[helpful])).toEqual([
      { text: '90%', sortBy: 0.9 },
      { text: '90%', sortBy: 0.9 },
      { text: '—', sortBy: -1 },
    ]);
  });

  it('names a guardrail and what it did in the app’s own words, with its part of all events', () => {
    const { rows } = tableNamed(chatTables(words, CHATS, names), 'guardrails');
    expect(rows.map(({ name, cells }) => [name, cells[1]?.text])).toEqual([
      ['chats.guardrailEvent <pii>|<detected>', '50%'],
      ['chats.guardrailEvent <chat_filter>|<blocked>', '25%'],
      ['chats.guardrailEvent <moderation_provider>|<step_error>', '25%'],
    ]);
  });

  it('says how many verdicts on one model with itself are not in the table', () => {
    const note = (sameModel: number) =>
      tableNamed(
        chatTables(
          words,
          { ...CHATS, comparisons: { ...CHATS.comparisons, sameModel } },
          names,
        ),
        'comparisons',
      ).note;
    expect(note(2)).toBe(
      'chats.comparisons.note chats.comparisons.sameModel 2',
    );
    expect(note(0)).toBe('chats.comparisons.note');
  });
});

describe('what the runs page shows', () => {
  it('takes the success of the runs that ended on their own', () => {
    // 15 of 18: the one somebody stopped and the one still going say nothing.
    expect(cardNamed(agentRunCards(words, RUNS.agents), 'success').value).toBe(
      '83.3%',
    );
  });

  it('says how many automations’ runs are not over', () => {
    expect(
      cardNamed(
        automationRunCards(words, RUNS.automations ?? undefined),
        'runs',
      ).detail,
    ).toBe('runs.cards.open 2');
  });

  it('has no time limit for an automation’s run', () => {
    const [agents, automations] = runCharts(words, RUNS);
    expect(agents.series.map(({ key }) => key)).toEqual([
      'succeeded',
      'failed',
      'timedOut',
      'other',
    ]);
    expect(automations?.series.map(({ key }) => key)).toEqual([
      'succeeded',
      'failed',
      'other',
    ]);
  });

  it('drops the automations where the filter names something they have none of', () => {
    const narrowed = { ...RUNS, automations: null };
    expect(runCharts(words, narrowed).map((view) => view.value)).toEqual([
      'agents',
    ]);
    expect(
      runTables(words, narrowed, names).map((table) => table.value),
    ).toEqual(['agents', 'runtimes']);
  });

  it('opens an automation from its row, and narrows the page to an agent', () => {
    const tables = runTables(words, RUNS, names);
    expect(tableNamed(tables, 'automations').rows[0]).toMatchObject({
      automation: 'weekly-report',
    });
    expect(tableNamed(tables, 'agents').rows[0]?.narrows).toEqual({
      agent: 'agent-1',
    });
  });
});

describe('what the projects pages show', () => {
  it('has no cycle time and no share where nothing was finished', () => {
    const { rows, columns } = projectTable(words, PROJECTS);
    const old = rows[1];
    expect(old).toMatchObject({ detail: 'projects.archived' });
    const cell = (id: string) =>
      old?.cells[columns.findIndex((column) => column.id === id)]?.text;
    expect(cell('cycle')).toBe('—');
    expect(cell('byAgents')).toBe('—');
  });

  it('shows a bar of several days as the board stood at the end of the last one', () => {
    const board = projectCharts(words, {
      ...PROJECT,
      series: PROJECT.series.map((day, index) => ({
        ...day,
        open: { ...day.open, todo: index },
      })),
    }).find((view) => view.value === 'board');
    expect(board?.bars('week')).toEqual([
      {
        day: '2026-12-28',
        backlog: 1,
        todo: PROJECT.series.length - 1,
        in_progress: 3,
        in_review: 1,
      },
    ]);
  });

  it('leaves a gap in the cycle time where nothing was finished', () => {
    const cycle = projectCharts(words, {
      ...PROJECT,
      series: PROJECT.series.map((day) => ({
        ...day,
        cycleMs: 0,
        cycleCount: 0,
      })),
    }).find((view) => view.value === 'cycle');
    expect(cycle?.bars('day')).toEqual([
      { day: '2026-12-29', hours: null },
      { day: '2026-12-30', hours: null },
    ]);
    expect(cycle && isEmptyChart(cycle, cycle.bars('day'))).toBe(true);
  });

  it('takes how often people stepped in per agent run', () => {
    expect(cardNamed(projectCards(words, PROJECT), 'intervention').value).toBe(
      '25%',
    );
  });
});

describe('what the overview shows', () => {
  const all = { usage: USAGE, chats: CHATS, runs: RUNS, projects: PROJECTS };

  it('has a card per question, with the figure of the page that answers it', () => {
    const cards = overviewCards(words, all);
    expect(cards.map(({ id, page }) => [id, page])).toEqual([
      ['usage-tokens', 'usage'],
      ['usage-cost', 'usage'],
      ['chats-replies', 'chats'],
      ['chats-helpful', 'chats'],
      ['runs-runs', 'runs'],
      ['runs-automations', 'runs'],
      ['projects-completed', 'projects'],
      ['usage-people', 'usage'],
    ]);
    expect(cardNamed(cards, 'usage-tokens').value).toBe(
      cardNamed(usageCards(words, USAGE), 'tokens').value,
    );
  });

  it('leaves a part out that is not wanted or cannot be narrowed, rather than showing zeros', () => {
    expect(
      overviewCards(words, { ...all, usage: null, projects: null }).map(
        ({ id }) => id,
      ),
    ).toEqual([
      'chats-replies',
      'chats-helpful',
      'runs-runs',
      'runs-automations',
    ]);
    expect(
      overviewCards(words, {
        usage: USAGE,
        chats: null,
        runs: null,
        projects: null,
      }).length,
    ).toBe(3);
  });

  it('lists what failed most, whatever part it was, and nothing that did not', () => {
    const troubles = troublesOf(words, all, 3);
    expect(
      troubles.map(({ kind, name, failures }) => [kind, name, failures]),
    ).toEqual([
      ['agent', 'sources.unknown', 3],
      ['agent', 'Content editor', 3],
      ['agent', 'weekly-report', 3],
    ]);
    expect(
      troublesOf(
        words,
        { chats: { ...CHATS, errors: [] }, runs: undefined },
        3,
      ),
    ).toEqual([]);
  });
});

describe('a change', () => {
  it.each([
    [{ value: 5, previous: undefined }, false],
    [{ value: 5, previous: null }, false],
    // From nothing to something is no multiple of nothing.
    [{ value: 5, previous: 0 }, false],
    [{ value: 0, previous: 0 }, true],
    [{ value: null, previous: 5 }, false],
    [{ value: 0.5, previous: 0, share: true }, true],
  ])(
    'is one only where there is something to compare with: %j',
    (change, is) => {
      expect(isComparable(change)).toBe(is);
    },
  );
});
