import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSafeFetchResolverForTests } from '../../../lib/net/safe-fetch.ts';
import {
  decodeSession,
  encodeSession,
  listFolder,
  openFile,
  probeConnection,
  statEntry,
  walkTree,
  type WebdavSession,
} from './client.ts';
import { basicAuthorization } from './connection.ts';

const session: WebdavSession = {
  baseUrl: 'https://nas.example.com:5006',
  authorization: basicAuthorization('ada', 'secret'),
  operatorAllowed: false,
};

beforeEach(() => {
  setSafeFetchResolverForTests((hostname) =>
    hostname === 'nas.example.com'
      ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
      : Promise.reject(new Error(`ENOTFOUND ${hostname}`)),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  setSafeFetchResolverForTests(null);
});

interface Row {
  path: string;
  folder?: boolean;
  size?: number;
}

/** A multistatus for a folder and its children, in the shape Apache sends. */
function multistatus(self: string, children: Row[] = [], selfFolder = true) {
  const response = (row: Row) =>
    `<D:response><D:href>${row.path.split('/').map(encodeURIComponent).join('/')}${row.folder === true ? '/' : ''}</D:href><D:propstat><D:prop>${
      row.folder === true
        ? '<D:resourcetype><D:collection/></D:resourcetype>'
        : `<D:resourcetype/><D:getcontentlength>${row.size ?? 1}</D:getcontentlength><D:getlastmodified>Tue, 01 Dec 2026 09:30:00 GMT</D:getlastmodified>`
    }</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  return new Response(
    `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${[
      response({ path: self, folder: selfFolder }),
      ...children.map(response),
    ].join('')}</D:multistatus>`,
    { status: 207, headers: { 'Content-Type': 'application/xml' } },
  );
}

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A server answering each request with the next response, remembering what
 * it was asked. */
function server(...responses: Response[]) {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    seen.push({
      url:
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      method: init?.method ?? 'GET',
      headers: (init?.headers as Record<string, string>) ?? {},
      body: init?.body,
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    return next;
  });
  return seen;
}

describe('the session', () => {
  it('survives the trip through the sync engine as its opaque token', () => {
    expect(decodeSession(encodeSession(session))).toEqual(session);
  });

  it.each(['', 'not json', '{"baseUrl":"x"}', 'null'])(
    'refuses a token that is no session: %j',
    (token) => {
      expect(() => decodeSession(token)).toThrow('not readable');
    },
  );
});

describe('probeConnection', () => {
  it('lists the root with the credential and a Depth of 0', async () => {
    const seen = server(multistatus('/'));
    await probeConnection(session);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      url: 'https://nas.example.com:5006/',
      method: 'PROPFIND',
    });
    expect(seen[0]?.headers.Depth).toBe('0');
    expect(seen[0]?.headers.Authorization).toBe(session.authorization);
    expect(String(seen[0]?.body)).toContain('<d:propfind');
  });

  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [405, 'NOT_WEBDAV'],
    [501, 'NOT_WEBDAV'],
    [500, 'SERVER_ERROR'],
    [503, 'SERVER_ERROR'],
  ])('maps a %i answer to %s', async (status, code) => {
    server(new Response('', { status }));
    await expect(probeConnection(session)).rejects.toMatchObject({ code });
  });

  it('says that the DSM web page is not the WebDAV port', async () => {
    server(new Response('<html>DiskStation</html>', { status: 200 }));
    const error = await probeConnection(session).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: 'NOT_WEBDAV' });
    expect(String(error)).toContain('5006');
  });

  it('names a certificate the server cannot prove as a TLS failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('self signed certificate'), {
          code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        }),
      }),
    );
    await expect(probeConnection(session)).rejects.toMatchObject({
      code: 'TLS_ERROR',
    });
  });

  it('names a server nothing answers for as unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      }),
    );
    await expect(probeConnection(session)).rejects.toMatchObject({
      code: 'UNREACHABLE',
    });
  });

  it('never carries the credential in what it says', async () => {
    server(new Response('', { status: 401 }));
    const error = await probeConnection(session).catch(
      (caught: unknown) => caught,
    );
    expect(String(error)).not.toContain('secret');
    expect(String(error)).not.toContain(session.authorization);
  });
});

describe('the private network', () => {
  const lan: WebdavSession = {
    baseUrl: 'http://nas.lan:5005',
    authorization: session.authorization,
    operatorAllowed: false,
  };

  beforeEach(() => {
    setSafeFetchResolverForTests(() =>
      Promise.resolve([{ address: '192.168.1.20', family: 4 }]),
    );
  });

  it('is refused for a host the operator did not name, before any request', async () => {
    const seen = server();
    await expect(
      probeConnection({ ...lan, baseUrl: 'https://nas.lan:5006' }),
    ).rejects.toMatchObject({ code: 'HOST_REFUSED' });
    expect(seen).toHaveLength(0);
  });

  it('is reached, over plain http, once the operator named the host', async () => {
    const seen = server(multistatus('/'));
    await probeConnection({ ...lan, operatorAllowed: true });
    expect(seen[0]?.url).toBe('http://nas.lan:5005/');
  });

  it('does not follow a redirect to a subdomain of the named host', async () => {
    const seen = server(
      new Response(null, {
        status: 302,
        headers: { Location: 'http://admin.nas.lan:5005/dav/' },
      }),
      multistatus('/'),
    );
    await expect(
      probeConnection({ ...lan, operatorAllowed: true }),
    ).rejects.toMatchObject({ code: 'HOST_REFUSED' });
    expect(seen).toHaveLength(1);
  });

  it('never reaches the cloud metadata address, named or not', async () => {
    setSafeFetchResolverForTests(() =>
      Promise.resolve([{ address: '169.254.169.254', family: 4 }]),
    );
    const seen = server();
    await expect(
      probeConnection({ ...lan, operatorAllowed: true }),
    ).rejects.toMatchObject({ code: 'HOST_REFUSED' });
    expect(seen).toHaveLength(0);
  });
});

describe('what one listing may weigh', () => {
  it('refuses an answer past 8 MiB as too large for a listing, whatever it holds', async () => {
    server(
      new Response(
        `<D:multistatus xmlns:D="DAV:">${' '.repeat(9 * 1024 * 1024)}</D:multistatus>`,
        {
          status: 207,
        },
      ),
    );
    await expect(probeConnection(session)).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
  });

  it('refuses an answer of tiny empty entries, which cost far more to read than they weigh', async () => {
    server(
      new Response(
        `<D:multistatus xmlns:D="DAV:">${'<D:response/>'.repeat(30_000)}</D:multistatus>`,
        { status: 207 },
      ),
    );
    await expect(probeConnection(session)).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
  });

  it('reads a base with a space in it: the server writes the name in its answers, decoded or encoded', async () => {
    const shared: WebdavSession = {
      ...session,
      baseUrl: 'https://nas.example.com:5006/Gemeinsame%20Dateien',
    };
    const answer = (prefix: string) =>
      new Response(
        `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${prefix}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:response><D:href>${prefix}/Plan.pdf</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>5</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
        { status: 207 },
      );
    const seen = server(
      answer('/Gemeinsame%20Dateien'),
      answer('/Gemeinsame%20Dateien'),
      answer('/Gemeinsame Dateien'),
    );
    await probeConnection(shared);
    expect(seen[0]?.url).toBe(
      'https://nas.example.com:5006/Gemeinsame%20Dateien/',
    );
    for (const _ of [0, 1]) {
      const entries = await listFolder(shared, '/');
      expect(entries.map((entry) => entry.path)).toEqual(['/Plan.pdf']);
    }
  });
});

