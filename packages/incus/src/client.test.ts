// The Incus client's wire contract: how a call is shaped, how an answer is
// read, how long anything may take, and — against a real TLS server — what
// the pinned mutual-TLS connection accepts and refuses.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createServer, type Server } from 'node:net';

import { IncusApiError, incusStatus } from './api.ts';
import {
  IncusClient,
  isIncusBusy,
  isIncusImageMissing,
  isIncusNameConflict,
  type IncusFetch,
  type IncusRequestInit,
  type IncusTlsMaterial,
} from './client.ts';
import {
  makeTestCertificates,
  type TestCertificates,
} from './test-certificates.ts';

const TLS: IncusTlsMaterial = { ca: 'ca', cert: 'cert', key: 'key' };
const NO_SIGNAL = () => undefined;

/** The error a promise rejects with; fails the test when it resolves or
 * rejects with something that is not an Error. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with a non-Error: ${String(error)}`, {
      cause: error,
    });
  }
  throw new Error('expected the promise to reject');
}

/** A fetch that never answers and rejects with its signal's reason. */
const hanging: IncusFetch = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), {
      once: true,
    });
  });

interface Seen {
  url: URL;
  init: IncusRequestInit;
}

type Answer = Response | Error | ((seen: Seen) => Response | Promise<Response>);

/** A client whose answers are scripted in order; `seen` records the calls. */
function scripted(answers: Answer[], options: { timeoutMs?: number } = {}) {
  const seen: Seen[] = [];
  const queue = [...answers];
  const fetchStub: IncusFetch = async (url, init) => {
    const entry = { url: new URL(url), init };
    seen.push(entry);
    const next = queue.shift();
    if (next === undefined)
      throw new Error(`unscripted call: ${init.method} ${url}`);
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(entry) : next;
  };
  const client = new IncusClient({
    endpoint: 'https://incus.test:8443',
    project: 'sandbox-pr',
    tls: TLS,
    signal: NO_SIGNAL,
    fetch: fetchStub,
    sleep: async () => undefined,
    ...(options.timeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.timeoutMs }),
  });
  return { client, seen };
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sync(metadata: unknown, headers: Record<string, string> = {}) {
  return json(
    { type: 'sync', status: 'Success', status_code: 200, metadata },
    200,
    headers,
  );
}

function failure(status: number, message: string) {
  return json(
    { type: 'error', error: message, error_code: status, metadata: {} },
    status,
  );
}

function operation(id: string, statusCode: number, err = '') {
  return {
    id,
    status:
      statusCode === 200
        ? 'Success'
        : statusCode === 103
          ? 'Running'
          : 'Failure',
    status_code: statusCode,
    err,
    may_cancel: false,
    metadata: null,
  };
}

function started(id = 'op-1') {
  return json(
    {
      type: 'async',
      status: 'Operation created',
      status_code: 100,
      operation: `/1.0/operations/${id}`,
      metadata: operation(id, 103),
    },
    202,
  );
}

const instance = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  status: 'Running',
  status_code: 103,
  ephemeral: true,
  config: { 'user.tale.session': 's1' },
  devices: {},
  profiles: ['sandbox'],
  created_at: '2026-10-11T12:00:00Z',
  ...extra,
});

