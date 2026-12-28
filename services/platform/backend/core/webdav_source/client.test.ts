import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSafeFetchResolverForTests } from '../../../lib/net/safe-fetch.ts';
import {
  decodeSession,
  encodeSession,
  listFolder,
  openFile,
  probeConnection,
  readFolder,
  statEntry,
  walkTree,
  type WebdavSession,
} from './client.ts';
import { WebdavSourceError, basicAuthorization } from './connection.ts';
import { PROPFIND_BODY, PROPFIND_IDS_BODY } from './propfind.ts';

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

  it('carries the folder a project’s sync found for its run, and nothing else it was given [WDSRC-R35]', () => {
    const rooted: WebdavSession = {
      ...session,
      runId: 'run-1',
      root: {
        key: 'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1234',
        path: '/Projects/Alpha 2027',
      },
    };
    expect(decodeSession(encodeSession(rooted))).toEqual(rooted);
    // A root with no path, or no key, is no root.
    for (const root of [
      { key: 'k' },
      { path: '/p' },
      { key: '', path: '/p' },
    ]) {
      expect(() => decodeSession(JSON.stringify({ ...session, root }))).toThrow(
        'not readable',
      );
    }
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

  it('says a refused certificate by its cause code alone, and never the host, the address or the names the certificate holds [WDSRC-R39]', async () => {
    // Node's own text for a certificate made for another host names the host
    // that was asked for and every name the certificate holds. The sentence is
    // kept in the sync's row and read by everyone who can open its project.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(
          new Error(
            "Hostname/IP does not match certificate's altnames: Host: 192.168.1.20. is not in the cert's altnames: DNS:nas.corp.example, DNS:files.corp.example",
          ),
          { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
        ),
      }),
    );
    const error = await probeConnection(session).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: 'TLS_ERROR' });
    const sentence = String(error);
    expect(sentence).toContain('ERR_TLS_CERT_ALTNAME_INVALID');
    expect(sentence).toContain('not trusted');
    for (const secret of [
      '192.168.1.20',
      'nas.corp.example',
      'files.corp.example',
      'altnames:',
    ]) {
      expect(sentence).not.toContain(secret);
    }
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

