import { Hono, type Context } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';

const io = vi.hoisted(() => ({
  document: {} as unknown,
  save: vi.fn(),
  deploy: vi.fn(),
  verdict: vi.fn(),
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', { user: { id: 'u1' } } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (original) => ({
  ...(await original<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'o1');
      c.set('orgMember', { role: 'admin' } as never);
      await next();
    },
}));
vi.mock('../../core/connector_credentials/connector_catalog.ts', () => ({
  loadConnectorDefinitions: () => [],
}));
vi.mock('./store.ts', async (original) => ({
  ...(await original<typeof import('./store.ts')>()),
  saveVersion: io.save,
  bindingProjectIds: async () => [],
}));
vi.mock('./project-visibility.ts', async (original) => ({
  ...(await original<typeof import('./project-visibility.ts')>()),
  readableProjectIds: async () => [],
}));
vi.mock('../projects/service.ts', async (original) => ({
  ...(await original<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: async () => ({}),
}));
vi.mock('./dispatch-store.ts', () => ({
  pgAutomationStore: () => ({
    get: async () => ({ meta: { version: 2 }, automation: io.document }),
    deploy: io.deploy,
    recordTestVerdict: io.verdict,
  }),
}));

import { authoringRefusalBody, createAutomationRoutes } from './routes.ts';
import { AutomationError } from './store.ts';

function document(multiplier: number) {
  return {
    name: 'double',
    nodes: [
      {
        id: 'double',
        type: 'transform',
        input: { n: '{{ input.n }}' },
        code: `return input.n * ${multiplier};`,
      },
    ],
    output: '{{ nodes.double.output }}',
    tests: [{ name: 'doubles seven', input: { n: 7 }, expect: { output: 14 } }],
  };
}
async function post(path: string, body: unknown) {
  const app = new Hono().route(
    '/api/app/automations',
    createAutomationRoutes({ sql: {} as never, auth: {} as never }),
  );
  return app.request(`/api/app/automations${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  io.save.mockResolvedValue({ name: 'double', version: 2 });
  io.deploy.mockResolvedValue({ name: 'double', version: 2 });
});

describe('app automation acceptance gate', () => {
  it('no longer accepts standalone goal-authoring sessions', async () => {
    const result = await post('/builder/sessions', {
      goal: 'Double a number',
      model: { providerSlug: 'test', modelId: 'test' },
    });
    expect(result.status).toBe(404);
    expect(io.save).not.toHaveBeenCalled();
    expect(io.deploy).not.toHaveBeenCalled();
  });
  it.each([
    [2, true],
    [3, false],
  ])(
    'runs declared tests on save (multiplier %s)',
    async (multiplier, verdict) => {
      const result = await post('/double/save', {
        document: document(multiplier),
        testsPassed: true,
      });
      expect(result.status).toBe(201);
      expect(io.save).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ testsPassed: verdict }),
      );
      // The editor says how many passed: failing tests save all the same.
      expect(await result.json()).toMatchObject({
        version: 2,
        testsPassed: verdict,
        tests: { passed: verdict ? 1 : 0, failed: verdict ? 0 : 1, total: 1 },
      });
    },
  );
  it('answers no test counts for a document without tests', async () => {
    const { tests: _tests, ...untested } = document(2);
    const result = await post('/double/save', { document: untested });
    expect(result.status).toBe(201);
    const answer = await result.json();
    expect(answer).toMatchObject({ name: 'double', version: 2 });
    expect(answer).not.toHaveProperty('tests');
    expect(answer).not.toHaveProperty('testsPassed');
  });
  it('refuses an untested stored version whose declared tests fail and records the verdict [AUTO-R4]', async () => {
    io.document = document(3);
    const result = await post('/double/deploy', { version: 2 });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({
      error: 'AUTOMATION_TESTS_FAILING',
    });
    expect(io.deploy).not.toHaveBeenCalled();
    // The verdict keeps the report the gate reached it with.
    expect(io.verdict).toHaveBeenCalledWith('double', 2, false, {
      via: 'deploy',
      report: expect.objectContaining({ passed: 0, failed: 1 }),
    });
  });
  it('deploys a passing version with a fresh server verdict', async () => {
    io.document = document(2);
    const result = await post('/double/deploy', { version: 2 });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ name: 'double', version: 2 });
    expect(io.deploy).toHaveBeenCalledWith('double', 2, {
      testsPassed: true,
      testReport: expect.objectContaining({ passed: 1, failed: 0 }),
    });
  });
  it('names the missing document instead of saving nothing', async () => {
    const result = await post('/double/save', { testsPassed: true });
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({
      error: 'invalid body',
      message: 'document: is required',
      data: { issues: [{ path: 'document', message: 'is required' }] },
    });
    expect(io.save).not.toHaveBeenCalled();
  });
  it('does not save a malformed document', async () => {
    const result = await post('/double/save', {
      document: { name: 'double', nodes: 'invalid' },
    });
    expect(result.status).toBe(400);
    expect(io.save).not.toHaveBeenCalled();
  });
  it('forwards the version the draft started from and hands back a stale refusal with its detail [AUTO-R3]', async () => {
    const result = await post('/double/save', {
      document: document(2),
      baseVersion: 5,
    });
    expect(result.status).toBe(201);
    expect(io.save).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ baseVersion: 5 }),
    );

    io.save.mockRejectedValueOnce(
      new AutomationError(
        'AUTOMATION_VERSION_STALE',
        'v6 of "double" was saved after your draft started from v5.',
        409,
        { latestVersion: 6, baseVersion: 5 },
      ),
    );
    const stale = await post('/double/save', {
      document: document(2),
      baseVersion: 5,
    });
    expect(stale.status).toBe(409);
    // The detail rides beside the sentence so the editor can offer "save
    // anyway" on top of the version that landed.
    expect(await stale.json()).toEqual({
      error: 'AUTOMATION_VERSION_STALE',
      message: 'v6 of "double" was saved after your draft started from v5.',
      data: { latestVersion: 6, baseVersion: 5 },
    });
  });
  it('preserves a store refusal after the shared save gate', async () => {
    io.save.mockRejectedValueOnce(
      new AutomationError('PROJECT_NOT_FOUND', 'Project not found', 404),
    );
    const result = await post('/double/save', { document: document(2) });
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({
      error: 'PROJECT_NOT_FOUND',
      message: 'Project not found',
    });
  });
  it('refuses an invalid save with every problem and where it is, and saves nothing [AUTO-R23]', async () => {
    const invalid = {
      ...document(2),
      nodes: [
        { id: 'stale', type: 'transform', code: 'return 1;' },
        ...document(2).nodes,
      ],
      output: '{{ nodes.nope.output }}',
    };
    const result = await post('/double/save', { document: invalid });
    expect(result.status).toBe(400);
    const body = (await result.json()) as {
      error: string;
      data?: { errors?: unknown[]; warnings?: unknown[]; hint?: string };
    };
    expect(body.error).toBe('AUTOMATION_INVALID');
    // The structured part rides under `data`, the one place the app's fetch
    // layer keeps beside the code and the sentence.
    expect(body.data?.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'REF_UNKNOWN_NODE',
          at: expect.objectContaining({ pointer: '/output' }),
        }),
      ]),
    );
    expect(body.data?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'UNUSED_NODE', nodeId: 'stale' }),
      ]),
    );
    expect(typeof body.data?.hint).toBe('string');
    // Older readers keep finding them at the top level.
    const top = body as unknown as Record<string, unknown>;
    expect(top.errors).toEqual(body.data?.errors);
    expect(top.warnings).toEqual(body.data?.warnings);
    expect(top.hint).toBe(body.data?.hint);
    expect(io.save).not.toHaveBeenCalled();
  });
  it("keeps a refusal's own data beside the detail it nests there", () => {
    const refusal = authoringRefusalBody({
      error: 'the run input does not fit the schema',
      code: 'RUN_INPUT_INVALID',
      hint: 'send the fields the schema requires',
      data: { schemaErrors: [{ path: '/city', message: 'required' }] },
    });
    expect(refusal).toEqual({
      status: 400,
      body: {
        error: 'RUN_INPUT_INVALID',
        code: 'RUN_INPUT_INVALID',
        message: 'the run input does not fit the schema',
        hint: 'send the fields the schema requires',
        data: {
          schemaErrors: [{ path: '/city', message: 'required' }],
          hint: 'send the fields the schema requires',
        },
      },
    });
  });
  it('refuses to deploy a stored version that no longer validates, naming its problems [AUTO-R23]', async () => {
    io.document = { ...document(2), output: '{{ nodes.nope.output }}' };
    const result = await post('/double/deploy', { version: 2 });
    expect(result.status).toBe(400);
    const body = (await result.json()) as {
      error: string;
      data?: { errors?: unknown[] };
    };
    expect(body.error).toBe('AUTOMATION_INVALID');
    expect(body.data?.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'REF_UNKNOWN_NODE' }),
      ]),
    );
    expect(io.deploy).not.toHaveBeenCalled();
  });
  it('saves and deploys a version whose only problems are warnings [AUTO-R24]', async () => {
    const warned = {
      ...document(2),
      nodes: [
        { id: 'stale', type: 'transform', code: 'return 1;' },
        ...document(2).nodes,
      ],
    };
    const saved = await post('/double/save', { document: warned });
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({
      name: 'double',
      version: 2,
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'UNUSED_NODE' }),
      ]),
    });
    expect(io.save).toHaveBeenCalledTimes(1);

    io.document = warned;
    const deployed = await post('/double/deploy', { version: 2 });
    expect(deployed.status).toBe(200);
    expect(io.deploy).toHaveBeenCalledWith('double', 2, {
      testsPassed: true,
      testReport: expect.objectContaining({ passed: 1, failed: 0 }),
    });
  });
  it('preserves a store refusal after the shared deploy gate', async () => {
    io.document = document(2);
    io.deploy.mockRejectedValueOnce(
      new AutomationError('AUTOMATION_NAME_TAKEN', 'Name already taken', 409),
    );
    const result = await post('/double/deploy', { version: 2 });
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({
      error: 'AUTOMATION_NAME_TAKEN',
      message: 'Name already taken',
    });
  });
});
