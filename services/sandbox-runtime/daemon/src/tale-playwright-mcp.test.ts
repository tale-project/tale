// The Playwright MCP launcher: it bridges the sandbox proxy into Playwright's
// flags, and it answers the start of a turn from a manifest of the real
// server's answers, starting the server only when the turn first uses it. A
// stand-in server on PATH records what reached it.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'tale-playwright-mcp-'));
const launcher = resolve(import.meta.dir, '../../tale-playwright-mcp');
const python = Bun.which('python3') ?? 'python3';
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The runner's environment, less the launcher's and the server's own settings:
// a developer who exports one (TALE_PLAYWRIGHT_MCP_EAGER=1, PLAYWRIGHT_MCP_CAPS,
// a PLAYWRIGHT_BROWSERS_PATH of their own) would otherwise see these tests fail.
const runnerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(TALE_)?PLAYWRIGHT_MCP_|^PLAYWRIGHT_BROWSERS_PATH$/.test(key),
  ),
);

describe('headless Playwright MCP launcher', () => {
  const bin = join(dir, 'echo-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'mcp-server-playwright'),
    '#!/bin/sh\nprintf "%s\\n" "$PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK" "$@"\n',
    { mode: 0o755 },
  );

  function launch(proxy: string, bypass: string): string[] {
    const result = spawnSync(
      python,
      ['-Es', launcher, '--headless', '--browser', 'chromium'],
      {
        env: {
          ...runnerEnv,
          PATH: bin,
          HTTPS_PROXY: proxy,
          NO_PROXY: bypass,
          TALE_PLAYWRIGHT_MCP_MANIFESTS: join(dir, 'no-manifests'),
        },
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    return result.stdout.trim().split('\n');
  }

  test('preserves headless launch flags and appends the sandbox proxy', () => {
    expect(launch('http://sandbox-egress:3128', '127.0.0.1,localhost')).toEqual(
      [
        '1',
        '--headless',
        '--browser',
        'chromium',
        '--proxy-server',
        'http://sandbox-egress:3128',
        '--proxy-bypass',
        '127.0.0.1,localhost',
      ],
    );
  });

  test('does not invent proxy arguments when no proxy is configured', () => {
    expect(launch('', '')).toEqual([
      '1',
      '--headless',
      '--browser',
      'chromium',
    ]);
  });

  test('runs through its own interpreter line', () => {
    const result = spawnSync(launcher, ['--headless'], {
      env: {
        ...runnerEnv,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HTTPS_PROXY: '',
        NO_PROXY: '',
        TALE_PLAYWRIGHT_MCP_MANIFESTS: join(dir, 'no-manifests'),
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['1', '--headless']);
  });
});

// A stand-in MCP server: it speaks two protocol versions (others when
// STAND_IN_VERSIONS names them), answers `initialize` after
// STAND_IN_INIT_DELAY seconds (refuses it under STAND_IN_INIT_REFUSED),
// lists one tool, asks the client for its roots on a tool call when the
// client offered them, answers any other request as the real server's SDK
// does, and writes every message it receives to its log, behind a `started`
// line.
const STAND_IN = String.raw`#!/usr/bin/env python3
import json, os, sys, time
log = open(os.environ['STAND_IN_LOG'], 'a')
log.write('started ' + ' '.join(sys.argv[1:]) + '\n'); log.flush()
SUPPORTED = os.environ.get('STAND_IN_VERSIONS', '2025-06-18,2024-11-05').split(',')
def send(obj):
    sys.stdout.write(json.dumps(obj) + '\n'); sys.stdout.flush()
roots = False
for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        msg = None
    if not isinstance(msg, dict):
        log.write(json.dumps({'raw': line.rstrip('\n')}) + '\n'); log.flush()
        continue
    log.write(json.dumps(msg) + '\n'); log.flush()
    method, id_ = msg.get('method'), msg.get('id')
    if method == 'initialize':
        time.sleep(float(os.environ.get('STAND_IN_INIT_DELAY', '0')))
        if os.environ.get('STAND_IN_INIT_REFUSED'):
            send({'jsonrpc': '2.0', 'id': id_, 'error': {'code': -32602, 'message': 'Invalid params'}})
            continue
        asked = msg['params']['protocolVersion']
        roots = 'roots' in msg['params'].get('capabilities', {})
        send({'jsonrpc': '2.0', 'id': id_, 'result': {
            'protocolVersion': asked if asked in SUPPORTED else SUPPORTED[0],
            'capabilities': {'tools': {}},
            'serverInfo': {'name': 'Playwright', 'version': '0.0.41'}}})
    elif method == 'tools/list':
        send({'jsonrpc': '2.0', 'id': id_, 'result': {'tools': [
            {'name': 'browser_navigate', 'inputSchema': {'type': 'object'}}]}})
    elif method == 'tools/call':
        found = None
        if roots:
            send({'jsonrpc': '2.0', 'id': 'srv-roots', 'method': 'roots/list'})
            found = json.loads(sys.stdin.readline())
            log.write(json.dumps(found) + '\n'); log.flush()
        text = 'navigated' if found is None else 'navigated with %d roots' % len(found['result']['roots'])
        send({'jsonrpc': '2.0', 'id': id_, 'result': {'content': [{'type': 'text', 'text': text}]}})
    elif method == 'ping':
        send({'jsonrpc': '2.0', 'id': id_, 'result': {}})
    elif method is not None and id_ is not None:
        send({'jsonrpc': '2.0', 'id': id_, 'error': {'code': -32601, 'message': 'Method not found'}})
sys.exit(int(os.environ.get('STAND_IN_EXIT', '0')))
`;

const ARGS = ['--headless', '--browser', 'chromium', '--isolated'];

describe('the start of a turn without the server', () => {
  const bin = join(dir, 'stand-in-bin');
  const manifests = join(dir, 'manifests');
  const standInLog = join(dir, 'stand-in.log');
  mkdirSync(bin);
  writeFileSync(join(bin, 'mcp-server-playwright'), STAND_IN, {
    mode: 0o755,
  });
  const baseEnv = {
    ...runnerEnv,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TALE_PLAYWRIGHT_MCP_MANIFESTS: manifests,
    STAND_IN_LOG: standInLog,
    HTTPS_PROXY: '',
    NO_PROXY: '',
  };

  // The image build records the manifest.
  const argSets = join(dir, 'arg-sets.json');
  writeFileSync(argSets, JSON.stringify([ARGS]));
  const written = spawnSync(
    python,
    ['-Es', launcher, '--write-manifests', argSets],
    { env: baseEnv, encoding: 'utf8' },
  );

  const received = (): string[] =>
    existsSync(standInLog)
      ? readFileSync(standInLog, 'utf8').trim().split('\n')
      : [];

  /** A client of the launcher: send lines, await answers by id. */
  function client(
    env: Record<string, string | undefined> = {},
    run: string[] = [launcher],
    args: string[] = ARGS,
  ) {
    rmSync(standInLog, { force: true });
    const proc = spawn(python, ['-Es', ...run, ...args], {
      env: { ...baseEnv, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let buffer = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (
        let end = buffer.indexOf('\n');
        end !== -1;
        end = buffer.indexOf('\n')
      ) {
        lines.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
      for (const wake of waiters.splice(0)) wake();
    });
    const exited = new Promise<number | null>((done) => {
      proc.on('exit', (code) => done(code));
    });
    let errors = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });
    const errorsEnded = new Promise<void>((done) => {
      proc.stderr.on('end', () => done());
    });
    return {
      send(obj: Record<string, unknown>) {
        proc.stdin.write(`${JSON.stringify(obj)}\n`);
      },
      sendRaw(line: string) {
        proc.stdin.write(`${line}\n`);
      },
      async answer(id: unknown): Promise<Record<string, unknown>> {
        const until = Date.now() + 10_000;
        for (;;) {
          const found = lines.find((line) => line.id === id);
          if (found !== undefined) return found;
          if (Date.now() > until)
            throw new Error(`no answer for ${String(id)}`);
          await new Promise<void>((wake) => {
            waiters.push(wake);
            setTimeout(wake, 50);
          });
        }
      },
      lines,
      async close(): Promise<number | null> {
        proc.stdin.end();
        return exited;
      },
      /** What the launcher logged, once it has exited. */
      async stderr(): Promise<string> {
        await errorsEnded;
        return errors;
      },
    };
  }

  const initialize = (protocolVersion: string, capabilities = {}) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities,
      clientInfo: { name: 'test-client', version: '1' },
    },
  });

  const toolCall = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'browser_navigate', arguments: { url: 'about:blank' } },
  });

  // What the real server's SDK answers a request it has no handler for (the
  // pinned Playwright's mcpBundleImpl.js; it may register none for a list
  // whose capability it does not advertise).
  const methodNotFound = (id: number) => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  });

  // The launcher, with a start deadline of one second in place of its own.
  const oneSecondDeadline = [
    '-c',
    [
      'import importlib.machinery, importlib.util, sys',
      "loader = importlib.machinery.SourceFileLoader('launcher', sys.argv[1])",
      "launcher = importlib.util.module_from_spec(importlib.util.spec_from_loader('launcher', loader))",
      'loader.exec_module(launcher)',
      'launcher.START_TIMEOUT_S = 1',
      'sys.argv = sys.argv[1:]',
      'launcher.main()',
    ].join('\n'),
    launcher,
  ];

  test('the image build records the server’s answer to each protocol version', () => {
    expect(written.status).toBe(0);
    const files = readdirSync(manifests).filter((name) =>
      name.endsWith('.json'),
    );
    expect(files).toHaveLength(1);
    const manifest = JSON.parse(
      readFileSync(join(manifests, files[0] ?? ''), 'utf8'),
    );
    expect(manifest.args).toEqual(ARGS);
    // The server it recorded them from: another one gets no manifest.
    expect(manifest.server).toBe(
      realpathSync(join(bin, 'mcp-server-playwright')),
    );
    const spoken = Object.fromEntries(
      Object.entries(manifest.initialize).map(([asked, result]) => [
        asked,
        typeof result === 'object' &&
        result !== null &&
        'protocolVersion' in result
          ? result.protocolVersion
          : undefined,
      ]),
    );
    // A version it speaks is answered with itself, any other with its latest.
    expect(spoken).toEqual({
      '2025-11-25': '2025-06-18',
      '2025-06-18': '2025-06-18',
      '2025-03-26': '2025-06-18',
      '2024-11-05': '2024-11-05',
      '2024-10-07': '2025-06-18',
    });
    expect(manifest.tools['2025-06-18'].tools[0].name).toBe('browser_navigate');
  });

  test('a known version the server does not speak is answered as the server would, still without it', async () => {
    const mcp = client();
    mcp.send(initialize('2025-11-25'));
    expect(await mcp.answer(1)).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await mcp.answer(2);
    expect(await mcp.close()).toBe(0);
    expect(received()).toEqual([]);
  });

  test('answers initialize, tools/list and ping without starting the server', async () => {
    const mcp = client();
    mcp.send(initialize('2025-06-18'));
    expect(await mcp.answer(1)).toMatchObject({
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'Playwright' },
      },
    });
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(await mcp.answer(2)).toMatchObject({
      result: { tools: [{ name: 'browser_navigate' }] },
    });
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    expect(await mcp.answer(3)).toMatchObject({ result: {} });
    expect(await mcp.close()).toBe(0);
    expect(received()).toEqual([]);
  });

  test('Qwen Code’s discovery is answered as the server would, still without it', async () => {
    // Qwen Code 0.23.3 asks for the latest protocol version its SDK knows,
    // then, at the start of every turn, asks every server for its prompts and
    // resources beside its tools, whatever it advertised, and reads `Method
    // not found` as an empty list.
    const mcp = client();
    mcp.send(initialize('2025-11-25'));
    await mcp.answer(1);
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} });
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    mcp.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    mcp.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/templates/list',
      params: {},
    });
    expect(await mcp.answer(2)).toEqual(methodNotFound(2));
    expect(await mcp.answer(3)).toEqual(methodNotFound(3));
    expect(await mcp.answer(4)).toMatchObject({
      result: { tools: [{ name: 'browser_navigate' }] },
    });
    expect(await mcp.answer(5)).toEqual(methodNotFound(5));
    expect(await mcp.close()).toBe(0);
    expect(received()).toEqual([]);
  });

  test('Codex’s start is answered as the server would, still without it', async () => {
    // Codex 0.160.0 (its MCP client is rmcp 3.2.0) asks for 2025-06-18 with
    // capabilities of its own, then lists the tools once, with a progress
    // token in the request's metadata, and sends nothing else before a tool
    // call.
    const mcp = client();
    mcp.send({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {
          experimental: { 'codex/auth-change': {} },
          elicitation: { form: {}, url: {} },
        },
        clientInfo: {
          name: 'codex-mcp-client',
          title: 'Codex',
          version: '0.160.0',
        },
      },
    });
    expect(await mcp.answer(0)).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: { progressToken: 0 } },
    });
    expect(await mcp.answer(1)).toMatchObject({
      result: { tools: [{ name: 'browser_navigate' }] },
    });
    expect(await mcp.close()).toBe(0);
    expect(received()).toEqual([]);
  });

  test('a list the server advertises is the server’s to answer', async () => {
    const advertised = join(dir, 'manifests-advertised');
    mkdirSync(advertised, { recursive: true });
    for (const name of readdirSync(manifests)) {
      const manifest = JSON.parse(readFileSync(join(manifests, name), 'utf8'));
      for (const version of Object.keys(manifest.initialize)) {
        manifest.initialize[version].capabilities.prompts = {};
        manifest.initialize[version].capabilities.resources = {};
      }
      writeFileSync(join(advertised, name), JSON.stringify(manifest));
    }
    const mcp = client({ TALE_PLAYWRIGHT_MCP_MANIFESTS: advertised });
    mcp.send(initialize('2025-06-18'));
    expect(await mcp.answer(1)).toMatchObject({
      result: { capabilities: { prompts: {}, resources: {} } },
    });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
    await mcp.answer(2);
    await mcp.close();
    const log = received();
    expect(log[0]).toBe(`started ${ARGS.join(' ')}`);
    expect(JSON.parse(log.at(-1) ?? '{}').method).toBe('resources/list');
  });

  test('starts the server on the first tool call, replaying the start to it', async () => {
    const mcp = client();
    mcp.send(initialize('2024-11-05'));
    await mcp.answer(1);
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await mcp.answer(2);
    mcp.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: { url: 'about:blank' } },
    });
    expect(await mcp.answer(7)).toMatchObject({
      result: { content: [{ text: 'navigated' }] },
    });
    expect(await mcp.close()).toBe(0);
    const log = received();
    expect(log[0]).toBe(`started ${ARGS.join(' ')}`);
    const seen = log.slice(1).map((line) => JSON.parse(line));
    expect(seen.map((msg) => msg.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
    // The client's own start, under an id of the launcher's.
    expect(seen[0].params.protocolVersion).toBe('2024-11-05');
    expect(seen[0].params.clientInfo.name).toBe('test-client');
    expect(seen[0].id).not.toBe(1);
    // Only the client's answers reach the client: one per request it sent.
    expect(mcp.lines.map((line) => line.id)).toEqual([1, 2, 7]);
  });

  test('a notification sent before the server starts reaches it after the replayed start', async () => {
    const mcp = client();
    mcp.send(initialize('2025-06-18', { roots: { listChanged: true } }));
    await mcp.answer(1);
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    // Held: a notification alone does not start the server.
    mcp.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await mcp.answer(2);
    expect(received()).toEqual([]);
    mcp.send(toolCall(3));
    await mcp.answer('srv-roots');
    mcp.send({ jsonrpc: '2.0', id: 'srv-roots', result: { roots: [] } });
    await mcp.answer(3);
    expect(await mcp.close()).toBe(0);
    // The server hears of the change before the call that started it.
    expect(
      received()
        .slice(1)
        .map((line) => JSON.parse(line))
        .map((msg) => msg.method ?? msg.id),
    ).toEqual([
      'initialize',
      'notifications/initialized',
      'notifications/roots/list_changed',
      'tools/call',
      'srv-roots',
    ]);
  });

  test('a request sent while the server starts reaches it after the one that started it', async () => {
    // The server answers its replayed start half a second late: the ping
    // arrives while the launcher waits for that answer.
    const mcp = client({ STAND_IN_INIT_DELAY: '0.5' });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send(toolCall(2));
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    expect(await mcp.answer(2)).toMatchObject({
      result: { content: [{ text: 'navigated' }] },
    });
    expect(await mcp.answer(3)).toMatchObject({ result: {} });
    expect(await mcp.close()).toBe(0);
    // Both reached the server, in the order sent, and each was answered
    // once, by it.
    expect(
      received()
        .slice(1)
        .map((line) => JSON.parse(line).method),
    ).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
      'ping',
    ]);
    expect(mcp.lines.map((line) => line.id)).toEqual([1, 2, 3]);
  });

  test('a request of the server and the client’s answer pass through', async () => {
    const mcp = client();
    mcp.send(initialize('2025-06-18', { roots: { listChanged: false } }));
    await mcp.answer(1);
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: {} },
    });
    const asked = await mcp.answer('srv-roots');
    expect(asked.method).toBe('roots/list');
    mcp.send({
      jsonrpc: '2.0',
      id: 'srv-roots',
      result: { roots: [{ uri: 'file:///agent/workspace' }] },
    });
    expect(await mcp.answer(4)).toMatchObject({
      result: { content: [{ text: 'navigated with 1 roots' }] },
    });
    await mcp.close();
  });

  test('a started server answering the version the client was told logs nothing', async () => {
    // A version the server does not speak: the manifest's answer, and the
    // started server's, is its latest.
    const mcp = client();
    mcp.send(initialize('2025-11-25'));
    expect(await mcp.answer(1)).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
    mcp.send(toolCall(2));
    await mcp.answer(2);
    expect(await mcp.close()).toBe(0);
    expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
    expect(await mcp.stderr()).toBe('');
  });

  test('a started server answering another version than the client was told is logged', async () => {
    // The server now speaks the version the client asked for, while the
    // client was told the recorded answer.
    const mcp = client({ STAND_IN_VERSIONS: '2025-11-25,2025-06-18' });
    mcp.send(initialize('2025-11-25'));
    expect(await mcp.answer(1)).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
    mcp.send(toolCall(2));
    await mcp.answer(2);
    expect(await mcp.close()).toBe(0);
    expect(await mcp.stderr()).toBe(
      '[tale-playwright-mcp] the server speaks 2025-11-25, the client was told 2025-06-18\n',
    );
  });

  test('a started server refusing the replayed start is logged, and the turn goes on', async () => {
    const mcp = client({ STAND_IN_INIT_REFUSED: '1' });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    mcp.send(toolCall(2));
    // The client was told the start succeeded: the server answers the call.
    expect(await mcp.answer(2)).toMatchObject({
      result: { content: [{ text: 'navigated' }] },
    });
    expect(await mcp.close()).toBe(0);
    expect(await mcp.stderr()).toBe(
      '[tale-playwright-mcp] the server refused its start: {"code": -32602, "message": "Invalid params"}\n',
    );
  });

  test('a server configured through PLAYWRIGHT_MCP_* starts at once', async () => {
    // Its tool list then depends on more than the arguments the manifest is
    // keyed by (PLAYWRIGHT_MCP_CAPS adds tools, PLAYWRIGHT_MCP_CONFIG names a
    // file of settings).
    const mcp = client({ PLAYWRIGHT_MCP_CAPS: 'vision' });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    await mcp.close();
    expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
    expect(JSON.parse(received()[1] ?? '{}').id).toBe(1);
  });

  test('a server the session put ahead of the image’s on PATH starts at once', async () => {
    const own = join(dir, 'session-bin');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'mcp-server-playwright'), STAND_IN, {
      mode: 0o755,
    });
    const mcp = client({ PATH: `${own}:${baseEnv.PATH}` });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    await mcp.close();
    expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
    expect(JSON.parse(received()[1] ?? '{}').id).toBe(1);
  });

  test('a server that never answers the replayed start is ended at the deadline', async () => {
    const mcp = client({ STAND_IN_INIT_DELAY: '30' }, oneSecondDeadline);
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    mcp.send(toolCall(2));
    // Ended by SIGKILL: the launcher exits with it, the call unanswered.
    expect(await mcp.close()).toBe(137);
    expect(mcp.lines.map((line) => line.id)).toEqual([1]);
    expect(await mcp.stderr()).toBe(
      '[tale-playwright-mcp] the server did not answer its start within 1 s, ending it\n',
    );
  });

  test('a server that answers the replayed start outlives the deadline', async () => {
    const mcp = client({}, oneSecondDeadline);
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    mcp.send(toolCall(2));
    await mcp.answer(2);
    // Past the deadline, the server it started still answers.
    await Bun.sleep(1500);
    mcp.send(toolCall(3));
    expect(await mcp.answer(3)).toMatchObject({
      result: { content: [{ text: 'navigated' }] },
    });
    expect(await mcp.close()).toBe(0);
    expect(await mcp.stderr()).toBe('');
  });

  test('a protocol version the manifest has no answer for gets the server at once', async () => {
    const mcp = client();
    mcp.send(initialize('2099-01-01'));
    expect(await mcp.answer(1)).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
    await mcp.close();
    expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
    expect(JSON.parse(received()[1] ?? '{}').id).toBe(1);
  });

  test('TALE_PLAYWRIGHT_MCP_EAGER=1 starts the server at once', async () => {
    const mcp = client({ TALE_PLAYWRIGHT_MCP_EAGER: '1' });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    await mcp.close();
    expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
  });

  test('once started, the launcher exits with the server’s status', async () => {
    const mcp = client({ STAND_IN_EXIT: '7' });
    mcp.send(initialize('2025-06-18'));
    await mcp.answer(1);
    mcp.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: {} },
    });
    await mcp.answer(2);
    expect(await mcp.close()).toBe(7);
  });

  describe('the image-managed Chromium headless shell', () => {
    const managedManifests = join(dir, 'managed-manifests');
    const executablePath = join(dir, 'headless-shell');
    mkdirSync(managedManifests);
    writeFileSync(executablePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(bin, 'package.json'),
      JSON.stringify({ version: '0.0.88' }),
    );
    const browser = {
      executablePath,
      server: realpathSync(join(bin, 'mcp-server-playwright')),
      serverVersion: '0.0.88',
      browsersPath: '/opt/ms-playwright',
    };
    // What the launcher adds for the managed browser, the time in the folder's
    // name left out.
    const started = () =>
      received()[0]?.replace(
        /(\/playwright-mcp-output\/)\d{13}(?= |$)/,
        '$1<now>',
      );
    const managed = (temp: string, args: readonly string[] = ARGS) =>
      `started ${args.join(' ')} --executable-path ${executablePath} --no-webmcp` +
      ` --allow-unrestricted-file-access --output-dir ${temp}/playwright-mcp-output/<now>` +
      ' --file-paths absolute';
    writeFileSync(
      join(managedManifests, 'browser.json'),
      JSON.stringify(browser),
    );
    for (const name of readdirSync(manifests)) {
      writeFileSync(
        join(managedManifests, name),
        readFileSync(join(manifests, name)),
      );
    }
    const env = {
      TALE_PLAYWRIGHT_MCP_MANIFESTS: managedManifests,
      TMPDIR: '/agent/.runtime/tmp',
    };
    const install = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'browser_install', arguments: {} },
    });

    test.each([false, true])(
      'malformed and non-object messages reach the managed server after initialization (eager=%s)',
      async (eager) => {
        const mcp = client({
          ...env,
          TALE_PLAYWRIGHT_MCP_EAGER: eager ? '1' : '0',
        });
        mcp.send(initialize('2025-06-18'));
        await mcp.answer(1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const raw = ['not-json', 'null', '[]', '42', '"text"'];
        for (const line of raw) mcp.sendRaw(line);
        mcp.send(toolCall(2));
        expect(await mcp.answer(2)).toMatchObject({
          result: { content: [{ text: 'navigated' }] },
        });
        expect(await mcp.close()).toBe(0);
        expect(
          received()
            .slice(1)
            .map((line) => JSON.parse(line).raw)
            .filter((line) => line !== undefined),
        ).toEqual(raw);
        expect(await mcp.stderr()).toBe('');
      },
    );

    test('a defensive install before and after navigation uses the installed shell without starting a downloader', async () => {
      const mcp = client(env);
      mcp.send(initialize('2025-06-18'));
      await mcp.answer(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      mcp.send(install(2));
      expect(await mcp.answer(2)).toMatchObject({
        result: {
          content: [
            {
              text: `Managed Chromium headless shell is already installed at ${executablePath}.`,
            },
          ],
        },
      });
      expect(received()).toEqual([]);
      mcp.send(toolCall(3));
      await mcp.answer(3);
      mcp.send(install(4));
      await mcp.answer(4);
      expect(await mcp.close()).toBe(0);
      expect(started()).toBe(managed('/agent/.runtime/tmp'));
      expect(
        received()
          .slice(1)
          .map((line) => JSON.parse(line).params?.name)
          .filter(Boolean),
      ).toEqual(['browser_navigate']);
    });

    test('an environment-modified tool list still uses the shell and avoids a defensive redownload', async () => {
      const mcp = client({ ...env, PLAYWRIGHT_MCP_CAPS: 'vision' });
      mcp.send(initialize('2025-06-18'));
      await mcp.answer(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      mcp.send(install(2));
      await mcp.answer(2);
      await mcp.close();
      expect(started()).toBe(managed('/agent/.runtime/tmp'));
      expect(received().some((line) => line.includes('browser_install'))).toBe(
        false,
      );
    });

    test('a session without a temp folder of its own keeps the server’s files in /tmp', async () => {
      const mcp = client({ ...env, TMPDIR: '' });
      mcp.send(initialize('2025-06-18'));
      await mcp.answer(1);
      mcp.send(toolCall(2));
      await mcp.answer(2);
      await mcp.close();
      expect(started()).toBe(managed('/tmp'));
    });

    test.each([
      ['--output-dir', ['--output-dir', '/agent/shots']],
      ['--output-dir', ['--output-dir=/agent/shots']],
      ['--file-paths', ['--file-paths', 'relative']],
      ['--no-webmcp', ['--no-webmcp']],
      [
        '--allow-unrestricted-file-access',
        ['--allow-unrestricted-file-access'],
      ],
    ])(
      'an option the caller gives is not given twice: %s %j',
      async (name, given) => {
        const mcp = client(env, [launcher], [...ARGS, ...given]);
        mcp.send(initialize('2025-06-18'));
        await mcp.answer(1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        mcp.send(toolCall(2));
        await mcp.answer(2);
        await mcp.close();
        const words = received()[0]?.split(' ') ?? [];
        expect(words.slice(1, 1 + ARGS.length + given.length)).toEqual([
          ...ARGS,
          ...given,
        ]);
        expect(
          words.filter((word) => word === name || word.startsWith(`${name}=`)),
        ).toHaveLength(1);
      },
    );

    test.each([
      ['PLAYWRIGHT_MCP_WEBMCP', 'true', '--no-webmcp'],
      [
        'PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS',
        'false',
        '--allow-unrestricted-file-access',
      ],
      ['PLAYWRIGHT_MCP_OUTPUT_DIR', '/agent/shots', '--output-dir'],
      ['PLAYWRIGHT_MCP_FILE_PATHS', 'relative', '--file-paths'],
    ])('a setting in the environment wins: %s', async (key, value, option) => {
      const mcp = client({ ...env, [key]: value });
      mcp.send(initialize('2025-06-18'));
      await mcp.answer(1);
      await mcp.close();
      const words = received()[0]?.split(' ') ?? [];
      expect(words).toContain('--executable-path');
      expect(words).not.toContain(option);
    });

    test.each([
      [...ARGS, '--executable-path', '/session/browser'],
      [...ARGS, '--executable-path=/session/browser'],
      [...ARGS, '--config', '/session/config.json'],
      [...ARGS, '--config=/session/config.json'],
      [...ARGS, '--cdp-endpoint', 'http://localhost:9222'],
      [...ARGS, '--endpoint=ws://localhost:9222'],
      [...ARGS, '--extension'],
      [...ARGS, '--connect-tool'],
      [...ARGS, '--vscode'],
      [...ARGS, '--port', '8931'],
      [...ARGS, '--port=8931'],
      [...ARGS, '--device', 'Pixel 7'],
      ['--browser', 'chromium'],
      ['--headless', '--browser', 'firefox'],
      [...ARGS, '--browser=firefox'],
    ])(
      'preserves explicit browser arguments: %j',
      async (...args: string[]) => {
        const mcp = client(env, [launcher], args);
        mcp.send(initialize('2025-06-18'));
        await mcp.answer(1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        mcp.send(install(2));
        await mcp.answer(2);
        await mcp.close();
        expect(received()[0]).toBe(`started ${args.join(' ')}`);
        expect(
          received().some((line) => line.includes('browser_install')),
        ).toBe(true);
      },
    );

    test.each([
      ['PLAYWRIGHT_MCP_EXECUTABLE_PATH', '/session/browser'],
      ['PLAYWRIGHT_MCP_CONFIG', '/session/config.json'],
      ['PLAYWRIGHT_MCP_BROWSER', 'firefox'],
      ['PLAYWRIGHT_MCP_HEADLESS', 'false'],
      ['PLAYWRIGHT_MCP_CDP_ENDPOINT', 'http://localhost:9222'],
      ['PLAYWRIGHT_MCP_PORT', '8931'],
      ['PLAYWRIGHT_BROWSERS_PATH', '/session/browsers'],
    ])('preserves explicit browser environment: %s', async (key, value) => {
      const mcp = client({ ...env, [key]: value });
      mcp.send(initialize('2025-06-18'));
      await mcp.answer(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      mcp.send(install(2));
      await mcp.answer(2);
      await mcp.close();
      expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
      expect(received().some((line) => line.includes('browser_install'))).toBe(
        true,
      );
    });

    test('a stale or missing image executable is the real server’s responsibility', async () => {
      const stale = join(dir, 'stale-browser-manifests');
      mkdirSync(stale);
      for (const metadata of [
        { ...browser, serverVersion: 'different' },
        { ...browser, executablePath: join(dir, 'missing-shell') },
        { ...browser, server: '/session/other-server' },
      ]) {
        writeFileSync(join(stale, 'browser.json'), JSON.stringify(metadata));
        const mcp = client({ TALE_PLAYWRIGHT_MCP_MANIFESTS: stale });
        mcp.send(initialize('2025-06-18'));
        await mcp.answer(1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        mcp.send(install(2));
        await mcp.answer(2);
        await mcp.close();
        expect(received()[0]).toBe(`started ${ARGS.join(' ')}`);
        expect(
          received().some((line) => line.includes('browser_install')),
        ).toBe(true);
      }
    });
  });
});
