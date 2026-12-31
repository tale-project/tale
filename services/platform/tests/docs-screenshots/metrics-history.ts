/**
 * Two months of past work for the metrics shots.
 *
 * Everything else in the demo workspace is made through the product's own
 * surfaces (`seed-demo-org.ts`), and all of it today. What happened on earlier
 * days cannot be made that way, and the metrics are about nothing else: so
 * this writes the rows those days would have left, straight into the
 * disposable database, and takes them out again after each shot — every other
 * shot shows the workspace without them.
 *
 * It writes only where it is told to (`TALE_SCREENSHOT_DATABASE_URL`), never
 * to a database on another machine, and only rows whose id starts with
 * `history-`, which is also how it finds them again; a project's daily totals
 * have no id, and are stamped with the stroke of midnight instead. The figures
 * come from a fixed sequence, so a retake shows the same two months.
 */
import postgres, { type Sql } from 'postgres';

import { openRouterPriceOf } from '../../backend/core/lib/providers/price_overlay';
import { encodeChatError } from '../../lib/shared/chat-errors';
import {
  AUTOMATION_SUBJECT_ID,
  CHAT_ASSISTANT_SLUG,
  EMBEDDING_SLUG,
  TTS_SLUG,
  type UsageSource,
} from '../../lib/shared/constants/usage';
import {
  tokenCostCents,
  type TokenCounts,
} from '../../lib/shared/pricing/token-cost';
import {
  DEMO_MEMBERS,
  DEMO_PROJECT_AGENTS,
  DEMO_PROJECTS,
  DEMO_TEAMS,
} from './demo-content';

const MARK = 'history-';
const STARTED_BY = 'trigger:history';
/** The last 30 days and the 30 before, with a few to spare. */
const DAYS = 65;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MODELS = {
  gpt: { provider: 'openai', model: 'gpt-5.5' },
  sonnet: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  opus: { provider: 'anthropic', model: 'claude-opus-5-5' },
  gemini: { provider: 'gemini', model: 'gemini-3.5-flash' },
} as const;

const AUTOMATIONS = [
  { name: 'github-triage-issues', fails: 0.03 },
  { name: 'daily-task-digest', fails: 0.02 },
  { name: 'outlook-triage-inbox', fails: 0.05 },
  { name: 'github-review-pull-requests', fails: 0.16 },
] as const;

const COMMENTS = {
  good: [
    'Exactly what I needed.',
    'Clear summary, thanks.',
    'Short and to the point.',
  ],
  bad: ['It missed the second question.', 'I only wanted the date.'],
} as const;

const ERRORS = [
  'rate_limited',
  'rate_limited',
  'provider_unreachable',
  'context_length',
] as const;

type Row = Record<string, unknown>;

/** The disposable database, or why there is none to write to. */
function historyDatabase(): Sql {
  const url = process.env.TALE_SCREENSHOT_DATABASE_URL;
  if (url === undefined || url === '') {
    throw new Error(
      'The metrics shots show two months of past work. Set TALE_SCREENSHOT_DATABASE_URL to the application database of the disposable stack (see README.md).',
    );
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error(
      'TALE_SCREENSHOT_DATABASE_URL must name a disposable database on this machine.',
    );
  }
  return postgres(url, {
    max: 1,
    // The database refuses a run written by anything but the current engine.
    connection: { 'tale.automation_writer_protocol': '2' },
  });
}

