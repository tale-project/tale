import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SafeFetchError,
  safeFetchStream,
  setSafeFetchResolverForTests,
} from './safe-fetch';

/**
 * A guarded fetch whose body is handed on as it arrives: a remote file going
 * into the blob store is far too large to hold, and the reader that takes the
 * stream owns the cap. Everything but where the body ends up is the other
 * fetchers': the request, the redirects, the pinning and the words of a
 * refusal.
 */

const ORIGIN = 'https://files.example.com';

beforeEach(() => {
  setSafeFetchResolverForTests((hostname) =>
    hostname === 'files.example.com'
      ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
      : Promise.reject(new Error(`ENOTFOUND ${hostname}`)),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  setSafeFetchResolverForTests(null);
});

function answering(...responses: Response[]) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    const next = responses.shift();
    return next === undefined
      ? Promise.reject(new Error('unexpected extra fetch'))
      : Promise.resolve(next);
  });
}

async function readAll(body: ReadableStream<Uint8Array> | null) {
  if (body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe('lib/net/safe-fetch safeFetchStream', () => {
  it('hands the body over as a stream with the answer’s headers, and closes once', async () => {
    answering(
      new Response('hello world', {
        status: 200,
        headers: { 'Content-Length': '11', 'Content-Type': 'text/plain' },
      }),
    );
    const res = await safeFetchStream(`${ORIGIN}/a.txt`, {
      headers: { Authorization: 'Basic c2VjcmV0' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('11');
    expect(res.finalUrl).toBe(`${ORIGIN}/a.txt`);
    expect((await readAll(res.body)).toString('utf8')).toBe('hello world');
    await res.close();
    // A second close is a no-op, not a second teardown.
    await res.close();
  });

  it('frees the connection pool it made when it closes, and not before', async () => {
    const spy = answering(new Response('hello world'));
    const res = await safeFetchStream(`${ORIGIN}/a.txt`);
    const init = spy.mock.calls[0]?.[1] as
      | { dispatcher?: { destroyed: boolean } }
      | undefined;
    expect(init?.dispatcher).toBeDefined();
    expect(init?.dispatcher?.destroyed).toBe(false);
    await readAll(res.body);
    // Read to its end is not closed: the reader decides when it is done.
    expect(init?.dispatcher?.destroyed).toBe(false);
    await res.close();
    expect(init?.dispatcher?.destroyed).toBe(true);
  });

  it('carries the verb, body and headers of a request (PROPFIND over a stream)', async () => {
    const spy = answering(new Response('<x/>', { status: 207 }));
    const res = await safeFetchStream(`${ORIGIN}/dav/`, {
      method: 'PROPFIND',
      headers: { Depth: '0' },
      body: '<propfind/>',
    });
    await readAll(res.body);
    await res.close();
    const init = spy.mock.calls[0]?.[1];
    expect(init?.method).toBe('PROPFIND');
    expect(init?.body).toBe('<propfind/>');
  });

  it('refuses before any request what the other fetchers refuse, and leaves nothing open', async () => {
    const spy = answering();
    await expect(
      safeFetchStream('http://files.example.com/a.txt', {
        headers: { Authorization: 'Basic c2VjcmV0' },
      }),
    ).rejects.toMatchObject({ kind: 'insecure_public_http' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves to a private address, as the others do', async () => {
    setSafeFetchResolverForTests(() =>
      Promise.resolve([{ address: '10.0.0.7', family: 4 }]),
    );
    const error = await safeFetchStream(`${ORIGIN}/a.txt`).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error).toMatchObject({ kind: 'private_ip' });
  });

  it('admits a private address only when the caller says so', async () => {
    setSafeFetchResolverForTests(() =>
      Promise.resolve([{ address: '192.168.1.20', family: 4 }]),
    );
    answering(new Response('nas', { status: 200 }));
    const res = await safeFetchStream(`${ORIGIN}/a.txt`, {
      allowPrivateAddresses: true,
      allowedHosts: ['files.example.com'],
    });
    expect((await readAll(res.body)).toString('utf8')).toBe('nas');
    await res.close();
  });

  it('follows a redirect and re-checks the hop', async () => {
    answering(
      new Response(null, {
        status: 302,
        headers: { Location: `${ORIGIN}/moved.txt` },
      }),
      new Response('moved', { status: 200 }),
    );
    const res = await safeFetchStream(`${ORIGIN}/a.txt`);
    expect(res.finalUrl).toBe(`${ORIGIN}/moved.txt`);
    expect((await readAll(res.body)).toString('utf8')).toBe('moved');
    await res.close();
  });
});