describe('how a call is shaped', () => {
  test('every project-scoped call names the project, and the path is escaped', async () => {
    const { client, seen } = scripted([
      sync(instance('a b')),
      sync([instance('x')]),
      sync({ name: 'sandbox', config: {}, devices: {} }),
    ]);
    await client.getInstance('a b');
    await client.listInstances();
    await client.getProfile('sandbox');
    expect(
      seen.map((s) => [s.init.method, s.url.pathname, s.url.search]),
    ).toEqual([
      ['GET', '/1.0/instances/a%20b', '?project=sandbox-pr'],
      ['GET', '/1.0/instances', '?project=sandbox-pr&recursion=1'],
      ['GET', '/1.0/profiles/sandbox', '?project=sandbox-pr'],
    ]);
  });

  test('the pinned material rides on every request', async () => {
    const { client, seen } = scripted([
      sync({ api_extensions: [], auth: 'trusted' }),
    ]);
    await client.getServer();
    expect(seen[0]?.init.tls).toBe(TLS);
    expect(seen[0]?.url.origin).toBe('https://incus.test:8443');
  });

  test('a write carries its JSON, a patch its ETag precondition', async () => {
    const { client, seen } = scripted([sync(null)]);
    await client.patchInstance(
      'tale-sbx-ses-1',
      { config: { 'user.tale.pinned': 'true' } },
      { ifMatch: '"abc"' },
    );
    const call = seen[0];
    expect(call?.init.method).toBe('PATCH');
    expect(call?.init.headers['if-match']).toBe('"abc"');
    expect(call?.init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      config: { 'user.tale.pinned': 'true' },
    });
  });

  test('a file push names its type, mode and owner', async () => {
    const { client, seen } = scripted([sync(null)]);
    await client.pushFile('tale-sbx-pool-1', '/run/tale/claim.env', 'x=1\n', {
      mode: '0600',
      uid: 0,
      gid: 0,
    });
    const call = seen[0];
    expect(call?.url.searchParams.get('path')).toBe('/run/tale/claim.env');
    expect(call?.init.headers).toMatchObject({
      'x-incus-type': 'file',
      'x-incus-write': 'overwrite',
      'x-incus-mode': '0600',
      'x-incus-uid': '0',
      'x-incus-gid': '0',
      'content-type': 'application/octet-stream',
    });
    const body = call?.init.body;
    expect(body instanceof Uint8Array).toBe(true);
    expect(
      body instanceof Uint8Array ? new TextDecoder().decode(body) : body,
    ).toBe('x=1\n');
  });

  test('the console log is cut to its tail', async () => {
    const { client } = scripted([new Response('0123456789')]);
    expect(await client.getConsoleLog('i', 4)).toBe('6789');
  });
});

