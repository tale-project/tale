// @vitest-environment node

import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AutomationError,
  automationExists,
  beginRun,
  beginRunIdempotent,
  beginRunIdempotentInTx,
  beginRunInTx,
  bindingProjectIds,
  cancelRun,
  deleteAutomationCascade,
  deleteRunInTx,
  deleteTrigger,
  deployedVersion,
  getRun,
  listRunsPage,
  listTriggers,
  setTrigger,
  versionRow,
} from '../domains/automations/store.ts';
import { listVersionHistory } from '../domains/automations/versions.ts';
import { formatKeysetCursor, mintCursorFor, type RestEnv } from './shared.ts';
import { createAutomationRestRoutes } from './v1-automations.ts';

/**
 * The automations door's refusals, as the API reference documents them.
 * The regressions under test:
 *
 * - `POST …/runs` treated a broken JSON body like no body and started a LIVE
 *   run with `{}` as its input; an unknown automation answered 409 "not
 *   deployed"; and naming `version` ran any SAVED version live — the deploy
 *   gate (tests must pass before a version is live-eligible) was bypassable
 *   by every developer key. It silently discarded `Idempotency-Key`.
 * - `POST /runs/{id}/cancel` answered `{cancelled: false}` for a run that
 *   does not exist — a mistyped id read as "nothing to cancel".
 * - `PUT`/`DELETE …/triggers` bound (and minted a webhook token for) a name
 *   nobody ever saved.
 * - `GET /automations/{name}?version=N` answered "automation not found" for
 *   a version that was never saved, and `%2F` was an undocumented alias
 *   of the `__` spelling.
 * - Run listings inlined every run's input, output, trace and checkpoints,
 *   took no status filter and no cursor, and no listing crossed automations.
 */

vi.mock('../domains/automations/store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../domains/automations/store.ts')>()),
  automationExists: vi.fn(),
  beginRun: vi.fn(),
  beginRunIdempotent: vi.fn(),
  beginRunIdempotentInTx: vi.fn(),
  beginRunInTx: vi.fn(),
  bindingProjectIds: vi.fn(async () => []),
  cancelRun: vi.fn(),
  deleteAutomationCascade: vi.fn(async () => undefined),
  deleteRunInTx: vi.fn(),
  setTrigger: vi.fn(),
  deleteTrigger: vi.fn(),
  deployedVersion: vi.fn(),
  getRun: vi.fn(),
  listTriggers: vi.fn(async () => []),
  listRunsPage: vi.fn(),
  versionRow: vi.fn(),
}));
vi.mock('../domains/automations/versions.ts', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../domains/automations/versions.ts')
  >()),
  listVersionHistory: vi.fn(),
}));

const SAVED = 'invoice-sync';
const row = (version: number) => ({
  name: SAVED,
  version,
  document: {},
  message: null,
  testsPassed: null,
  testsCheckedAt: null,
  taskContract: null,
  settings: null,
  presentation: null,
  createdBy: 'user-1',
  createdAt: 1_700_000_000_000,
  createdVia: 'mcp' as const,
  apiKeyId: 'key-1',
  clientName: 'claude-code',
});

/** The one project the key holder can see — every binding listing is
 * filtered through it, and the project routes resolve it. */
const visibleProject = {
  id: 'p-visible',
  organizationId: 'org-1',
  teamId: null,
  sharedWithTeamIds: [],
  archivedAt: null,
};

const runRow = {
  id: 'run-1',
  organizationId: 'org-1',
  name: SAVED,
  version: 1,
  projectId: null,
  status: 'success',
  mode: 'live' as const,
  startedBy: 'api-key:user-1',
  input: { n: 1 },
  output: 2,
  checkpoints: { nodes: {}, executions: 1 },
  trace: [{ node: 'shape' }],
  effects: [],
  detail: null,
  failureCode: null,
  claimEpoch: 1,
  chainSeq: 0,
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_000_500,
  askPending: false,
  resumeCount: 0,
  lastResumeReason: null,
  lastResumedAt: null,
  stalled: false,
};

/** What a listing answers for `runRow`: identity, scope, status, timing. */
const runSummary = {
  id: 'run-1',
  runId: 'run-1',
  name: SAVED,
  version: 1,
  projectId: null,
  status: 'success',
  mode: 'live',
  startedBy: 'api-key:user-1',
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_000_500,
};

/** The name of an automation that was deleted but left runs behind — the
 * one name the runs-existence probe answers (K8-5). */
const RETIRED = 'retired';

function fakeSql(): { sql: Sql; queries: string[] } {
  const queries: string[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    queries.push(text);
    if (text.includes('INSERT INTO app.rate_limits')) {
      return Promise.resolve([{ value: '1' }]);
    }
    if (text.includes('SELECT 1 AS present FROM app.automation_runs')) {
      return Promise.resolve(values.includes(RETIRED) ? [{ present: 1 }] : []);
    }
    if (text.includes('FROM app.projects')) {
      return Promise.resolve([visibleProject]);
    }
    return Promise.resolve([]);
  };
  const begin = (
    options: string | ((tx: unknown) => Promise<unknown>),
    callback?: (tx: unknown) => Promise<unknown>,
  ) => (typeof options === 'function' ? options(sql) : callback?.(sql));
  const sql = Object.assign(tag, { unsafe: (t: string) => t, begin });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: sql as unknown as Sql, queries };
}

function mount(
  options: { role?: string; apiKeyId?: string; requestId?: string } = {},
) {
  const { sql, queries } = fakeSql();
  const app = new Hono<RestEnv>();
  app.use(async (c, next) => {
    if (options.apiKeyId !== undefined) c.set('apiKeyId', options.apiKeyId);
    if (options.requestId !== undefined) c.set('requestId', options.requestId);
    c.set('userId', 'user-1');
    c.set('userEmail', 'user@example.com');
    c.set('organizationId', 'org-1');
    c.set('orgSlug', 'acme');
    c.set('role', options.role ?? 'admin');
    c.set('orgExplicit', true);
    c.set('clientIp', '203.0.113.9');
    return next();
  });
  app.route('/api/v1', createAutomationRestRoutes({ sql }));
  return { app, queries };
}

const json = (
  method: string,
  body?: string,
  headers: Record<string, string> = {},
) => ({
  method,
  headers: { 'content-type': 'application/json', ...headers },
  ...(body !== undefined ? { body } : {}),
});

