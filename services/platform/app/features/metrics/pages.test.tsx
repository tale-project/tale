import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, useCallback, useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReturnsOf } from '@/app/lib/backend/contract';
import type { MetricsOptions } from '@/lib/shared/metrics-filter';
import { checkAccessibility } from '@/tests/utils/a11y';
import {
  CHATS,
  PROJECT,
  PROJECTS,
  RUNS,
  USAGE,
  usageFigures,
} from '@/tests/utils/metrics';
import {
  configure,
  render,
  screen,
  waitFor,
  within,
} from '@/tests/utils/render';
import {
  serviceUnavailable,
  syntheticBackend,
  type SyntheticBackend,
} from '@/tests/utils/synthetic-backend';

import { ChatsPage } from './chats/chats-page';
import type { MetricsPageInput } from './components/metrics-page';
import { metricsScopeOf, type MetricsSearch } from './metrics-search';
import { OverviewPage } from './overview/overview-page';
import { ProjectListPage } from './projects/project-list-page';
import { ProjectPage } from './projects/project-page';
import { RunsPage } from './runs/runs-page';
import { UsagePage } from './usage/usage-page';

// The real retry policy makes four attempts before a failure settles; on a
// loaded runner that outlasts the default one-second wait.
configure({ asyncUtilTimeout: 10_000 });

/**
 * The five pages of the metrics, each with its real reads: the hooks, the
 * adapters, `backendFetch` and the retry policy run against a closed synthetic
 * transport, and the page's address is a piece of state, so a click that
 * narrows a page can be followed to the question it asks the server.
 */

vi.mock('@/app/hooks/use-session-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/hooks/use-session-user')>()),
  useSessionUser: () => ({ isAuthenticated: true, isLoading: false }),
}));
vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));
// A link as the address it leads to.
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({
    to,
    params: _params,
    search,
    children,
    ...props
  }: {
    to: string;
    params?: unknown;
    search?: Record<string, string>;
    children?: React.ReactNode;
  }) =>
    createElement(
      'a',
      {
        ...props,
        href: `${to.replace('/dashboard/$id/settings/metrics', '')}${search === undefined ? '' : `?${new URLSearchParams(search).toString()}`}`,
      },
      children,
    ),
}));

const TODAY = '2026-12-30';
const DAYS = 'from=2026-12-01&to=2026-12-30';

const OPTIONS: MetricsOptions = {
  team: [
    { value: 'team-growth', label: 'Growth' },
    { value: 'team-empty', label: 'Empty' },
  ],
  project: [{ value: 'project-site', label: 'Website relaunch' }],
  person: [{ value: 'user-ada', label: 'Ada' }],
  source: ['chat', 'agent'],
  runtime: [{ value: 'claude-code', label: 'Claude Code' }],
  provider: [
    { value: 'anthropic', label: 'Anthropic' },
    { value: 'openai', label: 'OpenAI' },
  ],
  model: [{ value: 'gpt-5.5', label: 'gpt-5.5' }],
  agent: [
    { value: 'agent-1', label: 'Content editor' },
    // Tale's own comes as its slug: the page has a name for it.
    { value: 'assistant', label: 'assistant' },
  ],
};

type Rating = ReturnsOf<'feedback/queries:listRecentFeedback'>['page'][number];
const rating = (overrides: Partial<Rating>): Rating => ({
  _id: 'rating-1',
  threadId: 'thread-1',
  messageId: 'message-1',
  userId: 'user-ada',
  userDisplayName: 'Ada',
  rating: 'positive',
  comment: 'Great summary, thanks!',
  commentTruncated: false,
  agentSlug: 'assistant',
  model: 'gpt-5.5',
  provider: 'openai',
  arenaVerdict: null,
  arenaModelA: null,
  arenaModelB: null,
  isArena: false,
  createdAt: Date.UTC(2026, 11, 30, 8),
  ...overrides,
});

const USAGE_READ = /^GET \/api\/app\/metrics\/usage\?/;
const CHATS_READ = /^GET \/api\/app\/metrics\/chats\?/;
const RUNS_READ = /^GET \/api\/app\/metrics\/runs\?/;
const PROJECTS_READ = /^GET \/api\/app\/metrics\/projects\?/;
const PROJECT_READ = /^GET \/api\/app\/metrics\/projects\/[^?]+\?/;
const OPTIONS_READ = /^GET \/api\/app\/metrics\/options\?/;
const RATINGS_READ = /^GET \/api\/app\/feedback\/recent\?/;

let backend: SyntheticBackend;
let client: QueryClient;

