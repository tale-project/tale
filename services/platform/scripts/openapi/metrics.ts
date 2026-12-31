import { MAX_METRICS_RANGE_DAYS } from '@tale/ui/metrics/metrics-range';

import { USAGE_DIMENSIONS } from '../../backend/domains/governance/usage-rows.ts';
import { REPORT_SECTIONS } from '../../backend/domains/metrics/query.ts';
import { CHAT_ERROR_CODES } from '../../lib/shared/chat-errors.ts';
import { USAGE_SOURCES } from '../../lib/shared/constants/usage.ts';
import {
  AGENT_RUN_FACETS,
  CHAT_FACETS,
  METRICS_FACETS,
  PROJECT_FACETS,
  USAGE_BILLINGS,
  type MetricsFacet,
} from '../../lib/shared/metrics-filter.ts';
import type { Json } from './spec.ts';

/**
 * The metrics operations of the OpenAPI document and the shapes they answer:
 * the plain data behind Settings → Metrics (`backend/rest/v1-metrics.ts`).
 * `spec.ts` hands its builders in, so an operation here reads like every
 * other.
 */
export interface SpecBuilders {
  ref: (name: string) => Json;
  queryParam: (name: string, description: string) => Json;
  pathParam: (name: string, description: string) => Json;
  paginationParams: (max: number, fallback: number) => Json[];
  jsonResponse: (description: string, schema?: Json) => Json;
  errorResponse: (description: string) => Json;
  nullable: (schema: Json) => Json;
  orgSlugHeaderParam: Json;
  security: Json[];
  standardErrors: Json;
  PAGINATION: string;
}

const text = (description: string): Json => ({ type: 'string', description });
const count = (description: string): Json => ({
  type: 'integer',
  minimum: 0,
  description,
});
const amount = (description: string): Json => ({
  type: 'number',
  minimum: 0,
  description,
});
const day = (description: string): Json => ({
  type: 'string',
  format: 'date',
  description,
  example: '2026-12-01',
});

/** An object whose properties are all there but for the ones named. */
function object(
  properties: Record<string, Json>,
  description: string,
  optional: readonly string[] = [],
): Json {
  return {
    type: 'object',
    description,
    required: Object.keys(properties).filter(
      (name) => !optional.includes(name),
    ),
    properties,
  };
}

const list = (items: Json, description: string): Json => ({
  type: 'array',
  items,
  description,
});