beforeEach(() => {
  vi.mocked(automationExists).mockReset();
  vi.mocked(versionRow).mockReset();
  vi.mocked(deployedVersion).mockReset();
  vi.mocked(beginRun).mockReset();
  vi.mocked(beginRunIdempotent).mockReset();
  vi.mocked(beginRunIdempotentInTx).mockReset();
  vi.mocked(beginRunInTx).mockReset();
  vi.mocked(cancelRun).mockReset();
  vi.mocked(deleteRunInTx).mockReset();
  vi.mocked(setTrigger).mockReset();
  vi.mocked(deleteTrigger).mockReset();
  vi.mocked(getRun).mockReset();
  vi.mocked(bindingProjectIds).mockReset();
  vi.mocked(bindingProjectIds).mockResolvedValue([]);
  vi.mocked(deleteAutomationCascade).mockReset();
  vi.mocked(deleteAutomationCascade).mockResolvedValue({ versions: 2 });
  vi.mocked(listTriggers).mockClear();
  vi.mocked(listVersionHistory).mockReset();
  vi.mocked(listVersionHistory).mockResolvedValue({
    versions: [],
    nextBefore: null,
    latestVersion: null,
    deployedVersion: 1,
  });
  vi.mocked(listRunsPage).mockReset();
  vi.mocked(listRunsPage).mockResolvedValue({
    runs: [],
    isDone: true,
    next: null,
  });
  // The saved automation has versions 1 and 2; version 1 is deployed.
  vi.mocked(automationExists).mockImplementation(
    async (_sql, _org, name) => name === SAVED,
  );
  vi.mocked(versionRow).mockImplementation(async (_sql, _org, name, version) =>
    name === SAVED && (version === undefined || version === 1 || version === 2)
      ? row(version ?? 2)
      : null,
  );
  vi.mocked(deployedVersion).mockImplementation(async (_sql, _org, name) =>
    name === SAVED ? 1 : undefined,
  );
  vi.mocked(beginRun).mockResolvedValue({ runId: 'run-1', version: 1 });
  vi.mocked(beginRunInTx).mockResolvedValue({ runId: 'run-1', version: 1 });
  vi.mocked(beginRunIdempotent).mockResolvedValue({
    runId: 'run-1',
    version: 1,
    duplicate: false,
  });
  vi.mocked(beginRunIdempotentInTx).mockResolvedValue({
    runId: 'run-1',
    version: 1,
    duplicate: false,
  });
  vi.mocked(deleteRunInTx).mockResolvedValue({ deleted: true });
  vi.mocked(setTrigger).mockResolvedValue({ token: 'tok' });
  vi.mocked(deleteTrigger).mockResolvedValue(true);
  vi.mocked(cancelRun).mockResolvedValue({ cancelled: false });
});

describe('POST /automations/{name}/runs', () => {
  const start = (
    name: string,
    body?: string,
    headers?: Record<string, string>,
  ) =>
    mount().app.request(
      `http://localhost/api/v1/automations/${name}/runs`,
      json('POST', body, headers),
    );

  it('answers 400 for a body that is present but not JSON, and starts nothing', async () => {
    const res = await start(SAVED, '{"mode": "live", broken');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'invalid body: The body is not valid JSON',
      code: 'INVALID_BODY',
    });
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('still reads no body as an empty input', async () => {
    const res = await start(SAVED);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      runId: 'run-1',
      version: 1,
      name: SAVED,
      mode: 'live',
    });
    expect(beginRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ input: {}, mode: 'live' }),
    );
  });

  it('hands a null input on as null, for the inputs schema to judge', async () => {
    // `null` used to be silently read as `{}` and run against a schema
    // that would have refused it.
    const res = await start(SAVED, '{"input": null}');
    expect(res.status).toBe(202);
    expect(beginRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ input: null }),
    );
  });

  it('answers 404 for a name nobody saved', async () => {
    const res = await start('no-such-automation', '{"mode": "mock"}');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Automation not found',
      code: 'AUTOMATION_NOT_FOUND',
    });
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('answers 404 for a version the automation does not have', async () => {
    const res = await start(SAVED, '{"mode": "mock", "version": 9}');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_VERSION_UNKNOWN',
    });
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('refuses a LIVE run of a saved version that is not the deployed one [AUTO-R5]', async () => {
    const res = await start(SAVED, '{"version": 2}');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_VERSION_NOT_DEPLOYED',
    });
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('lets a LIVE run name the deployed version explicitly', async () => {
    const res = await start(SAVED, '{"version": 1}');
    expect(res.status).toBe(202);
    expect(beginRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ version: 1, mode: 'live' }),
    );
  });

  it('lets a MOCK run name any saved version — the builder’s test lane [AUTO-R5]', async () => {
    const res = await start(SAVED, '{"mode": "mock", "version": 2}');
    expect(res.status).toBe(202);
    expect(beginRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ version: 2, mode: 'mock' }),
    );
  });

  it('refuses a live start by a role without the developer capability before charging the lane [AUTO-R1]', async () => {
    const { app, queries } = mount({ role: 'member' });
    const res = await app.request(
      `http://localhost/api/v1/automations/${SAVED}/runs`,
      json('POST', '{}'),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });
    expect(queries.some((q) => q.includes('INSERT INTO app.rate_limits'))).toBe(
      false,
    );
    expect(beginRun).not.toHaveBeenCalled();
  });
});

/**
 * `Idempotency-Key` names a start: a repeat within a day answers the run
 * the first attempt started, flagged `duplicate: true`; a repeat with
 * another body is the store's 409; a blank header is no key at all.
 */
describe('Idempotency-Key on a run start', () => {
  const start = (
    headers: Record<string, string>,
    body = '{"input": {"n": 1}}',
  ) =>
    mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/runs`,
      json('POST', body, headers),
    );

  it('starts through the idempotent door and answers the identity', async () => {
    const res = await start({ 'Idempotency-Key': ' order-42 ' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      runId: 'run-1',
      version: 1,
      name: SAVED,
      mode: 'live',
    });
    expect(beginRunIdempotent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: SAVED,
        input: { n: 1 },
        mode: 'live',
        requireOrgScope: true,
      }),
      { key: 'order-42' },
    );
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('answers the remembered run with duplicate: true [AUTO-R9]', async () => {
    vi.mocked(beginRunIdempotent).mockResolvedValue({
      runId: 'run-first',
      version: 1,
      duplicate: true,
    });
    const res = await start({ 'Idempotency-Key': 'order-42' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      runId: 'run-first',
      version: 1,
      name: SAVED,
      mode: 'live',
      duplicate: true,
    });
  });

  it('passes the reuse refusal through as its 409', async () => {
    vi.mocked(beginRunIdempotent).mockRejectedValue(
      new AutomationError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request.',
        409,
      ),
    );
    const res = await start({ 'Idempotency-Key': 'order-42' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This Idempotency-Key was already used for a different request.',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  // A blank header used to be read as "no key" and started a fresh run —
  // three retries carrying `"   "` billed three runs (2026-09-14 evaluation,
  // g5-2). It is refused before the lookup now; nothing starts.
  it('refuses a blank header with 400 INVALID_HEADER, starting nothing', async () => {
    const res = await start({ 'Idempotency-Key': '   ' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid header: "Idempotency-Key" must not be blank',
      code: 'INVALID_HEADER',
      data: {
        issues: [{ path: 'Idempotency-Key', message: 'must not be blank' }],
      },
    });
    expect(beginRun).not.toHaveBeenCalled();
    expect(beginRunIdempotent).not.toHaveBeenCalled();
  });

  /** The declared pattern is printable ASCII; a key outside it used to be
   * accepted and compared byte for byte, so `é` composed and `é` decomposed
   * named two starts of one retry (2026-09-13 evaluation, E4-01). */
  it.each([
    ['a non-ASCII letter', 'ordér-42'],
    ['a tab', 'order\t42'],
    ['DEL', 'order42'],
  ])(
    'refuses a key carrying %s with 400 INVALID_HEADER, starting nothing',
    async (_what, key) => {
      const res = await start({ 'Idempotency-Key': key });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error:
          'invalid header: "Idempotency-Key" must be printable ASCII — letters, digits, punctuation and spaces',
        code: 'INVALID_HEADER',
        data: {
          issues: [
            {
              path: 'Idempotency-Key',
              message:
                'must be printable ASCII — letters, digits, punctuation and spaces',
            },
          ],
        },
      });
      expect(beginRun).not.toHaveBeenCalled();
      expect(beginRunIdempotent).not.toHaveBeenCalled();
    },
  );

  it('claims the key inside the project authorization transaction', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/projects/p-visible/automations/${SAVED}/runs`,
      json('POST', '{"mode": "mock"}', { 'Idempotency-Key': 'order-42' }),
    );
    expect(res.status).toBe(202);
    expect(beginRunIdempotentInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectId: 'p-visible', mode: 'mock' }),
      { key: 'order-42' },
    );
    expect(beginRunInTx).not.toHaveBeenCalled();
  });
});

