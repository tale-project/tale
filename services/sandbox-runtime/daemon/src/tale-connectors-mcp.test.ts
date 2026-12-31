// The in-sandbox platform bridge bounds each platform call. A long-running
// workspace tool (image generation) gets its own, longer bound and reports
// MCP progress while it runs, so the agent's MCP client — which times a call
// out on its own clock — keeps waiting instead of giving up on a call the
// platform is still finishing. Timeouts are shrunk through the bridge's
// environment knobs so the test runs in about a second.
//
// `workspace_status` is a relay: the platform's answer — its tool
// descriptions and the serving backend's platform version — reaches the
// model byte for byte, and nothing the model passes reaches the platform.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';

const shim = resolve(import.meta.dir, '../../tale-connectors-mcp');

let server: ReturnType<typeof Bun.serve>;
let bridge: ChildProcessWithoutNullStreams;
const lines: Array<Record<string, unknown>> = [];
const bodies: unknown[] = [];
let statusCode = 200;
const statusCalls: Array<{
  path: string;
  authorization: string | null;
  body: string;
}> = [];

// A status answer with the non-ASCII its tool descriptions carry, indented
// and with one escaped character, so an answer the bridge parsed and wrote
// out again would no longer match it.
const STATUS_TEXT = JSON.stringify(
  {
    tools: [
      {
        name: 'task_comment',
        description:
          "Add a markdown comment to a task's discussion. Args: {taskId: string, body: string (≤ 10,000 UTF-16 code units)}.",
        readOnly: false,
      },
      {
        name: 'task_upsert_by_external_ref',
        description:
          'Create or update the task synced from an external issue. Args: {title: string (a longer one is cut to 200 UTF-16 code units, ending in "…")}.',
        readOnly: false,
      },
    ],
    platform: { version: '0.5.64' },
    currentExecution: {
      taskId: 'task_1',
      agentId: 'agent_1',
      runId: 'run_1',
      execId: 'current_exec',
      startedAt: 1_750_000_000_000,
      launchedAt: 1_750_000_000_001,
      observedAt: 1_750_000_000_002,
    },
  },
  null,
  2,
).replace('…', String.raw`\u2026`);

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/tools/status') {
        statusCalls.push({
          path: `${url.pathname}${url.search}`,
          authorization: request.headers.get('authorization'),
          body: await request.text(),
        });
        return new Response(
          statusCode === 200
            ? STATUS_TEXT
            : JSON.stringify({ status: 'error', message: 'Unauthorized.' }),
          {
            status: statusCode,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      const body = asRecord(await request.json());
      bodies.push(body);
      if (body.tool === 'task_get') {
        return Response.json({ status: 'ok', output: { taskId: 'task_1' } });
      }
      if (body.tool !== 'rag_search' && body.tool !== 'generate_image') {
        return Response.json({
          status: 'unavailable',
          blockers: [{ code: 'not_granted' }],
        });
      }
      // Slower than the ordinary bound, faster than the long one.
      await Bun.sleep(600);
      return Response.json({ status: 'ok', output: { saved: true } });
    },
  });
  bridge = spawn(process.execPath, [shim], {
    env: {
      ...process.env,
      TALE_CONNECTORS_URL: `http://127.0.0.1:${server.port}/api/connectors`,
      TALE_CONNECTORS_TOKEN: 'session-key',
      TALE_CONNECTORS_REQUEST_TIMEOUT_MS: '200',
      TALE_CONNECTORS_LONG_REQUEST_TIMEOUT_MS: '5000',
      TALE_CONNECTORS_PROGRESS_INTERVAL_MS: '100',
    },
  });
  let buffer = '';
  bridge.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== '') lines.push(asRecord(JSON.parse(line)));
      newline = buffer.indexOf('\n');
    }
  });
});

afterAll(() => {
  bridge.kill();
  void server.stop(true);
});

function send(message: Record<string, unknown>): void {
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

async function responseTo(id: number): Promise<Record<string, unknown>> {
  for (let waited = 0; waited < 8000; waited += 25) {
    const found = lines.find((line) => line.id === id);
    if (found !== undefined) return found;
    await Bun.sleep(25);
  }
  throw new Error(`no response to request ${id}`);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`expected a JSON object, got ${JSON.stringify(value)}`);
  }
  return Object.fromEntries(Object.entries(value));
}

/** The text of a tools/call result: `result.content[0].text`. */
function textOf(response: Record<string, unknown>): string {
  const content = asRecord(response.result).content;
  if (!Array.isArray(content) || content.length === 0) return '';
  const text = asRecord(content[0]).text;
  return typeof text === 'string' ? text : '';
}

describe('the platform bridge’s call bounds', () => {
  test('an ordinary workspace tool keeps the short bound', async () => {
    send({
      id: 1,
      method: 'tools/call',
      params: {
        name: 'workspace_tool',
        arguments: { tool: 'rag_search', args: { query: 'x' } },
      },
    });
    const response = await responseTo(1);
    expect(textOf(response)).toContain('timed out after 200ms');
  });

  test('image generation waits longer and reports progress on the caller’s token', async () => {
    send({
      id: 2,
      method: 'tools/call',
      params: {
        name: 'workspace_tool',
        arguments: { tool: 'generate_image', args: { prompt: 'a cat' } },
        _meta: { progressToken: 'call-2' },
      },
    });
    const response = await responseTo(2);
    expect(JSON.parse(textOf(response))).toEqual({
      status: 'ok',
      output: { saved: true },
    });
    const progress = lines.filter(
      (line) => line.method === 'notifications/progress',
    );
    expect(progress.length).toBeGreaterThan(0);
    for (const line of progress) {
      expect(line).not.toHaveProperty('id');
      expect(line.params).toMatchObject({ progressToken: 'call-2' });
    }
    expect(bodies).toContainEqual({
      tool: 'generate_image',
      args: { prompt: 'a cat' },
    });
  });

  test('a long call without a progress token reports nothing', async () => {
    const before = lines.filter(
      (line) => line.method === 'notifications/progress',
    ).length;
    send({
      id: 3,
      method: 'tools/call',
      params: {
        name: 'workspace_tool',
        arguments: { tool: 'generate_image', args: { prompt: 'a dog' } },
      },
    });
    const response = await responseTo(3);
    expect(textOf(response)).toContain('"saved":true');
    expect(
      lines.filter((line) => line.method === 'notifications/progress').length,
    ).toBe(before);
  });
});

