import { spawn as nodeSpawn } from 'node:child_process';
import { createServer as nodeCreateServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connectorSchema,
  type Connector,
} from '@tale/shared/schemas/connectors';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { importedTaskTitleRefusal } from '../../backend/core/tasks/helpers';
import {
  connectorFailureOf,
  reasonFamily,
} from '../engine/core/record/failure';
import { setCodeRunner } from '../engine/core/runner';
import { nodeVmRunner } from '../engine/runners/node-vm';
import {
  createSandboxExecRunner,
  createSessionTransport,
} from '../engine/runners/sandbox-exec';
import {
  executeConnectorAction,
  installConnectorCatalog,
  loadConnectorCatalog,
  registerNativeImpl,
  type ApprovalGate,
  type CredentialResolver,
  type ConnectorAuditSink,
  type ConnectorInvocationRecord,
  type NativeConnectorContext,
} from './dispatcher';
import { CONNECTOR_CODES, ConnectorError } from './errors';
import { inProcessLiveRunner } from './in-process-live';

/**
 * The dispatcher is the only door into a connector, so these tests are about
 * what it refuses: an input that does not match the schema, a live call with
 * no credential resolver, a native backend nobody registered, a user-initiated
 * write with no approvals gate, and a system call that cannot be recorded.
 *
 * Nothing here touches the network. `fetch` is stubbed globally, and the
 * assertions that matter most are the ones proving it was never called.
 */

const SYSTEM_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../configs/platform/system',
);

/** A connector that exists only here, so the dispatch rules can be exercised
 * without depending on any shipped vendor's shape. */
const DEMO: Connector = connectorSchema.parse({
  name: 'demo',
  displayName: 'Demo',
  description: 'A connector used by the dispatcher tests.',
  endpointMode: 'fixed',
  allowedHosts: ['api.demo.test'],
  auth: [{ method: 'bearer' }],
  actions: [
    {
      name: 'echo',
      description: 'Echo a message back.',
      effects: 'read',
      input: {
        type: 'object',
        required: ['message'],
        properties: { message: { type: 'string' } },
      },
      output: '{ echoed: string }',
      mock: 'return { echoed: input.message, mocked: true };',
      backend: {
        kind: 'yaml-js',
        live: [
          "const r = await ctx.http.get('https://api.demo.test/echo?m=' + encodeURIComponent(input.message));",
          'return { echoed: r.json().echoed, status: r.status, token: ctx.secrets.get("token"), key: ctx.idempotencyKey };',
        ].join('\n'),
      },
    },
    {
      name: 'send',
      description: 'Send a message somewhere.',
      effects: 'write',
      input: {
        type: 'object',
        required: ['message'],
        properties: { message: { type: 'string' } },
      },
      output: '{ sent: string }',
      mock: 'return { sent: input.message, mocked: true };',
      backend: { kind: 'yaml-js', live: 'return { sent: input.message };' },
    },
    {
      name: 'explode',
      description: 'A live body that always fails.',
      effects: 'write',
      input: { type: 'object', properties: {} },
      output: '{ never: string }',
      mock: 'return { never: "reached" };',
      backend: {
        kind: 'yaml-js',
        live: 'throw new Error("vendor said no");',
      },
    },
    {
      name: 'mock_only',
      description: 'An action with no live backend at all.',
      effects: 'read',
      input: { type: 'object', properties: {} },
      output: '{ ok: boolean }',
      mock: 'return { ok: true };',
    },
    {
      name: 'bad_mock',
      description: 'An action whose mock body is broken.',
      effects: 'read',
      input: { type: 'object', properties: {} },
      output: '{ never: string }',
      mock: 'throw new Error("mock is broken");',
    },
    {
      name: 'native_send',
      description: 'An action whose live half is a platform module.',
      effects: 'write',
      input: {
        type: 'object',
        required: ['to'],
        properties: { to: { type: 'string' } },
      },
      output: '{ messageId: string }',
      mock: 'return { messageId: "mock-native" };',
      backend: { kind: 'native', impl: 'demo.native_send' },
    },
  ],
});

const ORG = 'org_test_1';

function resolver(
  overrides: Partial<Awaited<ReturnType<CredentialResolver['resolve']>>> = {},
): CredentialResolver & { calls: Array<[string, string, string | undefined]> } {
  const calls: Array<[string, string, string | undefined]> = [];
  return {
    calls,
    resolve: async (orgId, connectorSlug, ref) => {
      calls.push([orgId, connectorSlug, ref]);
      return {
        credentialId: 'cred_1',
        authMethod: 'bearer',
        secrets: { token: 'sekrit' },
        authHeader: 'Bearer resolved-token',
        ...overrides,
      };
    },
  };
}

function auditSink(): ConnectorAuditSink & {
  records: ConnectorInvocationRecord[];
} {
  const records: ConnectorInvocationRecord[] = [];
  return {
    records,
    record: async (entry) => {
      records.push(entry);
    },
  };
}

function gate(decision: 'allowed' | 'required'): ApprovalGate & {
  calls: number;
} {
  const state = { calls: 0 };
  return {
    get calls() {
      return state.calls;
    },
    check: async () => {
      state.calls++;
      return decision === 'allowed'
        ? { status: 'allowed' }
        : {
            status: 'required',
            approvalId: 'appr_1',
            message: 'needs a human',
          };
    },
  };
}

let fetchStub: ReturnType<typeof vi.fn>;
let shipped: Connector[];

beforeAll(() => {
  // The host-capable in-process runner the connectors door hands every live
  // caller without a sandbox session.
  setCodeRunner(inProcessLiveRunner());
  shipped = loadConnectorCatalog(SYSTEM_ROOT);
});