describe('POST /runs/{runId}/cancel', () => {
  it('answers 404 for a run that is not there, and cancels nothing', async () => {
    vi.mocked(getRun).mockResolvedValue(null);
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-nope/cancel',
      json('POST'),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Run not found',
      code: 'RUN_NOT_FOUND',
    });
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it('keeps {cancelled:false} for a run that exists but already finished', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the global route needs an existing org-scoped run
    vi.mocked(getRun).mockResolvedValue({
      id: 'run-1',
      projectId: null,
    } as never);
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-1/cancel',
      json('POST'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: false });
    // The key holder is the actor of the stop, never the run's starter.
    expect(cancelRun).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'run-1',
      'user-1',
    );
  });
});

/**
 * A finished run can be removed through the door that created it — the
 * stop route's scope and capability rules, 204 on success, the same 404 for
 * a run that is not there or not in this scope, the store's 409 in flight.
 */
/**
 * The single read names what a `waiting` run is parked on beside the park
 * detail, and never answers the raw ask fact the row carries to derive it —
 * a client used to filter on the undocumented `detail` prefix to tell
 * "needs a person" from "polling".
 */
describe('GET /runs/{runId}', () => {
  it('answers the row in full, without the ask fact, and with waitingFor while parked', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...runRow,
      status: 'waiting',
      detail: 'agent:review',
      finishedAt: null,
      askPending: true,
    });
    const res = await mount().app.request('http://localhost/api/v1/runs/run-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      id: 'run-1',
      status: 'waiting',
      detail: 'agent:review',
      waitingFor: 'ask',
      claimEpoch: 1,
      chainSeq: 0,
      finishedAt: null,
    });
    expect(body).not.toHaveProperty('askPending');
  });

  it('carries no waitingFor on a finished run', async () => {
    vi.mocked(getRun).mockResolvedValue(runRow);
    const res = await mount().app.request('http://localhost/api/v1/runs/run-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('waitingFor');
    expect(body).not.toHaveProperty('askPending');
    expect(body.output).toBe(2);
  });

  // Contract 3.18.0: a write that may already have happened needs a person,
  // and a run that moved between servers says how often, when and why — as
  // one `lastResume`, never the two raw stamps.
  it('names an in-doubt park and the last move between servers', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...runRow,
      status: 'waiting',
      detail: 'in_doubt:send',
      finishedAt: null,
      resumeCount: 2,
      lastResumeReason: 'shutdown',
      lastResumedAt: 1_700_000_000_200,
    });
    const res = await mount().app.request('http://localhost/api/v1/runs/run-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      waitingFor: 'in_doubt',
      resumeCount: 2,
      stalled: false,
      lastResume: { reason: 'shutdown', at: 1_700_000_000_200 },
    });
    expect(body).not.toHaveProperty('lastResumeReason');
    expect(body).not.toHaveProperty('lastResumedAt');
  });

  it('projects the resume keys a poller names', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...runRow,
      status: 'running',
      finishedAt: null,
      resumeCount: 1,
      lastResumeReason: 'lease_expired',
      lastResumedAt: 1_700_000_000_300,
      stalled: true,
    });
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-1?fields=status,stalled,resumeCount,lastResume',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'running',
      stalled: true,
      resumeCount: 1,
      lastResume: { reason: 'lease_expired', at: 1_700_000_000_300 },
    });
    const raw = await mount().app.request(
      'http://localhost/api/v1/runs/run-1?fields=lastResumedAt',
    );
    expect(raw.status).toBe(400);
  });
});

describe('DELETE /runs/{runId}', () => {
  it('removes a finished organization run and answers 204', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: null });
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-1',
      json('DELETE'),
    );
    expect(res.status).toBe(204);
    expect(deleteRunInTx).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org-1',
      runId: 'run-1',
      actor: 'user-1',
    });
  });

  it('answers 404 for a run that is not there or belongs to a project', async () => {
    vi.mocked(getRun).mockResolvedValueOnce(null);
    expect(
      (
        await mount().app.request(
          'http://localhost/api/v1/runs/run-nope',
          json('DELETE'),
        )
      ).status,
    ).toBe(404);
    vi.mocked(getRun).mockResolvedValueOnce({ ...runRow, projectId: 'p-1' });
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-1',
      json('DELETE'),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Run not found',
      code: 'RUN_NOT_FOUND',
    });
    expect(deleteRunInTx).not.toHaveBeenCalled();
  });

  it('passes the in-flight refusal through as 409', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, status: 'running' });
    vi.mocked(deleteRunInTx).mockRejectedValue(
      new AutomationError('RUN_ACTIVE', 'The run is still running.', 409),
    );
    const res = await mount().app.request(
      'http://localhost/api/v1/runs/run-1',
      json('DELETE'),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The run is still running.',
      code: 'RUN_ACTIVE',
    });
  });

  it('needs the developer capability', async () => {
    const res = await mount({ role: 'member' }).app.request(
      'http://localhost/api/v1/runs/run-1',
      json('DELETE'),
    );
    expect(res.status).toBe(403);
    expect(deleteRunInTx).not.toHaveBeenCalled();
  });

  it('removes a project run at its project URL', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: 'p-visible' });
    const res = await mount().app.request(
      'http://localhost/api/v1/projects/p-visible/runs/run-1',
      json('DELETE'),
    );
    expect(res.status).toBe(204);
    expect(deleteRunInTx).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org-1',
      runId: 'run-1',
      actor: 'user-1',
    });
  });
});