beforeEach(() => {
  window.history.replaceState({}, '', '/dashboard/org-1/settings/metrics');
  backend = syntheticBackend();
  backend.on(USAGE_READ, () => Response.json(USAGE));
  backend.on(CHATS_READ, () => Response.json(CHATS));
  backend.on(RUNS_READ, () => Response.json(RUNS));
  backend.on(PROJECTS_READ, () => Response.json(PROJECTS));
  backend.on(PROJECT_READ, () => Response.json(PROJECT));
  backend.on(OPTIONS_READ, () => Response.json(OPTIONS));
  backend.on(RATINGS_READ, () =>
    Response.json({
      page: [
        rating({}),
        rating({
          _id: 'rating-2',
          isArena: true,
          arenaVerdict: 'a_better',
          arenaModelA: 'claude-opus-5-5',
          arenaModelB: 'gpt-5.5',
          comment: null,
        }),
      ],
      isDone: true,
      continueCursor: '',
    }),
  );
  // No backoff between the policy's attempts; the attempt count is real.
  client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
  });
});

afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});

/** A page with its address in hand, the way its route holds it. */
function open(
  page: (input: MetricsPageInput) => React.ReactNode,
  start: MetricsSearch = {},
) {
  const address: { current: MetricsSearch } = { current: start };
  function Route() {
    const [search, setSearch] = useState(start);
    const onSearch = useCallback((patch: Partial<MetricsSearch>) => {
      setSearch((previous) => {
        address.current = Object.fromEntries(
          Object.entries({ ...previous, ...patch }).filter(
            ([, value]) => value !== undefined,
          ),
        );
        return address.current;
      });
    }, []);
    const scope = useMemo(() => metricsScopeOf(search, TODAY), [search]);
    return page({
      organizationId: 'org-1',
      search,
      onSearch,
      today: TODAY,
      scope,
    });
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Route />
    </QueryClientProvider>,
  );
  return { ...view, address };
}

const openUsage = (start?: MetricsSearch) =>
  open((input) => <UsagePage {...input} />, start);

/** Whether the page has its figures: the first read masks it. */
async function loaded(text: string | RegExp) {
  await waitFor(() => {
    expect(screen.getAllByText(text)[0]).toBeVisible();
    expect(screen.getByRole('region')).not.toContainElement(
      document.querySelector('[data-skeleton-loading="true"]'),
    );
  });
}

const lastCall = (pattern: RegExp): string =>
  backend.calls.findLast((call) => pattern.test(call)) ?? '';