beforeEach(() => {
  vi.stubEnv('TALE_ALLOW_PRIVATE_PROVIDER_HOSTS', '');
  installConnectorCatalog([...shipped, DEMO]);
  fetchStub = vi.fn(
    async () =>
      new Response(JSON.stringify({ echoed: 'from the vendor' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('resolution', () => {
  it('loads every shipped connector into the catalog', () => {
    expect(shipped.length).toBe(26);
  });

  it('names a near-miss connector', async () => {
    await expect(
      executeConnectorAction({
        connector: 'githu',
        action: 'create_issue',
        input: {},
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG },
      }),
    ).rejects.toMatchObject({
      code: 'UNKNOWN_CONNECTOR',
      hint: 'did you mean "github"?',
    });
  });

  it('names a near-miss action', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'ech',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG },
      }),
    ).rejects.toMatchObject({
      code: 'UNKNOWN_ACTION',
      hint: 'did you mean "echo"?',
    });
  });

  it('refuses to dispatch with no catalog installed', async () => {
    installConnectorCatalog([]);
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG },
      }),
    ).rejects.toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
  });

  it('requires an organization on every invocation', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: '' },
      }),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_REQUIRED' });
  });
});

describe('input validation', () => {
  it('refuses input that fails the action schema before anything happens', async () => {
    const credentials = resolver();
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 42 },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' });
    // Nothing was resolved and nothing left the process.
    expect(credentials.calls).toHaveLength(0);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refuses a missing required field', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: {},
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
      }),
    ).rejects.toThrow(/must have required property/);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('mock mode', () => {
  it('runs the deterministic mock body and performs no IO', async () => {
    const credentials = resolver();
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, credentials },
    });
    expect(result).toMatchObject({
      status: 'ok',
      backend: 'mock',
      mode: 'mock',
      nodeType: 'demo.echo',
      output: { echoed: 'hello', mocked: true },
    });
    expect(fetchStub).not.toHaveBeenCalled();
    expect(credentials.calls).toHaveLength(0);
  });

  it('mocks a write action without an approvals gate — nothing happens', async () => {
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'send',
      input: { message: 'hi' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG },
    });
    expect(result).toMatchObject({ status: 'ok', backend: 'mock' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('reports a broken mock body under its own code', async () => {
    const error: unknown = await executeConnectorAction({
      connector: 'demo',
      action: 'bad_mock',
      input: {},
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    const coded = error as ConnectorError;
    // Every refusal names a code from the catalog, and renders with the
    // capability it happened under.
    expect(CONNECTOR_CODES[coded.code]).toBeTypeOf('string');
    expect(coded.code).toBe('MOCK_BODY_FAILED');
    expect(coded.describe()).toContain('(demo.bad_mock)');
  });

  it('runs a shipped connector mock through the same door', async () => {
    const result = await executeConnectorAction({
      connector: 'github',
      action: 'create_issue',
      input: { owner: 'tale', repo: 'tale', title: 'Bug report' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG },
    });
    expect(result.status).toBe('ok');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  // A mock body can only throw, so a test run reports the task natives'
  // blank-title refusal as a mock failure — the domain's sentence under
  // `MOCK_BODY_FAILED` — where a live run answers `INPUT_INVALID` with the
  // sentence alone (`natives/platform-tasks.test.ts`). The connector says so
  // beside its mocks.
  it("reports a task mock's blank-title refusal as a mock failure", async () => {
    const error: unknown = await executeConnectorAction({
      connector: 'task',
      action: 'upsert',
      input: {
        projectId: 'p',
        externalSystem: 'github',
        externalId: 'example/web#1',
        title: '   ',
      },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect((error as ConnectorError).code).toBe('MOCK_BODY_FAILED');
    const { message } = error as ConnectorError;
    expect(message).toMatch(/^the task\.upsert mock body failed: /);
    expect(message).toContain(importedTaskTitleRefusal(' ') ?? '?');
  });
});

describe('live yaml-js under the sandbox-exec runner (portable convention)', () => {
  /** The production shape: the composed program runs in a real `node -e`
   * child, and its `ctx.http` round-trips to a local server standing in for
   * the host-call endpoint. */
  const nodeProgramRunner = (program: string, timeoutMs: number) =>
    new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
    }>((resolve) => {
      const child = nodeSpawn(process.execPath, ['-e', program], {
        stdio: ['ignore', 'pipe', 'pipe'] as const,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code, timedOut });
      });
    });

  it('runs the body out of process; ctx.http round-trips to the host-call endpoint', async () => {
    const hostcalls: unknown[] = [];
    const server = nodeCreateServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        hostcalls.push({
          auth: req.headers.authorization,
          body: JSON.parse(raw),
        });
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            status: 200,
            headers: {},
            bodyText: JSON.stringify({ echoed: 'from the endpoint' }),
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as { port: number };
    try {
      const credentials = resolver();
      const result = await executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hello' },
        credentialRef: 'primary',
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials,
          codeRunner: createSandboxExecRunner(
            createSessionTransport(nodeProgramRunner),
          ),
          portableHost: {
            url: `http://127.0.0.1:${port}/hostcall`,
            token: 'one-run-token',
          },
        },
      });
      expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
      expect(result.status === 'ok' && result.output).toMatchObject({
        echoed: 'from the endpoint',
        status: 200,
        // Secrets crossed as data and the façade served them to the body.
        token: 'sekrit',
      });
      // The vendor was reached ONLY through the host-call endpoint, as the
      // one-run token — never via the in-process fetch.
      expect(hostcalls).toHaveLength(1);
      expect(hostcalls[0]).toMatchObject({
        auth: 'Bearer one-run-token',
        body: { kind: 'http', method: 'GET' },
      });
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it('refuses a sandbox-exec run with no host-call endpoint supplied', async () => {
    const credentials = resolver();
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hello' },
        credentialRef: 'primary',
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials,
          codeRunner: createSandboxExecRunner(
            createSessionTransport(nodeProgramRunner),
          ),
        },
      }),
    ).rejects.toMatchObject({ code: 'LIVE_RUNNER_UNAVAILABLE' });
  });
});