describe('triggers of an automation nobody saved', () => {
  it('PUT answers 404 and mints no token', async () => {
    const res = await mount().app.request(
      'http://localhost/api/v1/automations/no-such-automation/triggers',
      json('PUT', '{"kind": "webhook"}'),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Automation not found',
      code: 'AUTOMATION_NOT_FOUND',
    });
    expect(setTrigger).not.toHaveBeenCalled();
  });

  it('DELETE answers 404 instead of the idempotent 204', async () => {
    const res = await mount().app.request(
      'http://localhost/api/v1/automations/no-such-automation/triggers',
      json('DELETE'),
    );
    expect(res.status).toBe(404);
    expect(deleteTrigger).not.toHaveBeenCalled();
  });

  it('keeps the saved automation’s doors: PUT binds, DELETE is idempotent', async () => {
    const put = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "webhook"}'),
    );
    expect(put.status).toBe(200);
    // `deployed` rides along: version 1 of the saved automation is live.
    expect(await put.json()).toEqual({
      name: SAVED,
      token: 'tok',
      deployed: true,
    });
    vi.mocked(deleteTrigger).mockResolvedValue(false);
    const del = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('DELETE'),
    );
    expect(del.status).toBe(204);
  });

  /**
   * A bind that replaces a live webhook with another kind kills its URL;
   * the store says so and the door hands it on beside the name — the 200
   * used to say nothing, and the partner's next delivery answered 404.
   */
  it('PUT names the webhook URL a kind change revoked', async () => {
    vi.mocked(setTrigger).mockResolvedValue({ revoked: 'webhook' });
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "schedule", "cron": "0 9 * * 1"}'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: SAVED,
      revoked: 'webhook',
      deployed: true,
    });
  });

  /**
   * Binding before deploying is a legitimate order and stays accepted; the
   * 200 now says the binding starts nothing yet (`deployed: false`) — it
   * used to say nothing, and the trigger skipped every occurrence in
   * silence (2026-09-12 evaluation, S3-9b).
   */
  it('PUT says whether the automation has a version to run', async () => {
    vi.mocked(deployedVersion).mockResolvedValue(undefined);
    vi.mocked(setTrigger).mockResolvedValue({});
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "event", "event": "task.created"}'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: SAVED, deployed: false });
    expect(setTrigger).toHaveBeenCalledTimes(1);
  });

  it('GET answers the binding with its fire ledger as the store reports it', async () => {
    vi.mocked(listTriggers).mockResolvedValueOnce([
      {
        id: 'trig-1',
        name: SAVED,
        kind: 'schedule',
        cron: '*/5 * * * *',
        repeat: null,
        startDate: null,
        timezone: 'UTC',
        catchUp: 'latest',
        event: null,
        input: null,
        hasToken: false,
        enabled: true,
        nextRunAt: 1_789_193_400_000,
        lastFiredAt: null,
        lastRunId: null,
        lastSkippedAt: 1_789_193_100_000,
        lastSkipReason: 'not_deployed',
        lastSkipDetail: {
          reason: 'not_deployed',
          occurrence: 1_789_193_100_000,
        },
        consecutiveFailures: 0,
        lastFailedAt: null,
        lastFailureCode: null,
        lastFailedRunId: null,
      },
    ]);
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: SAVED,
      triggers: [
        expect.objectContaining({
          id: 'trig-1',
          lastFiredAt: null,
          lastRunId: null,
          lastSkippedAt: 1_789_193_100_000,
          lastSkipReason: 'not_deployed',
        }),
      ],
    });
  });

  it('GET answers a schedule its failures paused, with the streak and the last failure', async () => {
    vi.mocked(listTriggers).mockResolvedValueOnce([
      {
        id: 'trig-1',
        name: SAVED,
        kind: 'schedule',
        cron: '*/5 * * * *',
        repeat: null,
        startDate: null,
        timezone: 'UTC',
        catchUp: 'latest',
        event: null,
        input: null,
        hasToken: false,
        enabled: false,
        nextRunAt: null,
        lastFiredAt: 1_789_193_400_000,
        lastRunId: 'run-5',
        lastSkippedAt: 1_789_193_460_000,
        lastSkipReason: 'paused_after_failures',
        lastSkipDetail: null,
        consecutiveFailures: 5,
        lastFailedAt: 1_789_193_460_000,
        lastFailureCode: 'connector_error',
        lastFailedRunId: 'run-5',
      },
    ]);
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: SAVED,
      triggers: [
        expect.objectContaining({
          enabled: false,
          lastSkipReason: 'paused_after_failures',
          consecutiveFailures: 5,
          lastFailedAt: 1_789_193_460_000,
          lastFailureCode: 'connector_error',
          lastFailedRunId: 'run-5',
        }),
      ],
    });
  });

  it('PUT refuses an unknown key with INVALID_BODY, naming it', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "webhook", "rotate_token": true}'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_BODY',
      data: { issues: [{ path: 'rotate_token' }] },
    });
    expect(setTrigger).not.toHaveBeenCalled();
  });

  it('PUT names a missing kind as required, not as a wrong option', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"cron": "* * * * *"}'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid body: "kind" is required',
      code: 'INVALID_BODY',
      data: { issues: [{ path: 'kind', message: 'is required' }] },
    });
  });

  it('PUT names a kind outside the closed set as one of the three', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "cronjob"}'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'invalid body: "kind" must be one of "schedule", "webhook", "event"',
      code: 'INVALID_BODY',
      data: {
        issues: [
          {
            path: 'kind',
            message: 'must be one of "schedule", "webhook", "event"',
          },
        ],
      },
    });
    expect(setTrigger).not.toHaveBeenCalled();
  });

  /**
   * Each kind takes its own keys. A body mixing all three kinds' fields
   * used to bind with 200 and read back as a webhook that also ran on a
   * schedule and on an event; the keys of another kind are the unknown
   * keys they are, each named.
   */
  it.each([
    [
      'webhook',
      '{"kind": "webhook", "cron": "0 9 * * *", "event": "contact.created"}',
      ['cron', 'event'],
    ],
    [
      'schedule',
      '{"kind": "schedule", "cron": "0 9 * * *", "rotateToken": true}',
      ['rotateToken'],
    ],
    [
      'event',
      '{"kind": "event", "event": "contact.created", "timezone": "UTC"}',
      ['timezone'],
    ],
  ])(
    'PUT refuses keys of another kind on a %s trigger, naming each',
    async (_kind, body, keys) => {
      const res = await mount().app.request(
        `http://localhost/api/v1/automations/${SAVED}/triggers`,
        json('PUT', body),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: `invalid body: "${keys[0]}" is not a field this body takes`,
        code: 'INVALID_BODY',
        data: {
          issues: keys.map((path) => ({
            path,
            message: 'is not a field this body takes',
          })),
        },
      });
      expect(setTrigger).not.toHaveBeenCalled();
    },
  );

  it('PUT keeps a body that is not an object on the house phrase', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '"webhook"'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_BODY',
      data: { issues: [{ path: '', message: 'must be an object' }] },
    });
  });

  it('PUT passes the store’s refusal of an event nobody raises through', async () => {
    vi.mocked(setTrigger).mockRejectedValue(
      new AutomationError(
        'AUTOMATION_TRIGGER_INVALID',
        '"tale.eval.no.such.event" is not an event the platform raises — one of contact.created.',
      ),
    );
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "event", "event": "tale.eval.no.such.event"}'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_TRIGGER_INVALID',
    });
  });

  /**
   * The body is the shared trigger contract: a rule the trigger breaks is
   * the store's own refusal, each problem coded under `data.issues`, the
   * one code an API caller meets for every trigger rule — not an
   * `INVALID_BODY` beside it.
   */
  it('PUT refuses a schedule with neither a repeat rule nor a cron, coded', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', '{"kind": "schedule", "timezone": "UTC"}'),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_TRIGGER_INVALID',
      data: {
        issues: [{ path: 'repeat', code: 'schedule.cron_or_repeat' }],
      },
    });
    expect(setTrigger).not.toHaveBeenCalled();
  });

  it('PUT refuses a repeat rule with a time not written HH:MM, coded per field', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json(
        'PUT',
        '{"kind": "schedule", "repeat": {"frequency": "daily", "interval": 1, "times": ["9:00"]}, "timezone": "Europe/Zurich"}',
      ),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_TRIGGER_INVALID',
      data: {
        issues: [{ path: 'repeat.times.0', code: 'schedule.time_format' }],
      },
    });
    expect(setTrigger).not.toHaveBeenCalled();
  });

  it('PUT binds a repeat rule in its canonical zone and answers its next start and warnings', async () => {
    const warning = {
      level: 'warning' as const,
      code: 'TRIGGER_INPUT_MISMATCH',
      message: 'the schedule trigger starts runs without owner',
      at: { pointer: '/inputs' },
      params: { kind: 'schedule', missing: ['owner'], problems: [] },
    };
    vi.mocked(setTrigger).mockResolvedValue({
      nextRunAt: 1_791_536_400_000,
      warnings: [warning],
    });
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json(
        'PUT',
        JSON.stringify({
          kind: 'schedule',
          repeat: {
            frequency: 'weekly',
            interval: 1,
            weekdays: [5, 1],
            times: ['17:30', '09:00'],
          },
          timezone: ' europe/zurich ',
          catchUp: 'skip',
          input: { owner: 'tale' },
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: SAVED,
      nextRunAt: 1_791_536_400_000,
      warnings: [warning],
      deployed: true,
    });
    expect(vi.mocked(setTrigger).mock.calls[0]?.[1].trigger).toMatchObject({
      kind: 'schedule',
      timezone: 'Europe/Zurich',
      catchUp: 'skip',
      input: { owner: 'tale' },
    });
  });
});