describe('the usage page [MET-R1]', () => {
  it('asks for the last thirty days unless told otherwise, and says what it compares them with', async () => {
    openUsage();
    await loaded('1,234,567');
    expect(lastCall(USAGE_READ)).toContain(`usage?${DAYS}`);
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === 'P' &&
          element.textContent?.replace(/\s/gu, ' ') ===
            'Dec 1 – 30, 2026, compared with Nov 1 – 30, 2026',
      ),
    ).toBeVisible();
  });

  it('asks for the days its address names', async () => {
    openUsage({ from: '2026-11-03', to: '2026-11-09' });
    await loaded('1,234,567');
    expect(lastCall(USAGE_READ)).toContain('from=2026-11-03&to=2026-11-09');
    expect(lastCall(OPTIONS_READ)).toContain('from=2026-11-03&to=2026-11-09');
  });

  it('narrows the whole page to the row that is clicked, and widens it again from its chip [MET-R2]', async () => {
    const { user, address } = openUsage();
    await loaded('1,234,567');
    await user.click(
      await screen.findByRole('button', { name: 'Filter by Growth' }),
    );
    expect(address.current).toEqual({ team: 'team-growth' });
    await waitFor(() =>
      expect(lastCall(USAGE_READ)).toContain(`${DAYS}&team=team-growth`),
    );
    // A table of teams would hold that one alone.
    await waitFor(() =>
      expect(
        screen.queryByRole('tab', { name: 'Teams' }),
      ).not.toBeInTheDocument(),
    );
    await user.click(
      screen.getByRole('button', { name: 'Remove filter Team: Growth' }),
    );
    expect(address.current).toEqual({});
    expect(await screen.findByRole('tab', { name: 'Teams' })).toBeVisible();
  });

  it('narrows to a source together with the runtime that did the work', async () => {
    const { user, address } = openUsage({ by: 'source' });
    await loaded('Agents on tasks');
    await user.click(
      screen.getByRole('button', { name: 'Filter by Agents on tasks' }),
    );
    expect(address.current).toMatchObject({
      source: 'agent',
      runtime: 'claude-code',
    });
    await waitFor(() =>
      expect(lastCall(USAGE_READ)).toContain(
        'source=agent&runtime=claude-code',
      ),
    );
  });

  it('narrows to an AI provider from the filter, and to several', async () => {
    const { user, address } = openUsage();
    await loaded('1,234,567');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Filter' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    await user.click(
      within(panel).getByRole('button', { name: /^AI provider/ }),
    );
    await user.click(await within(panel).findByLabelText('OpenAI'));
    expect(address.current).toEqual({ provider: 'openai' });
    await user.click(within(panel).getByLabelText('Anthropic'));
    expect(address.current.provider?.split(',').toSorted()).toEqual([
      'anthropic',
      'openai',
    ]);
    // One filter is one question, in whichever order it was put together.
    await waitFor(() =>
      expect(lastCall(USAGE_READ)).toContain('provider=anthropic%2Copenai'),
    );
  });

  it('calls Tale’s own assistant by its name, in the filter as in the table', async () => {
    openUsage({ agent: 'assistant', by: 'person' });
    expect(
      await screen.findByRole('button', {
        name: 'Remove filter Assistant or agent: Chat assistant',
      }),
    ).toBeVisible();
  });

  it('names a filter whose team is gone, so it can be taken out', async () => {
    openUsage({ team: 'team-of-old' });
    expect(
      await screen.findByRole('button', {
        name: 'Remove filter Team: Deleted team',
      }),
    ).toBeVisible();
  });

  it('switches what its chart shows, with every bar in words as well', async () => {
    const { user, address } = openUsage();
    await loaded('1,234,567');
    const spoken = () =>
      within(screen.getByRole('table', { name: /^Usage over time/ }));
    expect(
      spoken().getByRole('columnheader', { name: 'New input' }),
    ).toBeInTheDocument();
    const shows = screen.getByRole('radiogroup', {
      name: 'What the chart shows',
    });
    await user.click(within(shows).getByRole('radio', { name: 'Cost' }));
    expect(address.current).toEqual({ show: 'cost' });
    expect(
      spoken().getByRole('columnheader', { name: 'At OpenRouter prices' }),
    ).toBeInTheDocument();
    expect(spoken().getAllByText('$10.77').length).toBeGreaterThan(0);
  });

  it('keeps the open table in its address', async () => {
    const { user, address } = openUsage({ by: 'model' });
    await loaded('claude-opus-5-5');
    expect(screen.getByRole('tab', { name: 'Models' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.click(screen.getByRole('tab', { name: 'Teams' }));
    // The first tab is the address without one.
    expect(address.current).toEqual({});
  });

  it('says what its figures leave out, and how old its prices are', async () => {
    openUsage();
    await loaded('1,234,567');
    expect(
      screen.getByText(/OpenRouter has no price for 215,000 tokens/),
    ).toBeVisible();
    expect(
      screen.getByText('Prices from OpenRouter, read on Dec 30, 2026.'),
    ).toBeVisible();
  });
});

describe('a read of the metrics that fails', { timeout: 30_000 }, () => {
  it('is named with Try again and shows no figure as zero', async () => {
    backend.on(USAGE_READ, serviceUnavailable);
    const { user } = openUsage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load these metrics.");
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'Usage over time' }),
    ).not.toBeInTheDocument();

    backend.on(USAGE_READ, () => Response.json(USAGE));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await loaded('1,234,567');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // The button is gone: its focus goes to the figures it brought back, one
    // animation frame later.
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Usage' })).toHaveFocus(),
    );
  });

  it('leaves the figures of an earlier answer up, and says they may be old', async () => {
    openUsage();
    await loaded('1,234,567');
    backend.on(USAGE_READ, serviceUnavailable);
    await client.invalidateQueries();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't refresh these metrics. The figures shown may be out of date.",
    );
    expect(screen.getByText('1,234,567')).toBeVisible();
  });

  it('dims the figures of the old days until the new ones are there', async () => {
    let answer: (response: Response) => void = () => undefined;
    backend.on(/usage\?from=2026-12-29/, () => {
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    });
    const { user } = openUsage();
    await loaded('1,234,567');
    await user.click(screen.getByRole('button', { name: /^Period/ }));
    // Two days, the first of them the 29th, straight into the address.
    await user.click(
      await screen.findByRole('button', { name: 'Last 7 days' }),
    );
    await waitFor(() =>
      expect(lastCall(USAGE_READ)).toContain('from=2026-12-24'),
    );
    answer(Response.json(USAGE));
    await loaded('1,234,567');
  });
});

