import type { ChatMetrics } from '../chat-metrics.ts';
import type { ProjectListMetrics } from '../project-metrics.ts';
import type { RunMetrics } from '../run-metrics.ts';
import type { OrgUsageMetrics } from '../usage-metrics.ts';
import { chatCards } from './chats.ts';
import { deliveryCards } from './projects.ts';
import { agentRunCards, automationRunCards } from './runs.ts';
import type { MetricsCard, MetricsWords } from './types.ts';
import { usageCards } from './usage.ts';

/**
 * What the overview adds up from the other pages. A part is `null` when it is
 * not wanted, or while the filter asks for something it cannot be narrowed to:
 * it steps aside instead of showing zeros, or everybody's figures beside the
 * narrowed ones. `undefined` is a part that is still being read.
 */
export interface OverviewData {
  usage: OrgUsageMetrics | undefined | null;
  chats: ChatMetrics | undefined | null;
  runs: RunMetrics | undefined | null;
  projects: ProjectListMetrics | undefined | null;
}

export interface OverviewCard extends MetricsCard {
  /** The page that says more. */
  page: 'usage' | 'chats' | 'runs' | 'projects';
  /** The figure day by day. */
  points?: readonly number[];
}

function find(cards: readonly MetricsCard[], id: string): MetricsCard[] {
  return cards.filter((card) => card.id === id);
}

/** Everything at a glance: a card per question the other pages answer in
 * full, each with the figure of that very page. */
export function overviewCards(
  words: MetricsWords,
  { usage, chats, runs, projects }: OverviewData,
): OverviewCard[] {
  const { t, format } = words;
  const used = usage === null ? [] : usageCards(words, usage);
  const listCost = usage?.summary.listCostCents ?? 0;
  const [tokens] = find(used, 'tokens');
  const [cost] = find(used, 'cost');
  const cards: OverviewCard[] = [];
  const add = (
    page: OverviewCard['page'],
    card: MetricsCard | undefined,
    more: Partial<Pick<OverviewCard, 'label' | 'detail' | 'points'>> = {},
  ) => {
    if (card === undefined) return;
    // A question mark beside every figure would be noise here: the page a
    // card opens explains it.
    const { hint: _hint, ...plain } = card;
    cards.push({ ...plain, id: `${page}-${card.id}`, page, ...more });
  };
  add('usage', tokens, { points: usage?.series.map((day) => day.tokens) });
  add('usage', cost, {
    detail: t('overview.cards.listCost', { cost: format.cost(listCost) }),
  });
  if (chats !== null) {
    const all = chatCards(words, chats);
    const { replies = 0, failed = 0 } = chats?.summary ?? {};
    add('chats', find(all, 'replies')[0], {
      label: t('overview.cards.replies'),
      detail: t('overview.cards.repliesFailed', {
        share: format.share(failed, replies),
      }),
      points: chats?.series.map((day) => day.replies),
    });
    add('chats', find(all, 'helpful')[0]);
  }
  if (runs !== null) {
    const succeeded = (all: readonly MetricsCard[]) =>
      t('overview.cards.succeeded', {
        share: find(all, 'success')[0]?.value ?? '—',
      });
    const agents = agentRunCards(words, runs?.agents);
    add('runs', find(agents, 'runs')[0], {
      label: t('overview.cards.agentRuns'),
      detail: succeeded(agents),
      points: runs?.agents.series.map((day) => day.runs),
    });
    if (runs?.automations !== null) {
      const automations = automationRunCards(words, runs?.automations);
      for (const card of find(automations, 'runs')) {
        add(
          'runs',
          { ...card, id: 'automations' },
          {
            label: t('overview.cards.automationRuns'),
            detail: succeeded(automations),
            points: runs?.automations.series.map((day) => day.runs),
          },
        );
      }
    }
  }
  if (projects !== null) {
    const [completed] = deliveryCards(
      words,
      projects?.summary,
      projects?.previous,
    );
    add('projects', completed, {
      points: projects?.series.map((day) => day.completed),
    });
  }
  add('usage', find(used, 'people')[0]);
  return cards;
}

/** One thing that failed in the range. */
export interface Trouble {
  key: string;
  kind: 'automation' | 'agent' | 'reply';
  name: string;
  detail: string;
  failures: number;
  /** Where it is shown in full, and under which of the page's tables. */
  page: 'runs' | 'chats';
  by: string;
}

/**
 * What failed most, whatever part of Tale it was: automations, agents, and the
 * reasons replies failed for, in one list.
 */
export function troublesOf(
  { t }: MetricsWords,
  { runs, chats }: Pick<OverviewData, 'runs' | 'chats'>,
  limit: number,
): Trouble[] {
  const ofRuns = (failed: number, total: number) =>
    t('overview.attention.runs', { failed, total });
  const troubles: Trouble[] = [
    ...(runs?.automations?.automations ?? []).map((row) => ({
      key: `automation:${row.name}`,
      kind: 'automation' as const,
      name: row.name,
      failures: row.failed,
      detail: ofRuns(row.failed, row.runs),
      page: 'runs' as const,
      by: 'automations',
    })),
    ...(runs?.agents.agents ?? []).map((row) => ({
      key: `agent:${String(row.automation)}:${row.agent ?? ''}`,
      kind: 'agent' as const,
      name: row.displayName ?? row.agent ?? t('sources.unknown'),
      failures: row.failed + row.timedOut,
      detail: ofRuns(row.failed + row.timedOut, row.runs),
      page: 'runs' as const,
      by: 'agents',
    })),
    ...(chats?.errors ?? []).map((row) => ({
      key: `reply:${row.code}`,
      kind: 'reply' as const,
      name: t(`chats.errors.${row.code}`),
      failures: row.count,
      detail: t('overview.attention.replies', { count: row.count }),
      page: 'chats' as const,
      by: 'errors',
    })),
  ];
  return troubles
    .filter((row) => row.failures > 0)
    .toSorted((a, b) => b.failures - a.failures || a.key.localeCompare(b.key))
    .slice(0, limit);
}