/**
 * The read doors answer 404 for a name nobody saved — they used to answer
 * a 200 with an empty list, so a typo read as "no versions, no trigger,
 * no runs". A segment that is not a name at all (`../../models`, five
 * hundred characters) is the same 404, and the path is one segment: a raw
 * `billing/dunning` used to resolve to `billing`, and a `%2F` worked as an
 * undocumented alias of `__`.
 */
describe('reads of an automation nobody saved', () => {
  it.each(['versions', 'triggers', 'runs'])(
    'GET …/%s answers 404 and lists nothing',
    async (leaf) => {
      const res = await mount().app.request(
        `http://localhost/api/v1/automations/no-such-automation/${leaf}`,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: 'Automation not found',
        code: 'AUTOMATION_NOT_FOUND',
      });
      expect(listVersionHistory).not.toHaveBeenCalled();
      expect(listTriggers).not.toHaveBeenCalled();
      expect(listRunsPage).not.toHaveBeenCalled();
    },
  );

  it.each([
    '..__..',
    'Invoice-Sync',
    'a__b__',
    'x'.repeat(260),
    'invoice%2Fsync',
  ])('answers 404 for the segment %j without a lookup', async (segment) => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${segment}/versions`,
    );
    expect(res.status).toBe(404);
    expect(automationExists).not.toHaveBeenCalled();
    expect(versionRow).not.toHaveBeenCalled();
  });

  /**
   * The one wrong spelling worth a hint: a client that built the URL from
   * the `name` the API handed back (`billing/dunning`) sends a slash, raw
   * or as `%2F`. The 404 stays — existence is not revealed — but its
   * sentence says how a name travels (2026-09-12 evaluation, R4).
   */
  it('hints at the `__` spelling when the segment carries a slash', async () => {
    const res = await mount().app.request(
      'http://localhost/api/v1/automations/invoice%2Fsync/versions',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error:
        'Automation not found — a name’s "/" travels as "__" in the URL ("billing/dunning" is /automations/billing__dunning)',
      code: 'AUTOMATION_NOT_FOUND',
    });
    expect(automationExists).not.toHaveBeenCalled();
  });

  it('no longer resolves a raw slash to the first segment', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/extra/versions`,
    );
    expect(res.status).toBe(404);
    expect(listVersionHistory).not.toHaveBeenCalled();
  });
});

/**
 * The bare read answers the latest SAVED version; `?version=deployed` the
 * one a live run executes; a number a specific one. A version that is not
 * there is its own 404 when the automation is, so a version-pinning client
 * can tell "never saved" from "deleted".
 */
describe('GET /automations/{name}', () => {
  const read = (query = '') =>
    mount().app.request(`http://localhost/api/v1/automations/${SAVED}${query}`);

  it('answers the latest saved version by default', async () => {
    const res = await read();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: SAVED,
      version: 2,
      deployedVersion: 1,
    });
  });

  it.each(['?version=latest', '?version=2'])(
    'answers the latest version for %s',
    async (query) => {
      expect(await (await read(query)).json()).toMatchObject({ version: 2 });
    },
  );

  it('answers the deployed version for ?version=deployed', async () => {
    const res = await read('?version=deployed');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 1, deployedVersion: 1 });
  });

  it('answers 404 AUTOMATION_VERSION_UNKNOWN for ?version=deployed with nothing deployed', async () => {
    vi.mocked(deployedVersion).mockResolvedValue(undefined);
    const res = await read('?version=deployed');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining('nothing is deployed'),
      code: 'AUTOMATION_VERSION_UNKNOWN',
    });
  });

  it('answers 404 AUTOMATION_VERSION_UNKNOWN for a version never saved', async () => {
    const res = await read('?version=9');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: `"${SAVED}" has no version 9.`,
      code: 'AUTOMATION_VERSION_UNKNOWN',
    });
  });

  it('keeps AUTOMATION_NOT_FOUND for a version of an automation nobody saved', async () => {
    const res = await mount().app.request(
      'http://localhost/api/v1/automations/no-such-automation?version=9',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_NOT_FOUND' });
  });

  it.each(['?version=0', '?version=abc', '?version=1.5'])(
    'refuses %s as INVALID_QUERY',
    async (query) => {
      const res = await read(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'INVALID_QUERY',
        data: { issues: [{ path: 'version' }] },
      });
    },
  );
});

describe('GET /automations/{name}/versions', () => {
  /** A history row as `listVersionHistory` answers it. */
  const history = (
    version: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    version,
    message: null,
    createdBy: 'user-1',
    createdAt: version,
    via: 'app' as const,
    viaInferred: false,
    apiKeyId: null,
    clientName: null,
    basedOnVersion: null,
    restoredFromVersion: null,
    changes: null,
    testsPassed: null,
    testsCheckedAt: null,
    tests: null,
    live: false,
    lastDeployedAt: null,
    ...overrides,
  });

  it('marks the deployed version', async () => {
    vi.mocked(listVersionHistory).mockResolvedValue({
      versions: [
        history(2, { message: 'second', createdVia: 'mcp', via: 'mcp' }),
        history(1, {
          testsPassed: true,
          testsCheckedAt: 1_700_000_000_500,
          live: true,
        }),
      ],
      nextBefore: null,
      latestVersion: 2,
      deployedVersion: 1,
    });
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/versions`,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      name: SAVED,
      deployedVersion: 1,
      latestVersion: 2,
      isDone: true,
      continueCursor: '',
    });
    // The documented fields of every version, as the listing has always
    // answered them — what the history adds to them is held in
    // `v1-automations.versions.test.ts`.
    expect(body.versions).toMatchObject([
      {
        version: 2,
        message: 'second',
        testsPassed: null,
        testsCheckedAt: null,
        createdBy: 'user-1',
        createdAt: 2,
        deployed: false,
      },
      {
        version: 1,
        message: null,
        testsPassed: true,
        testsCheckedAt: 1_700_000_000_500,
        createdBy: 'user-1',
        createdAt: 1,
        deployed: true,
      },
    ]);
  });

  it('answers null when nothing is deployed', async () => {
    vi.mocked(listVersionHistory).mockResolvedValue({
      versions: [history(1)],
      nextBefore: null,
      latestVersion: 1,
      deployedVersion: null,
    });
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/versions`,
    );
    expect(await res.json()).toMatchObject({ deployedVersion: null });
  });
});