describe('the chats page', () => {
  const openChats = (start?: MetricsSearch) =>
    open((input) => <ChatsPage {...input} />, start);

  it('shows how replies ended beside what people said of them', async () => {
    const { container } = openChats();
    await loaded('40');
    expect(await screen.findByText('Great summary, thanks!')).toBeVisible();
    expect(screen.getByText('A is better')).toBeVisible();
    const errors = screen
      .getByRole('heading', { name: 'Latest errors' })
      .closest('section');
    expect(errors).toHaveTextContent('Rate limited');
    // A failed reply that stored neither its model nor its assistant.
    expect(errors).toHaveTextContent('Unknown model');
    await checkAccessibility(container);
  });

  it('asks for the ratings of the same days and filter, and for one kind of them', async () => {
    const { user } = openChats({ provider: 'openai' });
    await loaded('40');
    await waitFor(() =>
      expect(lastCall(RATINGS_READ)).toContain(
        `recent?${DAYS}&provider=openai&kind=all`,
      ),
    );
    const kinds = screen.getByRole('radiogroup', { name: 'Kind of rating' });
    await user.click(within(kinds).getByRole('radio', { name: 'Comparisons' }));
    await waitFor(() => expect(lastCall(RATINGS_READ)).toContain('kind=arena'));
    await user.click(screen.getByRole('switch', { name: 'With a comment' }));
    await waitFor(() =>
      expect(lastCall(RATINGS_READ)).toContain('withCommentOnly=true'),
    );
  });

  it('shows the newest ratings first, and the rest on request', async () => {
    const page = (first: number, length: number, continueCursor: string) =>
      Response.json({
        page: Array.from({ length }, (_, index) =>
          rating({
            _id: `rating-${first + index}`,
            comment: `Comment ${first + index}`,
          }),
        ),
        isDone: continueCursor === '',
        continueCursor,
      });
    backend.on(RATINGS_READ, () => page(0, 20, '1|rating-19'));
    backend.on(/feedback\/recent\?.*cursorId=rating-19/, () => page(20, 3, ''));
    const { user } = openChats();
    const section = (
      await screen.findByRole('heading', { name: 'Latest ratings' })
    ).closest('section');
    if (section === null) throw new Error('the ratings stand in no section');
    expect(await within(section).findByText('Comment 7')).toBeVisible();
    expect(within(section).queryByText('Comment 8')).not.toBeInTheDocument();
    const reads = backend.calls.length;
    await user.click(
      within(section).getByRole('button', { name: 'Show more' }),
    );
    expect(within(section).getByText('Comment 19')).toBeVisible();
    // They were there already: nothing was asked for.
    expect(backend.calls).toHaveLength(reads);
    await user.click(
      within(section).getByRole('button', { name: 'Show more' }),
    );
    expect(await within(section).findByText('Comment 22')).toBeVisible();
    expect(
      within(section).queryByRole('button', { name: 'Show more' }),
    ).not.toBeInTheDocument();
  }, 15_000);

  it('says so when the filter names something a chat does not have, and asks without it', async () => {
    openChats({ runtime: 'claude-code', team: 'team-growth' });
    await loaded('40');
    expect(
      screen.getByText(/This page can't be filtered by these.*Agent runtime/),
    ).toBeVisible();
    expect(lastCall(CHATS_READ)).toContain('team=team-growth');
    expect(lastCall(CHATS_READ)).not.toContain('runtime');
  });
});

describe('the runs page', () => {
  it('opens an automation from its row, and narrows itself to an agent', async () => {
    const onOpenAutomation = vi.fn();
    const { user, address, container } = open(
      (input) => <RunsPage {...input} onOpenAutomation={onOpenAutomation} />,
      { by: 'automations' },
    );
    await loaded('weekly-report');
    await checkAccessibility(container);
    await user.click(
      screen.getByRole('button', { name: 'Open weekly-report' }),
    );
    expect(onOpenAutomation).toHaveBeenCalledExactlyOnceWith('weekly-report');
    expect(address.current).toEqual({ by: 'automations' });
    await user.click(screen.getByRole('tab', { name: 'Agents' }));
    await user.click(
      await screen.findByRole('button', { name: 'Filter by Content editor' }),
    );
    expect(address.current).toMatchObject({ agent: 'agent-1' });
  });

  it('leaves the automations out where the filter fits none of their runs', async () => {
    backend.on(RUNS_READ, () => Response.json({ ...RUNS, automations: null }));
    open((input) => <RunsPage {...input} onOpenAutomation={vi.fn()} />, {
      provider: 'openai',
    });
    await loaded('Agents');
    await waitFor(() =>
      expect(
        screen.queryByRole('heading', { name: 'Automations' }),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole('tab', { name: 'Automations' }),
    ).not.toBeInTheDocument();
  });
});

describe('the projects pages', () => {
  it('opens a project from the list', async () => {
    const { user, address, container } = open((input) => (
      <ProjectListPage {...input} arriving={false} />
    ));
    await loaded('Website relaunch');
    expect(screen.getByText('Archived')).toBeVisible();
    await checkAccessibility(container);
    await user.click(
      screen.getByRole('button', { name: 'Open Website relaunch' }),
    );
    expect(address.current).toEqual({ project: 'project-site' });
  });

  it('shows one project from its top, names it, and leads back to all of them', async () => {
    // The pane is scrolled down when the project is opened; the app's frame
    // around it must stay where it is.
    const scrolledDown = (node: HTMLDivElement | null) => {
      if (node !== null) node.scrollTop = 300;
    };
    const { user, address, container } = open(
      (input) => (
        <div
          data-testid="frame"
          ref={scrolledDown}
          style={{ overflow: 'hidden' }}
        >
          <div
            data-testid="pane"
            ref={scrolledDown}
            style={{ overflowY: 'auto' }}
          >
            <ProjectPage {...input} projectId="project-site" arriving />
          </div>
        </div>
      ),
      { project: 'project-site' },
    );
    expect(screen.getByRole('region', { name: 'Projects' })).toHaveFocus();
    expect(screen.getByTestId('pane').scrollTop).toBe(0);
    expect(screen.getByTestId('frame').scrollTop).toBe(300);
    expect(
      await screen.findByRole('heading', { name: 'Website relaunch' }),
    ).toBeVisible();
    expect(lastCall(PROJECT_READ)).toContain(`projects/project-site?${DAYS}`);
    expect(screen.getByText(/This project's history is longer/)).toBeVisible();
    await checkAccessibility(container);
    await user.click(screen.getByRole('button', { name: 'All projects' }));
    expect(address.current).toEqual({});
  });
});

describe('the overview', () => {
  const openOverview = (start?: MetricsSearch) =>
    open((input) => <OverviewPage {...input} />, start);

  it('has a figure for every page, each leading there, and what needs attention', async () => {
    const { container } = openOverview();
    await loaded('1,234,567');
    const link = (name: string) =>
      screen.getAllByRole('link', { name })[0]?.getAttribute('href');
    expect(link('Tokens')).toBe('/usage');
    expect(link('Chat replies')).toBe('/chats');
    expect(link('Agent runs')).toBe('/runs');
    expect(link('Tasks completed')).toBe('/projects');
    expect(link('Show all: Top AI providers')).toBe('/usage?by=provider');
    const attention = screen
      .getByRole('heading', { name: 'Needs attention' })
      .closest('section');
    expect(attention).toHaveTextContent('Content editor3 of 20 runs failed');
    await checkAccessibility(container);
  });

  it('leaves out what the filter cannot narrow instead of showing everybody’s', async () => {
    openOverview({ billing: 'subscription' });
    await loaded('1,234,567');
    for (const name of ['Chat replies', 'Agent runs', 'Tasks completed']) {
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
    }
    // Its place goes to the models, which the filter does narrow.
    expect(screen.getByRole('heading', { name: 'Top models' })).toBeVisible();
  });

  it('is not taken down by one part that fails', async () => {
    backend.on(RUNS_READ, serviceUnavailable);
    openOverview();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load these metrics.",
    );
    expect(screen.getAllByText('1,234,567')[0]).toBeVisible();
  });
});

describe('an organization that has used nothing yet', () => {
  it('is told so by every part of the page', async () => {
    const none = { ...usageFigures(0, 0), requests: 0 };
    backend.on(USAGE_READ, () =>
      Response.json({
        ...USAGE,
        summary: {
          ...none,
          activeUsers: 0,
          subscriptionTokens: 0,
          subscriptionListCostCents: 0,
          unpricedTokens: 0,
          estimatedTokens: 0,
        },
        previous: { ...none, activeUsers: 0 },
        series: [],
        teams: [],
        projects: [],
        people: [],
        sources: [],
        providers: [],
        models: [],
        voiceModels: [],
        assistants: [],
      }),
    );
    openUsage();
    // Under the chart's heading, and in the table's place.
    await waitFor(() =>
      expect(screen.getAllByText('No usage').length).toBeGreaterThanOrEqual(2),
    );
    expect(
      screen.queryByRole('tab', { name: 'Voice' }),
    ).not.toBeInTheDocument();
  });
});
