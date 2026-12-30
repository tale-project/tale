// @vitest-environment node
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TaskError } from '../domains/tasks/service.ts';
import type { RestEnv } from './shared.ts';
import { createMetricsRestRoutes, readGroupBy } from './v1-metrics.ts';

const mocks = vi.hoisted(() => ({
  readUsageRows: vi.fn(),
  readChatMetrics: vi.fn(),
  readRunMetrics: vi.fn(),
  getProjectListMetrics: vi.fn(),
  getProjectTaskMetrics: vi.fn(),
  sendMetricsReport: vi.fn(),
  readFilterNames: vi.fn(),
  loadProjectOrThrow: vi.fn(),
  assertReadable: vi.fn(),
  checkUserRateLimit: vi.fn(),
}));

vi.mock('../domains/governance/usage-rows.ts', async (original) => ({
  ...(await original<typeof import('../domains/governance/usage-rows.ts')>()),
  readUsageRows: mocks.readUsageRows,
}));
vi.mock('../domains/metrics/chats.ts', () => ({
  readChatMetrics: mocks.readChatMetrics,
}));
vi.mock('../domains/metrics/runs.ts', () => ({
  readRunMetrics: mocks.readRunMetrics,
}));
vi.mock('../domains/metrics/options.ts', () => ({
  readFilterNames: mocks.readFilterNames,
}));
vi.mock('../domains/metrics/report/index.ts', () => ({
  sendMetricsReport: mocks.sendMetricsReport,
}));
vi.mock('../domains/tasks/metrics.ts', () => ({
  getProjectTaskMetrics: mocks.getProjectTaskMetrics,
}));
vi.mock('../domains/tasks/project-list-metrics.ts', () => ({
  getProjectListMetrics: mocks.getProjectListMetrics,
}));
vi.mock('../domains/projects/service.ts', async (original) => ({
  ...(await original<typeof import('../domains/projects/service.ts')>()),
  getProjectAuthContext: async (
    _sql: unknown,
    caller: { organizationId: string; userId: string; role: string },
  ) => ({ ...caller, teamIds: [] }),
  loadProjectOrThrow: mocks.loadProjectOrThrow,
  assertReadable: mocks.assertReadable,
}));
vi.mock('../lib/rate-limit.ts', async (original) => ({
  ...(await original<typeof import('../lib/rate-limit.ts')>()),
  checkUserRateLimit: mocks.checkUserRateLimit,
}));

const { ProjectError } = await import('../domains/projects/service.ts');
const { RateLimitExceededError } = await import('../lib/rate-limit.ts');

const FIGURES = {
  requests: 1,
  inputTokens: 90,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 10,
  reasoningTokens: 0,
  tokens: 100,
  costCents: 1.5,
  listCostCents: 2,
  unpricedTokens: 0,
  estimatedTokens: 0,
};
const DECEMBER = 'from=2026-12-01&to=2026-12-30';