/**
 * Run listings answer SUMMARIES — identity, scope, status, timing — as a
 * keyset page: `{runs, isDone, continueCursor}`, with `?status=` to filter
 * and `?include=` for the full-row fields a summary omits. The cursor is
 * signed for the listing that answered it.
 */
describe('run listings', () => {
  const page = {
    runs: [runRow],
    isDone: false,
    next: { at: 1_700_000_000_000, id: 'run-1' },
  };
  const list = (path: string) =>
    mount().app.request(`http://localhost/api/v1${path}`);

  // A deleted automation keeps its runs: the by-name door answers them
  // while any exist and 404s only a name nothing ever bore — it used to
  // say the automation never existed (2026-09-19 evaluation, K8-5).
  it('answers a deleted automation’s kept runs by name, and 404s a name nothing bore [AUTO-R15]', async () => {
    vi.mocked(listRunsPage).mockResolvedValue({
      runs: [runRow],
      isDone: true,
      next: null,
    });
    const kept = await list(`/automations/${RETIRED}/runs`);
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ runs: [runSummary] });
    expect(listRunsPage).toHaveBeenLastCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining({ name: RETIRED }),
    );
    const never = await list('/automations/never-ran/runs');
    expect(never.status).toBe(404);
    expect(await never.json()).toMatchObject({ code: 'AUTOMATION_NOT_FOUND' });
  });

  it('answers summaries and a cursor for the older runs', async () => {
    vi.mocked(listRunsPage).mockResolvedValue(page);
    const res = await list(`/automations/${SAVED}/runs`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      runs: [runSummary],
      isDone: false,
      continueCursor: mintCursorFor(
        'org-1',
        `runs:org:${SAVED}`,
        formatKeysetCursor(1_700_000_000_000, 'run-1'),
      ),
    });
    expect(listRunsPage).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      name: SAVED,
      projectId: null,
      limit: 50,
    });
  });

  it('answers an empty continueCursor on the last page', async () => {
    vi.mocked(listRunsPage).mockResolvedValue({
      runs: [runRow],
      isDone: true,
      next: null,
    });
    expect(
      await (await list(`/automations/${SAVED}/runs`)).json(),
    ).toMatchObject({ isDone: true, continueCursor: '' });
  });

  it('inlines exactly the full-row fields ?include= names', async () => {
    vi.mocked(listRunsPage).mockResolvedValue(page);
    const res = await list(`/automations/${SAVED}/runs?include=input,output`);
    expect(res.status).toBe(200);
    expect((await res.json()).runs).toEqual([
      { ...runSummary, input: { n: 1 }, output: 2 },
    ]);
  });

  it('passes the status set on and refuses one it does not know', async () => {
    const res = await list(`/automations/${SAVED}/runs?status=failed,success`);
    expect(res.status).toBe(200);
    expect(listRunsPage).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining({ statuses: ['failed', 'success'] }),
    );
    const refused = await list(`/automations/${SAVED}/runs?status=bogus`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: 'INVALID_QUERY',
      data: { issues: [{ path: 'status' }] },
    });
    const included = await list(
      `/automations/${SAVED}/runs?include=trace,bogus`,
    );
    expect(included.status).toBe(400);
    expect(await included.json()).toMatchObject({
      code: 'INVALID_QUERY',
      data: { issues: [{ path: 'include' }] },
    });
  });

  it('walks from the cursor it answered, and refuses another list’s', async () => {
    const position = formatKeysetCursor(1_700_000_000_000, 'run-1');
    const own = mintCursorFor('org-1', `runs:org:${SAVED}`, position);
    const res = await list(`/automations/${SAVED}/runs?cursor=${own}`);
    expect(res.status).toBe(200);
    expect(listRunsPage).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining({
        before: { at: 1_700_000_000_000, id: 'run-1' },
      }),
    );
    const foreign = mintCursorFor('org-1', 'runs:all', position);
    const refused = await list(`/automations/${SAVED}/runs?cursor=${foreign}`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'INVALID_CURSOR' });
  });

  it('refuses a limit that is not a whole number', async () => {
    const res = await list(`/automations/${SAVED}/runs?limit=abc`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIMIT' });
  });

  it('GET /runs answers every run the key holder can see, whatever started it', async () => {
    vi.mocked(listRunsPage).mockResolvedValue(page);
    const res = await list('/runs?status=failed');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ runs: [runSummary] });
    expect(listRunsPage).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      visibleProjectIds: ['p-visible'],
      statuses: ['failed'],
      limit: 50,
    });
  });

  it('GET /projects/{id}/runs answers the project’s runs', async () => {
    const res = await list('/projects/p-visible/runs');
    expect(res.status).toBe(200);
    expect(listRunsPage).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      projectId: 'p-visible',
      limit: 50,
    });
  });

  /**
   * `?include=` is bounded by the API, never by the caller's data: a page
   * ends at the last row that fits the byte budget and its cursor points
   * there, so the walk stays complete — one such page used to move 5.5 MB
   * inside a single request budget, and the ceiling was `limit × the
   * largest input in the organization`.
   */
  describe('the inline byte budget', () => {
    const heavy = (id: string, mb: number) => ({
      ...runRow,
      id,
      startedAt: 1_700_000_000_000 - Number(id.slice(4)) * 1000,
      input: 'x'.repeat(mb * 1024 * 1024),
    });

    it('ends an inlining page at the last row that fits and points the cursor there', async () => {
      vi.mocked(listRunsPage).mockResolvedValue({
        runs: [heavy('run-1', 3), heavy('run-2', 3), heavy('run-3', 3)],
        isDone: true,
        next: null,
      });
      const res = await list(`/automations/${SAVED}/runs?include=input`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.runs.map((run: { runId: string }) => run.runId)).toEqual([
        'run-1',
        'run-2',
      ]);
      expect(body.isDone).toBe(false);
      expect(body.continueCursor).toBe(
        mintCursorFor(
          'org-1',
          `runs:org:${SAVED}`,
          formatKeysetCursor(1_700_000_000_000 - 2000, 'run-2'),
        ),
      );
    });

    it('still answers a single row above the budget, as a page of one', async () => {
      vi.mocked(listRunsPage).mockResolvedValue({
        runs: [heavy('run-1', 9), heavy('run-2', 1)],
        isDone: true,
        next: null,
      });
      const body = await (
        await list(`/automations/${SAVED}/runs?include=input`)
      ).json();
      expect(body.runs.map((run: { runId: string }) => run.runId)).toEqual([
        'run-1',
      ]);
      expect(body.isDone).toBe(false);
    });

    it('replaces the store’s own cursor with the cut row’s', async () => {
      vi.mocked(listRunsPage).mockResolvedValue({
        runs: [heavy('run-1', 5), heavy('run-2', 5), heavy('run-3', 1)],
        isDone: false,
        next: { at: 1_700_000_000_000 - 3000, id: 'run-3' },
      });
      const body = await (
        await list(`/automations/${SAVED}/runs?include=input`)
      ).json();
      expect(body.runs.map((run: { runId: string }) => run.runId)).toEqual([
        'run-1',
      ]);
      expect(body.continueCursor).toBe(
        mintCursorFor(
          'org-1',
          `runs:org:${SAVED}`,
          formatKeysetCursor(1_700_000_000_000 - 1000, 'run-1'),
        ),
      );
    });

    it('reads at most 25 rows when it inlines, whatever limit asked', async () => {
      vi.mocked(listRunsPage).mockResolvedValue({
        runs: [runRow],
        isDone: true,
        next: null,
      });
      await list(`/automations/${SAVED}/runs?include=output&limit=200`);
      expect(listRunsPage).toHaveBeenLastCalledWith(
        expect.anything(),
        'org-1',
        expect.objectContaining({ limit: 25 }),
      );
      await list(`/automations/${SAVED}/runs?limit=200`);
      expect(listRunsPage).toHaveBeenLastCalledWith(
        expect.anything(),
        'org-1',
        expect.objectContaining({ limit: 200 }),
      );
    });

    it('never cuts a summary page — nothing heavy is inlined', async () => {
      vi.mocked(listRunsPage).mockResolvedValue({
        runs: [heavy('run-1', 9), heavy('run-2', 9), heavy('run-3', 9)],
        isDone: true,
        next: null,
      });
      const body = await (await list(`/automations/${SAVED}/runs`)).json();
      expect(body.runs).toHaveLength(3);
      expect(body.isDone).toBe(true);
      expect(body.continueCursor).toBe('');
    });
  });
});