/** The same numbers on every retake. */
function sequence(): () => number {
  let state = 20_261_230;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

/** Takes the past out again: the workspace is as it was. */
export async function removeMetricsHistory(orgId: string): Promise<void> {
  const sql = historyDatabase();
  try {
    await clear(sql, orgId);
  } finally {
    await sql.end();
  }
}

async function clear(sql: Sql, orgId: string): Promise<void> {
  const mine = `${MARK}%`;
  await sql.begin(async (tx) => {
    for (const [table, column] of [
      ['usage_ledger', 'id'],
      ['message_feedback', 'thread_id'],
      ['chat_filter_events', 'thread_id'],
      ['messages', 'thread_id'],
      ['thread_metadata', 'thread_id'],
      ['threads', 'id'],
      ['sandbox_session_ops', 'session_id'],
      ['project_agent_runs', 'task_id'],
      ['tasks', 'id'],
      ['automation_runs', 'id'],
    ] as const) {
      await tx`
        DELETE FROM ${tx(`app.${table}`)}
        WHERE org_id = ${orgId} AND ${tx(column)} LIKE ${mine}
      `;
    }
    await tx`
      DELETE FROM app.project_usage
      WHERE org_id = ${orgId} AND updated_at_ms % ${DAY} = 0
    `;
  });
}

/** Writes the past of the demo organization, once whatever it left before is
 * gone. */
export async function writeMetricsHistory(orgId: string): Promise<void> {
  const sql = historyDatabase();
  try {
    await clear(sql, orgId);
    const workspace = await readWorkspace(sql, orgId);
    const rows = pastOf(workspace, orgId);
    await sql.begin(async (tx) => {
      // Parents before what points at them.
      for (const table of [
        'usage_ledger',
        'project_usage',
        'threads',
        'thread_metadata',
        'messages',
        'message_feedback',
        'chat_filter_events',
        'sandbox_session_ops',
        'automation_runs',
        'tasks',
        'task_activity',
        'project_agent_runs',
      ] as const) {
        for (let from = 0; from < rows[table].length; from += 500) {
          await tx`
            INSERT INTO ${tx(`app.${table}`)}
            ${tx(rows[table].slice(from, from + 500))}
            ON CONFLICT DO NOTHING
          `;
        }
      }
    });
  } finally {
    await sql.end();
  }
}

interface Workspace {
  people: Record<'priya' | 'sam' | 'marta', string>;
  teams: Record<'growth' | 'platform' | 'success', string>;
  projects: Record<'relaunch' | 'onboarding', string>;
  agents: Record<'editor' | 'auditor', string>;
}

/** The ids behind the names the seeder gave. */
async function readWorkspace(sql: Sql, orgId: string): Promise<Workspace> {
  const ids = async (query: PromiseLike<readonly Row[]>, what: string) => {
    const known = new Map((await query).map((row) => [row.name, row.id]));
    return (name: string): string => {
      const id = known.get(name);
      if (typeof id !== 'string') {
        throw new Error(
          `The demo workspace has no ${what} "${name}" — run the seed first.`,
        );
      }
      return id;
    };
  };
  const person = await ids(
    sql`
      SELECT u."id" AS id, u."name" AS name FROM "user" u
      JOIN "member" m ON m."userId" = u."id"
      WHERE m."organizationId" = ${orgId}
    `,
    'member',
  );
  const team = await ids(
    sql`SELECT "id" AS id, "name" AS name FROM "team" WHERE "organizationId" = ${orgId}`,
    'team',
  );
  const project = await ids(
    sql`SELECT id, name FROM app.projects WHERE org_id = ${orgId}`,
    'project',
  );
  const agent = await ids(
    sql`SELECT id, name FROM app.project_agents WHERE org_id = ${orgId}`,
    'project agent',
  );
  return {
    people: {
      priya: person(DEMO_MEMBERS[0].name),
      sam: person(DEMO_MEMBERS[1].name),
      marta: person(DEMO_MEMBERS[2].name),
    },
    teams: {
      growth: team(DEMO_TEAMS[0]),
      platform: team(DEMO_TEAMS[1]),
      success: team(DEMO_TEAMS[2]),
    },
    projects: {
      relaunch: project(DEMO_PROJECTS[0].name),
      onboarding: project(DEMO_PROJECTS[1].name),
    },
    agents: {
      editor: agent(DEMO_PROJECT_AGENTS[0].name),
      auditor: agent(DEMO_PROJECT_AGENTS[1].name),
    },
  };
}

/** Every row of the past two months, up to yesterday: today is the
 * workspace's own. */
function pastOf({ people, teams, projects, agents }: Workspace, orgId: string) {
  const next = sequence();
  const between = (low: number, high: number) => low + next() * (high - low);
  const whole = (low: number, high: number) => Math.round(between(low, high));
  const pick = <T>(from: readonly T[]): T => {
    const chosen = from[Math.floor(next() * from.length)];
    if (chosen === undefined) throw new Error('nothing to pick from');
    return chosen;
  };
  let made = 0;
  const id = () => `${MARK}${String(++made).padStart(6, '0')}`;

  const rows = {
    usage_ledger: [] as Row[],
    project_usage: [] as Row[],
    threads: [] as Row[],
    thread_metadata: [] as Row[],
    messages: [] as Row[],
    message_feedback: [] as Row[],
    chat_filter_events: [] as Row[],
    sandbox_session_ops: [] as Row[],
    automation_runs: [] as Row[],
    tasks: [] as Row[],
    task_activity: [] as Row[],
    project_agent_runs: [] as Row[],
  };

  const projectDays = new Map<string, Row>();
  const today = Math.floor(Date.now() / DAY) * DAY;
  /** What one person or automation used of one model on one day. */
  const book = (
    day: number,
    { provider, model }: { provider: string; model: string },
    tokens: TokenCounts,
    use: {
      by: string;
      team?: string;
      projects?: string[];
      agent: string;
      source: UsageSource;
      runtime?: string;
      onSubscription?: boolean;
      requests: number;
      characters?: number;
      cents?: number;
    },
  ) => {
    const price = openRouterPriceOf(provider, model);
    if (price === undefined && use.cents === undefined) {
      throw new Error(`OpenRouter's prices have none for ${provider}/${model}`);
    }
    const list = use.cents ?? tokenCostCents(tokens, price);
    const period = new Date(day).toISOString().slice(0, 10);
    const figures = {
      input_tokens: tokens.inputTokens,
      cached_input_tokens: tokens.cachedInputTokens ?? 0,
      cache_write_tokens: tokens.cacheWriteInputTokens ?? 0,
      output_tokens: tokens.outputTokens,
      total_tokens: tokens.inputTokens + tokens.outputTokens,
      cost_estimate_cents: use.onSubscription === true ? 0 : list,
      list_cost_cents: list,
      request_count: use.requests,
    };
    rows.usage_ledger.push({
      ...figures,
      id: id(),
      org_id: orgId,
      user_id: use.by,
      period_key: period,
      granularity: 'daily',
      agent_slug: use.agent,
      provider,
      model,
      character_count: use.characters ?? null,
      billing: use.onSubscription === true ? 'subscription' : 'metered',
      team_ids: use.team === undefined ? [] : [use.team],
      project_ids: use.projects ?? [],
      source: use.source,
      runtime: use.runtime ?? null,
      updated_at_ms: day,
    });
    // A project keeps daily totals of its own, one row for all of it.
    for (const project of use.projects ?? []) {
      const total = projectDays.get(`${project} ${period}`);
      if (total === undefined) {
        projectDays.set(`${project} ${period}`, {
          org_id: orgId,
          project_id: project,
          granularity: 'daily',
          period_key: period,
          updated_at_ms: day,
          ...figures,
        });
        continue;
      }
      for (const [name, value] of Object.entries(figures)) {
        total[name] = Number(total[name]) + value;
      }
    }
  };

  // The task each agent's runs belong to: one it has been at all along.
  const standing: Record<string, string> = {};
  for (const agent of [agents.editor, agents.auditor]) {
    const task = id();
    const created = today - (DAYS + 1) * DAY;
    standing[agent] = task;
    rows.tasks.push({
      id: task,
      org_id: orgId,
      project_id: projects.relaunch,
      title: 'Past task',
      status: 'in_progress',
      rank: task,
      assignee_type: 'agent',
      assignee_id: agent,
      created_by: people.priya,
      created_by_type: 'user',
      created_at_ms: created,
      updated_at_ms: created,
      status_changed_at_ms: created,
      completed_at_ms: null,
    });
  }

  const chatters = [
    {
      by: people.marta,
      team: teams.growth,
      project: projects.relaunch,
      on: MODELS.gpt,
    },
    {
      by: people.sam,
      team: teams.success,
      project: projects.onboarding,
      on: MODELS.sonnet,
    },
    {
      by: people.priya,
      team: teams.platform,
      project: null,
      on: MODELS.gemini,
    },
  ] as const;

  for (let ago = DAYS; ago >= 1; ago -= 1) {
    const day = today - ago * DAY;
    const weekday = new Date(day).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    // Work picks up over the two months, and rests at weekends.
    const load = (weekend ? 0.12 : between(0.75, 1.25)) * (1.3 - ago / 130);
    /** A moment of that working day. */
    const at = () => day + Math.round(between(7.5, 16.5) * HOUR);
    const scaled = (tokens: number) => Math.round(tokens * load);

    // Chats: what they used, their replies, how people rated them.
    for (const { by, team, project, on } of chatters) {
      const turns = Math.max(1, Math.round(7 * load));
      // On some days the project's own agent answers its chats.
      const agent =
        project === projects.relaunch && weekday % 2 === 1
          ? agents.editor
          : null;
      book(
        day,
        on,
        {
          inputTokens: scaled(96_000),
          cachedInputTokens: scaled(51_000),
          outputTokens: scaled(8_200),
        },
        {
          by,
          team,
          projects: project === null ? [] : [project],
          agent: agent ?? CHAT_ASSISTANT_SLUG,
          source: 'chat',
          requests: turns,
        },
      );
      const thread = id();
      const started = at();
      rows.threads.push({
        id: thread,
        org_id: orgId,
        user_id: by,
        title: 'Past chat',
        created_at_ms: started,
        updated_at_ms: started,
      });
      rows.thread_metadata.push({
        thread_id: thread,
        org_id: orgId,
        user_id: by,
        chat_type: 'direct',
        status: 'active',
        project_id: project,
        chat_agent_id: agent,
        created_at_ms: started,
        // Kept out of every list of chats.
        hidden: true,
      });
      for (let turn = 1; turn <= turns; turn += 1) {
        const message = id();
        const sent = started + turn * 4 * MINUTE;
        const luck = next();
        const failed = luck < 0.028;
        const withheld = !failed && luck < 0.036;
        rows.messages.push({
          id: message,
          thread_id: thread,
          org_id: orgId,
          order: turn,
          role: 'assistant',
          text: 'Past reply',
          status: failed ? 'failed' : 'complete',
          model: on.model,
          provider_slug: on.provider,
          error: failed ? encodeChatError({ code: pick(ERRORS), ...on }) : null,
          blocked_reason: withheld ? 'chat_filter' : null,
          created_at_ms: sent,
        });
        if (luck > 0.86) {
          const good = next() < 0.88;
          rows.message_feedback.push({
            org_id: orgId,
            thread_id: thread,
            message_id: message,
            user_id: by,
            rating: good ? 'positive' : 'negative',
            comment:
              next() < 0.4 ? pick(COMMENTS[good ? 'good' : 'bad']) : null,
            model: on.model,
            provider: on.provider,
            created_at_ms: sent + MINUTE,
          });
        }
        if (luck > 0.3 && luck < 0.34) {
          rows.chat_filter_events.push({
            org_id: orgId,
            sanitization_run_id: message,
            thread_id: thread,
            message_id: message,
            filter_name: 'pii',
            direction: 'input',
            kind: 'detected',
            category_ids: ['email'],
            created_at_ms: sent,
          });
        }
      }
    }

    // Agents on tasks, on the team's own subscriptions, and their runs.
    for (const { agent, on, runtime, by, team, size } of [
      {
        agent: agents.editor,
        on: MODELS.opus,
        runtime: 'claude-code',
        by: people.marta,
        team: teams.growth,
        size: 1,
      },
      {
        agent: agents.auditor,
        on: MODELS.gpt,
        runtime: 'codex',
        by: people.priya,
        team: teams.platform,
        size: 0.45,
      },
    ] as const) {
      if (weekend) continue;
      const runs = whole(1, 3);
      book(
        day,
        on,
        {
          inputTokens: scaled(620_000 * size * runs),
          cachedInputTokens: scaled(540_000 * size * runs),
          cacheWriteInputTokens: on === MODELS.opus ? scaled(52_000 * runs) : 0,
          outputTokens: scaled(9_500 * size * runs),
        },
        {
          by,
          team,
          projects: [projects.relaunch],
          agent,
          source: 'agent',
          runtime,
          onSubscription: true,
          requests: runs,
        },
      );
      for (let run = 0; run < runs; run += 1) {
        const began = at();
        const luck = next();
        const result =
          luck < 0.88
            ? 'completed'
            : luck < 0.94
              ? 'error'
              : luck < 0.97
                ? 'timeout'
                : 'cancelled';
        const ended = began + Math.round(between(3, 24) * MINUTE);
        const session = id();
        rows.sandbox_session_ops.push({
          org_id: orgId,
          session_id: session,
          exec_id: session,
          kind: 'task-agent',
          status:
            result === 'completed'
              ? 'completed'
              : result === 'cancelled'
                ? 'cancelled'
                : 'failed',
          agent_result_status: result,
          harness: runtime,
          model_ref: `${on.provider}/${on.model}`,
          agent_slug: agent,
          user_id: by,
          project_ids: [projects.relaunch],
          continuation_count: next() < 0.05 ? 1 : 0,
          started_at_ms: began,
          finished_at_ms: ended,
          finalized_at_ms: ended,
          spend_settled_at_ms: ended,
        });
        rows.project_agent_runs.push({
          id: session,
          org_id: orgId,
          project_id: projects.relaunch,
          task_id: standing[agent],
          agent_id: agent,
          exec_id: session,
          session_id: session,
          status:
            result === 'completed'
              ? 'settled'
              : result === 'cancelled'
                ? 'cancelled'
                : 'failed',
          harness: runtime,
          model: on.model,
          started_by: by,
          started_at_ms: began,
          settled_at_ms: ended,
          deadline_at_ms: began + HOUR,
          updated_at_ms: ended,
        });
      }
    }

    // Automations: what they used, and how their runs ended.
    book(
      day,
      MODELS.gpt,
      { inputTokens: 21_000, outputTokens: 1_100 },
      {
        by: AUTOMATION_SUBJECT_ID,
        projects: [projects.relaunch, projects.onboarding],
        agent: 'daily-task-digest',
        source: 'automation',
        requests: 1,
      },
    );
    for (const { name, fails } of AUTOMATIONS) {
      for (let run = weekend ? 1 : whole(1, 4); run > 0; run -= 1) {
        const began = at();
        const luck = next();
        rows.automation_runs.push({
          id: id(),
          org_id: orgId,
          name,
          version: 1,
          status:
            luck < fails ? 'failed' : luck > 0.985 ? 'cancelled' : 'success',
          mode: 'live',
          started_by: STARTED_BY,
          engine_protocol: 2,
          started_at_ms: began,
          finished_at_ms: began + Math.round(between(4, 95) * 1000),
        });
      }
    }

    // Knowledge that was indexed and searched, and answers read aloud.
    book(
      day,
      { provider: 'openai', model: 'text-embedding-3-small' },
      { inputTokens: scaled(42_000), outputTokens: 0 },
      {
        by: people.sam,
        team: teams.success,
        projects: [projects.onboarding],
        agent: EMBEDDING_SLUG,
        source: 'knowledge',
        requests: Math.max(1, Math.round(4 * load)),
      },
    );
    if (weekday === 2 || weekday === 4) {
      book(
        day,
        { provider: 'openai', model: 'gpt-4o-mini-tts' },
        { inputTokens: 0, outputTokens: 0 },
        {
          by: people.marta,
          team: teams.growth,
          agent: TTS_SLUG,
          source: 'voice',
          requests: 2,
          characters: 2_600,
          cents: 3.9,
        },
      );
    }

    // Tasks: created, worked on by a person or an agent, and mostly finished.
    for (const project of [projects.relaunch, projects.onboarding]) {
      if (weekend) continue;
      for (let task = whole(0, 2); task > 0; task -= 1) {
        const byAgent = project === projects.relaunch && next() < 0.55;
        const worker = byAgent
          ? pick([agents.editor, agents.auditor])
          : people.sam;
        const created = at();
        const begun = created + Math.round(between(1, 20) * HOUR);
        const finished =
          begun + Math.round(between(4, byAgent ? 40 : 90) * HOUR);
        const status =
          finished < today ? 'done' : begun < today ? 'in_progress' : 'todo';
        const taskId = id();
        rows.tasks.push({
          id: taskId,
          org_id: orgId,
          project_id: project,
          title: 'Past task',
          status,
          rank: taskId,
          assignee_type: byAgent ? 'agent' : 'user',
          assignee_id: worker,
          created_by: people.priya,
          created_by_type: 'user',
          created_at_ms: created,
          updated_at_ms: Math.min(finished, today),
          status_changed_at_ms: Math.min(finished, today),
          completed_at_ms: status === 'done' ? finished : null,
        });
        const moved = (
          action: string,
          when: number,
          from: string | null = null,
          to: string | null = null,
          person = true,
        ) =>
          rows.task_activity.push({
            org_id: orgId,
            task_id: taskId,
            project_id: project,
            actor_type: person ? 'user' : 'agent',
            actor_id: person ? people.priya : worker,
            action,
            from_value: from,
            to_value: to,
            created_at_ms: when,
          });
        moved('created', created);
        if (status === 'todo') continue;
        moved('status.changed', begun, 'todo', 'in_progress', !byAgent);
        const sentBack = status === 'done' && next() < 0.2;
        if (sentBack) {
          const half = begun + Math.round((finished - begun) / 2);
          moved('status.changed', half, 'in_progress', 'in_review', !byAgent);
          moved('status.changed', half + MINUTE, 'in_review', 'in_progress');
        }
        if (status === 'done') {
          moved('status.changed', finished, 'in_progress', 'done', !byAgent);
        }
      }
    }
  }
  rows.project_usage.push(...projectDays.values());
  return rows;
}