function door(role = 'admin') {
  const app = new Hono<RestEnv>();
  app.use(async (c, next) => {
    c.set('role', role);
    c.set('organizationId', 'org');
    c.set('userId', 'caller');
    c.set('apiKeyId', 'key');
    c.set('apiKeyOwner', null);
    return next();
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every read is a double
  app.route('/', createMetricsRestRoutes({ sql: {} as unknown as Sql }));
  return {
    get: async (path: string) => {
      const response = await app.request(path);
      const type = response.headers.get('content-type') ?? '';
      return {
        status: response.status,
        type,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the assertions below read it
        body: (type.startsWith('application/json')
          ? await response.json()
          : null) as Record<string, unknown> | null,
      };
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-30T15:00:00Z') });
  mocks.readUsageRows.mockResolvedValue({ rows: [], total: FIGURES });
  mocks.readFilterNames.mockResolvedValue({});
  mocks.readChatMetrics.mockResolvedValue({ chats: true });
  mocks.readRunMetrics.mockResolvedValue({ runs: true });
  mocks.getProjectListMetrics.mockResolvedValue({ projects: [] });
  mocks.getProjectTaskMetrics.mockResolvedValue({ project: { id: 'p' } });
  mocks.loadProjectOrThrow.mockImplementation(async (_sql, id: string) => ({
    id,
  }));
  mocks.sendMetricsReport.mockResolvedValue(
    new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('who may read the metrics over the API [MET-R4]', () => {
  const ORGANIZATION = [
    '/metrics/usage',
    '/metrics/chats',
    '/metrics/runs',
    '/metrics/projects',
    '/metrics/report',
  ];

  it.each(['member', 'editor', 'developer', 'disabled'])(
    'refuses a %s the organization’s, whatever the query, before anything is read',
    async (role) => {
      for (const path of ORGANIZATION) {
        const { status, body } = await door(role).get(`${path}?nonsense=1`);
        expect([path, status, body?.code]).toEqual([
          path,
          403,
          'ROLE_FORBIDDEN',
        ]);
      }
      expect(mocks.readUsageRows).not.toHaveBeenCalled();
      expect(mocks.sendMetricsReport).not.toHaveBeenCalled();
    },
  );

  it.each(['owner', 'admin'])('answers an %s', async (role) => {
    for (const path of ORGANIZATION) {
      expect((await door(role).get(path)).status, path).toBe(200);
    }
  });

  it('answers one project’s to whoever can read it, and hides one they cannot', async () => {
    expect((await door('member').get('/projects/p/metrics')).status).toBe(200);
    expect(mocks.getProjectTaskMetrics).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ organizationId: 'org', userId: 'caller' }),
      'p',
      { from: '2026-12-01', to: '2026-12-30' },
    );
    mocks.assertReadable.mockImplementation(() => {
      throw new ProjectError('PROJECT_FORBIDDEN', 'No access', 403);
    });
    const hidden = await door('member').get('/projects/p/metrics');
    expect(hidden).toMatchObject({
      status: 404,
      body: { code: 'PROJECT_NOT_FOUND' },
    });
    expect(mocks.getProjectTaskMetrics).toHaveBeenCalledOnce();
  });
});

describe('GET /metrics/usage', () => {
  it('answers one row per combination, each id with its name beside it', async () => {
    mocks.readUsageRows.mockResolvedValue({
      rows: [
        { keys: ['2026-12-01', 'team-1', 'chat'], ...FIGURES },
        { keys: ['2026-12-01', 'team-gone', ''], ...FIGURES },
        { keys: ['2026-12-01', null, null], ...FIGURES },
      ],
      total: { ...FIGURES, requests: 3 },
    });
    mocks.readFilterNames.mockResolvedValue({
      team: new Map([['team-1', 'Growth']]),
    });
    const { status, body } = await door().get(
      `/metrics/usage?${DECEMBER}&groupBy=day,team,source&team=team-1,team-2`,
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      range: { from: '2026-12-01', to: '2026-12-30' },
      groupBy: ['day', 'team', 'source'],
      total: { ...FIGURES, requests: 3 },
      page: [
        {
          day: '2026-12-01',
          team: 'team-1',
          teamName: 'Growth',
          source: 'chat',
          ...FIGURES,
        },
        {
          day: '2026-12-01',
          team: 'team-gone',
          teamName: null,
          source: null,
          ...FIGURES,
        },
        {
          day: '2026-12-01',
          team: null,
          teamName: null,
          source: null,
          ...FIGURES,
        },
      ],
      isDone: true,
      continueCursor: '',
    });
    expect(mocks.readUsageRows).toHaveBeenCalledWith({}, 'org', {
      from: '2026-12-01',
      to: '2026-12-30',
      filter: { team: ['team-1', 'team-2'] },
      by: ['day', 'team', 'source'],
      limit: 101,
      offset: 0,
    });
    // Only what is in the rows is looked up.
    expect(mocks.readFilterNames).toHaveBeenCalledWith({}, 'org', {
      team: ['team-1', 'team-gone'],
    });
  });

  it('walks its pages by a cursor that fits this question alone', async () => {
    const rows = Array.from({ length: 3 }, (_, index) => ({
      keys: [`2026-12-0${index + 1}`],
      ...FIGURES,
    }));
    mocks.readUsageRows.mockResolvedValue({ rows, total: FIGURES });
    const first = await door().get(`/metrics/usage?${DECEMBER}&limit=2`);
    expect(first.body).toMatchObject({ isDone: false });
    expect(first.body?.page).toHaveLength(2);
    const cursor = encodeURIComponent(String(first.body?.continueCursor));

    mocks.readUsageRows.mockResolvedValue({
      rows: rows.slice(2),
      total: FIGURES,
    });
    const second = await door().get(
      `/metrics/usage?${DECEMBER}&limit=2&cursor=${cursor}`,
    );
    expect(second.body).toMatchObject({ isDone: true, continueCursor: '' });
    expect(mocks.readUsageRows).toHaveBeenLastCalledWith(
      {},
      'org',
      expect.objectContaining({ offset: 2, limit: 3 }),
    );
    for (const other of [
      `${DECEMBER}&provider=openai`,
      `${DECEMBER}&groupBy=month`,
      'from=2026-12-02&to=2026-12-30',
    ]) {
      const refused = await door().get(
        `/metrics/usage?${other}&limit=2&cursor=${cursor}`,
      );
      expect([other, refused.status, refused.body?.code]).toEqual([
        other,
        400,
        'INVALID_CURSOR',
      ]);
    }
  });

  it.each([
    ['from=2026-12-01', 'to'],
    ['from=2026-12-30&to=2026-12-01', 'to'],
    ['from=2020-01-01&to=2026-12-01', 'to'],
    ['source=telepathy', 'source'],
    ['billing=free', 'billing'],
    ['groupBy=weather', 'groupBy'],
    ['groupBy=day,month', 'groupBy'],
    ['groupBy=day,team,project,person,model,provider', 'groupBy'],
    ['provider=', 'provider'],
    ['providers=openai', 'providers'],
    ['provider=openai&provider=anthropic', 'provider'],
  ])('refuses %s, naming the parameter', async (query, path) => {
    const { status, body } = await door().get(`/metrics/usage?${query}`);
    expect(status).toBe(400);
    expect(body).toMatchObject({
      code: 'INVALID_QUERY',
      error: expect.stringContaining(`"${path}"`),
      data: { issues: [expect.objectContaining({ path })] },
    });
    expect(mocks.readUsageRows).not.toHaveBeenCalled();
  });

  it('answers by day when it is not told what by, in the order it is told', () => {
    expect(readGroupBy(undefined)).toEqual(['day']);
    expect(readGroupBy('model, team,model')).toEqual(['model', 'team']);
  });
});

describe('the other metrics', () => {
  it('take the filters they can answer for, and refuse the ones they cannot', async () => {
    await door().get(`/metrics/chats?${DECEMBER}&provider=openai&team=a`);
    expect(mocks.readChatMetrics).toHaveBeenCalledWith(
      {},
      'org',
      expect.objectContaining({
        range: { from: '2026-12-01', to: '2026-12-30' },
        filter: { provider: ['openai'], team: ['a'] },
      }),
    );
    await door().get('/metrics/runs?runtime=codex');
    expect(mocks.readRunMetrics).toHaveBeenCalledWith(
      {},
      'org',
      expect.objectContaining({ filter: { runtime: ['codex'] } }),
    );
    for (const [path, stranger] of [
      ['/metrics/chats?runtime=codex', 'runtime'],
      ['/metrics/runs?billing=metered', 'billing'],
      ['/metrics/projects?provider=openai', 'provider'],
      ['/projects/p/metrics?team=a', 'team'],
    ]) {
      const { status, body } = await door().get(path ?? '');
      expect([path, status, body?.code]).toEqual([path, 400, 'INVALID_QUERY']);
      expect(body?.error).toContain(`"${stranger}"`);
    }
  });

  it('list the projects the filter names', async () => {
    await door().get('/metrics/projects?project=b,a');
    expect(mocks.getProjectListMetrics).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ role: 'admin' }),
      { from: '2026-12-01', to: '2026-12-30' },
      ['a', 'b'],
    );
  });
});