describe('live yaml-js backend', () => {
  it("stops a live body's host calls at its time limit [CONN-R14]", async () => {
    // A body that pages through a vendor without bound, like a recursive
    // listing over a large account. In this process nothing can stop the body
    // itself, so the host must refuse every request once the limit passed.
    const PAGER = connectorSchema.parse({
      name: 'pager',
      displayName: 'Pager',
      description: 'Pages through a vendor without bound.',
      endpointMode: 'fixed',
      allowedHosts: ['api.demo.test'],
      auth: [{ method: 'bearer' }],
      actions: [
        {
          name: 'list_all',
          description: 'Read every page.',
          effects: 'read',
          input: { type: 'object', properties: {} },
          output: '{ pages: number }',
          mock: 'return { pages: 0 };',
          backend: {
            kind: 'yaml-js',
            live: [
              'let pages = 0;',
              'while (true) {',
              "  await ctx.http.get('https://api.demo.test/page?n=' + pages);",
              '  pages += 1;',
              '}',
            ].join('\n'),
          },
        },
      ],
    });
    installConnectorCatalog([...shipped, DEMO, PAGER]);
    const issued: Array<{ atMs: number; aborted: boolean }> = [];
    fetchStub.mockImplementation(async (_url: string, init: RequestInit) => {
      issued.push({ atMs: Date.now(), aborted: init.signal?.aborted === true });
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      executeConnectorAction({
        connector: 'pager',
        action: 'list_all',
        input: {},
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          codeRunner: inProcessLiveRunner(),
          timeoutMs: 150,
        },
      }),
    ).rejects.toMatchObject({ code: 'LIVE_BODY_FAILED' });
    expect(issued.length).toBeGreaterThan(0);
    // The host refuses from 100 ms past the limit; give it that and a margin.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const settled = issued.length;
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The body stopped calling, and whatever it tried after the host's
    // grace was refused before reaching the vendor.
    expect(issued.length).toBe(settled);
    const lastLive = issued.findLastIndex((call) => !call.aborted);
    expect(issued.slice(lastLive + 1).every((call) => call.aborted)).toBe(true);
    expect(issued.filter((call) => call.aborted).length).toBeLessThanOrEqual(1);
  });

  it('refuses live on the data-only node-vm runner, before any host work', async () => {
    // The bundled in-process runner cannot carry `ctx.secrets.get` or the
    // HTTP host across its JSON boundary — the dispatcher must say so up
    // front rather than let the body die inside vendor code.
    setCodeRunner(nodeVmRunner());
    try {
      const credentials = resolver();
      await expect(
        executeConnectorAction({
          connector: 'demo',
          action: 'echo',
          input: { message: 'hello' },
          credentialRef: 'primary',
          caller: { kind: 'user', userId: 'u1' },
          ctx: { organizationId: ORG, mode: 'live', credentials },
        }),
      ).rejects.toMatchObject({ code: 'LIVE_RUNNER_UNAVAILABLE' });
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      setCodeRunner(inProcessLiveRunner());
    }
  });

  it('runs the live body against the mediated host', async () => {
    const credentials = resolver();
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      credentialRef: 'primary',
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, mode: 'live', credentials },
    });
    expect(result).toMatchObject({
      status: 'ok',
      backend: 'yaml-js',
      mode: 'live',
      credentialId: 'cred_1',
    });
    expect(result.status === 'ok' && result.output).toMatchObject({
      echoed: 'from the vendor',
      status: 200,
      // Secrets reach the body; the Authorization token never does.
      token: 'sekrit',
    });
    // The credential is resolved for THIS org and connector, honouring the ref.
    expect(credentials.calls).toEqual([[ORG, 'demo', 'primary']]);
    const [, init] = fetchStub.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer resolved-token');
  });

  it('runs a workflow caller with no session on the in-process live runner', async () => {
    // Automation runs and chat own no sandbox session, so the door hands them
    // the in-process runner per invocation — the body reaches its vendor
    // through the mediated host, with the resolved credential applied.
    setCodeRunner(nodeVmRunner());
    try {
      const result = await executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'from a run' },
        credentialRef: 'primary',
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'n1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          codeRunner: inProcessLiveRunner(),
        },
      });
      expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
      expect(result.status === 'ok' && result.output).toMatchObject({
        echoed: 'from the vendor',
        status: 200,
        token: 'sekrit',
      });
      expect(fetchStub).toHaveBeenCalledTimes(1);
      const [, init] = fetchStub.mock.calls[0];
      expect(init.headers.Authorization).toBe('Bearer resolved-token');
    } finally {
      setCodeRunner(inProcessLiveRunner());
    }
  });

  it('derives a retry-stable idempotency key and lets a caller override it', async () => {
    const run = (idempotencyKey?: string) =>
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hello' },
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'n1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        },
      });
    const first = await run();
    const second = await run();
    const keyOf = (r: Awaited<ReturnType<typeof run>>) =>
      r.status === 'ok' && typeof r.output === 'object' && r.output !== null
        ? Reflect.get(r.output, 'key')
        : undefined;
    expect(keyOf(first)).toBe(keyOf(second));
    expect(keyOf(await run('run_1:n1:0'))).toBe('run_1:n1:0');
  });

  it('derives a collision-resistant key — the approvals identity, not a checksum', async () => {
    // These two bodies collide under the 32-bit FNV-1a the key used to be
    // (both hash to 5add3855 for org_test_1/demo.send): with that key the
    // second write would have inherited the first one's completed approval.
    const seen: string[] = [];
    const approvals: ApprovalGate = {
      check: async (request) => {
        seen.push(request.idempotencyKey);
        return { status: 'allowed' };
      },
    };
    for (const message of ['hello 53zx', 'hello cpad']) {
      await executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message },
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          approvals,
        },
      });
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^demo\.send:[0-9a-f]{64}$/);
    expect(seen[1]).toMatch(/^demo\.send:[0-9a-f]{64}$/);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('reports a failing live body as a coded error, not as output', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'explode',
        input: {},
        caller: { kind: 'system', reason: 'test' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      }),
    ).rejects.toMatchObject({ code: 'LIVE_BODY_FAILED' });
  });

  // A run counts a busy vendor (429, 5xx) apart from a refusal, so the
  // status a body's error carries stays on the coded error [AUTO-R13].
  it("keeps the vendor's status a live body throws with", async () => {
    fetchStub.mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' },
        }),
    );
    const failed: unknown = await executeConnectorAction({
      connector: 'slack',
      action: 'list_channels',
      input: {},
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
    }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ConnectorError);
    expect(failed).toMatchObject({
      code: 'LIVE_BODY_FAILED',
      vendorStatus: 429,
      message:
        'the live slack.list_channels call failed: Slack list_channels failed (429): rate limited by Slack — retry later',
    });
    // The doors answer a coded error's `status` as the platform's own: the
    // vendor's 429 is no rate limit of the caller.
    expect(failed).not.toHaveProperty('status');
  });

  // Every shipped body that fails on the vendor's answer throws with its
  // status: one live call each, answered 429 and then 503 [AUTO-R13].
  const LIVE_CALLS = loadConnectorCatalog(SYSTEM_ROOT).flatMap((connector) =>
    connector.actions
      .filter((action) => action.backend?.kind === 'yaml-js')
      .map((action) => ({
        connector: connector.name,
        action: action.name,
        authMethod: connector.auth[0]?.method ?? 'bearer',
        input: action.exampleInput ?? {},
      })),
  );
  /** The origin of each per-credential connector, inside its allowed hosts. */
  const LIVE_ENDPOINTS: Record<string, string> = {
    confluence: 'https://acme.atlassian.net',
    forgejo: 'https://codeberg.org',
    shopify: 'https://acme.myshopify.com',
    searxng: 'https://search.tale.dev',
  };
  /** What the bodies read through `ctx.secrets`. */
  const LIVE_SECRETS = {
    token: 'sekrit',
    apiKey: 'sk-test',
    accessToken: 'shpat_test',
    username: 'AC0123',
  };
  /** Bodies whose first vendor call is the host's download, which refuses a
   * failed answer itself. */
  const HOST_DOWNLOADS = new Set(['google-drive.download_file']);

  function callShipped(
    connector: string,
    action: string,
    status: number,
    body: unknown,
  ): Promise<unknown> {
    const call = LIVE_CALLS.find(
      (each) => each.connector === connector && each.action === action,
    );
    if (call === undefined) {
      throw new Error(`no shipped live action ${connector}.${action}`);
    }
    fetchStub.mockImplementation(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const endpoint = LIVE_ENDPOINTS[connector];
    return executeConnectorAction({
      connector,
      action,
      input: call.input,
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver({
          authMethod: call.authMethod,
          secrets: LIVE_SECRETS,
          // An api-key body places its secret itself.
          ...(call.authMethod === 'api-key' && { authHeader: undefined }),
          ...(endpoint !== undefined && { endpoint }),
        }),
        blobs: {
          store: async (blob) => ({
            id: 'blob_1',
            fileName: blob.fileName,
            contentType: blob.contentType,
            size: blob.data.length,
          }),
        },
      },
    }).catch((error: unknown) => error);
  }

  it('reaches the live bodies of every shipped yaml-js connector', () => {
    expect(new Set(LIVE_CALLS.map((call) => call.connector))).toEqual(
      new Set([
        'confluence',
        'discord',
        'forgejo',
        'github',
        'gmail',
        'google-drive',
        'jev',
        'outlook',
        'shopify',
        'searxng',
        'slack',
        'tavily',
        'teams',
        'twilio',
      ]),
    );
  });

  it.each(
    LIVE_CALLS.flatMap(({ connector, action }) =>
      [429, 503].map((status) => [connector, action, status] as const),
    ),
  )("%s.%s keeps the vendor's %i", async (connector, action, status) => {
    const failed = await callShipped(connector, action, status, {
      error: 'busy',
    });
    expect(fetchStub).toHaveBeenCalled();
    expect(failed).toBeInstanceOf(ConnectorError);
    expect(failed).toMatchObject({
      code: HOST_DOWNLOADS.has(`${connector}.${action}`)
        ? 'REQUEST_FAILED'
        : 'LIVE_BODY_FAILED',
      vendorStatus: status,
    });
    expect(failed).not.toHaveProperty('status');
    // A run reads the busy vendor as unavailable, which never counts toward
    // pausing a schedule.
    const cause = connectorFailureOf(failed, connector, action);
    expect(cause.reason).toBe(
      status === 429 ? 'CONNECTOR_RATE_LIMITED' : 'CONNECTOR_FAILED',
    );
    expect(reasonFamily(cause.reason, cause.params)).toBe(
      'connector_unavailable',
    );
  });

  // The vendor answered as a success and the body refused what it said: the
  // connector refused the call, so its error names no status.
  it.each([
    ['jev', 'decide', { usage: {} }],
    [
      'github',
      'list_pull_requests_to_review',
      { errors: [{ message: 'Field is missing' }] },
    ],
  ])(
    "gives %s.%s's refusal of a 2xx answer no status",
    async (connector, action, body) => {
      const failed = await callShipped(connector, action, 200, body);
      expect(failed).toBeInstanceOf(ConnectorError);
      expect(failed).toMatchObject({ code: 'LIVE_BODY_FAILED' });
      expect((failed as ConnectorError).vendorStatus).toBeUndefined();
      const cause = connectorFailureOf(failed, connector, action);
      expect(reasonFamily(cause.reason, cause.params)).toBe('connector_error');
    },
  );

  // SearXNG's answer is read through the body: the query string carries the
  // declared options, results and suggestions are capped, and the instance's
  // token travels in the header the host owns.
  it('builds the SearXNG query, caps the answer, and sends the token', async () => {
    fetchStub.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            query: 'graph databases',
            results: Array.from({ length: 12 }, (_, i) => ({
              title: `Result ${i}`,
              url: `https://example.com/${i}`,
              content: 'A snippet.',
              engines: ['brave'],
              publishedDate: null,
            })),
            answers: ['one', 'two', 'three', 'four'],
            suggestions: ['s1', 's2', 's3', 's4', 's5', 's6'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const result = await executeConnectorAction({
      connector: 'searxng',
      action: 'search',
      input: {
        query: 'graph databases',
        language: 'en-US',
        page: 2,
        time_range: 'year',
        categories: 'it',
        max_results: 3,
      },
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver({
          authMethod: 'bearer',
          secrets: LIVE_SECRETS,
          endpoint: LIVE_ENDPOINTS.searxng,
        }),
      },
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [rawUrl, init] = fetchStub.mock.calls[0];
    const url = new URL(String(rawUrl));
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://search.tale.dev/search',
    );
    expect(Object.fromEntries(url.searchParams)).toStrictEqual({
      q: 'graph databases',
      format: 'json',
      pageno: '2',
      categories: 'it',
      language: 'en-US',
      time_range: 'year',
    });
    expect(init.headers.Authorization).toBe('Bearer resolved-token');
    expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
    const output = result.status === 'ok' ? result.output : undefined;
    expect(output).toMatchObject({ query: 'graph databases' });
    expect((output as { results: unknown[] }).results).toHaveLength(3);
    expect((output as { answers: unknown[] }).answers).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect((output as { suggestions: unknown[] }).suggestions).toHaveLength(5);
  });

  // A small local model reads these results, so each snippet stays short; a
  // newer SearXNG gives each answer as an object with an `answer` field.
  it('clips long SearXNG snippets and reads object answers', async () => {
    const searched = await callShipped('searxng', 'search', 200, {
      query: 'long',
      results: [
        {
          title: 'T'.repeat(400),
          url: 'https://example.com/long',
          content: 'S'.repeat(2000),
          engines: ['brave'],
        },
      ],
      answers: [{ answer: 'An answer.', url: 'https://example.com/a' }, 'Old'],
      suggestions: [],
    });
    expect(searched).toMatchObject({ status: 'ok' });
    const output = (searched as { output: Record<string, unknown> }).output;
    const [hit] = output.results as Array<{ title: string; snippet: string }>;
    expect(hit.title).toHaveLength(300);
    expect(hit.snippet).toHaveLength(500);
    expect(hit.snippet.endsWith('…')).toBe(true);
    expect(output.answers).toEqual(['An answer.', 'Old']);
  });

  it('names the json format when a SearXNG instance answers HTML', async () => {
    fetchStub.mockImplementation(
      async () =>
        new Response('<!doctype html><title>SearXNG</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const failed = await executeConnectorAction({
      connector: 'searxng',
      action: 'search',
      input: { query: 'anything' },
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver({
          authMethod: 'bearer',
          secrets: LIVE_SECRETS,
          endpoint: LIVE_ENDPOINTS.searxng,
        }),
      },
    }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ConnectorError);
    expect((failed as ConnectorError).message).toContain(
      'enable the json format',
    );
  });

  it('refuses a SearXNG answer that is not a success, naming the status', async () => {
    const failed = await callShipped('searxng', 'search', 404, {
      error: 'not found',
    });
    expect(failed).toBeInstanceOf(ConnectorError);
    expect(failed).toMatchObject({
      code: 'LIVE_BODY_FAILED',
      vendorStatus: 404,
    });
    expect((failed as ConnectorError).message).toContain(
      'SearXNG search failed (404)',
    );
  });

  // Twilio's Account carries the Auth Token the call is signed with: the
  // body builds the declared members and never hands the answer on.
  it("hands on only the declared members of Twilio's account", async () => {
    const declared = {
      sid: 'AC0123',
      friendly_name: 'Acme Support',
      status: 'active',
      type: 'Full',
    };
    const authToken = 'synthetic-twilio-auth-token';
    const result = await callShipped('twilio', 'get_account', 200, {
      ...declared,
      auth_token: authToken,
      owner_account_sid: 'AC0123',
      date_created: 'Wed, 07 Oct 2026 09:00:00 +0000',
      date_updated: 'Mon, 02 Nov 2026 09:00:00 +0000',
      uri: '/2010-04-01/Accounts/AC0123.json',
      subresource_uris: {
        messages: '/2010-04-01/Accounts/AC0123/Messages.json',
        calls: '/2010-04-01/Accounts/AC0123/Calls.json',
      },
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
    expect((result as { output: unknown }).output).toStrictEqual({
      account: declared,
    });
    const handedOn = JSON.stringify(result);
    expect(handedOn).not.toContain('auth_token');
    expect(handedOn).not.toContain(authToken);
  });

  // Twilio's IncomingPhoneNumber carries the number's webhook URLs, which can
  // hold credentials for the owner's server: the body builds the declared
  // members of each number and hands the rest of the record nowhere.
  it("hands on only the declared members of Twilio's phone numbers", async () => {
    const password = 'synthetic-webhook-password';
    const webhook = (route: string) =>
      `https://user:${password}@example.com/${route}`;
    const declared = [
      {
        sid: 'PN0001',
        phone_number: '+15550000001',
        friendly_name: 'Support line',
      },
      {
        sid: 'PN0002',
        phone_number: '+15550000002',
        friendly_name: 'Sales line',
      },
    ];
    const nextPageUri =
      '/2010-04-01/Accounts/AC0123/IncomingPhoneNumbers.json?PageSize=20&Page=1&PageToken=PAPN0002';
    const result = await callShipped('twilio', 'list_phone_numbers', 200, {
      incoming_phone_numbers: declared.map((each) => ({
        ...each,
        account_sid: 'AC0123',
        voice_url: webhook('voice'),
        voice_fallback_url: webhook('voice-fallback'),
        sms_url: webhook('sms'),
        sms_fallback_url: webhook('sms-fallback'),
        status_callback: webhook('status'),
        capabilities: { voice: true, sms: true, mms: false, fax: false },
        status: 'in-use',
        date_created: 'Wed, 07 Oct 2026 09:00:00 +0000',
        uri: `/2010-04-01/Accounts/AC0123/IncomingPhoneNumbers/${each.sid}.json`,
      })),
      next_page_uri: nextPageUri,
      page: 0,
      page_size: 20,
      uri: '/2010-04-01/Accounts/AC0123/IncomingPhoneNumbers.json?PageSize=20&Page=0',
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
    expect((result as { output: unknown }).output).toStrictEqual({
      phone_numbers: declared,
      next_page_uri: nextPageUri,
    });
    const handedOn = JSON.stringify(result);
    expect(handedOn).not.toContain('voice_url');
    expect(handedOn).not.toContain(password);
  });

  // A GitHub repository can carry temp_clone_token, a five-minute Git
  // credential, at every place GitHub's schema nests one: the bodies hand the
  // rest of the answer on and that member nowhere.
  describe("GitHub's temporary clone token", () => {
    const cloneToken = 'synthetic-temp-clone-token';
    const repo = {
      id: 1,
      name: 'web',
      full_name: 'acme/web',
      private: true,
      default_branch: 'main',
    };
    const withToken = { ...repo, temp_clone_token: cloneToken };
    const issue = (repository: object) => ({
      number: 7,
      title: 'Broken',
      state: 'open',
      html_url: 'https://github.com/acme/web/issues/7',
      repository,
    });
    const pull = (repository: object) => ({
      number: 8,
      title: 'Fix',
      state: 'open',
      merged: false,
      html_url: 'https://github.com/acme/web/pull/8',
      head: { ref: 'fix', sha: 'a1', repo: repository },
      base: { ref: 'main', sha: 'b2', repo: repository },
    });
    const hit = (repository: object) => ({
      name: 'index.ts',
      path: 'src/index.ts',
      repository,
    });

    it.each([
      ['list_repos', [withToken], { repos: [repo] }],
      [
        'get_repo',
        {
          ...withToken,
          parent: withToken,
          source: withToken,
          template_repository: withToken,
        },
        {
          repo: {
            ...repo,
            parent: repo,
            source: repo,
            template_repository: repo,
          },
        },
      ],
      ['list_issues', [issue(withToken)], { issues: [issue(repo)] }],
      ['get_issue', issue(withToken), { issue: issue(repo) }],
      [
        'list_pull_requests',
        [pull(withToken)],
        { pull_requests: [pull(repo)] },
      ],
      ['get_pull_request', pull(withToken), { pull_request: pull(repo) }],
      [
        'search_code',
        { total_count: 1, incomplete_results: false, items: [hit(withToken)] },
        { total_count: 1, items: [hit(repo)] },
      ],
    ])(
      'github.%s hands the answer on without it',
      async (action, answer, output) => {
        const result = await callShipped('github', action, 200, answer);
        expect(fetchStub).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ status: 'ok', backend: 'yaml-js' });
        expect((result as { output: unknown }).output).toStrictEqual(output);
        const handedOn = JSON.stringify(result);
        expect(handedOn).not.toContain('temp_clone_token');
        expect(handedOn).not.toContain(cloneToken);
      },
    );
  });

  it.each([
    ['no status', 'throw new Error("vendor said no");'],
    [
      'a status no answer has',
      'throw Object.assign(new Error("never answered"), { status: 0 });',
    ],
    [
      'a status that is no number',
      'throw Object.assign(new Error("busy"), { status: "503" });',
    ],
  ])('gives a live body error with %s no status', async (_case, live) => {
    const THROWER = connectorSchema.parse({
      name: 'thrower',
      displayName: 'Thrower',
      description: 'A live body that fails its own way.',
      endpointMode: 'fixed',
      allowedHosts: ['api.demo.test'],
      auth: [{ method: 'bearer' }],
      actions: [
        {
          name: 'fail',
          description: 'Fail.',
          effects: 'read',
          input: { type: 'object', properties: {} },
          output: '{ never: string }',
          mock: 'return { never: "reached" };',
          backend: { kind: 'yaml-js', live },
        },
      ],
    });
    installConnectorCatalog([...shipped, DEMO, THROWER]);
    const failed: unknown = await executeConnectorAction({
      connector: 'thrower',
      action: 'fail',
      input: {},
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
    }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ConnectorError);
    expect(failed).toMatchObject({ code: 'LIVE_BODY_FAILED' });
    expect((failed as ConnectorError).vendorStatus).toBeUndefined();
  });

  it('refuses a live call for a mock-only action instead of mocking it', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'mock_only',
        input: {},
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
      }),
    ).rejects.toMatchObject({ code: 'NO_LIVE_BACKEND' });
  });
});