describe('how an answer is read', () => {
  test('a missing object is undefined, not an error', async () => {
    const { client } = scripted([
      failure(404, 'Instance not found'),
      failure(404, 'Instance not found'),
      failure(404, 'Storage volume not found'),
      failure(404, 'Alias not found'),
    ]);
    expect(await client.getInstance('gone')).toBeUndefined();
    expect(await client.getInstanceFull('gone')).toBeUndefined();
    expect(await client.getVolume('tank', 'gone')).toBeUndefined();
    expect(await client.getImageAlias('gone')).toBeUndefined();
  });

  test('a failure carries its status and Incus’s own words', async () => {
    const { client } = scripted([
      failure(403, 'User does not have permission'),
    ]);
    const error = await rejection(client.getProfile('sandbox'));
    expect(error).toBeInstanceOf(IncusApiError);
    expect(incusStatus(error)).toBe(403);
    expect(error.message).toContain('User does not have permission');
    expect(error.message).toContain('/1.0/profiles/sandbox');
  });

  test('a gateway page is a failure with the status alone', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { client } = scripted([
        new Response('<html>nope</html>', { status: 401 }),
      ]);
      const error = await rejection(client.getServer());
      expect(incusStatus(error)).toBe(401);
      expect(error.message).toBe('Incus GET /1.0 answered 401');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('a file that is not there is false, without a warning: a HEAD has no body', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { client, seen } = scripted([
        new Response(null, { status: 404 }),
        new Response(null, { status: 200 }),
      ]);
      expect(
        await client.fileExists('standby', '/run/tale-standby/ready'),
      ).toBe(false);
      expect(
        await client.fileExists('standby', '/run/tale-standby/ready'),
      ).toBe(true);
      expect(seen.map((call) => call.init.method)).toEqual(['HEAD', 'HEAD']);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('an answer that is not an envelope is refused', async () => {
    const { client } = scripted([new Response('not json', { status: 200 })]);
    const error = await rejection(client.getServer());
    expect(incusStatus(error)).toBe(502);
    expect(error.message).toContain('not JSON');
  });

  test('an object missing a field the backend needs is named', async () => {
    const { client } = scripted([sync({ status: 'Running' })]);
    const error = await rejection(client.getInstance('x'));
    expect(error.message).toContain('malformed instance');
  });

  test('the instance state keeps each interface’s addresses', async () => {
    const { client } = scripted([
      sync(
        {
          ...instance('x'),
          state: {
            status: 'Running',
            status_code: 103,
            network: {
              lo: {
                addresses: [
                  { family: 'inet', address: '127.0.0.1', scope: 'local' },
                ],
              },
              eth0: {
                addresses: [
                  {
                    family: 'inet',
                    address: '10.9.0.7',
                    scope: 'global',
                    netmask: '24',
                  },
                ],
              },
            },
          },
        },
        { etag: '"tag"' },
      ),
    ]);
    const full = await client.getInstanceFull('x');
    expect(full?.etag).toBe('"tag"');
    expect(full?.state?.network.eth0?.[0]?.address).toBe('10.9.0.7');
  });

  test('a stopped instance has no state', async () => {
    const { client } = scripted([
      sync({
        ...instance('x', { status: 'Stopped', status_code: 102 }),
        state: null,
      }),
    ]);
    expect((await client.getInstanceFull('x'))?.state).toBeUndefined();
  });

  test('an answer past the cap is refused, declared or streamed', async () => {
    const declared = new IncusClient({
      endpoint: 'https://incus.test:8443',
      project: 'p',
      tls: TLS,
      signal: NO_SIGNAL,
      maxResponseBytes: 100,
      fetch: async () =>
        new Response('x'.repeat(10), { headers: { 'content-length': '5000' } }),
    });
    expect(incusStatus(await rejection(declared.getServer()))).toBe(413);
    const streamed = new IncusClient({
      endpoint: 'https://incus.test:8443',
      project: 'p',
      tls: TLS,
      signal: NO_SIGNAL,
      maxResponseBytes: 100,
      sleep: async () => undefined,
      fetch: async () => new Response('y'.repeat(500)),
    });
    const error = await rejection(streamed.getServer());
    expect(error.message).toContain('100-byte cap');
  });

  test('image-missing is recognised by Incus’s words, not by a bare 404', () => {
    expect(isIncusImageMissing(new IncusApiError('Image not found', 404))).toBe(
      true,
    );
    expect(
      isIncusImageMissing(new IncusApiError('Alias "x" not found', 404)),
    ).toBe(true);
    expect(
      isIncusImageMissing(new IncusApiError('Profile not found', 404)),
    ).toBe(false);
    expect(isIncusImageMissing(new Error('image not found'))).toBe(false);
  });

  test('a taken name is recognised from either of the ways Incus words it', () => {
    // One check answers a plain error (a 500), another a 409.
    expect(
      isIncusNameConflict(
        new IncusApiError('Instance "tale-sbx-ses-1" already exists', 500),
      ),
    ).toBe(true);
    expect(isIncusNameConflict(new IncusApiError('Conflict', 409))).toBe(true);
    expect(
      isIncusNameConflict(new IncusApiError('Instance not found', 404)),
    ).toBe(false);
    expect(isIncusNameConflict(new Error('already exists'))).toBe(false);
  });

  test('an instance held by its own start or stop is recognised by Incus’s words', () => {
    expect(
      isIncusBusy(
        new IncusApiError(
          'Failed to create instance update operation: Instance is busy running a "start" operation',
          500,
        ),
      ),
    ).toBe(true);
    expect(
      isIncusBusy(new IncusApiError('Instance is busy running a "stop"', 500)),
    ).toBe(true);
    expect(isIncusBusy(new IncusApiError('Instance not found', 404))).toBe(
      false,
    );
    expect(isIncusBusy(new IncusApiError('Internal error', 500))).toBe(false);
    expect(isIncusBusy(new Error('Instance is busy running a "start"'))).toBe(
      false,
    );
  });
});

describe('background operations', () => {
  test('a create waits for its operation, polling until it ends', async () => {
    const waits: string[] = [];
    const { client, seen } = scripted([
      started(),
      ({ url }) => {
        waits.push(url.search);
        return sync(operation('op-1', 103));
      },
      ({ url }) => {
        waits.push(url.search);
        return sync(operation('op-1', 200));
      },
    ]);
    await client.createInstance(
      {
        name: 'n',
        ephemeral: true,
        profiles: ['sandbox'],
        config: {},
        devices: {},
        source: { type: 'image', alias: 'runtime' },
        start: true,
      },
      60_000,
    );
    expect(seen.map((s) => s.url.pathname)).toEqual([
      '/1.0/instances',
      '/1.0/operations/op-1/wait',
      '/1.0/operations/op-1/wait',
    ]);
    expect(waits).toHaveLength(2);
    expect(new URLSearchParams(waits[0]).get('timeout')).toBe('30');
  });

  test('a failed operation throws its own message', async () => {
    const { client } = scripted([
      started(),
      sync(operation('op-1', 400, 'Failed creating instance record: boom')),
    ]);
    const error = await rejection(
      client.changeInstanceState('n', 'start', { waitMs: 5_000 }),
    );
    expect(error.message).toBe('Failed creating instance record: boom');
    expect(incusStatus(error)).toBe(500);
  });

  test('a cancelled operation is its own status', async () => {
    const { client } = scripted([started(), sync(operation('op-1', 401))]);
    const error = await rejection(client.deleteInstance('n', 5_000));
    expect(incusStatus(error)).toBe(499);
  });

  test('an operation that outlives its budget is a timeout', async () => {
    const { client, seen } = scripted([
      started(),
      async () => {
        await Bun.sleep(40);
        return sync(operation('op-1', 103));
      },
    ]);
    const error = await rejection(
      client.changeInstanceState('n', 'stop', { waitMs: 20, force: true }),
    );
    expect(incusStatus(error)).toBe(504);
    expect(seen).toHaveLength(2);
  });

  test('a synchronous answer to a volume call needs no waiting', async () => {
    const { client, seen } = scripted([sync(null), sync(null)]);
    await client.createVolume('tank', {
      name: 'v',
      type: 'custom',
      content_type: 'filesystem',
      config: { size: '10GiB' },
    });
    expect(await client.deleteVolume('tank', 'v')).toBe(true);
    expect(seen.map((s) => `${s.init.method} ${s.url.pathname}`)).toEqual([
      'POST /1.0/storage-pools/tank/volumes/custom',
      'DELETE /1.0/storage-pools/tank/volumes/custom/v',
    ]);
  });

  test('deleting what is already gone answers false', async () => {
    const { client } = scripted([
      failure(404, 'Instance not found'),
      failure(404, 'Storage volume not found'),
    ]);
    expect(await client.deleteInstance('gone', 5_000)).toBe(false);
    expect(await client.deleteVolume('tank', 'gone')).toBe(false);
  });

  test('an image pull names the registry and the alias to give it', async () => {
    const { client, seen } = scripted([
      started(),
      sync(operation('op-1', 200)),
    ]);
    await client.pullOciImage(
      {
        server: 'https://ghcr.io',
        alias: 'tale-project/tale/tale-sandbox-runtime:1.2.3',
      },
      'tale-sandbox-runtime',
      60_000,
    );
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      aliases: [{ name: 'tale-sandbox-runtime' }],
      source: {
        type: 'image',
        mode: 'pull',
        protocol: 'oci',
        server: 'https://ghcr.io',
        alias: 'tale-project/tale/tale-sandbox-runtime:1.2.3',
      },
    });
  });
});

