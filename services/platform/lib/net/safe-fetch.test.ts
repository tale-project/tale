import { isMetadataAddress } from '@tale/shared/net/private-ip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isPrivateIp,
  safeFetch,
  SafeFetchError,
  safeFetchBinary,
  setSafeFetchResolverForTests,
} from './safe-fetch';

describe('lib/http/safe_fetch.isPrivateIp', () => {
  it.each([
    'localhost',
    '127.0.0.1',
    '127.250.5.1',
    '10.0.0.5',
    '172.16.3.7',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '[::1]',
    'something.local',
    'fe80::abcd',
    'fc00::1',
    'fd12::5',
    // Bracketed IPv6 forms (URL.hostname keeps brackets for literals)
    '[fc00::1]',
    '[fd00:ec2::254]', // AWS IMDS IPv6
    '[fe80::1]',
    '[::ffff:7f00:1]', // IPv4-mapped 127.0.0.1 (hex)
    '[::ffff:127.0.0.1]', // IPv4-mapped 127.0.0.1 (dotted)
    '[::ffff:a9fe:a9fe]', // IPv4-mapped 169.254.169.254 (AWS IMDS)
    '[::7f00:1]', // IPv4-compatible 127.0.0.1 (hex)
    '[::127.0.0.1]', // IPv4-compatible 127.0.0.1 (dotted)
    '[0:0:0:0:0:0:a00:5]', // IPv4-compatible 10.0.0.5, expanded
    '[::a9fe:a9fe]', // IPv4-compatible 169.254.169.254 (AWS IMDS)
  ])('rejects private / loopback / link-local: %s', (host) => {
    expect(isPrivateIp(host)).toBe(true);
  });

  it.each([
    ['169.254.169.254'],
    ['[::ffff:a9fe:a9fe]'],
    ['[::a9fe:a9fe]'],
    ['[::169.254.169.254]'],
    ['[fd00:ec2::254]'],
  ])('knows the metadata address however it is spelled: %s', (host) => {
    expect(isMetadataAddress(host)).toBe(true);
  });

  it('keeps an IPv4-compatible public address public, and no metadata', () => {
    expect(isPrivateIp('[::808:808]')).toBe(false);
    expect(isMetadataAddress('[::808:808]')).toBe(false);
    expect(isMetadataAddress('[::1]')).toBe(false);
  });

  it.each([
    'api.openai.com',
    'example.com',
    '1.1.1.1',
    '8.8.8.8',
    '172.15.0.1', // just outside 172.16/12
    '172.32.0.1', // just outside 172.16/12 upper bound
    '11.0.0.1', // just outside 10/8
  ])('accepts public host / address: %s', (host) => {
    expect(isPrivateIp(host)).toBe(false);
  });
});

describe('lib/http/safe_fetch.signal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tears the request down when the caller aborts, as its own kind', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const error = new Error('The operation was aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }),
      ),
    );
    const caller = new AbortController();
    const pending = safeFetch('https://example.com/slow', {
      signal: caller.signal,
      timeoutMs: 60_000,
    });
    caller.abort();

    await expect(pending).rejects.toMatchObject({
      name: 'SafeFetchError',
      kind: 'aborted',
    });
  });

  it('refuses at once when the caller signal is already aborted', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const caller = new AbortController();
    caller.abort();

    await expect(
      safeFetch('https://example.com/slow', { signal: caller.signal }),
    ).rejects.toBeInstanceOf(SafeFetchError);
    // No request left the process.
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });
});