describe('usage of live calls', () => {
  function usageSink(fail = false) {
    const records: unknown[] = [];
    return {
      records,
      record: vi.fn(async (entry: unknown) => {
        if (fail) throw new Error('ledger down');
        records.push(entry);
      }),
    };
  }

  it('counts a live call whose body ran, once, with its caller [GOV-R15]', async () => {
    const usage = usageSink();
    await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      credentialRef: 'primary',
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'n1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        usage,
      },
    });
    expect(usage.records).toEqual([
      {
        organizationId: ORG,
        connector: 'demo',
        action: 'echo',
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'n1' },
        outcome: 'ok',
      },
    ]);
  });

  it('counts a live body that failed: the vendor was reached all the same', async () => {
    const usage = usageSink();
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'explode',
        input: {},
        caller: { kind: 'system', reason: 'test' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
          usage,
        },
      }),
    ).rejects.toMatchObject({ code: 'LIVE_BODY_FAILED' });
    expect(usage.records).toEqual([
      expect.objectContaining({ action: 'explode', outcome: 'error' }),
    ]);
  });

  it('counts nothing that never ran: a mock, or a live call refused before its body', async () => {
    const usage = usageSink();
    await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, usage },
    });
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'mock_only',
        input: {},
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          usage,
        },
      }),
    ).rejects.toMatchObject({ code: 'NO_LIVE_BACKEND' });
    expect(usage.record).not.toHaveBeenCalled();
  });

  it('never fails a call it could not count', async () => {
    const usage = usageSink(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      credentialRef: 'primary',
      caller: { kind: 'user', userId: 'u1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        usage,
      },
    });
    expect(result.status).toBe('ok');
    expect(usage.record).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('usage record failed'),
      expect.any(Error),
    );
    warn.mockRestore();
  });
});

