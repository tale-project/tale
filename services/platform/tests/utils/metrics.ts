import type { ChatMetrics } from '../../lib/shared/chat-metrics.ts';
import type {
  ProjectListMetrics,
  ProjectMetrics,
} from '../../lib/shared/project-metrics.ts';
import type { RunMetrics } from '../../lib/shared/run-metrics.ts';
import type {
  UsageFigures,
  UsageReportResponse,
} from '../../lib/shared/usage-metrics.ts';

/**
 * A small organization's metrics for two days in December, with one of
 * everything a page can show: what the tests of the pages, of their shared
 * descriptions and of the PDF report render.
 */

export const RANGE = { from: '2026-12-29', to: '2026-12-30' };
export const PREVIOUS = { from: '2026-12-27', to: '2026-12-28' };
const ranges = { range: RANGE, previousRange: PREVIOUS };
const DAYS = [RANGE.from, RANGE.to] as const;

export function usageFigures(
  tokens: number,
  costCents: number,
  listCostCents = costCents,
): UsageFigures {
  return {
    requests: 10,
    inputTokens: tokens * 0.9,
    cachedInputTokens: tokens * 0.6,
    cacheWriteTokens: 0,
    outputTokens: tokens * 0.1,
    reasoningTokens: 0,
    tokens,
    costCents,
    listCostCents,
  };
}

export const USAGE: UsageReportResponse = {
  ...ranges,
  summary: {
    ...usageFigures(1_234_567, 2_154, 7_009),
    activeUsers: 3,
    subscriptionTokens: 1_000_000,
    subscriptionListCostCents: 4_855,
    unpricedTokens: 215_000,
    estimatedTokens: 1_200,
  },
  previous: { ...usageFigures(1_000_000, 1_024), activeUsers: 2 },
  series: DAYS.map((day) =>
    Object.assign({ day }, usageFigures(600_000, 1_077)),
  ),
  teams: [
    { teamId: 'team-growth', name: 'Growth', ...usageFigures(900_000, 1_500) },
    { teamId: 'team-gone', name: null, ...usageFigures(200_000, 400) },
    { teamId: null, name: null, ...usageFigures(100_000, 254) },
  ],
  projects: [
    {
      projectId: 'project-site',
      name: 'Website relaunch',
      ...usageFigures(900_000, 1_500),
    },
    { projectId: 'project-gone', name: null, ...usageFigures(20_000, 40) },
    { projectId: null, name: null, ...usageFigures(300_000, 614) },
  ],
  people: [
    { userId: 'user-ada', displayName: 'Ada', ...usageFigures(800_000, 1_400) },
    {
      userId: '__automation__',
      displayName: '__automation__',
      ...usageFigures(300_000, 500),
    },
    {
      userId: 'key-team',
      displayName: 'key-team',
      apiKey: { kind: 'team', teamName: 'Growth', projectName: null },
      ...usageFigures(50_000, 100),
    },
    {
      userId: 'key-project',
      displayName: 'key-project',
      apiKey: {
        kind: 'project',
        teamName: null,
        projectName: 'Website relaunch',
      },
      ...usageFigures(50_000, 100),
    },
    {
      userId: 'key-organization',
      displayName: 'key-organization',
      apiKey: { kind: 'organization', teamName: null, projectName: null },
      ...usageFigures(34_567, 54),
    },
  ],
  sources: [
    {
      source: 'agent',
      runtime: 'claude-code',
      ...usageFigures(700_000, 0, 4_855),
    },
    { source: 'chat', runtime: null, ...usageFigures(500_000, 2_000) },
    { source: null, runtime: null, ...usageFigures(34_567, 154) },
  ],
  providers: [
    { provider: 'anthropic', ...usageFigures(700_000, 0, 4_855) },
    { provider: 'openai', ...usageFigures(534_567, 2_154) },
  ],
  models: [
    {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      ...usageFigures(700_000, 0, 4_855),
    },
    { provider: 'openai', model: 'gpt-5.5', ...usageFigures(534_567, 2_154) },
  ],
  voiceModels: [
    {
      provider: 'openai',
      model: 'gpt-4o-mini-tts',
      requests: 6,
      characters: 14_400,
      costCents: 18,
    },
  ],
  assistants: [
    { agentSlug: 'assistant', ...usageFigures(500_000, 1_000) },
    {
      agentSlug: 'agent-1',
      displayName: 'Content editor',
      ...usageFigures(500_000, 900),
    },
    { agentSlug: '__direct_api__', ...usageFigures(100_000, 100) },
    { agentSlug: '__transcription__', ...usageFigures(50_000, 60) },
    { agentSlug: '__tts__', ...usageFigures(50_000, 60) },
    { agentSlug: '__embedding__', ...usageFigures(34_567, 34) },
  ],
  prices: {
    capturedAt: '2026-12-30T04:00:00.000Z',
    origin: 'refreshed',
    failed: false,
    automatic: true,
  },
};

const chatFigures = {
  replies: 40,
  failed: 2,
  blocked: 1,
  helpful: 9,
  notHelpful: 1,
};