/**
 * A run read answers the whole row — input, output, trace, checkpoints —
 * and a poller after `status` moved all of it on every read (one run here
 * weighed 4 MB to convey nine bytes). `?fields=` names the keys to keep.
 */
describe('GET /runs/{runId} with ?fields=', () => {
  const read = (path: string) =>
    mount().app.request(`http://localhost/api/v1${path}`);

  it('answers only the keys named, in the run’s own order', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: null });
    const res = await read('/runs/run-1?fields=finishedAt,status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'success',
      finishedAt: 1_700_000_000_500,
    });
  });

  it('answers the same projection on the project URL', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: 'p-visible' });
    const res = await read('/projects/p-visible/runs/run-1?fields=status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'success' });
  });

  it('answers the whole run when no fields are named', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: null });
    // `askPending` is the read's own input to `waitingFor`, and the two
    // resume stamps the read's input to `lastResume`: none reaches the wire.
    // A run that is not parked carries no `waitingFor`, and one that never
    // moved between servers no `lastResume`.
    const {
      askPending: _askPending,
      lastResumeReason: _lastResumeReason,
      lastResumedAt: _lastResumedAt,
      ...wire
    } = runRow;
    expect(await (await read('/runs/run-1')).json()).toEqual(wire);
  });

  it('refuses a key the run does not have, naming it', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...runRow, projectId: null });
    const res = await read('/runs/run-1?fields=status,bogus');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_QUERY',
      data: { issues: [{ path: 'fields' }] },
    });
    expect(getRun).not.toHaveBeenCalled();
  });

  it('refuses a blank member, so a trailing comma is not a silent no-op', async () => {
    const res = await read('/runs/run-1?fields=status,');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_QUERY' });
  });

  it('still refuses a query parameter the read does not take', async () => {
    const res = await read('/runs/run-1?include=input');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_QUERY' });
  });
});

/**
 * A project-bound automation refused at the organization URL names its
 * precondition: the projects it is installed in that the caller can see —
 * the scope to start it in — so recovery is in the answer, not only in
 * the product UI. The read and the catalog carry the same ids.
 */
describe('project bindings on the wire', () => {
  it('answers the org-URL 409 with the visible installations [AUTO-R7]', async () => {
    vi.mocked(beginRun).mockRejectedValue(
      new AutomationError(
        'AUTOMATION_PROJECT_SCOPE_REQUIRED',
        'A project-bound automation requires an explicit project scope.',
        409,
      ),
    );
    vi.mocked(bindingProjectIds).mockResolvedValue(['p-visible', 'p-hidden']);
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}/runs`,
      json('POST', '{"mode": "mock"}'),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'A project-bound automation requires an explicit project scope.',
      code: 'AUTOMATION_PROJECT_SCOPE_REQUIRED',
      data: { projectIds: ['p-visible'] },
    });
  });

  it('carries the visible installations and a null deployedVersion on the read', async () => {
    vi.mocked(bindingProjectIds).mockResolvedValue(['p-visible', 'p-hidden']);
    vi.mocked(deployedVersion).mockResolvedValue(undefined);
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: SAVED,
      deployedVersion: null,
      projectIds: ['p-visible'],
    });
  });
});

/**
 * The API is no longer write-only for automations: a developer can retire
 * one (versions, trigger and installations go; run history stays) and
 * uninstall one from a project.
 */
describe('DELETE /automations/{name}', () => {
  it('retires a saved automation and answers 204', async () => {
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}`,
      json('DELETE'),
    );
    expect(res.status).toBe(204);
    expect(deleteAutomationCascade).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org-1',
      name: SAVED,
      origin: { actor: 'api-key:user-1', via: 'rest' },
    });
  });

  it('answers 404 for a name nobody saved and deletes nothing', async () => {
    const res = await mount().app.request(
      'http://localhost/api/v1/automations/no-such-automation',
      json('DELETE'),
    );
    expect(res.status).toBe(404);
    expect(deleteAutomationCascade).not.toHaveBeenCalled();
  });

  it('passes the in-flight-run refusal through with its code [AUTO-R15]', async () => {
    vi.mocked(deleteAutomationCascade).mockRejectedValueOnce(
      new AutomationError(
        'AUTOMATION_HAS_ACTIVE_RUNS',
        'A run is still in flight.',
        409,
      ),
    );
    const res = await mount().app.request(
      `http://localhost/api/v1/automations/${SAVED}`,
      json('DELETE'),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'AUTOMATION_HAS_ACTIVE_RUNS',
    });
  });
});

/**
 * What changes an automation over REST — its trigger, its deletion — is
 * behind the developer capability, like the live start above: a key whose
 * holder is an ordinary member is refused before the store is reached.
 */
describe('changing an automation over REST', () => {
  it.each([
    [
      'PUT',
      `/automations/${SAVED}/triggers`,
      '{"kind": "schedule", "cron": "0 9 * * 1"}',
    ],
    ['DELETE', `/automations/${SAVED}/triggers`, undefined],
    ['DELETE', `/automations/${SAVED}`, undefined],
  ])(
    'refuses %s %s for a role without the developer capability, changing nothing [AUTO-R1]',
    async (method, path, body) => {
      const res = await mount({ role: 'member' }).app.request(
        `http://localhost/api/v1${path}`,
        json(method, body),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });
      expect(setTrigger).not.toHaveBeenCalled();
      expect(deleteTrigger).not.toHaveBeenCalled();
      expect(deleteAutomationCascade).not.toHaveBeenCalled();
    },
  );
});

/**
 * A definition installed only in projects the key holder cannot read is not
 * theirs to read: every read of it answers the 404 a missing automation
 * gets, so the answer never confirms it exists. Installed in a project they
 * can read, or in none, it reads as before (the release that brought this
 * named it: member reads follow project visibility on MCP and REST).
 */