describe('native backends', () => {
  it('fails loudly when the declared native impl is not registered', async () => {
    const promise = executeConnectorAction({
      connector: 'demo',
      action: 'native_send',
      input: { to: 'someone@example.com' },
      caller: { kind: 'system', reason: 'conversation email reply' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        audit: auditSink(),
      },
    });
    // Emphatically NOT the mock's `{ messageId: 'mock-native' }`.
    await expect(promise).rejects.toMatchObject({
      code: 'NATIVE_IMPL_UNAVAILABLE',
    });
    await expect(promise).rejects.toThrow(/not available in this deployment/);
  });

  it('fails loudly for a shipped native connector that is not wired yet', async () => {
    await expect(
      executeConnectorAction({
        connector: 'imap-smtp',
        action: 'send',
        input: { to: 'someone@example.com', subject: 'Hi' },
        caller: { kind: 'system', reason: 'conversation email reply' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      }),
    ).rejects.toMatchObject({ code: 'NATIVE_IMPL_UNAVAILABLE' });
  });

  it('hands a native the workflow caller as the stepper made it, the subautomations it sits in included [CONN-R46]', async () => {
    const seen: NativeConnectorContext[] = [];
    const dispose = registerNativeImpl(
      'demo.native_send',
      async (_input, ctx) => {
        seen.push(ctx);
        return { messageId: 'native-1' };
      },
    );
    const caller = {
      kind: 'workflow',
      runId: 'run_1',
      nodeId: 'sync',
      documents: [{ name: 'shared-sync', version: 9 }],
    } as const;
    try {
      await executeConnectorAction({
        connector: 'demo',
        action: 'native_send',
        input: { to: 'someone@example.com' },
        caller,
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      });
      expect(seen[0]?.caller).toEqual(caller);
    } finally {
      dispose();
    }
  });

  it('calls a registered impl with the org and the mediated context', async () => {
    const seen: Array<{ input: unknown; ctx: NativeConnectorContext }> = [];
    const dispose = registerNativeImpl(
      'demo.native_send',
      async (input, ctx) => {
        seen.push({ input, ctx });
        return { messageId: 'native-1' };
      },
    );
    try {
      const result = await executeConnectorAction({
        connector: 'demo',
        action: 'native_send',
        input: { to: 'someone@example.com' },
        caller: { kind: 'system', reason: 'conversation email reply' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      });
      expect(result).toMatchObject({
        status: 'ok',
        backend: 'native',
        output: { messageId: 'native-1' },
      });
      expect(seen[0].ctx.organizationId).toBe(ORG);
      expect(seen[0].ctx.credentialId).toBe('cred_1');
      expect(seen[0].ctx.authMethod).toBe('bearer');
      expect(seen[0].ctx.secrets.get('token')).toBe('sekrit');
      expect(typeof seen[0].ctx.http.get).toBe('function');
    } finally {
      dispose();
    }
    // The disposer really removes it.
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'native_send',
        input: { to: 'someone@example.com' },
        caller: { kind: 'system', reason: 'conversation email reply' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      }),
    ).rejects.toMatchObject({ code: 'NATIVE_IMPL_UNAVAILABLE' });
  });
});