describe('GET /metrics/report', () => {
  it('answers the PDF of the days, the filter and the parts asked for', async () => {
    const { status, type } = await door().get(
      `/metrics/report?${DECEMBER}&provider=openai&sections=runs,usage&locale=de-CH`,
    );
    expect([status, type]).toEqual([200, 'application/pdf']);
    expect(mocks.sendMetricsReport).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ organizationId: 'org' }),
      {
        range: { from: '2026-12-01', to: '2026-12-30' },
        filter: { provider: ['openai'] },
        sections: ['usage', 'runs'],
        locale: 'de-CH',
      },
    );
  });

  it('is every part, in English, unless it is told otherwise', async () => {
    await door().get('/metrics/report');
    expect(mocks.sendMetricsReport).toHaveBeenCalledWith(
      {},
      expect.anything(),
      expect.objectContaining({
        sections: ['usage', 'chats', 'runs', 'projects'],
        locale: 'en',
      }),
    );
  });

  it('is charged to the caller’s budget for reports, once the question makes sense', async () => {
    const refused = await door().get('/metrics/report?sections=weather');
    expect(refused).toMatchObject({
      status: 400,
      body: { code: 'INVALID_QUERY' },
    });
    expect(mocks.checkUserRateLimit).not.toHaveBeenCalled();
    mocks.checkUserRateLimit.mockRejectedValue(
      new RateLimitExceededError('metrics:report', 30_000),
    );
    const limited = await door().get('/metrics/report');
    expect(limited).toMatchObject({
      status: 429,
      body: { code: 'RATE_LIMITED' },
    });
    expect(mocks.checkUserRateLimit).toHaveBeenCalledWith(
      {},
      'metrics:report',
      'caller',
    );
    expect(mocks.sendMetricsReport).not.toHaveBeenCalled();
  });

  it('answers a project that is gone as every project route does', async () => {
    mocks.sendMetricsReport.mockRejectedValue(
      new TaskError('PROJECT_NOT_FOUND', 'Project not found', 404),
    );
    expect(await door().get('/metrics/report?project=gone')).toMatchObject({
      status: 404,
      body: { code: 'PROJECT_NOT_FOUND' },
    });
  });
});
