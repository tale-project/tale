/**
 * The edge's web and docs lanes, run: the Caddy the image pins, on the
 * repository's own Caddyfile, in front of stub services.
 */

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectHttp2 } from 'node:http2';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect as connectTls } from 'node:tls';

import { pinnedCaddy } from './pinned-caddy';

const repoRoot = resolve(import.meta.dir, '../../../../../..');
const caddyfile = readFileSync(
  resolve(repoRoot, 'services/proxy/Caddyfile'),
  'utf8',
).replaceAll('\r\n', '\n');

const WEB = 'tale.localhost';
const DOCS = 'docs.localhost';
type Lane = typeof WEB | typeof DOCS;

/** Stands in for the image's maintenance page. */
const MAINTENANCE = '<title>maintenance page</title>';
const TEST_TIMEOUT_MS = 90_000;

interface Answer {
  status: number;
  body: string;
}

/** A service behind the edge. `/fails` answers 500, everything else 200. */
class Stub {
  healthy = true;
  healthChecks = 0;
  private server: ReturnType<typeof Bun.serve> | undefined;

  constructor(
    private readonly name: string,
    readonly port: number,
  ) {
    this.start();
  }

  start(): void {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: this.port,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/api/health') {
          this.healthChecks += 1;
          return new Response(null, { status: this.healthy ? 200 : 503 });
        }
        await request.arrayBuffer().catch(() => undefined);
        return pathname === '/fails'
          ? new Response('failed', { status: 500 })
          : new Response(`page of ${this.name}`);
      },
    });
  }

  async stop(): Promise<void> {
    await this.server?.stop(true);
    this.server = undefined;
  }

  /** Right after a health check, so the next one is a whole interval away. */
  async checked(): Promise<void> {
    const before = this.healthChecks;
    await until(() => this.healthChecks > before);
  }
}

async function until(
  condition: () => boolean | Promise<boolean>,
  limitMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`still waiting after ${limitMs} ms`);
    await Bun.sleep(100);
  }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  if (address === null || typeof address === 'string')
    throw new Error('the system gave no port');
  return address.port;
}

/** Replaces text the Caddyfile must hold, so a rename fails here. */
function replace(source: string, from: string, to: string): string {
  if (!source.includes(from)) throw new Error(`the Caddyfile lacks ${from}`);
  return source.replaceAll(from, () => to);
}