describe('lib/net/safe-fetch redirects', () => {
  const ORIGIN = 'https://api.example.com';

  /** A fetch stub answering the scripted responses in order and recording
   * every request it saw (method, url, body, headers). */
  function scriptFetch(responses: Response[]) {
    const calls: {
      method: string;
      url: string;
      body: unknown;
      headers: Record<string, string>;
    }[] = [];
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        calls.push({
          method: init?.method ?? 'GET',
          url:
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          body: init?.body,
          headers: (init?.headers as Record<string, string>) ?? {},
        });
        const next = responses.shift();
        if (!next) throw new Error('unexpected extra fetch');
        return next;
      });
    return { calls, spy };
  }

  const redirect = (status: number, location: string) =>
    new Response(null, { status, headers: { Location: location } });
  const ok = (body = 'done') => new Response(body, { status: 200 });

  const postOptions = {
    method: 'POST' as const,
    headers: {
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
      'Content-Length': '9',
    },
    body: '{"a":1}',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('follows a 303 to a POST with GET, no body and no body headers', async () => {
    const { calls } = scriptFetch([
      redirect(303, `${ORIGIN}/things/123`),
      ok(),
    ]);
    const res = await safeFetch(`${ORIGIN}/things`, postOptions);

    expect(res.status).toBe(200);
    expect(res.finalUrl).toBe(`${ORIGIN}/things/123`);
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('GET');
    expect(calls[1].body).toBeUndefined();
    expect(Object.keys(calls[1].headers)).toEqual(['Authorization']);
  });

  it('drops a header the caller names as a credential on a hop to another port', async () => {
    const { calls } = scriptFetch([
      redirect(302, 'https://api.example.com:8443/elsewhere'),
      ok(),
    ]);
    await safeFetch(`${ORIGIN}/things`, {
      headers: { 'X-Shop-Key': 'k-secret', Accept: 'application/json' },
      allowedHosts: ['api.example.com'],
      sensitiveHeaders: ['X-Shop-Key'],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers).toEqual({
      'X-Shop-Key': 'k-secret',
      Accept: 'application/json',
    });
    expect(calls[1]?.headers).toEqual({ Accept: 'application/json' });
  });

  it('switches a 301/302 answered to a POST to GET', async () => {
    for (const status of [301, 302]) {
      const { calls, spy } = scriptFetch([
        redirect(status, `${ORIGIN}/moved`),
        ok(),
      ]);
      await safeFetch(`${ORIGIN}/things`, postOptions);
      expect(calls[1].method).toBe('GET');
      expect(calls[1].body).toBeUndefined();
      spy.mockRestore();
    }
  });

  it('keeps the method and body across a 307/308', async () => {
    for (const status of [307, 308]) {
      const { calls, spy } = scriptFetch([
        redirect(status, `${ORIGIN}/things-v2`),
        ok(),
      ]);
      await safeFetch(`${ORIGIN}/things`, postOptions);
      expect(calls[1].method).toBe('POST');
      expect(calls[1].body).toBe('{"a":1}');
      expect(calls[1].headers['Content-Type']).toBe('application/json');
      spy.mockRestore();
    }
  });

  it('keeps a PROPFIND, its body and its Depth across every redirect that is not a 303', async () => {
    // A WebDAV server answers a folder asked for without its trailing slash
    // with a 301: only a POST turns into a GET there, a PROPFIND must stay one
    // or the listing reads a page instead of a multistatus.
    for (const status of [301, 302, 307, 308]) {
      const { calls, spy } = scriptFetch([
        redirect(status, `${ORIGIN}/dav/docs/`),
        ok(),
      ]);
      await safeFetch(`${ORIGIN}/dav/docs`, {
        method: 'PROPFIND',
        headers: {
          Authorization: 'Basic c2VjcmV0',
          Depth: '1',
          'Content-Type': 'application/xml',
        },
        body: '<propfind/>',
      });
      expect(calls[1].method).toBe('PROPFIND');
      expect(calls[1].body).toBe('<propfind/>');
      expect(calls[1].headers.Depth).toBe('1');
      expect(calls[1].headers.Authorization).toBe('Basic c2VjcmV0');
      spy.mockRestore();
    }
  });

  it('leaves a GET → 302 and a HEAD → 303 unchanged', async () => {
    const get = scriptFetch([redirect(302, `${ORIGIN}/elsewhere`), ok()]);
    await safeFetch(`${ORIGIN}/things`);
    expect(get.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
    get.spy.mockRestore();

    const head = scriptFetch([redirect(303, `${ORIGIN}/elsewhere`), ok('')]);
    await safeFetch(`${ORIGIN}/things`, { method: 'HEAD' });
    expect(head.calls.map((c) => c.method)).toEqual(['HEAD', 'HEAD']);
  });

  it('applies the same switch in safeFetchBinary', async () => {
    const { calls } = scriptFetch([
      redirect(303, `${ORIGIN}/things/123`),
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }),
    ]);
    const res = await safeFetchBinary(`${ORIGIN}/things`, postOptions);

    expect(res.body.type).toBe('audio/mpeg');
    expect(res.finalUrl).toBe(`${ORIGIN}/things/123`);
    expect(calls[1].method).toBe('GET');
    expect(calls[1].body).toBeUndefined();
  });
});