describe('what the server reports about itself', () => {
  test('its extensions, version, trust and the kernel features it names', async () => {
    const { client } = scripted([
      sync({
        api_extensions: ['instance_oci', 'storage_shifted'],
        auth: 'trusted',
        environment: {
          server_name: 'node',
          server_version: '7.0.1',
          kernel_features: {
            idmapped_mounts: 'true',
            seccomp_listener: 'false',
          },
        },
      }),
    ]);
    expect(await client.getServer()).toEqual({
      apiExtensions: ['instance_oci', 'storage_shifted'],
      kernelFeatures: { idmapped_mounts: 'true', seccomp_listener: 'false' },
      auth: 'trusted',
      serverName: 'node',
      serverVersion: '7.0.1',
    });
  });

  test('no kernel features when the server names none, and text only', async () => {
    const { client } = scripted([
      sync({ api_extensions: [], auth: 'trusted' }),
      sync({
        auth: 'trusted',
        environment: { kernel_features: { ok: 'true', odd: 7, nested: {} } },
      }),
    ]);
    expect((await client.getServer()).kernelFeatures).toEqual({});
    expect((await client.getServer()).kernelFeatures).toEqual({ ok: 'true' });
  });
});

describe('retries and cancellation', () => {
  test('a read survives a dropped connection and a gateway error', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { client, seen } = scripted([
        new Error('ECONNRESET'),
        new Response('bad gateway', { status: 502 }),
        sync({ api_extensions: ['instance_oci'], auth: 'trusted' }),
      ]);
      expect((await client.getServer()).apiExtensions).toEqual([
        'instance_oci',
      ]);
      expect(seen).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  test('a read gives up after three attempts with the last failure', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { client, seen } = scripted([
        new Error('one'),
        new Error('two'),
        new Error('three'),
      ]);
      expect((await rejection(client.getServer())).message).toBe('three');
      expect(seen).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  test('a definitive answer is not asked again', async () => {
    const { client, seen } = scripted([failure(403, 'forbidden')]);
    await rejection(client.getServer());
    expect(seen).toHaveLength(1);
  });

  test('a write is never repeated behind the caller’s back', async () => {
    const { client, seen } = scripted([new Error('ECONNRESET')]);
    await rejection(client.patchInstance('n', { config: { a: 'b' } }));
    expect(seen).toHaveLength(1);
  });

  test('the ambient signal cancels an in-flight call', async () => {
    const controller = new AbortController();
    const client = new IncusClient({
      endpoint: 'https://incus.test:8443',
      project: 'p',
      tls: TLS,
      signal: () => controller.signal,
      sleep: async () => undefined,
      fetch: hanging,
    });
    const outcome = rejection(client.getServer());
    controller.abort(new Error('caller cancelled'));
    expect((await outcome).message).toBe('caller cancelled');
  });

  test('the ambient signal is read at every call, and an aborted one starts nothing', async () => {
    const ambient: { signal: AbortSignal | undefined } = { signal: undefined };
    const calls: string[] = [];
    const client = new IncusClient({
      endpoint: 'https://incus.test:8443',
      project: 'p',
      tls: TLS,
      signal: () => ambient.signal,
      sleep: async () => undefined,
      fetch: async (url) => {
        calls.push(url);
        return sync({ api_extensions: [], auth: 'trusted' });
      },
    });
    expect((await client.getServer()).auth).toBe('trusted');
    ambient.signal = AbortSignal.abort(new Error('the operation is over'));
    expect((await rejection(client.getServer())).message).toBe(
      'the operation is over',
    );
    expect(calls).toHaveLength(1);
  });

  test('a request that never answers ends at its own timeout', async () => {
    const client = new IncusClient({
      endpoint: 'https://incus.test:8443',
      project: 'p',
      tls: TLS,
      signal: NO_SIGNAL,
      requestTimeoutMs: 50,
      sleep: async () => undefined,
      fetch: hanging,
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const error = await rejection(client.patchInstance('n', {}));
      expect(error.name).toBe('TimeoutError');
    } finally {
      warn.mockRestore();
    }
  });
});

// The connection itself: a real TLS server that wants a client certificate.
describe('the pinned mutual-TLS connection', () => {
  let made: TestCertificates | undefined;
  const servers: Array<{ stop(force?: boolean): void }> = [];
  const silent: Server[] = [];

  beforeAll(async () => {
    made = await makeTestCertificates();
  });

  afterAll(() => {
    for (const server of servers) server.stop(true);
    for (const server of silent) server.close();
    made?.dispose();
  });

  function certificates(): TestCertificates {
    if (made === undefined) throw new Error('the certificates were not made');
    return made;
  }

  function serve(
    shape: 'server' | 'otherServer' | 'incusDefault',
    trusted: 'client' | 'otherClient',
    options: { redirectTo?: string; hits?: string[] } = {},
  ): number {
    const certs = certificates();
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: {
        cert: certs[shape].cert,
        key: certs[shape].key,
        ca: certs[trusted].cert,
        requestCert: true,
        rejectUnauthorized: true,
      },
      fetch: (req) => {
        options.hits?.push(new URL(req.url).pathname);
        return new URL(req.url).pathname === '/1.0/projects/elsewhere' &&
          options.redirectTo !== undefined
          ? new Response(null, {
              status: 302,
              headers: { location: options.redirectTo },
            })
          : new Response(
              JSON.stringify({
                type: 'sync',
                status: 'Success',
                status_code: 200,
                metadata: {
                  api_extensions: ['instance_oci'],
                  auth: 'trusted',
                  environment: { server_name: 'node', server_version: '7.5.1' },
                  path: new URL(req.url).pathname,
                },
              }),
              { headers: { 'content-type': 'application/json' } },
            );
      },
    });
    servers.push(server);
    return server.port ?? 0;
  }

  function clientFor(
    port: number,
    anchor: 'server' | 'otherServer' | 'incusDefault',
    identity: 'client' | 'otherClient',
    requestTimeoutMs = 5_000,
  ): IncusClient {
    const certs = certificates();
    return new IncusClient({
      endpoint: `https://127.0.0.1:${port}`,
      project: 'sandbox-pr',
      tls: {
        ca: certs[anchor].cert,
        cert: certs[identity].cert,
        key: certs[identity].key,
      },
      signal: NO_SIGNAL,
      requestTimeoutMs,
      sleep: async () => undefined,
    });
  }

  test('a pinnable server certificate and the trusted client certificate talk', async () => {
    const port = serve('server', 'client');
    const info = await clientFor(port, 'server', 'client').getServer();
    expect(info.auth).toBe('trusted');
    expect(info.serverVersion).toBe('7.5.1');
  });

  test('a redirect is an error: the client certificate goes nowhere unpinned', async () => {
    // A second node the pinned certificate would also be good for, and the
    // client certificate trusted there too: if the redirect were followed, it
    // would answer.
    const elsewhere: string[] = [];
    const other = serve('server', 'client', { hits: elsewhere });
    const port = serve('server', 'client', {
      redirectTo: `https://127.0.0.1:${other}/1.0/projects/elsewhere-too`,
    });
    const client = clientFor(port, 'server', 'client');
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const error = await rejection(client.getProject('elsewhere'));
      expect(error.message.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
    expect(elsewhere).toEqual([]);
  });

  test('a server that does not know the client certificate refuses the handshake', async () => {
    const port = serve('server', 'client');
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await rejection(clientFor(port, 'server', 'otherClient').getServer());
    } finally {
      warn.mockRestore();
    }
  });

  test('a server presenting another certificate than the pinned one is refused', async () => {
    const port = serve('server', 'client');
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const error = await rejection(
        clientFor(port, 'otherServer', 'client').getServer(),
      );
      expect(error.message).toMatch(
        /self signed|unable to verify|certificate/i,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('Incus’s default certificate shape is trusted as the pinned certificate itself, and as no other', async () => {
    // Bun refused a CA:FALSE certificate as its own anchor until 1.4.4.
    // readIncusTlsMaterial still refuses the shape before any connection.
    const port = serve('incusDefault', 'client');
    const info = await clientFor(port, 'incusDefault', 'client').getServer();
    expect(info.auth).toBe('trusted');

    const stranger = serve('otherServer', 'client');
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const error = await rejection(
        clientFor(stranger, 'incusDefault', 'client').getServer(),
      );
      expect(error.message).toMatch(
        /self signed|unable to verify|certificate/i,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('a server that accepts the connection and says nothing ends at the timeout', async () => {
    const hole = createServer(() => undefined);
    silent.push(hole);
    await new Promise<void>((resolve) =>
      hole.listen(0, '127.0.0.1', () => resolve()),
    );
    const address = hole.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : 0;
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const error = await rejection(
        clientFor(port, 'server', 'client', 300).getServer(),
      );
      expect(error.name).toBe('TimeoutError');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('logs, the console and images, against the fake', () => {
  test('a running console is consumed by a read; a stopped one is not', async () => {
    const { FakeIncus } = await import('./fake.ts');
    const fake = new FakeIncus({ project: 'stack' });
    const web = fake.seedInstance('web', {}, { ephemeral: false });
    web.consoleLog = 'line 1\nline 2\n';
    const client = fake.client();
    expect(new TextDecoder().decode(await client.readConsole('web'))).toBe(
      'line 1\nline 2\n',
    );
    expect((await client.readConsole('web')).byteLength).toBe(0);
    web.status = 'Stopped';
    web.consoleLog = 'kept\n';
    expect(await client.getConsoleLog('web', 100)).toBe('kept\n');
    expect(await client.getConsoleLog('web', 100)).toBe('kept\n');
  });

  test('an empty config value is a key the fake does not keep, as Incus keeps none', async () => {
    const { FakeIncus } = await import('./fake.ts');
    const fake = new FakeIncus({ project: 'stack' });
    fake.seedInstance(
      'web',
      { 'environment.EMPTY': '', 'environment.SET': 'x' },
      { ephemeral: false },
    );
    const read = await fake.client().getInstance('web');
    expect(read?.instance.config['environment.SET']).toBe('x');
    expect(
      Object.hasOwn(read?.instance.config ?? {}, 'environment.EMPTY'),
    ).toBe(false);
  });

  test('log files are listed by name and read bounded; a path is no name', async () => {
    const { FakeIncus } = await import('./fake.ts');
    const fake = new FakeIncus({ project: 'stack' });
    fake.seedInstance('web', {}, { ephemeral: false });
    const client = fake.client();
    expect(await client.listInstanceLogs('web')).toEqual(['lxc.log']);
    expect(
      new TextDecoder().decode(await client.readInstanceLog('web', 'lxc.log')),
    ).toBe('lxc log\n');
    expect(
      (
        await rejection(
          client.readInstanceLog('web', 'lxc.log', { maxBytes: 3 }),
        )
      ).message,
    ).toContain('cap');
    expect(
      (await rejection(client.readInstanceLog('web', '../x'))).message,
    ).toContain('log file name');
  });

  test('an alias is made, listed and deleted; deleting an image takes its aliases', async () => {
    const { FakeIncus } = await import('./fake.ts');
    const fake = new FakeIncus({ project: 'stack' });
    const fingerprint = 'b'.repeat(64);
    fake.addImage('tale-db-old', fingerprint);
    const client = fake.client();
    await client.createImageAlias('tale-db-new', fingerprint);
    expect(
      (await client.listImageAliases()).filter((a) => a.target === fingerprint),
    ).toEqual([
      { name: 'tale-db-old', target: fingerprint },
      { name: 'tale-db-new', target: fingerprint },
    ]);
    const taken = await rejection(
      client.createImageAlias('tale-db-new', fingerprint),
    );
    expect(isIncusNameConflict(taken)).toBe(true);
    expect(await client.deleteImageAlias('tale-db-old')).toBe(true);
    expect(await client.deleteImageAlias('tale-db-old')).toBe(false);
    expect(await client.deleteImage(fingerprint, 5_000)).toBe(true);
    expect(await client.getImageAlias('tale-db-new')).toBeUndefined();
    expect(await client.deleteImage(fingerprint, 5_000)).toBe(false);
    expect(
      (await rejection(client.createImageAlias('x', 'nope'))).message,
    ).toContain('fingerprint');
  });
});