describe.skipIf(process.platform !== 'linux')('the edge serves', () => {
  let binary = '';
  let cleanups: (() => unknown)[] = [];

  beforeAll(async () => {
    binary = await pinnedCaddy(repoRoot);
  }, 180_000);

  afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup();
    cleanups = [];
  });

  async function startEdge() {
    const directory = mkdtempSync(join(tmpdir(), 'tale-proxy-lanes-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const platform = new Stub('platform', await freePort());
    const docs = new Stub('docs', await freePort());
    cleanups.push(
      () => platform.stop(),
      () => docs.stop(),
    );
    const port = await freePort();

    // What the entrypoint fills in for TLS_MODE=selfsigned, and this test's
    // own addresses: nothing here touches how a lane treats its upstream.
    let config = replace(caddyfile, '# TLS_PLACEHOLDER', 'tls internal');
    config = replace(
      config,
      '\n{\n\tdefault_sni',
      '\n{\n\tadmin off\n\tskip_install_trust\n\tauto_https disable_redirects\n\tdefault_sni',
    );
    config = replace(config, '\n:2020 {', `\nhttp://:${await freePort()} {`);
    config = replace(config, 'platform:3000', `127.0.0.1:${platform.port}`);
    config = replace(config, 'docs:3002', `127.0.0.1:${docs.port}`);
    config = replace(config, '/var/www', directory);
    writeFileSync(join(directory, 'maintenance.html'), MAINTENANCE);
    const file = join(directory, 'Caddyfile');
    writeFileSync(file, config);

    let log = '';
    const caddy: ChildProcess = spawn(
      binary,
      ['run', '--config', file, '--adapter', 'caddyfile'],
      {
        env: {
          HOME: directory,
          XDG_DATA_HOME: directory,
          XDG_CONFIG_HOME: directory,
          SITE_ORIGIN: `https://${WEB}:${port}`,
          DOCS_ORIGIN: `https://${DOCS}:${port}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    for (const stream of [caddy.stdout, caddy.stderr])
      stream?.on('data', (chunk: Buffer) => {
        log += chunk.toString('utf8');
      });
    cleanups.push(async () => {
      if (caddy.exitCode !== null || caddy.signalCode !== null) return;
      caddy.kill('SIGKILL');
      await once(caddy, 'exit');
    });

    /** One HTTP/1.1 request, written as given. */
    const raw = (lane: Lane, request: string) =>
      new Promise<Answer>((done, fail) => {
        const socket = connectTls({
          host: '127.0.0.1',
          port,
          servername: lane,
          rejectUnauthorized: false,
        });
        let text = '';
        socket.setTimeout(20_000, () => {
          socket.destroy(new Error('the edge gave no answer'));
        });
        socket.on('secureConnect', () => socket.write(request));
        socket.on('data', (chunk: Buffer) => {
          text += chunk.toString('latin1');
        });
        socket.on('error', fail);
        socket.on('close', () => {
          const status = /^HTTP\/1\.1 (\d{3})/.exec(text)?.[1];
          if (status === undefined) fail(new Error(`no status in: ${text}`));
          else done({ status: Number(status), body: text });
        });
      });

    const get = (lane: Lane, path = '/page') =>
      raw(
        lane,
        `GET ${path} HTTP/1.1\r\nHost: ${lane}\r\nConnection: close\r\n\r\n`,
      );

    const failOverHttp1 = (lane: Lane, method = 'POST') =>
      raw(
        lane,
        `${method} /page HTTP/1.1\r\nHost: ${lane}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\nZZZZ\r\n`,
      );

    /** A request the edge refuses, over HTTP/2. */
    const failOverHttp2 = (lane: Lane) =>
      new Promise<Answer>((done, fail) => {
        const session = connectHttp2(`https://127.0.0.1:${port}`, {
          servername: lane,
          rejectUnauthorized: false,
        });
        session.on('error', fail);
        const stream = session.request({
          ':method': 'POST',
          ':path': '/page',
          ':authority': lane,
          'content-length': '100',
        });
        let status = 0;
        let body = '';
        stream.on('response', (headers) => {
          status = Number(headers[':status']);
        });
        stream.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        stream.on('error', fail);
        stream.on('close', () => {
          session.close();
          done({ status, body });
        });
        stream.end('short');
      });

    await until(async () => {
      if (caddy.exitCode !== null) throw new Error(`Caddy ended: ${log}`);
      return get(WEB, '/health').then(
        ({ status }) => status === 200,
        () => false,
      );
    });
    return {
      platform,
      docs,
      get,
      failOverHttp1,
      failOverHttp2,
      log: () => log,
    };
  }

  const lanes: [string, Lane, string][] = [
    ['web', WEB, 'page of platform'],
    ['docs', DOCS, 'page of docs'],
  ];

  describe.each(lanes)('the %s lane', (_name, lane, page) => {
    test(
      'after failed HTTP/1.1 requests',
      async () => {
        const edge = await startEdge();
        expect((await edge.get(lane)).body).toContain(page);
        for (let sent = 0; sent < 3; sent += 1) {
          const { status, body } = await edge.failOverHttp1(lane);
          if (lane === WEB) {
            expect(status).toBe(400);
            expect(body).toContain('BODY_CHUNK_MALFORMED');
          }
        }
        const answer = await edge.get(lane);
        expect(answer.status).toBe(200);
        expect(answer.body).toContain(page);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'after failed HTTP/2 requests',
      async () => {
        const edge = await startEdge();
        for (let sent = 0; sent < 3; sent += 1) {
          const { status, body } = await edge.failOverHttp2(lane);
          if (lane === WEB) {
            expect(status).toBe(400);
            expect(body).toContain('BODY_LENGTH_MISMATCH');
          }
        }
        const answer = await edge.get(lane);
        expect(answer.status).toBe(200);
        expect(answer.body).toContain(page);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'after error answers',
      async () => {
        const edge = await startEdge();
        for (let sent = 0; sent < 3; sent += 1)
          expect((await edge.get(lane, '/fails')).status).toBe(500);
        const answer = await edge.get(lane);
        expect(answer.status).toBe(200);
        expect(answer.body).toContain(page);
      },
      TEST_TIMEOUT_MS,
    );
  });

  test(
    'a request through a short gap of the platform, and the maintenance page through a long one',
    async () => {
      const edge = await startEdge();
      await edge.platform.checked();
      await edge.platform.stop();
      const waiting = edge.get(WEB);
      await Bun.sleep(1_000);
      edge.platform.start();
      expect((await waiting).body).toContain('page of platform');

      await edge.platform.stop();
      const down = await edge.get(WEB);
      expect([502, 503]).toContain(down.status);
      expect(down.body).toContain(MAINTENANCE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'no traffic to a platform that fails its health check, until it passes again',
    async () => {
      const edge = await startEdge();
      // A stack without the docs service.
      await edge.docs.stop();
      await edge.platform.checked();
      edge.platform.healthy = false;
      await edge.platform.checked();
      expect((await edge.get(WEB)).status).toBe(503);

      edge.platform.healthy = true;
      await until(async () => (await edge.get(WEB)).status === 200);
      // Nobody asked for the docs, so nothing looked for them.
      expect(edge.log()).not.toContain(`127.0.0.1:${edge.docs.port}`);
    },
    TEST_TIMEOUT_MS,
  );
});