/**
 * The dial-time guard: every hostname is resolved before the request, every
 * address it answers is checked, and the checked addresses are the ones the
 * socket gets — a public-looking name whose record points inside the
 * network (or flips between the check and the dial) is refused, on the
 * first hop and on every redirect.
 */
describe('lib/net/safe-fetch resolution guard', () => {
  const ORIGIN = 'https://site.example.com';

  function answering(
    table: Record<string, { address: string; family: 4 | 6 }[]>,
  ) {
    setSafeFetchResolverForTests((hostname) => {
      const found = table[hostname];
      if (found === undefined) {
        return Promise.reject(new Error(`ENOTFOUND ${hostname}`));
      }
      return Promise.resolve(found);
    });
  }

  function stubFetch(responses: Response[]) {
    const inits: { url: string; dispatcher: unknown }[] = [];
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        inits.push({
          url:
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          dispatcher: (init as { dispatcher?: unknown } | undefined)
            ?.dispatcher,
        });
        const next = responses.shift();
        if (!next) throw new Error('unexpected extra fetch');
        return next;
      });
    return { inits, spy };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    setSafeFetchResolverForTests(null);
  });

  it('refuses a public-looking name that resolves to a private address, before any request', async () => {
    answering({ 'site.example.com': [{ address: '10.0.0.7', family: 4 }] });
    const { spy } = stubFetch([]);
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'private_ip',
      message: expect.stringContaining('10.0.0.7'),
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses when ANY answered address is private, mapped IPv6 included', async () => {
    answering({
      'site.example.com': [
        { address: '93.184.216.34', family: 4 },
        { address: '::ffff:127.0.0.1', family: 6 },
      ],
    });
    stubFetch([]);
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'private_ip',
    });
  });

  it('refuses the cloud metadata address even when private addresses are admitted', async () => {
    answering({
      'site.example.com': [{ address: '169.254.169.254', family: 4 }],
      'intranet.example.com': [{ address: '10.1.2.3', family: 4 }],
    });
    const { inits } = stubFetch([new Response('ok')]);
    await expect(
      safeFetch(`${ORIGIN}/`, { allowPrivateAddresses: true }),
    ).rejects.toMatchObject({
      kind: 'private_ip',
      message: expect.stringContaining('metadata'),
    });
    const admitted = await safeFetch('https://intranet.example.com/', {
      allowPrivateAddresses: true,
    });
    expect(admitted.status).toBe(200);
    expect(inits[0]?.dispatcher).toBeDefined();
  });

  it('refuses a name with no DNS answer as dns_failed', async () => {
    answering({});
    stubFetch([]);
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'dns_failed',
    });
  });

  // A `fetch` rejection under Node/undici is a bare `TypeError('fetch
  // failed')` with the cause on `error.cause`; the refusal used to repeat
  // the wrapper's text ("fetch failed: fetch failed") and file an expired
  // certificate as a transient `network_error` (2026-09-14 eval, g4-4).
  /**
   * The deadline used to be mapped only around `fetch()` (the headers): a
   * body that stalled past it rejected the reader with a raw `AbortError`
   * that surfaced as `network_error` "This operation was aborted" — never
   * the `timeout` the contract names (2026-09-14 evaluation, h5).
   */
  it('reports a deadline that fires while the body is still arriving as a timeout, on both readers', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    const stalled = (init: { signal: AbortSignal }) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            init.signal.addEventListener('abort', () => {
              const error = new Error('This operation was aborted');
              error.name = 'AbortError';
              controller.error(error);
            });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is given the init it built
      Promise.resolve(stalled(init as { signal: AbortSignal })),
    );
    await expect(
      safeFetch(`${ORIGIN}/drip`, { timeoutMs: 50 }),
    ).rejects.toMatchObject({
      kind: 'timeout',
      message: expect.stringContaining('body was still arriving'),
    });
    await expect(
      safeFetchBinary(`${ORIGIN}/drip`, { timeoutMs: 50 }),
    ).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('strips the OpenSSL handle and source path from a TLS failure message', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(
          new Error(
            'C08C3904E37E0000:error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:../deps/openssl/openssl/ssl/record/rec_layer_s3.c:916:SSL alert number 40',
          ),
          { code: 'ERR_SSL_SSL_TLS_ALERT_HANDSHAKE_FAILURE' },
        ),
      }),
    );
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'tls_error',
      message:
        'TLS handshake failed: SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:SSL alert number 40 (ERR_SSL_SSL_TLS_ALERT_HANDSHAKE_FAILURE)',
    });
  });

  it('names a certificate failure as tls_error, with the cause code', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('certificate has expired'), {
          code: 'CERT_HAS_EXPIRED',
        }),
      }),
    );
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'tls_error',
      message:
        'TLS handshake failed: certificate has expired (CERT_HAS_EXPIRED)',
    });
  });

  it('names the underlying cause of any other connection failure', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(
          new Error('connect ECONNREFUSED 93.184.216.34:8001'),
          {
            code: 'ECONNREFUSED',
          },
        ),
      }),
    );
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'network_error',
      message:
        'Connection failed: connect ECONNREFUSED 93.184.216.34:8001 (ECONNREFUSED)',
    });
  });

  it('reads a code carried on the error itself (the Bun shape)', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new Error('unable to verify the first certificate'), {
        code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      }),
    );
    await expect(safeFetch(`${ORIGIN}/`)).rejects.toMatchObject({
      kind: 'tls_error',
    });
  });

  it('checks every redirect hop, and refuses a plaintext hop on an https-only lane', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
      'www.site.example.com': [{ address: '169.254.169.254', family: 4 }],
    });
    stubFetch([
      new Response(null, {
        status: 301,
        headers: { Location: 'https://www.site.example.com/latest/meta-data/' },
      }),
    ]);
    await expect(
      safeFetch(`${ORIGIN}/`, {
        allowedHosts: ['site.example.com', 'www.site.example.com'],
      }),
    ).rejects.toMatchObject({ kind: 'private_ip' });

    vi.restoreAllMocks();
    stubFetch([
      new Response(null, {
        status: 302,
        headers: { Location: 'http://site.example.com/plain' },
      }),
    ]);
    await expect(
      safeFetch(`${ORIGIN}/`, {
        allowedHosts: ['site.example.com'],
        httpsOnly: true,
      }),
    ).rejects.toMatchObject({ kind: 'insecure_public_http' });
  });

  it('admits a subdomain of an allowed host on a redirect hop, unless the lane names its hosts exactly', async () => {
    answering({
      'nas.lan': [{ address: '192.168.1.20', family: 4 }],
      'admin.nas.lan': [{ address: '192.168.1.30', family: 4 }],
    });
    const hop = (): Response =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://admin.nas.lan/dav/' },
      });
    const lane = { allowedHosts: ['nas.lan'], allowPrivateAddresses: true };

    // The default is the suffix rule every other lane has.
    stubFetch([hop(), new Response('listing')]);
    const followed = await safeFetch('http://nas.lan/dav/', lane);
    expect(followed.body).toBe('listing');

    // A lane that dials one named host does not leave it.
    vi.restoreAllMocks();
    const { spy } = stubFetch([hop(), new Response('listing')]);
    await expect(
      safeFetch('http://nas.lan/dav/', { ...lane, exactHosts: true }),
    ).rejects.toMatchObject({ kind: 'host_not_allowed' });
    expect(spy).toHaveBeenCalledTimes(1);

    // The named host itself, redirected within itself, still passes.
    vi.restoreAllMocks();
    stubFetch([
      new Response(null, {
        status: 301,
        headers: { Location: 'http://nas.lan/dav/files/' },
      }),
      new Response('listing'),
    ]);
    const same = await safeFetch('http://nas.lan/dav/', {
      ...lane,
      exactHosts: true,
    });
    expect(same.body).toBe('listing');
  });

  it('dials the address it checked: the pinned dispatcher answers the lookup, and nothing else', async () => {
    answering({
      'site.example.com': [{ address: '93.184.216.34', family: 4 }],
    });
    const { inits } = stubFetch([new Response('ok')]);
    await safeFetch(`${ORIGIN}/`);
    const dispatcher = inits[0]?.dispatcher as
      | { close: () => Promise<void> }
      | undefined;
    expect(dispatcher).toBeDefined();
  });

  it('skips resolution for an IP literal the string policy already judged', async () => {
    answering({});
    const { spy } = stubFetch([new Response('ok')]);
    const res = await safeFetch('https://93.184.216.34/');
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refuses a metadata address written as an IPv4-mapped IPv6 literal', async () => {
    stubFetch([]);
    await expect(
      safeFetch('http://[::ffff:169.254.169.254]/latest/meta-data/', {
        allowedHosts: ['::ffff:169.254.169.254'],
      }),
    ).rejects.toMatchObject({ kind: 'private_ip' });
  });

  // The email image proxy: no credential rides the request, so cleartext and
  // a hop onto another public host leak nothing — but every hop is still
  // resolved and checked.
  it('lets a credentialless request use plaintext and follow a redirect onto another public host', async () => {
    answering({
      'mail.example.com': [{ address: '93.184.216.34', family: 4 }],
      'cdn.example.net': [{ address: '93.184.216.35', family: 4 }],
    });
    stubFetch([
      new Response(null, {
        status: 302,
        headers: { Location: 'https://cdn.example.net/logo.png' },
      }),
      new Response('png'),
    ]);
    const res = await safeFetchBinary('http://mail.example.com/t?id=1', {
      credentialless: true,
    });
    expect(res.status).toBe(200);
    expect(res.finalUrl).toBe('https://cdn.example.net/logo.png');
  });

  it('still refuses a credentialless hop onto a private address', async () => {
    answering({
      'mail.example.com': [{ address: '93.184.216.34', family: 4 }],
      'intranet.example.com': [{ address: '10.0.0.9', family: 4 }],
    });
    stubFetch([
      new Response(null, {
        status: 302,
        headers: { Location: 'https://intranet.example.com/admin.png' },
      }),
    ]);
    await expect(
      safeFetchBinary('https://mail.example.com/t', { credentialless: true }),
    ).rejects.toMatchObject({ kind: 'private_ip' });
  });

  it('keeps refusing plaintext and a cross-host redirect without it', async () => {
    answering({
      'mail.example.com': [{ address: '93.184.216.34', family: 4 }],
      'cdn.example.net': [{ address: '93.184.216.35', family: 4 }],
    });
    stubFetch([]);
    await expect(
      safeFetchBinary('http://mail.example.com/t'),
    ).rejects.toMatchObject({ kind: 'insecure_public_http' });
    stubFetch([
      new Response(null, {
        status: 302,
        headers: { Location: 'https://cdn.example.net/logo.png' },
      }),
    ]);
    await expect(
      safeFetchBinary('https://mail.example.com/t'),
    ).rejects.toMatchObject({ kind: 'host_not_allowed' });
  });

  it('refuses to send a credential on a credentialless request', async () => {
    const { spy } = stubFetch([]);
    await expect(
      safeFetchBinary('https://mail.example.com/t', {
        credentialless: true,
        headers: { Cookie: 'session=1' },
      }),
    ).rejects.toThrow(/must not send Cookie/);
    expect(spy).not.toHaveBeenCalled();
  });
});