const FACETS: Record<MetricsFacet, string> = {
  team: 'Team ids (`GET /api/v1/teams`). Usage counts for the teams the person was in at the time',
  project: 'Project ids (`GET /api/v1/projects`)',
  person: 'User ids',
  source: `What asked for the AI call: ${USAGE_SOURCES.map((name) => `\`${name}\``).join(', ')}`,
  runtime:
    'Agent runtimes the work ran on, by slug (`harnesses` of `GET /api/v1/models`), e.g. `claude-code`',
  provider: 'AI providers by slug, e.g. `openai`',
  model: 'Model ids, as the provider names them',
  agent:
    'Assistants and agents: `assistant` for the workspace’s own chat assistant, project agents by id, automations by name',
  billing: `How the call was paid for: ${USAGE_BILLINGS.map((name) => `\`${name}\``).join(' or ')} (a plan or a sign-in that costs nothing per call)`,
};

const USAGE_FIGURES: Record<string, Json> = {
  requests: count('Model requests'),
  inputTokens: count('All input tokens, those from the cache included'),
  cachedInputTokens: count(
    'The input tokens the provider read from its prompt cache',
  ),
  cacheWriteTokens: count('The input tokens it wrote to its prompt cache'),
  outputTokens: count('All output tokens, reasoning included'),
  reasoningTokens: count('The output tokens spent on reasoning'),
  tokens: count('Input and output tokens together'),
  costCents: amount(
    'What the calls cost the organization, in US cents with fractions: 0 on a subscription',
  ),
  listCostCents: amount(
    'What the same tokens cost at OpenRouter’s prices, in US cents with fractions, whoever served them and however they were paid for',
  ),
};

const MEASURES: Record<string, Json> = {
  ...USAGE_FIGURES,
  unpricedTokens: count(
    'The tokens OpenRouter has no price for, which `listCostCents` leaves out',
  ),
  estimatedTokens: count(
    'The tokens Tale counted itself, because the call ended before its provider reported any',
  ),
};

const CHAT_FIGURES: Record<string, Json> = {
  replies: count('The assistants’ replies, failed and withheld ones included'),
  failed: count('The replies that ended in an error'),
  blocked: count('The replies a guardrail withheld'),
  helpful: count('Ratings with a thumbs up'),
  notHelpful: count('Ratings with a thumbs down'),
};

const RUN_FIGURES: Record<string, Json> = {
  runs: count('Every run that started, unfinished ones included'),
  succeeded: count('Runs that succeeded'),
  failed: count('Runs that failed'),
  timedOut: count('Runs that ended because they reached their time limit'),
  cancelled: count('Runs that somebody stopped'),
};

const DELIVERY_FIGURES: Record<string, Json> = {
  created: count('Tasks created'),
  completed: count('Tasks completed'),
  completedByAgents: count('The completed tasks an agent was assigned to'),
  cancelled: count('Tasks cancelled'),
  cycleMs: amount(
    'The time from the start of work to completion, in milliseconds, added up over `cycleCount` tasks',
  ),
  cycleCount: count('The completed tasks that were timed'),
  agentRuns: count('Agent runs on the tasks'),
  agentRunsFailed: count('The agent runs that failed'),
};

const PROJECT_FIGURES: Record<string, Json> = {
  ...DELIVERY_FIGURES,
  reviewsPassed: count('Reviews that approved a task'),
  changesRequested: count('Reviews that sent a task back'),
  questions: count('Questions agents asked people'),
};

export function metricsSchemas({
  ref,
  nullable,
  PAGINATION,
}: SpecBuilders): Record<string, Json> {
  const id = text('Its id');
  const name = (description: string) => nullable(text(description));
  const agentRuns = {
    ...RUN_FIGURES,
    medianMs: nullable(
      amount('Half of the runs took less than this, in milliseconds'),
    ),
    p95Ms: nullable(
      amount('Nineteen runs in twenty took less than this, in milliseconds'),
    ),
  };
  const automationRuns = {
    ...RUN_FIGURES,
    running: count('Runs at work'),
    waiting: count('Runs that wait for something'),
    queued: count('Runs that wait for their turn'),
    averageMs: nullable(
      amount('How long a finished run took on average, in milliseconds'),
    ),
  };
  const ranges = {
    range: ref('MetricsRange'),
    previousRange: ref('MetricsRange'),
  };
  const dimension = (description: string) => nullable(text(description));
  return {
    MetricsRange: object(
      { from: day('The first day'), to: day('The last day') },
      'Whole UTC days, both ends included',
    ),
    UsageFigures: object(USAGE_FIGURES, 'What AI calls add up to'),
    UsageRow: object(
      {
        day: day('The UTC day'),
        week: day('The Monday the week starts on'),
        month: text('The month, `YYYY-MM`'),
        team: dimension('The team’s id; `null` for work outside every team'),
        teamName: dimension('The team’s name; `null` when it is gone'),
        project: dimension(
          'The project’s id; `null` for work outside every project',
        ),
        projectName: dimension('The project’s name; `null` when it is gone'),
        person: dimension(
          'The user’s id, or `__automation__` for automations nobody started',
        ),
        personName: dimension(
          'The person’s name; `null` for a former member, a key that is no person’s, or an automation',
        ),
        source: nullable({
          type: 'string',
          enum: [...USAGE_SOURCES],
          description:
            'What asked for the call; `null` for usage from before it was recorded',
        }),
        runtime: dimension(
          'The agent runtime’s slug; `null` where none was involved',
        ),
        runtimeName: dimension('The agent runtime’s name'),
        provider: dimension('The AI provider’s slug'),
        providerName: dimension('The AI provider’s name'),
        model: dimension('The model id'),
        agent: dimension(
          'A project agent’s id, an automation’s name, `assistant` for the workspace’s own chat assistant, or the name of work Tale does itself (`thread-title`, `inbox-improve`); a value between double underscores (`__direct_api__`) is a call without one',
        ),
        agentName: dimension('The project agent’s name'),
        billing: nullable({
          type: 'string',
          enum: [...USAGE_BILLINGS],
          description: 'How the call was paid for',
        }),
        ...MEASURES,
      },
      'One combination of the dimensions `groupBy` names, with what it used. Only the dimensions asked for are there, each id or slug with its name beside it.',
      [
        'day',
        'week',
        'month',
        'team',
        'teamName',
        'project',
        'projectName',
        'person',
        'personName',
        'source',
        'runtime',
        'runtimeName',
        'provider',
        'providerName',
        'model',
        'agent',
        'agentName',
        'billing',
      ],
    ),
    UsageRowPage: {
      ...object(
        {
          page: list(ref('UsageRow'), 'The rows of this page'),
          isDone: { type: 'boolean' },
          continueCursor: text(
            'Pass back as `cursor` for the next page, with every other parameter unchanged; empty when `isDone`',
          ),
          range: ref('MetricsRange'),
          groupBy: list(
            { type: 'string', enum: [...USAGE_DIMENSIONS] },
            'The dimensions of the rows, in the order they are sorted by',
          ),
          total: object(
            MEASURES,
            'What the whole range adds up to under the filter, whatever the page. Rows by team or project can add up to more: a call counts in every team its person was in and in every project it belonged to.',
          ),
        },
        'Usage as plain rows',
      ),
      [PAGINATION]: 'keyset',
    },
    ChatMetrics: object(
      {
        ...ranges,
        hasAnyReply: {
          type: 'boolean',
          description: 'Whether the organization ever had a reply',
        },
        summary: object(CHAT_FIGURES, 'The range added up'),
        previous: object(CHAT_FIGURES, '`previousRange` added up'),
        series: list(
          object({ day: day('The UTC day'), ...CHAT_FIGURES }, 'One day'),
          'Every day of the range, oldest first',
        ),
        assistants: list(
          object(
            {
              agent: nullable(
                text(
                  'A project agent’s id, or `assistant` for the workspace’s own chat assistant; `null` for the ratings of a chat that is gone',
                ),
              ),
              displayName: text('The project agent’s name'),
              ...CHAT_FIGURES,
            },
            'One assistant',
            ['displayName'],
          ),
          'By assistant, the most replies first',
        ),
        models: list(
          object(
            {
              provider: text('The AI provider’s slug; empty when unknown'),
              model: text('The model id'),
              ...CHAT_FIGURES,
            },
            'One model',
          ),
          'By model, the most replies first',
        ),
        errors: list(
          object(
            {
              code: {
                type: 'string',
                enum: [...CHAT_ERROR_CODES],
                description: 'Why the replies failed',
              },
              count: count('How many did'),
            },
            'One reason',
          ),
          'The failed replies by reason',
        ),
        recentErrors: list(
          object(
            {
              at: {
                type: 'integer',
                minimum: 0,
                description: 'Epoch milliseconds',
              },
              code: {
                type: 'string',
                enum: [...CHAT_ERROR_CODES],
                description: 'Why the reply failed',
              },
              provider: name('The AI provider’s slug'),
              model: name('The model id'),
              agent: name('The assistant’s slug or the agent’s id'),
              displayName: text('The project agent’s name'),
            },
            'One failed reply',
            ['displayName'],
          ),
          'The newest failed replies, at most twenty',
        ),
        comparisons: object(
          {
            total: count('Verdicts on two different models'),
            decisive: count('Verdicts that preferred one of them'),
            ties: count('Verdicts that called it a tie'),
            bothBad: count('Verdicts that found neither good'),
            sameModel: count(
              'Verdicts on two copies of one model, counted nowhere else',
            ),
            matchups: list(
              object(
                {
                  modelLeft: text('One model id'),
                  modelRight: text('The other model id'),
                  leftWins: count('Verdicts for the left one'),
                  rightWins: count('Verdicts for the right one'),
                  ties: count('Ties'),
                  bothBad: count('Neither was good'),
                  total: count('All verdicts on the two'),
                },
                'Two models people compared',
              ),
              'Every pair, the most compared first',
            ),
          },
          'What people said when they compared two models side by side',
        ),
        guardrails: nullable(
          object(
            {
              total: count('Everything the guardrails did'),
              previousTotal: count('The same in `previousRange`'),
              blocked: count('Messages they blocked'),
              events: list(
                object(
                  {
                    filter: text('The guardrail'),
                    kind: text(
                      '`detected`, `blocked`, `step_error` or `circuit_open`',
                    ),
                    count: count('How often'),
                  },
                  'What one guardrail did',
                ),
                'By guardrail and what it did',
              ),
              series: list(
                object(
                  {
                    day: day('The UTC day'),
                    detected: count('Detections'),
                    blocked: count('Blocked messages'),
                    errors: count('Checks that failed'),
                  },
                  'One day',
                ),
                'Every day of the range, oldest first',
              ),
            },
            'What the guardrails did. `null` under a filter by provider or model: a guardrail’s event names neither',
          ),
        ),
      },
      'How the assistants’ replies went, and how people rated them',
    ),
    RunMetrics: object(
      {
        ...ranges,
        agents: object(
          {
            summary: object(
              {
                ...agentRuns,
                resumed: count('Runs that went on after an interruption'),
              },
              'The range added up',
            ),
            previous: object(agentRuns, '`previousRange` added up'),
            series: list(
              object({ day: day('The UTC day'), ...RUN_FIGURES }, 'One day'),
              'Every day of the range, oldest first',
            ),
            runtimes: list(
              object(
                {
                  runtime: name('The agent runtime’s slug'),
                  ...agentRuns,
                },
                'One agent runtime',
              ),
              'By agent runtime, the most runs first',
            ),
            agents: list(
              object(
                {
                  agent: name(
                    'A project agent’s id, or the name of the automation it worked for',
                  ),
                  displayName: text('The project agent’s name'),
                  automation: {
                    type: 'boolean',
                    description: 'It worked for an automation',
                  },
                  ...agentRuns,
                  lastRunAt: {
                    type: 'integer',
                    minimum: 0,
                    description: 'Epoch milliseconds',
                  },
                },
                'One agent',
                ['displayName'],
              ),
              'By agent, the most runs first',
            ),
          },
          'The runs of agents, on tasks and in automations',
        ),
        automations: nullable(
          object(
            {
              summary: object(automationRuns, 'The range added up'),
              previous: object(automationRuns, '`previousRange` added up'),
              series: list(
                object({ day: day('The UTC day'), ...RUN_FIGURES }, 'One day'),
                'Every day of the range, oldest first',
              ),
              automations: list(
                object(
                  {
                    name: text('The automation’s name'),
                    ...automationRuns,
                    lastRunAt: {
                      type: 'integer',
                      minimum: 0,
                      description: 'Epoch milliseconds',
                    },
                  },
                  'One automation',
                ),
                'By automation, the most runs first',
              ),
            },
            'The runs of automations. `null` under a filter by runtime, provider or model: a run of an automation has none',
          ),
        ),
      },
      'How the runs of agents and automations ended',
    ),
    ProjectListMetrics: object(
      {
        ...ranges,
        summary: object(DELIVERY_FIGURES, 'The range added up'),
        previous: object(DELIVERY_FIGURES, '`previousRange` added up'),
        series: list(
          object(
            {
              day: day('The UTC day'),
              created: count('Tasks created'),
              completed: count('Tasks completed'),
              cancelled: count('Tasks cancelled'),
            },
            'One day',
          ),
          'Every day of the range, oldest first',
        ),
        projects: list(
          object(
            {
              projectId: id,
              name: text('The project’s name'),
              archived: { type: 'boolean' },
              ...DELIVERY_FIGURES,
              usage: ref('UsageFigures'),
            },
            'One project',
          ),
          'Every project the key holder can see, an archived one only if it had work in the range',
        ),
      },
      'What the projects delivered, side by side',
    ),
    ProjectMetrics: object(
      {
        ...ranges,
        project: object(
          { id, name: text('The project’s name') },
          'The project',
        ),
        summary: object(PROJECT_FIGURES, 'The range added up'),
        previous: object(PROJECT_FIGURES, '`previousRange` added up'),
        series: list(
          object(
            {
              day: day('The UTC day'),
              ...PROJECT_FIGURES,
              open: object(
                {
                  backlog: count('In the backlog'),
                  todo: count('To do'),
                  in_progress: count('In progress'),
                  in_review: count('In review'),
                },
                'The open tasks as the day ended',
              ),
              overdue: count('Open tasks past their due date'),
              stale: count('Tasks in progress that did not move for a day'),
            },
            'One day',
          ),
          'Every day of the range, oldest first',
        ),
        usage: object(
          {
            current: ref('UsageFigures'),
            previous: ref('UsageFigures'),
            series: list(
              object({ day: day('The UTC day'), ...USAGE_FIGURES }, 'One day'),
              'Every day of the range, oldest first',
            ),
          },
          'What the project’s chats, agent runs and automations used of AI',
        ),
        capped: {
          type: 'boolean',
          description:
            'The project’s history is longer than one read holds: the figures are at least these',
        },
      },
      'What one project delivered and used',
    ),
  };
}

export function metricsPaths(build: SpecBuilders): Record<string, Json> {
  const {
    ref,
    queryParam,
    pathParam,
    paginationParams,
    jsonResponse,
    errorResponse,
    orgSlugHeaderParam,
    security,
    standardErrors,
  } = build;
  const range = [
    {
      ...queryParam(
        'from',
        'The first day. Give both ends or neither: without them the last 30 days, today included',
      ),
      schema: { type: 'string', format: 'date' },
    },
    {
      ...queryParam(
        'to',
        `The last day, at most ${MAX_METRICS_RANGE_DAYS} days in all; days that lie ahead are cut off`,
      ),
      schema: { type: 'string', format: 'date' },
    },
  ];
  const facets = (names: readonly MetricsFacet[]) =>
    names.map((name) =>
      queryParam(
        name,
        `${FACETS[name]}. Several separated by commas widen each other; different filters narrow each other`,
      ),
    );
  const adminOnly = errorResponse(
    'The key holder is neither an organization owner nor an admin (`ROLE_FORBIDDEN`)',
  );
  const operation = (
    summary: string,
    description: string,
    operationId: string,
    parameters: Json[],
    responses: Json,
  ): Json => ({
    get: {
      tags: ['Metrics'],
      summary,
      description,
      operationId,
      security,
      parameters: [orgSlugHeaderParam, ...parameters],
      responses: { ...standardErrors, ...responses },
    },
  });
  return {
    '/api/v1/metrics/usage': operation(
      'Read AI usage as plain rows',
      'Tokens, requests and cost for a range of UTC days, one row per combination of the dimensions `groupBy` names, sorted by them: `groupBy=day` is a time series, `groupBy=month,team,model` a monthly bill per team and model. Every AI call counts, whichever provider, agent runtime or device served it. `costCents` is what it cost the organization, `listCostCents` what the same tokens cost at OpenRouter’s prices, so work on subscriptions can be compared with metered work. For owners and admins.',
      'listUsage',
      [
        ...range,
        {
          ...queryParam(
            'groupBy',
            `Up to five of ${USAGE_DIMENSIONS.map((name) => `\`${name}\``).join(', ')}, separated by commas, with one of \`day\`, \`week\` and \`month\` at most`,
          ),
          schema: { type: 'string', default: 'day' },
        },
        ...facets(METRICS_FACETS),
        ...paginationParams(1000, 100),
      ],
      {
        '200': jsonResponse('One page of rows', ref('UsageRowPage')),
        '403': adminOnly,
      },
    ),
    '/api/v1/metrics/chats': operation(
      'Read chat metrics',
      'How the assistants’ replies went in a range of UTC days: how many there were, which failed and why, which a guardrail withheld, how people rated them and which model they preferred. For owners and admins.',
      'getChatMetrics',
      [...range, ...facets(CHAT_FACETS)],
      {
        '200': jsonResponse('The chat metrics', ref('ChatMetrics')),
        '403': adminOnly,
      },
    ),
    '/api/v1/metrics/runs': operation(
      'Read run metrics',
      'How the runs of agents and automations that started in a range of UTC days ended, and how long they took. For owners and admins.',
      'getRunMetrics',
      [...range, ...facets(AGENT_RUN_FACETS)],
      {
        '200': jsonResponse('The run metrics', ref('RunMetrics')),
        '403': adminOnly,
      },
    ),
    '/api/v1/metrics/projects': operation(
      'Read the metrics of every project',
      'What the projects delivered in a range of UTC days, side by side: tasks created and completed, how long they took, agent runs, and what each project used of AI. For owners and admins; `GET /api/v1/projects/{id}/metrics` answers for one project, to whoever can read it.',
      'getProjectsMetrics',
      [...range, ...facets(PROJECT_FACETS)],
      {
        '200': jsonResponse('The projects', ref('ProjectListMetrics')),
        '403': adminOnly,
      },
    ),
    '/api/v1/projects/{id}/metrics': operation(
      'Read one project’s metrics',
      'What one project delivered in a range of UTC days, day by day: tasks, the open board, agent runs, how often people had to step in, and what the project used of AI. For everyone who can read the project, its own API key included.',
      'getProjectMetrics',
      [pathParam('id', 'Project id'), ...range],
      {
        '200': jsonResponse('The project’s metrics', ref('ProjectMetrics')),
        '404': errorResponse(
          'No such project, or none the key holder can see (`PROJECT_NOT_FOUND`)',
        ),
      },
    ),
    '/api/v1/metrics/report': operation(
      'Download the metrics as a PDF report',
      'The PDF that Settings → Metrics downloads: the figures, charts and tables for a range of UTC days and a filter. Several `sections` start with an overview, and one of them that the filter cannot narrow is left out and named. For owners and admins, at most ten reports per user per minute.',
      'downloadMetricsReport',
      [
        ...range,
        ...facets(METRICS_FACETS),
        {
          ...queryParam(
            'sections',
            `Which parts, separated by commas: ${REPORT_SECTIONS.map((name) => `\`${name}\``).join(', ')}. All of them by default`,
          ),
          schema: { type: 'string', default: REPORT_SECTIONS.join(',') },
        },
        {
          ...queryParam(
            'locale',
            'The report’s language: `en`, `de`, `de-CH` or `fr`. A language Tale has no texts in reads as English',
          ),
          schema: { type: 'string', default: 'en' },
        },
      ],
      {
        '200': {
          description: 'The report',
          content: {
            'application/pdf': {
              schema: { type: 'string', format: 'binary' },
            },
          },
        },
        '403': adminOnly,
        '404': errorResponse(
          'The filter names one project, and there is no such project (`PROJECT_NOT_FOUND`)',
        ),
      },
    ),
  };
}
