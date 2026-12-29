import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReturnsOf } from '@/app/lib/backend/contract';
import type { UsageFigures } from '@/lib/shared/usage-metrics';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, waitFor, within } from '@/tests/utils/render';
import {
  serviceUnavailable,
  syntheticBackend,
  type SyntheticBackend,
} from '@/tests/utils/synthetic-backend';

import { UsageMetricsPage, type UsageScope } from './usage-metrics-page';

// The page over its real read lane — `useBackendQuery`, the adapter row and
// `backendFetch` — against a closed synthetic transport: what a click asks
// the backend for is what these tests read.

vi.mock('@/app/hooks/use-session-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/hooks/use-session-user')>()),
  useSessionUser: () => ({ isAuthenticated: true, isLoading: false }),
}));
// The nested DataTable reads the org id from the router; outside a
// RouterProvider that hook throws, so stub it like the other component tests.
vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

type Usage = ReturnsOf<'governance/queries:getOrgUsageMetrics'>;

const USAGE = /^GET \/api\/app\/governance\/usage-metrics\?/;
const REFRESH = /^POST \/api\/app\/providers\/model-prices\/refresh/;

const figures = (overrides: Partial<UsageFigures> = {}): UsageFigures => ({
  requests: 2,
  inputTokens: 1_000,
  cachedInputTokens: 800,
  cacheWriteTokens: 0,
  outputTokens: 50,
  reasoningTokens: 0,
  tokens: 1_050,
  costCents: 0,
  listCostCents: 250,
  ...overrides,
});

const PRICES = {
  capturedAt: '2026-12-29T17:36:27.714Z',
  origin: 'shipped',
  failed: false,
  automatic: true,
} as const;

const REPORT: Usage = {
  summary: {
    totalRequests: 12,
    totalInputTokens: 4_000,
    totalCachedInputTokens: 3_000,
    totalOutputTokens: 456,
    totalTokens: 4_456,
    totalCostCents: 789,
    totalListCostCents: 1_234,
    activeUsers: 4,
    subscriptionTokens: 0,
    subscriptionListCostCents: 0,
    unpricedTokens: 0,
    estimatedTokens: 0,
  },
  previousSummary: {
    totalRequests: 6,
    totalTokens: 1_000,
    totalCostCents: 100,
    totalListCostCents: 100,
    activeUsers: 4,
  },
  series: [],
  teams: [
    { teamId: 'team-1', name: 'Finance', ...figures({ requests: 9 }) },
    { teamId: 'team-2', name: null, ...figures() },
    { teamId: null, name: null, ...figures() },
  ],
  projects: [
    { projectId: 'project-1', name: 'Year end', ...figures() },
    { projectId: null, name: null, ...figures() },
  ],
  // A project agent books under its id and arrives with the name the
  // backend resolved; an automation books under its name.
  topAgents: [
    { agentSlug: 'agent-1', displayName: 'Alice the agent', ...figures() },
    { agentSlug: 'invoices/monthly', ...figures() },
  ],
  topModels: [{ provider: 'deepseek', model: 'deepseek-flash', ...figures() }],
  topVoiceModels: [],
  // A person, and the bucket trigger-started runs book under.
  users: [
    { userId: 'user-1', displayName: 'Ada', ...figures() },
    {
      userId: '__automation__',
      displayName: '__automation__',
      ...figures(),
    },
  ],
  prices: PRICES,
};

let backend: SyntheticBackend;
let client: QueryClient;
/** What each usage read asked for, in order. */
let asked: URLSearchParams[];

const answer = (report: Usage) =>
  backend.on(USAGE, (url) => {
    asked.push(url.searchParams);
    return Response.json(report);
  });

beforeEach(() => {
  window.history.replaceState(
    {},
    '',
    '/dashboard/org-1/settings/metrics/usage',
  );
  asked = [];
  backend = syntheticBackend();
  answer(REPORT);
  client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
  });
});
afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});

