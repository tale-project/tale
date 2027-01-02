// @vitest-environment node
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A real undici Agent against a real local server, with one thing changed:
// what undici allows a silent peer by itself is a tenth of a second here, not
// five minutes. Whatever safeFetch asks for still wins over it.
const SILENCE_MS = 100;
vi.mock('undici', async (original) => {
  const real = await original<typeof import('undici')>();
  return {
    ...real,
    Agent: class extends real.Agent {
      constructor(options?: Agent.Options) {
        super({
          headersTimeout: SILENCE_MS,
          bodyTimeout: SILENCE_MS,
          ...options,
        });
      }
    },
  };
});

// The suite's setup has loaded safeFetch with the undici as it is.
vi.resetModules();
const { safeFetch, safeFetchBinary, safeFetchStream } =
  await import('./safe-fetch');

/** Much longer than undici would wait here (its timers tick once a second),
 * much shorter than the deadline. */
const WORK_MS = 3_500;
const OPTIONS = {
  allowPrivateAddresses: true,
  allowedHosts: ['127.0.0.1'],
  timeoutMs: 20_000,
};

/** `/headers` is silent until its work is done; `/body` sends its headers at
 * once and is silent then. */
function answer(req: IncomingMessage, res: ServerResponse): void {
  const headers = { 'content-type': 'text/plain' };
  if (req.url === '/body') {
    res.writeHead(200, headers);
    res.flushHeaders();
    setTimeout(() => res.end('done'), WORK_MS);
    return;
  }
  setTimeout(() => {
    res.writeHead(200, headers);
    res.end('done');
  }, WORK_MS);
}

let server: Server;
let origin: string;
beforeAll(async () => {
  server = createServer(answer);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a listening TCP server's address is an AddressInfo
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('lib/net/safe-fetch and a server that is silent while it works', () => {
  it('waits for an answer held whole until its own deadline, wherever the silence falls', async () => {
    const answers = await Promise.all(
      ['/headers', '/body'].flatMap((path) => [
        safeFetch(`${origin}${path}`, OPTIONS).then((text) => text.body),
        safeFetchBinary(`${origin}${path}`, OPTIONS).then((binary) =>
          binary.body.text(),
        ),
      ]),
    );
    expect(answers).toEqual(['done', 'done', 'done', 'done']);
  });

  it('still ends at that deadline', async () => {
    await expect(
      safeFetch(`${origin}/headers`, { ...OPTIONS, timeoutMs: 300 }),
    ).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('lets a transfer that stalls end by undici’s limit, not by the deadline of a large file', async () => {
    const transfer = await safeFetchStream(`${origin}/body`, OPTIONS);
    await expect(new Response(transfer.body).text()).rejects.toThrow();
    await transfer.close();
  });
});
