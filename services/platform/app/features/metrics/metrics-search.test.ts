import { isRedirect } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';

import { Route as AutomationMetrics } from '@/app/routes/dashboard/$id/automations/metrics';
import { Route as GovernanceFeedback } from '@/app/routes/dashboard/$id/settings/governance/feedback';
import { Route as GovernanceUsage } from '@/app/routes/dashboard/$id/settings/governance/usage';
import { METRICS_NAV_ITEMS } from '@/app/routes/dashboard/$id/settings/metrics/-nav-items';
import { Route as Automations } from '@/app/routes/dashboard/$id/settings/metrics/automations';
import { Route as ChatHealth } from '@/app/routes/dashboard/$id/settings/metrics/chat-health';
import { Route as ExternalTurns } from '@/app/routes/dashboard/$id/settings/metrics/external-turns';
import { Route as Feedback } from '@/app/routes/dashboard/$id/settings/metrics/feedback';
import { Route as Index } from '@/app/routes/dashboard/$id/settings/metrics/index';
import { enMessages } from '@/tests/utils/messages';

import {
  choiceOf,
  metricsScopeOf,
  metricsSearchSchema,
  SHARED_SEARCH,
} from './metrics-search';

const TODAY = '2026-12-30';
const read = (search: Record<string, unknown>) =>
  metricsSearchSchema.parse(search);

/** Only what is set: an absent value and `undefined` are one address. */
const set = (search: object) =>
  Object.fromEntries(
    Object.entries(search).filter(([, value]) => value !== undefined),
  );

describe('the address of a metrics page [MET-R1]', () => {
  it('names the days by a period that moves on, or by the days themselves', () => {
    expect(metricsScopeOf(read({ period: 'last-month' }), TODAY).range).toEqual(
      { from: '2026-11-01', to: '2026-11-30' },
    );
    expect(
      metricsScopeOf(read({ from: '2026-12-07', to: '2026-12-18' }), TODAY),
    ).toMatchObject({
      range: { from: '2026-12-07', to: '2026-12-18' },
      previous: { from: '2026-11-25', to: '2026-12-06' },
    });
  });

  it('means the last thirty days when it names none, or none that make sense', () => {
    const usual = { from: '2026-12-01', to: '2026-12-30' };
    for (const search of [
      {},
      { period: 'a while' },
      { from: '2026-12-07' },
      { from: '2026-12-18', to: '2026-12-07' },
      { from: '2020-01-01', to: '2026-12-07' },
    ]) {
      expect(
        metricsScopeOf(read(search), TODAY).range,
        JSON.stringify(search),
      ).toEqual(usual);
    }
  });

  it('keeps the links of the pages before this one working', () => {
    // The router reads a bare number as one.
    expect(metricsScopeOf(read({ period: 7 }), TODAY).range).toEqual({
      from: '2026-12-24',
      to: '2026-12-30',
    });
    expect(metricsScopeOf(read({ period: 1 }), TODAY).range).toEqual({
      from: TODAY,
      to: TODAY,
    });
    expect(metricsScopeOf(read({ period: 'all' }), TODAY).range.from).toBe(
      '2025-12-31',
    );
  });

  it('carries every filter as a list, and drops what a closed one does not know', () => {
    expect(
      metricsScopeOf(
        read({
          provider: 'openai,anthropic',
          source: 'chat,telepathy',
          project: 42,
          billing: 'free',
        }),
        TODAY,
      ).filter,
    ).toEqual({
      provider: ['anthropic', 'openai'],
      source: ['chat'],
      project: ['42'],
    });
  });

  it('takes the days and the filter along to another page, and nothing a page keeps for itself', () => {
    const shared: readonly string[] = SHARED_SEARCH;
    expect(shared).toEqual(
      expect.arrayContaining(['period', 'from', 'to', 'team', 'provider']),
    );
    for (const own of ['show', 'by', 'bars']) {
      expect(shared).not.toContain(own);
    }
  });

  it('opens a page on its first choice when the address names none of them', () => {
    expect(choiceOf('cost', ['tokens', 'cost'])).toBe('cost');
    expect(choiceOf('weather', ['tokens', 'cost'])).toBe('tokens');
    expect(set(read({ bars: 'year' }))).toEqual({});
  });
});

describe('the pages of the metrics', () => {
  it('stand in one order everywhere, each with a name', () => {
    expect(METRICS_NAV_ITEMS.map((item) => item.slug)).toEqual([
      'overview',
      'usage',
      'chats',
      'runs',
      'projects',
    ]);
    for (const { labelKey } of METRICS_NAV_ITEMS) {
      expect(enMessages.metrics?.groups?.[labelKey]).toBeTruthy();
    }
  });

  /** Where an address sends its reader, with what it brought along. */
  const goesTo = (route: { options: { loader?: unknown } }, search = {}) => {
    const { loader } = route.options;
    if (typeof loader !== 'function') throw new Error('not a redirect');
    try {
      loader({ params: { id: 'org-1' }, location: { search } });
    } catch (error) {
      if (isRedirect(error)) {
        const { to, params, search: kept } = error.options;
        expect(params).toEqual({ id: 'org-1' });
        return [
          String(to).replace('/dashboard/$id/settings/metrics/', ''),
          kept,
        ];
      }
      throw error;
    }
    throw new Error('stayed where it was');
  };

  it.each([
    ['the section itself', Index, 'overview', {}],
    ['Feedback', Feedback, 'chats', { show: 'ratings' }],
    ['Chat health', ChatHealth, 'chats', {}],
    ['Agent runtime turns', ExternalTurns, 'runs', {}],
    [
      'Automations',
      Automations,
      'runs',
      { show: 'automations', by: 'automations' },
    ],
    [
      'the automations’ own metrics page',
      AutomationMetrics,
      'runs',
      { show: 'automations', by: 'automations' },
    ],
    [
      'Feedback under Governance',
      GovernanceFeedback,
      'chats',
      { show: 'ratings' },
    ],
    ['Usage under Governance', GovernanceUsage, 'usage', {}],
  ])(
    'are where a link to %s leads now, its days and filter kept',
    (_name, route, page, more) => {
      const search = { period: '90', team: 'team-growth' };
      expect(goesTo(route, search)).toEqual([page, { ...search, ...more }]);
    },
  );
});