function renderPage(
  props: {
    scope?: UsageScope;
    onChangeScope?: (scope: UsageScope) => void;
  } = {},
) {
  return render(
    <QueryClientProvider client={client}>
      <UsageMetricsPage organizationId="org-1" {...props} />
    </QueryClientProvider>,
  );
}

/** The section under a heading: a table with its note. */
function section(name: string): HTMLElement {
  const heading = screen.getByRole('heading', { name });
  const found = heading.closest('section');
  if (found === null) throw new Error(`no section "${name}"`);
  return found;
}
const rowOf = (table: HTMLElement, name: string): string[] => {
  const row = within(table).getByText(name).closest('tr');
  return within(row as HTMLElement)
    .getAllByRole('cell')
    .map((cell) => cell.textContent ?? '');
};

describe('UsageMetricsPage', () => {
  it('shows what the organization used, paid, and would have paid at OpenRouter', async () => {
    renderPage();
    expect(await screen.findByText('4,456')).toBeVisible();
    for (const [label, value] of [
      ['Total requests', '12'],
      ['Total cost', '$7.89'],
      ['Cached input', '75%'],
      ['Active users', '4'],
    ] as const) {
      expect(screen.getAllByText(label)[0]).toBeVisible();
      expect(screen.getByText(value)).toBeVisible();
    }
    // The name is on the card and heads the last column of every table.
    expect(screen.getAllByText('At OpenRouter prices').length).toBeGreaterThan(
      1,
    );
    expect(screen.getByText('$12.34')).toBeVisible();
  });

  it('lists each team and project with its input, output and cost, gone and missing ones by name [GOV-R26]', async () => {
    renderPage();
    await screen.findByText('Finance');
    const teams = section('Usage by team');
    expect(rowOf(teams, 'Finance')).toEqual([
      'Finance',
      '9',
      '1,000',
      '50',
      '$0.00',
      '$2.50',
    ]);
    expect(within(teams).getByText('Deleted team')).toBeVisible();
    expect(within(teams).getByText('No team')).toBeVisible();
    // Why the rows can add up to more than the total.
    expect(
      within(teams).getByText(/Someone in several teams counts in each/),
    ).toBeVisible();

    const projects = section('Usage by project');
    expect(within(projects).getByText('Year end')).toBeVisible();
    expect(within(projects).getByText('Not in a project')).toBeVisible();
  });

  it('narrows the whole page to a team or project by a button the keyboard can reach', async () => {
    const { user } = renderPage();
    await user.click(
      await screen.findByRole('button', { name: 'Filter by Finance' }),
    );
    await waitFor(() => expect(asked.at(-1)?.get('teamId')).toBe('team-1'));
    // The usage of no team is nothing to narrow the page to.
    expect(
      screen.queryByRole('button', { name: 'Filter by No team' }),
    ).not.toBeInTheDocument();

    await user.click(
      await screen.findByRole('button', { name: 'Filter by Year end' }),
    );
    await waitFor(() => {
      expect(asked.at(-1)?.get('projectId')).toBe('project-1');
      expect(asked.at(-1)?.get('teamId')).toBe('team-1');
    });
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(asked.at(-1)?.has('teamId')).toBe(false));
    expect(asked.at(-1)?.has('projectId')).toBe(false);
  });

  it('names the team it is narrowed to, and shows no table of teams then', async () => {
    answer({ ...REPORT, narrowedTo: { teamName: 'Finance' } });
    const onChangeScope = vi.fn();
    const { user } = renderPage({
      scope: { teamId: 'team-1', projectId: undefined },
      onChangeScope,
    });
    expect(await screen.findByText('Team: Finance')).toBeVisible();
    expect(asked[0]?.get('teamId')).toBe('team-1');
    expect(
      screen.queryByRole('heading', { name: 'Usage by team' }),
    ).not.toBeInTheDocument();
    expect(section('Usage by project')).toBeVisible();

    // One change for both, so a link never holds half of it.
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onChangeScope).toHaveBeenCalledExactlyOnceWith({});
  });

  it('offers every drill-down row as a named button the keyboard can reach', async () => {
    renderPage();
    // `onRowClick` is a pointer convenience only — a `<tr>` takes no focus —
    // so the row's lead label is the real, named action (A11Y-A3).
    expect(
      await screen.findByRole('button', { name: 'Filter by deepseek-flash' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Filter by Alice the agent' }),
    ).toBeInTheDocument();
  });

  it('names a project agent and labels the automation bucket, never an id', async () => {
    renderPage();

    expect(await screen.findByText('Alice the agent')).toBeInTheDocument();
    expect(screen.getByText('invoices/monthly')).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('Automations (triggers)')).toBeInTheDocument();
    expect(
      screen.getByText(/Each row is the member who sent the chat/),
    ).toBeInTheDocument();
    expect(screen.queryByText('__automation__')).not.toBeInTheDocument();
    expect(screen.queryByText('agent-1')).not.toBeInTheDocument();
  });

  it('passes axe audit in its loaded state', async () => {
    const { container } = renderPage();
    await screen.findByText('4,456');
    await checkAccessibility(container);
  });
});