describe('reads of an automation installed only in hidden projects [AUTO-R27]', () => {
  it.each([
    [`/api/v1/automations/${SAVED}`],
    [`/api/v1/automations/${SAVED}?version=deployed`],
    [`/api/v1/automations/${SAVED}/versions`],
    [`/api/v1/automations/${SAVED}/triggers`],
  ])('%s answers not found', async (path) => {
    vi.mocked(bindingProjectIds).mockResolvedValue(['p-hidden']);
    const res = await mount({ role: 'member' }).app.request(
      `http://localhost${path}`,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_NOT_FOUND' });
  });

  it.each([[['p-visible']], [[]]])(
    'installed in %j it answers as before',
    async (bindings) => {
      vi.mocked(bindingProjectIds).mockResolvedValue(bindings);
      const res = await mount({ role: 'member' }).app.request(
        `http://localhost/api/v1/automations/${SAVED}/versions`,
      );
      expect(res.status).toBe(200);
    },
  );

  it.each([
    [`/api/v1/automations/${SAVED}/runs`],
    [`/api/v1/projects/p-visible/automations/${SAVED}/runs`],
  ])(
    "%s answers not found when no run of it is in the URL's scope — an empty page would confirm the name",
    async (path) => {
      // Mia is not in the HR team: hr/onboarding is installed only there.
      vi.mocked(bindingProjectIds).mockResolvedValue(['p-hidden']);
      const res = await mount({ role: 'member' }).app.request(
        `http://localhost${path}`,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({
        code: 'AUTOMATION_NOT_FOUND',
      });
      expect(listRunsPage).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['DELETE', `/api/v1/automations/${SAVED}`, undefined],
    [
      'PUT',
      `/api/v1/automations/${SAVED}/triggers`,
      '{"kind":"webhook","enabled":true}',
    ],
    ['DELETE', `/api/v1/automations/${SAVED}/triggers`, undefined],
    ['POST', `/api/v1/automations/${SAVED}/runs`, '{"input":{}}'],
  ])(
    '%s %s answers not found and changes nothing',
    async (method, path, body) => {
      vi.mocked(bindingProjectIds).mockResolvedValue(['p-hidden']);
      const res = await mount({ role: 'developer' }).app.request(
        `http://localhost${path}`,
        json(method, body),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'AUTOMATION_NOT_FOUND' });
      for (const write of [
        deleteAutomationCascade,
        setTrigger,
        deleteTrigger,
        beginRun,
        beginRunInTx,
      ]) {
        expect(write).not.toHaveBeenCalled();
      }
    },
  );

  it('lists its runs in a scope the caller reads, where runs of it are', async () => {
    vi.mocked(bindingProjectIds).mockResolvedValue(['p-hidden']);
    const res = await mount({ role: 'member' }).app.request(
      `http://localhost/api/v1/automations/${RETIRED}/runs`,
    );
    expect(res.status).toBe(200);
  });
});

/**
 * A definition write made with an API key is the key's act, not a click in
 * the app: the store records `api-key:<userId>` (actor type "API" on the
 * audit row, as the same write over MCP records), and the write runs in the
 * REST door's request channel, so its audit rows name the key and the
 * request (`via: 'api-key'`). The example: a leaked key deletes an
 * automation, and the admin reading the row sees which key to revoke.
 */
describe('definition writes made with an API key name the key [AUTO-R28]', () => {
  const keyChannel = {
    via: 'api-key',
    requestId: 'req-9',
    apiKeyId: 'key-7',
  };
  /** What the write records: the key holder over the REST API, with the key
   * the channel names. */
  const keyOrigin = {
    actor: 'api-key:user-1',
    via: 'rest',
    apiKeyId: 'key-7',
  };

  it('DELETE /automations/{name} runs as the key, inside its channel', async () => {
    const seen: unknown[] = [];
    const { currentRequestChannel } = await import('../lib/request-channel.ts');
    vi.mocked(deleteAutomationCascade).mockImplementationOnce(async () => {
      seen.push(currentRequestChannel());
      return { versions: 1 };
    });
    const res = await mount({
      apiKeyId: 'key-7',
      requestId: 'req-9',
    }).app.request(
      `http://localhost/api/v1/automations/${SAVED}`,
      json('DELETE'),
    );
    expect(res.status).toBe(204);
    expect(seen).toEqual([keyChannel]);
    expect(deleteAutomationCascade).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ origin: keyOrigin }),
    );
  });

  it('PUT /automations/{name}/triggers runs as the key, inside its channel', async () => {
    const seen: unknown[] = [];
    const { currentRequestChannel } = await import('../lib/request-channel.ts');
    vi.mocked(setTrigger).mockImplementationOnce(async () => {
      seen.push(currentRequestChannel());
      return {};
    });
    const res = await mount({
      apiKeyId: 'key-7',
      requestId: 'req-9',
    }).app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('PUT', JSON.stringify({ kind: 'webhook' })),
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([keyChannel]);
    expect(setTrigger).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ origin: keyOrigin }),
    );
  });

  it('DELETE /automations/{name}/triggers runs as the key, inside its channel', async () => {
    const seen: unknown[] = [];
    const { currentRequestChannel } = await import('../lib/request-channel.ts');
    vi.mocked(deleteTrigger).mockImplementationOnce(async () => {
      seen.push(currentRequestChannel());
      return true;
    });
    const res = await mount({
      apiKeyId: 'key-7',
      requestId: 'req-9',
    }).app.request(
      `http://localhost/api/v1/automations/${SAVED}/triggers`,
      json('DELETE'),
    );
    expect(res.status).toBe(204);
    expect(seen).toEqual([keyChannel]);
    expect(deleteTrigger).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      SAVED,
      keyOrigin,
    );
  });
});

describe('quarantined run reads', () => {
  it('filters and projects the public hold without exposing stored custody', async () => {
    const legacyQuarantine = {
      reason: 'legacy_execution_unproven',
      observedAt: 1700000000000,
      claimEpoch: 4,
      priorStatus: 'running',
      resolution: null,
    };
    const heldRun = {
      ...runRow,
      status: 'quarantined',
      claimEpoch: 4,
      finishedAt: null,
      legacyQuarantine: {
        schemaVersion: 1,
        reason: 'legacy_execution_unproven',
        observedAtMs: legacyQuarantine.observedAt,
        prior: {
          status: 'running',
          claimEpoch: 3,
          chainSeq: 2,
          engineProtocol: 1,
          wakeAtMs: null,
          leaseEpoch: 3,
          leaseOwner: 'private-owner',
          leaseExpiresAtMs: 1700000000050,
        },
        resolution: null,
      },
    };
    vi.mocked(getRun).mockResolvedValue(heldRun as never);
    vi.mocked(listRunsPage).mockResolvedValue({
      runs: [heldRun],
      isDone: true,
      next: null,
    } as never);
    const { app } = mount();
    const detail = await app.request(
      '/api/v1/runs/run-1?fields=status,legacyQuarantine',
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual({
      status: 'quarantined',
      legacyQuarantine,
    });
    const list = await app.request('/api/v1/runs?status=quarantined');
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      runs: [{ status: 'quarantined', legacyQuarantine }],
    });
    expect(listRunsPage).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining({ statuses: ['quarantined'] }),
    );
  });
});

it('preserves the held-run cancel refusal instead of claiming cancellation', async () => {
  vi.mocked(getRun).mockResolvedValue({
    ...runRow,
    status: 'quarantined',
  } as never);
  vi.mocked(cancelRun).mockRejectedValue(
    new AutomationError('RUN_QUARANTINED', 'Run is held', 409),
  );
  const response = await mount().app.request(
    '/api/v1/runs/run-1/cancel',
    json('POST'),
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'RUN_QUARANTINED' });
});