describe('a connector whose credential is optional', () => {
  const OPEN: Connector = connectorSchema.parse({
    name: 'open',
    displayName: 'Open',
    description: 'A connector a call may use with or without a credential.',
    auth: [{ method: 'bearer' }],
    credential: 'optional',
    actions: [
      {
        name: 'fetch',
        description: 'Fetch something.',
        effects: 'read',
        input: { type: 'object', properties: {} },
        output: '{ ok: boolean }',
        mock: 'return { ok: true };',
        backend: { kind: 'native', impl: 'open.fetch' },
      },
    ],
  });

  async function call(credentialRef?: string) {
    const seen: NativeConnectorContext[] = [];
    const dispose = registerNativeImpl('open.fetch', async (_input, ctx) => {
      seen.push(ctx);
      return { ok: true };
    });
    const credentials = resolver();
    try {
      await executeConnectorAction({
        connector: 'open',
        action: 'fetch',
        input: {},
        ...(credentialRef !== undefined && { credentialRef }),
        caller: { kind: 'system', reason: 'an automation step' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials,
          audit: auditSink(),
        },
      });
    } finally {
      dispose();
    }
    return { ctx: seen[0], calls: credentials.calls };
  }

  beforeEach(() => {
    installConnectorCatalog([...shipped, DEMO, OPEN]);
  });

  it('runs a call that names no credential with none — never the default [CONN-R15]', async () => {
    const { ctx, calls } = await call();
    expect(calls).toEqual([]);
    expect(ctx?.credentialId).toBe('none');
    expect(ctx?.authMethod).toBe('none');
    expect(ctx?.secrets.get('token')).toBe('');
  });

  it('acts as the credential a call names [CONN-R19]', async () => {
    const { ctx, calls } = await call('Shop API');
    expect(calls).toEqual([[ORG, 'open', 'Shop API']]);
    expect(ctx?.credentialId).toBe('cred_1');
    expect(ctx?.secrets.get('token')).toBe('sekrit');
  });
});