describe('what the usage page says about its figures', () => {
  it('says nothing where there is nothing to explain but the prices’ age', async () => {
    renderPage();
    expect(
      await screen.findByText(/^Prices from OpenRouter, read on .*2026/),
    ).toBeVisible();
    expect(screen.queryByText(/ran on a subscription/)).toBeNull();
    expect(screen.queryByText(/has no price for/)).toBeNull();
    expect(screen.queryByText(/are recorded since/)).toBeNull();
  });

  it('puts a price on subscription work, and names what the figures leave out', async () => {
    answer({
      ...REPORT,
      summary: {
        ...REPORT.summary,
        subscriptionTokens: 2_000,
        subscriptionListCostCents: 445,
        unpricedTokens: 300,
        estimatedTokens: 77,
      },
      olderUsage: { detailedSince: '2026-12-29' },
    });
    renderPage();
    expect(
      await screen.findByText(
        /^2,000 tokens ran on a subscription.*would have cost \$4\.45\.$/,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(/^OpenRouter has no price for 300 tokens\./),
    ).toBeVisible();
    expect(screen.getByText(/^Tale counted 77 tokens itself/)).toBeVisible();
    // The ledger's day, whatever the reader's time zone.
    expect(
      screen.getByText(/are recorded since .*29.*2026\. Older usage/),
    ).toBeVisible();
  });

  it('reads the prices again on request, then the figures', async () => {
    backend.on(REFRESH, () =>
      Response.json({ prices: { ...PRICES, origin: 'refreshed' } }),
    );
    const { user } = renderPage();
    await user.click(
      await screen.findByRole('button', { name: 'Update prices' }),
    );
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(backend.count(REFRESH)).toBe(1);
  });

  it('keeps the figures and says so when the prices cannot be read', async () => {
    backend.on(REFRESH, () => serviceUnavailable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { user } = renderPage();
    const update = await screen.findByRole('button', { name: 'Update prices' });
    await user.click(update);
    await waitFor(() => expect(backend.count(REFRESH)).toBe(1));
    await waitFor(() => expect(update).toBeEnabled());
    expect(asked).toHaveLength(1);
    expect(screen.getByText('4,456')).toBeVisible();
  });

  it('offers no update where the deployment does not call out, and names a failed one', async () => {
    answer({ ...REPORT, prices: { ...PRICES, automatic: false } });
    const { unmount } = renderPage();
    expect(
      await screen.findByText(/Automatic updates are switched off/),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Update prices' })).toBeNull();
    unmount();
    client.clear();

    answer({ ...REPORT, prices: { ...PRICES, failed: true } });
    renderPage();
    expect(
      await screen.findByText(/last attempt to read newer prices failed/),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Update prices' })).toBeEnabled();
  });
});