export const CHATS: ChatMetrics = {
  ...ranges,
  hasAnyReply: true,
  summary: chatFigures,
  previous: { replies: 30, failed: 3, blocked: 0, helpful: 4, notHelpful: 1 },
  series: DAYS.map((day) => ({
    day,
    replies: 20,
    failed: 1,
    blocked: 0,
    helpful: 4,
    notHelpful: 1,
  })),
  assistants: [
    { agent: 'assistant', ...chatFigures },
    { agent: 'agent-1', displayName: 'Content editor', ...chatFigures },
    { agent: null, ...chatFigures, helpful: 0, notHelpful: 0 },
  ],
  models: [
    { provider: 'openai', model: 'gpt-5.5', ...chatFigures },
    { provider: '', model: 'house-model', ...chatFigures },
  ],
  errors: [
    { code: 'rate_limited', count: 1 },
    { code: 'context_length', count: 1 },
  ],
  recentErrors: [
    {
      at: Date.UTC(2026, 11, 30, 9),
      code: 'rate_limited',
      provider: 'openai',
      model: 'gpt-5.5',
      agent: 'assistant',
    },
    {
      at: Date.UTC(2026, 11, 29, 9),
      code: 'context_length',
      provider: null,
      model: null,
      agent: null,
    },
  ],
  comparisons: {
    total: 3,
    decisive: 1,
    ties: 1,
    bothBad: 1,
    sameModel: 2,
    matchups: [
      {
        modelLeft: 'claude-opus-5-5',
        modelRight: 'gpt-5.5',
        leftWins: 1,
        rightWins: 0,
        ties: 1,
        bothBad: 1,
        total: 3,
      },
    ],
  },
  guardrails: {
    total: 4,
    previousTotal: 5,
    blocked: 1,
    events: [
      { filter: 'pii', kind: 'detected', count: 2 },
      { filter: 'chat_filter', kind: 'blocked', count: 1 },
      { filter: 'moderation_provider', kind: 'step_error', count: 1 },
    ],
    series: DAYS.map((day) => ({ day, detected: 1, blocked: 0, errors: 0 })),
  },
};

const runFigures = {
  runs: 20,
  succeeded: 15,
  failed: 2,
  timedOut: 1,
  cancelled: 1,
};
const agentFigures = { ...runFigures, medianMs: 651_000, p95Ms: 2_505_000 };
const automationFigures = {
  ...runFigures,
  timedOut: 0,
  running: 1,
  waiting: 1,
  queued: 0,
  averageMs: 66_000,
};
const LAST_RUN = Date.UTC(2026, 11, 30, 6);

export const RUNS: RunMetrics = {
  ...ranges,
  agents: {
    summary: { ...agentFigures, resumed: 3 },
    previous: { ...agentFigures, runs: 10, succeeded: 9 },
    series: DAYS.map((day) => Object.assign({ day }, runFigures)),
    runtimes: [
      { runtime: 'claude-code', ...agentFigures },
      { runtime: null, ...agentFigures, medianMs: null, p95Ms: null },
    ],
    agents: [
      {
        agent: 'agent-1',
        displayName: 'Content editor',
        automation: false,
        lastRunAt: LAST_RUN,
        ...agentFigures,
      },
      {
        agent: 'weekly-report',
        automation: true,
        lastRunAt: LAST_RUN,
        ...agentFigures,
      },
      { agent: null, automation: false, lastRunAt: LAST_RUN, ...agentFigures },
    ],
  },
  automations: {
    summary: automationFigures,
    previous: { ...automationFigures, runs: 25 },
    series: DAYS.map((day) => ({ day, ...runFigures, timedOut: 0 })),
    automations: [
      { name: 'weekly-report', lastRunAt: LAST_RUN, ...automationFigures },
    ],
  },
};

const delivery = {
  created: 9,
  completed: 7,
  completedByAgents: 3,
  cancelled: 1,
  cycleMs: 7 * 36 * 60 * 60 * 1000,
  cycleCount: 7,
  agentRuns: 12,
  agentRunsFailed: 2,
};

export const PROJECTS: ProjectListMetrics = {
  ...ranges,
  summary: delivery,
  previous: { ...delivery, completed: 5 },
  series: DAYS.map((day) => ({ day, created: 4, completed: 3, cancelled: 0 })),
  projects: [
    {
      projectId: 'project-site',
      name: 'Website relaunch',
      archived: false,
      ...delivery,
      usage: usageFigures(900_000, 1_500),
    },
    {
      projectId: 'project-old',
      name: 'Old campaign',
      archived: true,
      ...delivery,
      completed: 0,
      completedByAgents: 0,
      cycleMs: 0,
      cycleCount: 0,
      usage: usageFigures(0, 0),
    },
  ],
};

const projectFigures = {
  ...delivery,
  reviewsPassed: 3,
  changesRequested: 2,
  questions: 1,
};

export const PROJECT: ProjectMetrics = {
  ...ranges,
  project: { id: 'project-site', name: 'Website relaunch' },
  summary: projectFigures,
  previous: { ...projectFigures, completed: 5 },
  series: DAYS.map((day) => ({
    day,
    ...projectFigures,
    open: { backlog: 1, todo: 2, in_progress: 3, in_review: 1 },
    overdue: 1,
    stale: 1,
  })),
  usage: {
    current: usageFigures(900_000, 1_500),
    previous: usageFigures(500_000, 900),
    series: DAYS.map((day) =>
      Object.assign({ day }, usageFigures(450_000, 750)),
    ),
  },
  capped: true,
};