describe('caller modes', () => {
  it('gates a user-initiated write behind approvals', async () => {
    const approvals = gate('required');
    const credentials = resolver();
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'send',
      input: { message: 'hi' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: { organizationId: ORG, mode: 'live', credentials, approvals },
    });
    expect(result).toMatchObject({
      status: 'approval-required',
      approvalId: 'appr_1',
      message: 'needs a human',
    });
    expect(approvals.calls).toBe(1);
    // Nothing was resolved and nothing was sent.
    expect(credentials.calls).toHaveLength(0);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('runs a user-initiated write once approvals allow it', async () => {
    const approvals = gate('allowed');
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'send',
      input: { message: 'hi' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        approvals,
      },
    });
    expect(result).toMatchObject({ status: 'ok', output: { sent: 'hi' } });
    expect(approvals.calls).toBe(1);
  });

  it('does not gate a user-initiated READ', async () => {
    const approvals = gate('required');
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      caller: { kind: 'user', userId: 'u1' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        approvals,
      },
    });
    expect(result.status).toBe('ok');
    expect(approvals.calls).toBe(0);
  });

  it('refuses a user-initiated write when no gate was supplied', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_GATE_MISSING' });
  });

  it("records a rejected approval and surfaces the gate's own code", async () => {
    const audit = auditSink();
    const approvals: ApprovalGate = {
      check: async () => {
        throw new ConnectorError('APPROVAL_REJECTED', 'a human said no');
      },
    };
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          approvals,
          audit,
        },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REJECTED' });
    expect(audit.records).toHaveLength(1);
    expect(audit.records[0]).toMatchObject({
      outcome: 'error',
      error: 'a human said no',
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('records a gate that cannot answer as a gating failure, not a body failure', async () => {
    const audit = auditSink();
    const approvals: ApprovalGate = {
      check: async () => {
        throw new Error('approvals store unreachable');
      },
    };
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          approvals,
          audit,
        },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_GATE_MISSING' });
    expect(audit.records).toEqual([
      expect.objectContaining({
        outcome: 'error',
        error: 'approvals store unreachable',
      }),
    ]);
  });

  it('lets the system caller skip approvals — and records why', async () => {
    const approvals = gate('required');
    const audit = auditSink();
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'send',
      input: { message: 'your ticket was updated' },
      caller: { kind: 'system', reason: 'conversation email reply' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        approvals,
        audit,
      },
    });
    expect(result.status).toBe('ok');
    // The gate exists and is deliberately not consulted.
    expect(approvals.calls).toBe(0);
    expect(audit.records).toHaveLength(1);
    expect(audit.records[0]).toMatchObject({
      organizationId: ORG,
      nodeType: 'demo.send',
      callerKind: 'system',
      reason: 'conversation email reply',
      effects: 'write',
      mode: 'live',
      outcome: 'ok',
      credentialId: 'cred_1',
    });
  });

  it('refuses a system call that cannot be recorded', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'system', reason: 'actionable notification' },
        ctx: { organizationId: ORG, mode: 'live', credentials: resolver() },
      }),
    ).rejects.toMatchObject({ code: 'AUDIT_SINK_MISSING' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refuses a system call with no stated reason', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'system', reason: '  ' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit: auditSink(),
        },
      }),
    ).rejects.toMatchObject({ code: 'SYSTEM_REASON_REQUIRED' });
  });

  it('fails a system call whose record could not be written', async () => {
    const audit: ConnectorAuditSink = {
      record: async () => {
        throw new Error('audit store unreachable');
      },
    };
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'send',
        input: { message: 'hi' },
        caller: { kind: 'system', reason: 'actionable notification' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit,
        },
      }),
    ).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });

  it('leaves approvals and effects to the executor for the workflow caller', async () => {
    const approvals = gate('required');
    const audit = auditSink();
    const result = await executeConnectorAction({
      connector: 'demo',
      action: 'send',
      input: { message: 'hi' },
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'notify' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        approvals,
        audit,
      },
    });
    expect(result.status).toBe('ok');
    expect(approvals.calls).toBe(0);
    expect(audit.records[0]).toMatchObject({
      callerKind: 'workflow',
      callerRef: 'run_1/notify',
      outcome: 'ok',
    });
  });

  it('records a failed invocation with its outcome', async () => {
    const audit = auditSink();
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'explode',
        input: {},
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'boom' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit,
        },
      }),
    ).rejects.toThrow(ConnectorError);
    expect(audit.records[0]).toMatchObject({
      outcome: 'error',
      error: expect.stringContaining('vendor said no'),
    });
  });
});

