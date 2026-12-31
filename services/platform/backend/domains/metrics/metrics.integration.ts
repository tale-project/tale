import { randomUUID } from 'node:crypto';

import { addDays, utcDay } from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
/** The metrics' reads against a real PostgreSQL: what counts as a reply, a
 * rating and a run, whose it is, and what every filter leaves of them — then
 * the doors: the app's, the API's and the PDF report. */
import { markAutomationWriterInTx } from '../automations/writer-protocol.ts';
import { incrementUsageLedger } from '../governance/service.ts';
import { readChatMetrics } from './chats.ts';
import { readFilterNames, readMetricsOptions } from './options.ts';
import { readRunMetrics } from './runs.ts';

type Record = (name: string, ok: boolean, detail: string) => void;

const HOUR = 60 * 60 * 1000;
/** Somebody who is in no organization of these checks. */
const STRANGER = 'itest-metrics-stranger';

export async function checkMetricsReads(
  sql: Sql,
  record: Record,
): Promise<void> {
  const suffix = randomUUID();
  const orgId = `itest-metrics-${suffix}`;
  const otherOrgId = `${orgId}-other`;
  const id = (name: string) => `itest-${name}-${suffix}`;
  const now = Date.now();
  const today = utcDay(now);
  const range = { from: addDays(today, -1), to: today };
  // Noon of both days, and of one of the two days before them.
  const noon = (daysAgo: number) =>
    Date.parse(`${addDays(today, -daysAgo)}T12:00:00Z`);
  const [ada, ben] = [id('ada'), id('ben')];
  const [growth, foreignTeam] = [id('growth'), id('foreign')];
  const site = id('site');
  const agent = id('agent');
  const invoices = `itest/invoices-${suffix}`;
  const threads: string[] = [];

  const thread = async (
    name: string,
    owner: string,
    more: { project?: string; agent?: string; forkedAt?: number } = {},
  ): Promise<string> => {
    const threadId = id(name);
    const at = more.forkedAt ?? noon(4);
    threads.push(threadId);
    await sql`
      INSERT INTO app.threads (id, org_id, user_id, created_at_ms, updated_at_ms)
      VALUES (${threadId}, ${orgId}, ${owner}, ${at}, ${at})
    `;
    await sql`
      INSERT INTO app.thread_metadata (
        thread_id, org_id, user_id, chat_type, status, agent_slug, project_id,
        branched_from_message_id, created_at_ms
      ) VALUES (
        ${threadId}, ${orgId}, ${owner}, 'assistant', 'active',
        ${more.agent ?? null}, ${more.project ?? null},
        ${more.forkedAt === undefined ? null : 'an-earlier-message'}, ${at}
      )
    `;
    return threadId;
  };
  let order = 0;
  const reply = async (
    threadId: string,
    at: number,
    more: {
      model?: string;
      provider?: string | null;
      status?: string;
      error?: string;
      blocked?: boolean;
      role?: string;
    } = {},
  ): Promise<string> => {
    const messageId = randomUUID();
    order += 1;
    await sql`
      INSERT INTO app.messages (
        id, thread_id, org_id, "order", role, status, error, blocked_reason,
        model, provider_slug, created_at_ms
      ) VALUES (
        ${messageId}, ${threadId}, ${orgId}, ${order},
        ${more.role ?? 'assistant'}, ${more.status ?? 'complete'},
        ${more.error ?? null}, ${more.blocked === true ? 'output_filtered' : null},
        ${more.model ?? 'gpt-itest'},
        ${more.provider === undefined ? 'openai' : more.provider}, ${at}
      )
    `;
    return messageId;
  };
  const rate = (
    threadId: string,
    by: string,
    rating: 'positive' | 'negative',
    metadata: { arenaVerdict: string; modelA: string; modelB: string } | null,
    model: string | null = 'gpt-itest',
  ) => sql`
    INSERT INTO app.message_feedback (
      org_id, thread_id, message_id, user_id, rating, metadata, agent_slug,
      model, provider, created_at_ms
    ) VALUES (
      ${orgId}, ${threadId}, ${randomUUID()}, ${by}, ${rating},
      ${metadata === null ? null : sql.json(metadata)},
      NULL, ${model},
      ${model === null ? null : model === 'opus-itest' ? 'anthropic' : 'openai'},
      ${noon(0)}
    )
  `;

  try {
    await sql`
      INSERT INTO "organization" ("id", "name", "slug", "createdAt")
      VALUES (${orgId}, 'Metrics reads', ${orgId}, now()),
             (${otherOrgId}, 'Somebody else', ${otherOrgId}, now())
    `;
    for (const person of [ada, ben]) {
      await sql`
        INSERT INTO "user" ("id", "name", "email", "emailVerified",
                            "createdAt", "updatedAt")
        VALUES (${person}, ${person}, ${`${person}@example.test`}, true,
                now(), now())
      `;
      await sql`
        INSERT INTO "member" ("id", "userId", "organizationId", "role",
                              "createdAt")
        VALUES (${randomUUID()}, ${person}, ${orgId}, 'member', now())
      `;
    }
    await sql`
      INSERT INTO "team" ("id", "name", "organizationId", "createdAt",
                          "updatedAt")
      VALUES (${growth}, 'Growth', ${orgId}, now(), now()),
             (${foreignTeam}, 'Somebody else’s', ${otherOrgId}, now(), now())
    `;
    await sql`
      INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
      VALUES (${randomUUID()}, ${growth}, ${ada}, now())
    `;
    await sql`
      INSERT INTO app.projects (
        id, org_id, name, created_by, created_at_ms, updated_at_ms
      ) VALUES (${site}, ${orgId}, 'Website', ${ada}, ${now}, ${now})
    `;
    await sql`
      INSERT INTO app.project_agents (id, org_id, project_id, name, harness,
        model, created_by, created_at_ms, updated_at_ms)
      VALUES (${agent}, ${orgId}, ${site}, 'Editor', 'claude-code',
        'itest-model', ${ada}, ${now}, ${now})
    `;

    // --- Chats -------------------------------------------------------------
    const inProject = await thread('chat-ada', ada, { project: site });
    const plain = await thread('chat-ben', ben, { agent: 'research' });
    await reply(inProject, noon(1));
    await reply(inProject, noon(0), { status: 'failed', error: 'Error: boom' });
    await reply(inProject, noon(0), { blocked: true });
    // What is no reply: a question, and an answer still being written.
    await reply(inProject, noon(0), { role: 'user', provider: null });
    await reply(inProject, noon(0), { status: 'pending' });
    // A failed reply that stored its model without its provider.
    await reply(plain, noon(0), { model: 'opus-itest', provider: 'anthropic' });
    await reply(plain, noon(0), {
      model: 'opus-itest',
      provider: null,
      status: 'failed',
      error: 'Error: boom',
    });
    // The days before, and before those.
    await reply(plain, noon(3));
    await reply(plain, noon(9));
    // A fork starts as a copy of the conversation, stamped with its moment;
    // what is answered in it afterwards is new.
    const fork = await thread('chat-fork', ada, {
      project: site,
      forkedAt: noon(0) - HOUR,
    });
    await reply(fork, noon(0) - HOUR);
    await reply(fork, noon(0) - HOUR);
    await reply(fork, noon(0));
    // A discussion under a task is no chat: it has no chat of its own.
    const discussion = id('discussion');
    threads.push(discussion);
    await sql`
      INSERT INTO app.threads (id, org_id, user_id, created_at_ms, updated_at_ms)
      VALUES (${discussion}, ${orgId}, ${ada}, ${noon(0)}, ${noon(0)})
    `;
    await reply(discussion, noon(0));

    await rate(inProject, ada, 'positive', null);
    await rate(inProject, ben, 'negative', null);
    // None says which assistant it was about: its chat does.
    await rate(plain, ben, 'positive', null, 'opus-itest');
    // The same pair from both sides, and one model with itself.
    const verdict = (arenaVerdict: string, modelA: string, modelB: string) =>
      rate(plain, ben, 'positive', { arenaVerdict, modelA, modelB }, null);
    await verdict('a_better', 'opus-itest', 'gpt-itest');
    await verdict('b_better', 'gpt-itest', 'opus-itest');
    await verdict('tie', 'gpt-itest', 'opus-itest');
    await verdict('both_bad', 'gpt-itest', 'gpt-itest');
    await sql`
      INSERT INTO app.chat_filter_events (
        org_id, sanitization_run_id, thread_id, filter_name, direction, kind,
        category_ids, created_at_ms
      ) VALUES
        (${orgId}, ${randomUUID()}, ${inProject}, 'pii', 'input', 'detected',
         ARRAY['email'], ${noon(0)}),
        (${orgId}, ${randomUUID()}, ${plain}, 'pii', 'output', 'blocked',
         ARRAY['email'], ${noon(1)}),
        (${orgId}, ${randomUUID()}, ${plain}, 'pii', 'output', 'detected',
         ARRAY['email'], ${noon(3)})
    `;

    const chats = await readChatMetrics(sql, orgId, { range });
    const model = (name: string) =>
      chats.models.find((row) => row.model === name);
    record(
      'chat metrics: every ended reply counts once, a fork’s copies and a task’s discussion never [MET-R3]',
      // Ada three and one in the fork, Ben two.
      chats.summary.replies === 6 &&
        chats.summary.failed === 2 &&
        chats.summary.blocked === 1 &&
        chats.previous.replies === 1 &&
        chats.series.map((day) => day.replies).join() === '1,5' &&
        chats.recentErrors.length === 2 &&
        chats.errors.reduce((sum, row) => sum + row.count, 0) === 2,
      JSON.stringify({
        summary: chats.summary,
        previous: chats.previous,
        series: chats.series,
      }),
    );
    record(
      'chat metrics: a reply without its provider joins its model’s row',
      model('opus-itest')?.provider === 'anthropic' &&
        model('opus-itest')?.replies === 2 &&
        chats.models.length === 2,
      JSON.stringify(chats.models),
    );
    record(
      'chat metrics: a chat that names no assistant counts for the workspace’s own, as its usage does',
      JSON.stringify(
        chats.assistants.map(({ agent: slug, replies, helpful }) => [
          slug,
          replies,
          helpful,
        ]),
      ) ===
        JSON.stringify([
          ['assistant', 4, 1],
          ['research', 2, 1],
        ]),
      JSON.stringify(chats.assistants),
    );
    record(
      'chat metrics: ratings, and verdicts for the model whichever side it was shown on',
      chats.summary.helpful === 2 &&
        chats.summary.notHelpful === 1 &&
        chats.comparisons.total === 3 &&
        chats.comparisons.sameModel === 1 &&
        chats.comparisons.matchups.length === 1 &&
        chats.comparisons.matchups[0]?.modelLeft === 'gpt-itest' &&
        chats.comparisons.matchups[0].rightWins === 2 &&
        chats.comparisons.matchups[0].ties === 1,
      JSON.stringify(chats.comparisons),
    );
    record(
      'chat metrics: what the guardrails did, the days before apart',
      chats.guardrails?.total === 2 &&
        chats.guardrails.previousTotal === 1 &&
        chats.guardrails.blocked === 1 &&
        chats.guardrails.events.length === 2,
      JSON.stringify(chats.guardrails),
    );
    const narrowings: [MetricsFilter, replies: number, ratings: number][] = [
      [{ person: [ben] }, 2, 1],
      [{ team: [growth] }, 4, 2],
      [{ team: [growth], person: [ben] }, 0, 0],
      [{ project: [site] }, 4, 2],
      [{ provider: ['anthropic'] }, 1, 1],
      [{ model: ['opus-itest'] }, 2, 1],
      [{ model: ['opus-itest', 'gpt-itest'] }, 6, 3],
      [{ agent: ['research'] }, 2, 1],
      [{ agent: ['assistant'] }, 4, 2],
      [{ team: [foreignTeam] }, 0, 0],
    ];
    const left = await Promise.all(
      narrowings.map(async ([filter]) => {
        const { summary, guardrails } = await readChatMetrics(sql, orgId, {
          range,
          filter,
        });
        return [
          summary.replies,
          summary.helpful + summary.notHelpful,
          guardrails === null,
        ];
      }),
    );
    record(
      'chat metrics: narrowed by person, team, project, provider, model and assistant [MET-R2]',
      JSON.stringify(left) ===
        JSON.stringify(
          narrowings.map(([filter, replies, ratings]) => [
            replies,
            ratings,
            // A guardrail's event names neither a provider nor a model.
            filter.provider !== undefined || filter.model !== undefined,
          ]),
        ),
      JSON.stringify(left),
    );

    // --- Runs --------------------------------------------------------------
    const turn = (
      user: string,
      at: number,
      more: {
        status?: string;
        result?: string;
        runtime?: string;
        ref?: string;
        agent?: string;
        kind?: string;
        projects?: string[];
      } = {},
    ) => sql`
      INSERT INTO app.sandbox_session_ops (
        org_id, session_id, exec_id, kind, status, agent_result_status,
        harness, model_ref, user_id, agent_slug, project_ids, started_at_ms,
        finished_at_ms
      ) VALUES (
        ${orgId}, ${id('session')}, ${randomUUID()},
        ${more.kind ?? 'task-agent'}, ${more.status ?? 'completed'},
        ${more.result ?? 'completed'}, ${more.runtime ?? 'claude-code'},
        ${more.ref ?? 'anthropic/opus-itest'}, ${user},
        ${more.agent ?? agent}, ${more.projects ?? [site]}, ${at},
        ${at + 60_000}
      )
    `;
    await turn(ada, noon(0));
    await turn(ada, noon(1), {
      status: 'failed',
      result: 'error',
      runtime: 'codex',
      // Through a gateway: the vendor's own name of the model stands last.
      ref: 'openrouter/openai/gpt-itest',
    });
    await turn(ben, noon(0), {
      kind: 'workflow-agent',
      agent: invoices,
      projects: [],
    });
    await turn(ben, noon(0), { result: 'awaiting_human' });
    await turn(ada, noon(3));
    await sql.begin(async (tx) => {
      await markAutomationWriterInTx(tx);
      await tx`
        INSERT INTO app.automation_runs (
          org_id, name, version, project_id, status, mode, started_by,
          started_at_ms, finished_at_ms
        ) VALUES
          (${orgId}, ${invoices}, 1, ${site}, 'success', 'live',
           ${`user:${ada}`}, ${noon(0)}, ${noon(0) + 30_000}),
          (${orgId}, ${invoices}, 1, NULL, 'failed', 'live',
           'trigger:nightly', ${noon(0)}, ${noon(0) + 10_000}),
          (${orgId}, ${invoices}, 1, NULL, 'running', 'live',
           ${`api-key:${ben}`}, ${noon(0)}, NULL),
          (${orgId}, ${invoices}, 1, NULL, 'success', 'mock',
           ${`user:${ada}`}, ${noon(0)}, ${noon(0) + 5_000})
      `;
    });
    const runs = await readRunMetrics(sql, orgId, { range });
    const { agents, automations } = runs;
    record(
      'run metrics: agents by how they ended, named, with a parked turn left out [MET-R3]',
      agents.summary.runs === 3 &&
        agents.summary.succeeded === 2 &&
        agents.summary.failed === 1 &&
        agents.summary.medianMs === 60_000 &&
        agents.previous.runs === 1 &&
        agents.agents.some(
          (row) =>
            row.agent === agent &&
            row.displayName === 'Editor' &&
            row.runs === 2,
        ) &&
        agents.agents.some(
          (row) => row.agent === invoices && row.automation && row.runs === 1,
        ),
      JSON.stringify(agents),
    );
    record(
      'run metrics: automations without their test runs, an unfinished one out of the average',
      automations?.summary.runs === 3 &&
        automations.summary.succeeded === 1 &&
        automations.summary.failed === 1 &&
        automations.summary.running === 1 &&
        automations.summary.averageMs === 20_000 &&
        automations.automations.length === 1,
      JSON.stringify(automations?.summary),
    );
    const runNarrowings: [MetricsFilter, number, number | null][] = [
      [{ person: [ada] }, 2, 1],
      [{ team: [growth] }, 2, 1],
      [{ person: [ben] }, 1, 1],
      [{ project: [site] }, 2, 1],
      [{ agent: [agent] }, 2, 0],
      [{ agent: [invoices] }, 1, 3],
      [{ runtime: ['codex'] }, 1, null],
      [{ provider: ['openrouter'] }, 1, null],
      [{ model: ['gpt-itest'] }, 1, null],
      [{ provider: ['anthropic'], model: ['gpt-itest'] }, 0, null],
    ];
    const runsLeft = await Promise.all(
      runNarrowings.map(async ([filter]) => {
        const read = await readRunMetrics(sql, orgId, { range, filter });
        return [
          read.agents.summary.runs,
          read.automations?.summary.runs ?? null,
        ];
      }),
    );
    record(
      'run metrics: narrowed by person, team, project, agent, runtime, provider and model [MET-R2]',
      JSON.stringify(runsLeft) ===
        JSON.stringify(runNarrowings.map(([, ...want]) => want)),
      JSON.stringify(runsLeft),
    );

    // --- What the filter offers, and what its values are called ------------
    const book = (entry: Partial<Parameters<typeof incrementUsageLedger>[1]>) =>
      incrementUsageLedger(sql, {
        organizationId: orgId,
        userId: ada,
        source: 'chat',
        provider: 'openai',
        model: 'gpt-itest',
        agentSlug: 'assistant',
        inputTokens: 90,
        outputTokens: 10,
        costEstimateCents: 1,
        timestamp: noon(0),
        ...entry,
      });
    await book({});
    await book({
      userId: '__automation__',
      source: 'agent',
      runtime: 'claude-code',
      provider: 'anthropic',
      model: 'opus-itest',
      agentSlug: agent,
    });
    await book({ timestamp: noon(9), provider: 'long-gone', model: 'old' });
    const options = await readMetricsOptions(sql, orgId, range);
    const values = (list: readonly { value: string }[]) =>
      list.map((option) => option.value).join();
    record(
      'metrics filter: offers every team and project, and of the rest what the range used [MET-R5]',
      values(options.team) === growth &&
        values(options.project) === site &&
        values(options.person) === ada &&
        options.source.join() === 'chat,agent' &&
        values(options.runtime) === 'claude-code' &&
        values(options.provider).split(',').length === 2 &&
        !values(options.provider).includes('long-gone') &&
        values(options.model) === 'gpt-itest,opus-itest' &&
        options.agent.some(
          (option) => option.value === agent && option.label === 'Editor',
        ),
      JSON.stringify(options),
    );
    const names = await readFilterNames(sql, orgId, {
      team: [growth, foreignTeam],
      project: [site, 'gone'],
      person: [ada, STRANGER],
      agent: [agent],
    });
    record(
      'metrics filter: names what is this organization’s, and nothing of another’s [MET-R4]',
      names.team?.get(growth) === 'Growth' &&
        names.team.size === 1 &&
        names.project?.get(site) === 'Website' &&
        names.project.size === 1 &&
        names.person?.has(ada) === true &&
        names.person.size === 1 &&
        names.agent?.get(agent) === 'Editor',
      JSON.stringify({
        team: [...(names.team ?? [])],
        project: [...(names.project ?? [])],
        person: [...(names.person ?? [])],
      }),
    );
  } finally {
    await sql.begin(async (tx) => {
      await markAutomationWriterInTx(tx);
      await tx`DELETE FROM app.automation_runs WHERE org_id = ${orgId}`;
    });
    await sql`DELETE FROM app.sandbox_session_ops WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.chat_filter_events WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.message_feedback WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.threads WHERE id = ANY(${threads})`;
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.project_usage WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.projects WHERE org_id = ${orgId}`;
    await sql`DELETE FROM "teamMember" WHERE "teamId" = ${growth}`;
    await sql`DELETE FROM "team" WHERE "id" = ANY(${[growth, foreignTeam]})`;
    await sql`DELETE FROM "member" WHERE "organizationId" = ${orgId}`;
    await sql`DELETE FROM "user" WHERE "id" = ANY(${[ada, ben]})`;
    await sql`
      DELETE FROM "organization" WHERE "id" = ANY(${[orgId, otherOrgId]})
    `;
  }
}

/**
 * The doors in front of the reads: the app's session door and the API's key
 * door answer the same figures, a member gets neither, and both hand out the
 * report as a PDF.
 */
export async function checkMetricsDoors(
  sql: Sql,
  base: string,
  ctx: {
    /** The owner's session, and a member's. */
    cookie: string;
    memberCookie: string;
    /** An API key of each. */
    ownerKey: string;
    memberKey: string;
    orgId: string;
    orgSlug: string;
    userId: string;
  },
  record: Record,
): Promise<void> {
  const { orgId, orgSlug, userId, ownerKey, memberKey } = ctx;
  const marker = `itest-doors-${randomUUID()}`;
  const today = utcDay(Date.now());
  await incrementUsageLedger(sql, {
    organizationId: orgId,
    userId,
    source: 'api',
    provider: marker,
    model: marker,
    inputTokens: 90,
    outputTokens: 10,
    costEstimateCents: 0.1,
    timestamp: Date.now(),
  });
  const app = (path: string, cookie: string) =>
    fetch(`${base}/api/app/metrics${path}&orgId=${orgId}`, {
      headers: { cookie, origin: base },
    });
  const api = (path: string, key: string) =>
    fetch(`${base}/api/v1${path}`, {
      headers: {
        authorization: `Bearer ${key}`,
        'x-organization-slug': orgSlug,
      },
    });
  try {
    const only = `from=${today}&to=${today}&provider=${marker}`;
    const [page, rows] = await Promise.all([
      app(`/usage?${only}`, ctx.cookie).then((res) => res.json()),
      api(`/metrics/usage?${only}&groupBy=day,provider,source`, ownerKey).then(
        (res) => res.json(),
      ),
    ]);
    record(
      'metrics doors: the app and the API answer the same usage',
      JSON.stringify([page.summary?.tokens, page.summary?.costCents]) ===
        JSON.stringify([rows.total?.tokens, rows.total?.costCents]) &&
        rows.total?.tokens === 100 &&
        rows.page?.length === 1 &&
        rows.page[0]?.day === today &&
        rows.page[0]?.source === 'api' &&
        rows.isDone === true,
      JSON.stringify({ page: page.summary, rows }),
    );
    const paths = ['/usage', '/chats', '/runs', '/projects', '/report'];
    const refused = await Promise.all([
      ...paths.map((path) => app(`${path}?`, ctx.memberCookie)),
      app('/options?', ctx.memberCookie),
      ...paths.map((path) => api(`/metrics${path}`, memberKey)),
    ]);
    record(
      'metrics doors: a member reads none of the organization’s, in the app or over the API [MET-R4]',
      refused.every((response) => response.status === 403),
      refused.map((response) => response.status).join(),
    );
    const reports = await Promise.all([
      app(`/report?${only}&sections=usage&locale=de`, ctx.cookie),
      api(`/metrics/report?${only}`, ownerKey),
    ]);
    const files = await Promise.all(
      reports.map(async (response) => ({
        status: response.status,
        type: response.headers.get('content-type'),
        name: response.headers.get('content-disposition') ?? '',
        start: Buffer.from(await response.arrayBuffer()).toString(
          'latin1',
          0,
          5,
        ),
      })),
    );
    record(
      'metrics doors: the report is a PDF, named by its days [MET-R6]',
      files.every(
        (file) =>
          file.status === 200 &&
          file.type === 'application/pdf' &&
          file.start === '%PDF-' &&
          file.name.includes(`${today}_${today}.pdf`),
      ) &&
        (files[0]?.name.includes('tale-metrics-usage-') ?? false),
      JSON.stringify(files),
    );
    const gone = await Promise.all([
      app('/report?project=nowhere', ctx.cookie),
      app('/projects/nowhere?', ctx.cookie),
      api('/projects/nowhere/metrics', ownerKey),
    ]);
    record(
      'metrics doors: a project that is not there is a 404, never a fault',
      gone.every((response) => response.status === 404),
      gone.map((response) => response.status).join(),
    );
  } finally {
    await sql`
      DELETE FROM app.usage_ledger WHERE org_id = ${orgId} AND model = ${marker}
    `;
  }
}