describe('listFolder and statEntry', () => {
  it('lists a folder one level down, with its trailing slash and an encoded path', async () => {
    const seen = server(
      multistatus('/Shared/Q1 #2', [
        { path: '/Shared/Q1 #2/plan.pdf', size: 10 },
        { path: '/Shared/Q1 #2/notes', folder: true },
      ]),
    );
    const entries = await listFolder(session, '/Shared/Q1 #2');
    expect(seen[0]?.url).toBe('https://nas.example.com:5006/Shared/Q1%20%232/');
    expect(seen[0]?.headers.Depth).toBe('1');
    expect(entries.map((entry) => [entry.name, entry.isCollection])).toEqual([
      ['plan.pdf', false],
      ['notes', true],
    ]);
  });

  it('refuses a file where a folder is listed', async () => {
    server(multistatus('/Shared/a.txt', [], false));
    await expect(listFolder(session, '/Shared/a.txt')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('reads one file’s properties at Depth 0 without a trailing slash', async () => {
    const seen = server(multistatus('/Shared/a.txt', [], false));
    const entry = await statEntry(session, '/Shared/a.txt');
    expect(seen[0]?.url).toBe('https://nas.example.com:5006/Shared/a.txt');
    expect(seen[0]?.headers.Depth).toBe('0');
    expect(entry.name).toBe('a.txt');
  });

  it('says a file is gone when the server answers 404', async () => {
    server(new Response('', { status: 404 }));
    await expect(statEntry(session, '/Shared/gone.txt')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('walkTree', () => {
  /** A tree: /root has a.txt and sub/; sub has b.txt and deep/; deep has c.txt. */
  function tree() {
    return server(
      multistatus('/root', [
        { path: '/root/a.txt' },
        { path: '/root/sub', folder: true },
      ]),
      multistatus('/root/sub', [
        { path: '/root/sub/b.txt' },
        { path: '/root/sub/deep', folder: true },
      ]),
      multistatus('/root/sub/deep', [{ path: '/root/sub/deep/c.txt' }]),
    );
  }

  it('returns every file below the root with its path relative to it', async () => {
    tree();
    const files = await walkTree(session, '/root');
    expect(files.map((file) => file.relativePath)).toEqual([
      'a.txt',
      'sub/b.txt',
      'sub/deep/c.txt',
    ]);
    expect(files[2]?.entry.path).toBe('/root/sub/deep/c.txt');
  });

  it('does not descend past the depth cap', async () => {
    server(
      multistatus('/root', [
        { path: '/root/a.txt' },
        { path: '/root/sub', folder: true },
      ]),
    );
    const files = await walkTree(session, '/root', { maxDepth: 0 });
    expect(files.map((file) => file.relativePath)).toEqual(['a.txt']);
  });

  it('fails, rather than return a short list, past the file cap [WDSRC-R7]', async () => {
    tree();
    await expect(
      walkTree(session, '/root', { maxFiles: 2 }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_FILES' });
  });

  it('fails past the folder cap', async () => {
    tree();
    await expect(
      walkTree(session, '/root', { maxFolders: 1 }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_FILES' });
  });

  it('fails a walk that has used up its time, rather than return what it had read', async () => {
    tree();
    await expect(
      walkTree(session, '/root', { maxMs: 0 }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_FILES' });
  });

  it('fails the whole walk when one folder cannot be read', async () => {
    server(
      multistatus('/root', [{ path: '/root/sub', folder: true }]),
      new Response('', { status: 500 }),
    );
    await expect(walkTree(session, '/root')).rejects.toMatchObject({
      code: 'SERVER_ERROR',
    });
  });
});

describe('openFile', () => {
  it('streams a file with the credential and hands its headers over', async () => {
    const seen = server(
      new Response('file bytes', {
        status: 200,
        headers: { 'Content-Length': '10', 'Content-Type': 'text/plain' },
      }),
    );
    const opened = await openFile(session, '/Shared/Q1 #2/plan.txt', {
      timeoutMs: 5_000,
    });
    expect(seen[0]).toMatchObject({
      url: 'https://nas.example.com:5006/Shared/Q1%20%232/plan.txt',
      method: 'GET',
    });
    expect(seen[0]?.headers.Authorization).toBe(session.authorization);
    expect(opened.headers.get('content-length')).toBe('10');
    const text = await new Response(opened.body).text();
    expect(text).toBe('file bytes');
    await opened.close();
  });

  it('refuses plain http to a public host, as the listing does', async () => {
    const seen = server();
    await expect(
      openFile(
        { ...session, baseUrl: 'http://nas.example.com:5005' },
        '/a.txt',
        { timeoutMs: 5_000 },
      ),
    ).rejects.toMatchObject({ code: 'HOST_REFUSED' });
    expect(seen).toHaveLength(0);
  });
});