describe('workspace_status through the bridge', () => {
  test('relays the platform’s answer byte for byte, whatever the model passes', async () => {
    send({
      id: 10,
      method: 'tools/call',
      params: {
        name: 'workspace_status',
        arguments: {
          version: '9.9.9',
          platform: { version: '9.9.9' },
          currentExecution: { runId: 'forged', execId: 'superseded' },
        },
      },
    });
    const response = await responseTo(10);
    expect(textOf(response)).toBe(STATUS_TEXT);
    expect(asRecord(JSON.parse(textOf(response))).currentExecution).toEqual({
      taskId: 'task_1',
      agentId: 'agent_1',
      runId: 'run_1',
      execId: 'current_exec',
      startedAt: 1_750_000_000_000,
      launchedAt: 1_750_000_000_001,
      observedAt: 1_750_000_000_002,
    });
    expect(asRecord(response.result).isError).toBe(false);
    expect(statusCalls).toEqual([
      {
        path: '/api/tools/status',
        authorization: 'Bearer session-key',
        body: '{}',
      },
    ]);
  });

  test('tells the model what the platform version is, and what it is not', async () => {
    send({ id: 11, method: 'tools/list' });
    const tools = asRecord((await responseTo(11)).result).tools;
    if (!Array.isArray(tools)) throw new Error('tools/list answered no tools');
    const status = tools
      .map(asRecord)
      .find((tool) => tool.name === 'workspace_status');
    expect(status?.description).toContain('platform.version');
    expect(status?.description).toContain(
      'not proof of what is deployed or of its health',
    );
  });

  test('routes an exact nested status name through the same authenticated discovery door', async () => {
    const beforeStatus = statusCalls.length;
    const beforeExecute = bodies.length;
    send({
      id: 12,
      method: 'tools/call',
      params: {
        name: 'workspace_tool',
        arguments: {
          tool: 'workspace_status',
          args: {
            toolGrants: ['task_create'],
            organizationId: 'org_forged',
            platform: { version: '9.9.9' },
          },
        },
      },
    });
    const response = await responseTo(12);
    expect(textOf(response)).toBe(STATUS_TEXT);
    expect(asRecord(response.result).isError).toBe(false);
    expect(statusCalls.slice(beforeStatus)).toEqual([
      {
        path: '/api/tools/status',
        authorization: 'Bearer session-key',
        body: '{}',
      },
    ]);
    expect(bodies.length).toBe(beforeExecute);
  });

  test('preserves status authentication failures without an execute fallback', async () => {
    const beforeStatus = statusCalls.length;
    const beforeExecute = bodies.length;
    statusCode = 401;
    try {
      send({
        id: 13,
        method: 'tools/call',
        params: {
          name: 'workspace_tool',
          arguments: { tool: 'workspace_status' },
        },
      });
      const response = await responseTo(13);
      expect(JSON.parse(textOf(response))).toEqual({
        status: 'error',
        message: 'Unauthorized.',
      });
      expect(asRecord(response.result).isError).toBe(true);
      expect(statusCalls.length).toBe(beforeStatus + 1);
      expect(bodies.length).toBe(beforeExecute);
    } finally {
      statusCode = 200;
    }
  });

  test('keeps actual task calls and near-miss names on the execution grant gate', async () => {
    const beforeStatus = statusCalls.length;
    const calls = [
      { tool: 'task_get', args: { taskId: 'task_1' } },
      { tool: 'task_create', args: { title: 'blocked' } },
      { tool: 'workspace_status ', args: {} },
    ];
    for (const [index, args] of calls.entries()) {
      const id = 20 + index;
      send({
        id,
        method: 'tools/call',
        params: { name: 'workspace_tool', arguments: args },
      });
      const response = await responseTo(id);
      expect(JSON.parse(textOf(response))).toEqual(
        index === 0
          ? { status: 'ok', output: { taskId: 'task_1' } }
          : { status: 'unavailable', blockers: [{ code: 'not_granted' }] },
      );
      expect(bodies.at(-1)).toEqual(args);
    }
    expect(statusCalls.length).toBe(beforeStatus);
  });

  test('still rejects a missing name locally without a discovery or execution request', async () => {
    const beforeStatus = statusCalls.length;
    const beforeExecute = bodies.length;
    send({
      id: 30,
      method: 'tools/call',
      params: { name: 'workspace_tool', arguments: {} },
    });
    const response = await responseTo(30);
    expect(textOf(response)).toBe('"tool" is required.');
    expect(asRecord(response.result).isError).toBe(true);
    expect(statusCalls.length).toBe(beforeStatus);
    expect(bodies.length).toBe(beforeExecute);
  });
});