describe('the most entries one folder may hold', () => {
  /** `/Shared` holding `count` files. */
  const crowded = (count: number) =>
    multistatus(
      '/Shared',
      Array.from({ length: count }, (_, index) => ({
        path: `/Shared/f${index}.txt`,
      })),
    );

  it('fails a folder of more than 10,000 entries in every read a sync makes, never answering the first 10,000 as the whole [WDSRC-R7]', async () => {
    server(crowded(10_001), crowded(10_001), crowded(10_001), crowded(10_001));
    await expect(readFolder(session, '/Shared')).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
    await expect(listFolder(session, '/Shared')).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
    await expect(
      listFolder(session, '/Shared', { ids: true }),
    ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
    await expect(walkTree(session, '/Shared')).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
  });

  it('cuts such a folder at 10,000 and says so only for a read that asks to be cut [WDSRC-R7 WDSRC-R31]', async () => {
    server(crowded(10_001));
    const cut = await readFolder(session, '/Shared', { truncate: true });
    expect(cut.truncated).toBe(true);
    expect(cut.children).toHaveLength(10_000);
    expect(cut.children[0]?.name).toBe('f0.txt');
    expect(cut.children[9_999]?.name).toBe('f9999.txt');
  });

  it('reads a folder of exactly 10,000 entries whole, cut or not [WDSRC-R7]', async () => {
    server(crowded(10_000), crowded(10_000));
    const whole = await readFolder(session, '/Shared', { truncate: true });
    expect(whole.truncated).toBe(false);
    expect(whole.children).toHaveLength(10_000);
    expect(await listFolder(session, '/Shared')).toHaveLength(10_000);
  });

  describe('a listing the server itself says it cut', () => {
    /** Tale's own WebDAV door lists at most 1,000 entries of a folder and
     * says so in a header, whatever the answer holds. */
    const cutByServer = (value = '1') => {
      const answer = multistatus('/Shared', [
        { path: '/Shared/a.txt' },
        { path: '/Shared/b.txt' },
      ]);
      answer.headers.set('Tale-Truncated', value);
      return answer;
    };

    it('fails every read a sync makes, as it fails a folder past the bound, and never answers the entries as the whole [WDSRC-R7]', async () => {
      server(cutByServer(), cutByServer(), cutByServer(), cutByServer());
      await expect(readFolder(session, '/Shared')).rejects.toMatchObject({
        code: 'LISTING_TOO_LARGE',
      });
      await expect(listFolder(session, '/Shared')).rejects.toMatchObject({
        code: 'LISTING_TOO_LARGE',
      });
      await expect(
        listFolder(session, '/Shared', { ids: true }),
      ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
      await expect(walkTree(session, '/Shared')).rejects.toMatchObject({
        code: 'LISTING_TOO_LARGE',
      });
    });

    it('hands the entries over, marked as cut, to a read that asks to be cut [WDSRC-R7 WDSRC-R31]', async () => {
      server(cutByServer(), cutByServer());
      for (const ids of [false, true]) {
        const cut = await readFolder(session, '/Shared', {
          ids,
          truncate: true,
        });
        expect(cut.truncated).toBe(true);
        expect(cut.children.map((entry) => entry.name)).toEqual([
          'a.txt',
          'b.txt',
        ]);
      }
    });

    it('reads the plain request that asks again after a refused id request just the same [WDSRC-R7 WDSRC-R28]', async () => {
      server(new Response('', { status: 400 }), cutByServer());
      const cut = await readFolder(session, '/Shared', {
        ids: true,
        truncate: true,
      });
      expect(cut.idsRefused).toBe(true);
      expect(cut.truncated).toBe(true);
    });

    it('reads a listing the server says it did not cut as whole [WDSRC-R7]', async () => {
      server(cutByServer('0'), multistatus('/Shared', [{ path: '/Shared/a' }]));
      expect(await listFolder(session, '/Shared')).toHaveLength(2);
      const whole = await readFolder(session, '/Shared', { truncate: true });
      expect(whole.truncated).toBe(false);
    });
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

describe('asking for the stable ids a server may serve', () => {
  /** A multistatus for `/Shared` and its folders, each with an `oc:fileid`
   * (none when `ids` is false), as Nextcloud writes it. */
  function withIds(ids = true) {
    const folder = (href: string, id: number) =>
      `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>${
        ids ? `<oc:fileid>${id}</oc:fileid>` : ''
      }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    return new Response(
      `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${folder('/Shared/', 1)}${folder('/Shared/Alpha/', 2)}</d:multistatus>`,
      { status: 207 },
    );
  }

  it('sends the request that names the id properties, once, and reads the ids [WDSRC-R28]', async () => {
    const seen = server(withIds());
    const read = await readFolder(session, '/Shared', { ids: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toBe(PROPFIND_IDS_BODY);
    expect(seen[0]?.headers.Depth).toBe('1');
    expect(read.idsRefused).toBe(false);
    expect(read.self.fileId).toBe('oc-fileid:1');
    expect(read.children.map((entry) => entry.fileId)).toEqual(['oc-fileid:2']);
  });

  it('reads the ids of a list and of a single entry when asked to [WDSRC-R28]', async () => {
    const seen = server(withIds(), withIds());
    const entries = await listFolder(session, '/Shared', { ids: true });
    expect(entries[0]?.fileId).toBe('oc-fileid:2');
    const entry = await statEntry(session, '/Shared', { ids: true });
    expect(entry.fileId).toBe('oc-fileid:1');
    expect(seen.map((request) => request.body)).toEqual([
      PROPFIND_IDS_BODY,
      PROPFIND_IDS_BODY,
    ]);
    expect(seen[1]?.headers.Depth).toBe('0');
  });

  it.each([400, 403, 406, 409, 413, 415, 422, 500, 501, 502, 503, 504])(
    'asks once more without the ids when the server answers the id request %i [WDSRC-R28]',
    async (status) => {
      const seen = server(new Response('no', { status }), withIds(false));
      const read = await readFolder(session, '/Shared', { ids: true });
      expect(seen.map((request) => request.body)).toEqual([
        PROPFIND_IDS_BODY,
        PROPFIND_BODY,
      ]);
      expect(seen[1]?.url).toBe(seen[0]?.url);
      expect(seen[1]?.headers.Depth).toBe(seen[0]?.headers.Depth);
      expect(read.idsRefused).toBe(true);
      expect(read.children.map((entry) => entry.name)).toEqual(['Alpha']);
      expect(read.children[0]).not.toHaveProperty('fileId');
    },
  );

  it.each([
    [200, 'NOT_WEBDAV'],
    [401, 'UNAUTHORIZED'],
    [404, 'NOT_FOUND'],
    [405, 'NOT_WEBDAV'],
    [410, 'NOT_FOUND'],
    [429, 'SERVER_ERROR'],
  ])(
    'does not ask again for %i, which the plain request would meet as well [WDSRC-R28]',
    async (status, code) => {
      const seen = server(new Response('no', { status }), withIds(false));
      await expect(
        readFolder(session, '/Shared', { ids: true }),
      ).rejects.toMatchObject({ code });
      expect(seen).toHaveLength(1);
    },
  );

  it('names a server error that both requests meet as the failure, after two requests and no more [WDSRC-R28]', async () => {
    const seen = server(
      new Response('', { status: 500 }),
      new Response('', { status: 500 }),
      withIds(false),
    );
    await expect(
      readFolder(session, '/Shared', { ids: true }),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(seen).toHaveLength(2);
  });

  it('asks only once more, and what the plain request says is the failure [WDSRC-R28]', async () => {
    const seen = server(
      new Response('', { status: 400 }),
      new Response('', { status: 403 }),
      withIds(false),
    );
    await expect(
      readFolder(session, '/Shared', { ids: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(seen).toHaveLength(2);
  });

  it('leaves a server that answers the id request with a 207 and no ids as one without ids, without a second request [WDSRC-R28]', async () => {
    const seen = server(withIds(false));
    const read = await readFolder(session, '/Shared', { ids: true });
    expect(seen).toHaveLength(1);
    expect(read.idsRefused).toBe(false);
    expect(read.self).not.toHaveProperty('fileId');
  });

  it('never sends the id request for what a sync reads: the probe, a listing, a stat or a walk [WDSRC-R29]', async () => {
    const seen = server(
      multistatus('/'),
      multistatus('/Shared', [{ path: '/Shared/a.txt' }]),
      multistatus('/Shared/a.txt', [], false),
      multistatus('/root', [{ path: '/root/sub', folder: true }]),
      multistatus('/root/sub', [{ path: '/root/sub/b.txt' }]),
    );
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await probeConnection(session);
    await listFolder(session, '/Shared');
    await statEntry(session, '/Shared/a.txt');
    await walkTree(session, '/root');
    expect(seen).toHaveLength(5);
    for (const request of seen) {
      expect(request.method).toBe('PROPFIND');
      expect(request.body).toBe(PROPFIND_BODY);
      // The body as a sync always sent it, written out: a change to the
      // constant itself changes what every sync asks of every server.
      expect(request.body).toBe(
        '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/></d:prop></d:propfind>',
      );
      expect(Object.keys(request.headers).sort()).toEqual([
        'Accept',
        'Authorization',
        'Content-Type',
        'Depth',
      ]);
      expect(request.headers).toMatchObject({
        Accept: 'application/xml, text/xml',
        Authorization: session.authorization,
        'Content-Type': 'application/xml; charset=utf-8',
      });
    }
    expect(seen.map((request) => request.headers.Depth)).toEqual([
      '0',
      '1',
      '0',
      '1',
      '1',
    ]);
    // Each request waits a minute for a NAS that spins its disks up.
    expect(
      timers.mock.calls.filter(([, delay]) => delay === 60_000),
    ).toHaveLength(5);
  });

  it('asks nothing of a server but PROPFIND, which changes nothing there [WDSRC-R28]', async () => {
    const seen = server(
      new Response('', { status: 400 }),
      withIds(false),
      withIds(),
    );
    await readFolder(session, '/Shared', { ids: true });
    await readFolder(session, '/Shared', { ids: true });
    expect(new Set(seen.map((request) => request.method))).toEqual(
      new Set(['PROPFIND']),
    );
  });

  it('refuses an entity bomb, an answer past 8 MiB and a flood of empty entries as it does without ids [WDSRC-R6]', async () => {
    let dtd = '<!ENTITY a0 "aaaaaaaaaa">';
    for (let layer = 1; layer <= 10; layer += 1) {
      dtd += `<!ENTITY a${layer} "${`&a${layer - 1};`.repeat(10)}">`;
    }
    server(
      new Response(
        `<?xml version="1.0"?><!DOCTYPE m [${dtd}]><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/Shared/&a10;</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><oc:fileid>&a10;</oc:fileid></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
        { status: 207 },
      ),
    );
    const started = Date.now();
    await expect(
      readFolder(session, '/Shared', { ids: true }),
    ).rejects.toBeInstanceOf(WebdavSourceError);
    expect(Date.now() - started).toBeLessThan(2_000);
    server(
      new Response(
        `<d:multistatus xmlns:d="DAV:">${' '.repeat(9 * 1024 * 1024)}</d:multistatus>`,
        { status: 207 },
      ),
    );
    await expect(
      readFolder(session, '/Shared', { ids: true }),
    ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
    server(
      new Response(
        `<d:multistatus xmlns:d="DAV:">${'<d:response/>'.repeat(30_000)}</d:multistatus>`,
        { status: 207 },
      ),
    );
    await expect(
      readFolder(session, '/Shared', { ids: true }),
    ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
  });

  it('reads only from the host the operator named, as the walk does [WDSRC-R3]', async () => {
    setSafeFetchResolverForTests(() =>
      Promise.resolve([{ address: '192.168.1.20', family: 4 }]),
    );
    const seen = server(withIds());
    await expect(
      readFolder({ ...session, baseUrl: 'https://nas.lan:5006' }, '/Shared', {
        ids: true,
      }),
    ).rejects.toMatchObject({ code: 'HOST_REFUSED' });
    expect(seen).toHaveLength(0);
    await readFolder(
      {
        ...session,
        baseUrl: 'https://nas.lan:5006',
        operatorAllowed: true,
      },
      '/Shared',
      { ids: true },
    );
    expect(seen[0]?.url).toBe('https://nas.lan:5006/Shared/');
  });

  it('refuses a path that leads out of the folder before any request [WDSRC-R3]', async () => {
    const seen = server();
    await expect(
      readFolder(session, '/Shared/../etc', { ids: true }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
    expect(seen).toHaveLength(0);
  });

  it('refuses a file where a folder is read, with the ids as without [WDSRC-R6]', async () => {
    server(multistatus('/Shared/a.txt', [], false));
    await expect(
      readFolder(session, '/Shared/a.txt', { ids: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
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