describe('a caller that stops', () => {
  it('cuts a live body still running and records the call as interrupted', async () => {
    const audit = auditSink();
    const stop = new AbortController();
    // A body that never answers by itself.
    const impl = vi.fn(() => new Promise<never>(() => {}));
    const dispose = registerNativeImpl('demo.native_send', impl);
    try {
      const pending = executeConnectorAction({
        connector: 'demo',
        action: 'native_send',
        input: { to: 'someone@example.com' },
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'send' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver(),
          audit,
          signal: stop.signal,
        },
      });
      await vi.waitFor(() => expect(impl).toHaveBeenCalledTimes(1));
      stop.abort();

      await expect(pending).rejects.toMatchObject({
        code: 'INTERRUPTED',
        message: 'the call was interrupted because its server is shutting down',
      });
      expect(audit.records[0]).toMatchObject({
        outcome: 'error',
        error: expect.stringContaining('interrupted'),
      });
    } finally {
      dispose();
    }
  });

  it('starts no live body once the caller has stopped', async () => {
    const impl = vi.fn(async () => ({ messageId: 'native-1' }));
    const dispose = registerNativeImpl('demo.native_send', impl);
    const stop = new AbortController();
    stop.abort();
    try {
      await expect(
        executeConnectorAction({
          connector: 'demo',
          action: 'native_send',
          input: { to: 'someone@example.com' },
          caller: { kind: 'workflow', runId: 'run_1', nodeId: 'send' },
          ctx: {
            organizationId: ORG,
            mode: 'live',
            credentials: resolver(),
            signal: stop.signal,
          },
        }),
      ).rejects.toMatchObject({ code: 'INTERRUPTED' });
      expect(impl).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("tears down the body's request the moment the caller stops", async () => {
    const stop = new AbortController();
    let requestSignal: AbortSignal | undefined;
    fetchStub.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          requestSignal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );

    const pending = executeConnectorAction({
      connector: 'demo',
      action: 'echo',
      input: { message: 'hello' },
      caller: { kind: 'workflow', runId: 'run_1', nodeId: 'echo' },
      ctx: {
        organizationId: ORG,
        mode: 'live',
        credentials: resolver(),
        signal: stop.signal,
      },
    });
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
    stop.abort();

    await expect(pending).rejects.toMatchObject({ code: 'INTERRUPTED' });
    expect(requestSignal?.aborted).toBe(true);
  });
});

describe('the credential seam', () => {
  it('refuses a live call with no resolver injected', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live' },
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_RESOLVER_MISSING' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('reports an unresolvable credential without reaching the vendor', async () => {
    const credentials: CredentialResolver = {
      resolve: async () => {
        throw new Error('no active credential for demo');
      },
    };
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_UNRESOLVED' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refuses a credential whose endpoint escapes the connector allowlist', async () => {
    await expect(
      executeConnectorAction({
        connector: 'demo',
        action: 'echo',
        input: { message: 'hi' },
        caller: { kind: 'user', userId: 'u1' },
        ctx: {
          organizationId: ORG,
          mode: 'live',
          credentials: resolver({ endpoint: 'https://attacker.example' }),
        },
      }),
    ).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
