import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSafeFetchResolverForTests } from '../../../lib/net/safe-fetch.ts';
import type { WebdavSession } from './client.ts';
import { basicAuthorization } from './connection.ts';
import {
  listSubfolders,
  readFolderId,
  resolveById,
  webdavPropertiesProvider,
} from './folder_identity.ts';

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

interface Seen {
  method: string;
  depth: string | undefined;
  body: string;
}

/** A server answering each request with the next response, remembering what
 * it was asked. */
function server(...responses: Response[]) {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    seen.push({
      method: init?.method ?? 'GET',
      depth: headers.Depth,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    return next;
  });
  return seen;
}

interface Row {
  name: string;
  /** The XML of the id properties the server serves for it. */
  id?: string;
  file?: boolean;
}

/** `/Projects` and what it holds, in the order given, as a Nextcloud-style
 * server writes it. `parentId` is the id the folder itself carries. */
function listing(rows: Row[], parentId?: string, status = 207) {
  const entry = (href: string, folder: boolean, id: string | undefined) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${
      folder
        ? '<d:resourcetype><d:collection/></d:resourcetype>'
        : '<d:resourcetype/><d:getcontentlength>5</d:getcontentlength>'
    }${id ?? ''}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>${
      id === undefined
        ? '<d:propstat><d:prop><oc:fileid/><d:resource-id/><oc:id/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>'
        : ''
    }</d:response>`;
  const body = [
    entry('/Projects/', true, parentId),
    ...rows.map((row) =>
      entry(
        `/Projects/${encodeURIComponent(row.name)}${row.file === true ? '' : '/'}`,
        row.file !== true,
        row.id,
      ),
    ),
  ].join('');
  return new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${body}</d:multistatus>`,
    { status },
  );
}

const fileid = (value: number | string) => `<oc:fileid>${value}</oc:fileid>`;

describe('listSubfolders', () => {
  it('lists the direct folders by name with their ids, and leaves files and litter out [WDSRC-R31]', async () => {
    server(
      listing(
        [
          { name: 'Zeta', id: fileid(3) },
          { name: 'notes.txt', file: true, id: fileid(9) },
          { name: '@eaDir', id: fileid(8) },
          { name: '#recycle', id: fileid(7) },
          { name: '~$lock', id: fileid(6) },
          { name: 'alpha', id: fileid(1) },
          { name: 'Beta', id: fileid(2) },
        ],
        fileid(100),
      ),
    );
    const found = await listSubfolders(session, '/Projects');
    expect(found).toEqual({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: 'oc-fileid:100',
      folders: [
        { name: 'alpha', path: '/Projects/alpha', remoteId: 'oc-fileid:1' },
        { name: 'Beta', path: '/Projects/Beta', remoteId: 'oc-fileid:2' },
        { name: 'Zeta', path: '/Projects/Zeta', remoteId: 'oc-fileid:3' },
      ],
    });
    expect(found).not.toHaveProperty('reason');
  });

  it('says the id the server gives the folder itself, with its source, whatever it gives the folders in it [WDSRC-R30]', async () => {
    server(
      listing(
        [{ name: 'A', id: fileid(1) }],
        '<d:resource-id><d:href>urn:uuid:7</d:href></d:resource-id>',
      ),
      listing([{ name: 'A' }, { name: 'B' }], fileid(100)),
      listing([], fileid(100)),
    );
    expect(await listSubfolders(session, '/Projects')).toMatchObject({
      idSupport: 'provided',
      parentRemoteId: 'resource-id:urn:uuid:7',
    });
    expect(await listSubfolders(session, '/Projects')).toMatchObject({
      idSupport: 'none',
      reason: 'missing',
      parentRemoteId: 'oc-fileid:100',
    });
    expect(await listSubfolders(session, '/Projects')).toMatchObject({
      idSupport: 'provided',
      parentRemoteId: 'oc-fileid:100',
      folders: [],
    });
  });

  it('says the folder itself has no id when the server gives it none, or refused to be asked [WDSRC-R30]', async () => {
    server(
      listing([{ name: 'A', id: fileid(1) }]),
      new Response('', { status: 400 }),
      listing([{ name: 'A' }]),
    );
    const folderOnly = await listSubfolders(session, '/Projects');
    expect(folderOnly).toMatchObject({ idSupport: 'provided' });
    expect(folderOnly.parentRemoteId).toBeNull();
    const refused = await listSubfolders(session, '/Projects');
    expect(refused).toMatchObject({ idSupport: 'none', reason: 'unsupported' });
    expect(refused.parentRemoteId).toBeNull();
  });

  it('asks for the parent at Depth 1 with the id request, and for nothing but a listing [WDSRC-R31]', async () => {
    const seen = server(listing([{ name: 'Alpha', id: fileid(1) }]));
    await listSubfolders(session, '/Projects');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('PROPFIND');
    expect(seen[0]?.depth).toBe('1');
    expect(seen[0]?.body).toContain('<oc:fileid/>');
  });

  it('orders names that differ in case alone the same way every time [WDSRC-R31]', async () => {
    const rows = [
      { name: 'b', id: fileid(1) },
      { name: 'B', id: fileid(2) },
      { name: 'a', id: fileid(3) },
    ];
    server(listing(rows), listing([...rows].reverse()));
    const first = await listSubfolders(session, '/Projects');
    const second = await listSubfolders(session, '/Projects');
    expect(first.folders.map((folder) => folder.name)).toEqual(['a', 'B', 'b']);
    expect(second.folders).toEqual(first.folders);
  });

  it.each([
    [
      'every folder has its own id',
      [
        { name: 'A', id: fileid(1) },
        { name: 'B', id: fileid(2) },
      ],
      undefined,
      { idSupport: 'provided' },
    ],
    [
      'the server serves no id for anything',
      [{ name: 'A' }, { name: 'B' }],
      undefined,
      { idSupport: 'none', reason: 'unsupported' },
    ],
    [
      'only some folders have an id',
      [{ name: 'A', id: fileid(1) }, { name: 'B' }],
      undefined,
      { idSupport: 'none', reason: 'missing' },
    ],
    [
      'one folder has an id of three hundred digits, which counts as none',
      [
        { name: 'A', id: fileid(1) },
        { name: 'B', id: `<oc:fileid>${'9'.repeat(300)}</oc:fileid>` },
      ],
      undefined,
      { idSupport: 'none', reason: 'missing' },
    ],
    [
      'two folders share an id',
      [
        { name: 'A', id: fileid(1) },
        { name: 'B', id: fileid(1) },
      ],
      undefined,
      { idSupport: 'none', reason: 'duplicate' },
    ],
    [
      'the same number is served for two folders under different properties',
      [
        { name: 'A', id: fileid(1) },
        { name: 'B', id: '<oc:id>1</oc:id>' },
      ],
      undefined,
      { idSupport: 'provided' },
    ],
    [
      'the server serves the parent an id and its folders none',
      [{ name: 'A' }, { name: 'B' }],
      fileid(100),
      { idSupport: 'none', reason: 'missing' },
    ],
    [
      'an empty parent on a server that serves ids',
      [],
      fileid(100),
      { idSupport: 'provided' },
    ],
    [
      'an empty parent on a server that serves none',
      [],
      undefined,
      { idSupport: 'none', reason: 'unsupported' },
    ],
  ] as const)(
    'says whether the folders can be keyed by id: %s [WDSRC-R30]',
    async (_, rows, parentId, expected) => {
      server(listing([...rows], parentId));
      const found = await listSubfolders(session, '/Projects');
      expect(found).toMatchObject({ ...expected, truncated: false });
      expect(found.folders.map((folder) => folder.name)).toEqual(
        rows.map((row) => row.name),
      );
    },
  );

  it('keeps what ids the server gave, whatever the listing says of them [WDSRC-R30]', async () => {
    server(
      listing([
        { name: 'A', id: fileid(1) },
        { name: 'B', id: fileid(1) },
        { name: 'C' },
      ]),
    );
    const found = await listSubfolders(session, '/Projects');
    expect(found.idSupport).toBe('none');
    expect(found.folders.map((folder) => folder.remoteId)).toEqual([
      'oc-fileid:1',
      'oc-fileid:1',
      null,
    ]);
  });

  it.each([400, 403, 406, 409, 415, 422, 500, 501, 503])(
    'reads a server that refuses the id request as one with no ids, folders still listed [WDSRC-R28 WDSRC-R30]',
    async (status) => {
      const seen = server(
        new Response('', { status }),
        listing([{ name: 'A' }, { name: 'B' }]),
      );
      const found = await listSubfolders(session, '/Projects');
      expect(found).toEqual({
        idSupport: 'none',
        reason: 'unsupported',
        truncated: false,
        parentRemoteId: null,
        folders: [
          { name: 'A', path: '/Projects/A', remoteId: null },
          { name: 'B', path: '/Projects/B', remoteId: null },
        ],
      });
      expect(seen).toHaveLength(2);
    },
  );

  it('does not read a refusal as a folder without ids [WDSRC-R30]', async () => {
    server(new Response('', { status: 401 }));
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    server(new Response('', { status: 404 }));
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('cuts a parent past the listing bound at 10,000 and says so, where a sync would fail [WDSRC-R31]', async () => {
    const rows = Array.from({ length: 10_001 }, (_, index) => ({
      name: `p${String(index).padStart(5, '0')}`,
      id: fileid(index + 1),
    }));
    server(listing(rows));
    const found = await listSubfolders(session, '/Projects');
    expect(found.truncated).toBe(true);
    expect(found.folders).toHaveLength(10_000);
    expect(found.idSupport).toBe('provided');
  });

  it('says a listing is cut when the server says it cut it, as another Tale does at 1,000 entries [WDSRC-R31]', async () => {
    const answer = listing([
      { name: 'A', id: fileid(1) },
      { name: 'B', id: fileid(2) },
    ]);
    answer.headers.set('Tale-Truncated', '1');
    server(answer);
    const found = await listSubfolders(session, '/Projects');
    expect(found.truncated).toBe(true);
    expect(found.folders.map((folder) => folder.name)).toEqual(['A', 'B']);
    expect(found.idSupport).toBe('provided');
  });

  it('still refuses an answer past 8 MiB and a flood of empty entries, which a cut cannot make small [WDSRC-R31]', async () => {
    server(
      new Response(
        `<d:multistatus xmlns:d="DAV:">${' '.repeat(9 * 1024 * 1024)}</d:multistatus>`,
        { status: 207 },
      ),
      new Response(
        `<d:multistatus xmlns:d="DAV:">${'<d:response/>'.repeat(30_000)}</d:multistatus>`,
        { status: 207 },
      ),
    );
    for (const _ of [0, 1]) {
      await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
        code: 'LISTING_TOO_LARGE',
      });
    }
  });

  it('cuts an answer of 20,002 items, the folder itself counted, and refuses one of 20,003 [WDSRC-R31]', async () => {
    const children = (count: number) =>
      listing(
        Array.from({ length: count }, (_, index) => ({
          name: `p${String(index).padStart(5, '0')}`,
          id: fileid(index + 1),
        })),
      );
    server(children(20_001), children(20_002));
    const cut = await listSubfolders(session, '/Projects');
    expect(cut.truncated).toBe(true);
    expect(cut.folders).toHaveLength(10_000);
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'LISTING_TOO_LARGE',
    });
  });

  it('refuses an answer that is no listing, and one cut short, as the walk does [WDSRC-R6]', async () => {
    server(
      new Response('<html>DiskStation</html>', { status: 207 }),
      new Response(
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/Projects/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        { status: 207 },
      ),
    );
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'NOT_WEBDAV',
    });
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'SERVER_ERROR',
    });
  });

  it('refuses a file where a folder is listed [WDSRC-R6]', async () => {
    server(
      new Response(
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/Projects</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
        { status: 207 },
      ),
    );
    await expect(listSubfolders(session, '/Projects')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('readFolderId', () => {
  const one = (id: string | undefined, folder = true) =>
    new Response(
      `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/Projects/Alpha${folder ? '/' : ''}</d:href><d:propstat><d:prop>${
        folder
          ? '<d:resourcetype><d:collection/></d:resourcetype>'
          : '<d:resourcetype/>'
      }${id ?? ''}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      { status: 207 },
    );

  it('reads the id of one folder at Depth 0 [WDSRC-R27]', async () => {
    const seen = server(one(fileid(1234)));
    expect(await readFolderId(session, '/Projects/Alpha')).toBe(
      'oc-fileid:1234',
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.depth).toBe('0');
    expect(seen[0]?.body).toContain('<oc:fileid/>');
  });

  it('answers null for a folder the server gives no id, and for a server that refuses the request [WDSRC-R27]', async () => {
    server(one(undefined));
    expect(await readFolderId(session, '/Projects/Alpha')).toBeNull();
    server(new Response('', { status: 400 }), one(undefined));
    expect(await readFolderId(session, '/Projects/Alpha')).toBeNull();
  });

  it('fails for a folder that is gone, and for a path that is a file, never answering null [WDSRC-R27]', async () => {
    server(new Response('', { status: 404 }));
    await expect(readFolderId(session, '/Projects/Gone')).rejects.toMatchObject(
      { code: 'NOT_FOUND' },
    );
    server(one(fileid(5), false));
    await expect(
      readFolderId(session, '/Projects/Alpha'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('resolveById', () => {
  /** `Alpha` was renamed to `Alpha 2027` on the server and kept its id. */
  const renamed = () =>
    listing([
      { name: 'Alpha 2027', id: fileid(1234) },
      { name: 'Beta', id: fileid(1235) },
    ]);

  it('finds a folder by its id wherever its name is now [WDSRC-R32]', async () => {
    server(renamed());
    expect(await resolveById(session, '/Projects', 'oc-fileid:1234')).toEqual({
      name: 'Alpha 2027',
      path: '/Projects/Alpha 2027',
      remoteId: 'oc-fileid:1234',
    });
  });

  it('finds nothing when no folder has the id, and does not guess by name [WDSRC-R32]', async () => {
    server(renamed());
    expect(await resolveById(session, '/Projects', 'oc-fileid:99')).toBeNull();
    // The name a folder had, and the names two folders have now: each is a
    // name that could stand in for an id, and none of them is one.
    for (const name of ['Alpha', 'Alpha 2027', 'Beta']) {
      server(renamed());
      expect(await resolveById(session, '/Projects', name)).toBeNull();
    }
  });

  it('finds nothing when the server serves no ids, or gives two folders the id asked for [WDSRC-R32]', async () => {
    server(listing([{ name: 'Alpha' }, { name: 'Beta' }]));
    expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toBeNull();
    server(
      listing([
        { name: 'Alpha', id: fileid(1) },
        { name: 'Beta', id: fileid(1) },
      ]),
    );
    expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toBeNull();
    // Two folders share the id asked for, though a third has one of its own.
    server(
      listing([
        { name: 'Alpha', id: fileid(1) },
        { name: 'Beta', id: fileid(1) },
        { name: 'Gamma', id: fileid(2) },
      ]),
    );
    expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toBeNull();
  });

  it('finds the one folder that carries the id, though others carry none or repeat their own [WDSRC-R32]', async () => {
    server(listing([{ name: 'Alpha', id: fileid(1) }, { name: 'Beta' }]));
    expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toEqual({
      name: 'Alpha',
      path: '/Projects/Alpha',
      remoteId: 'oc-fileid:1',
    });
    server(
      listing([
        { name: 'Alpha', id: fileid(1) },
        { name: 'Beta', id: fileid(1) },
        { name: 'Gamma', id: fileid(2) },
      ]),
    );
    expect(
      await resolveById(session, '/Projects', 'oc-fileid:2'),
    ).toMatchObject({ name: 'Gamma' });
    // The listing as a whole is still no key: the verdict stays strict.
    server(listing([{ name: 'Alpha', id: fileid(1) }, { name: 'Beta' }]));
    expect(
      await webdavPropertiesProvider.listSubfolders(session, '/Projects'),
    ).toMatchObject({ idSupport: 'none', reason: 'missing' });
  });

  it('does not take an id of another source for the same value [WDSRC-R32]', async () => {
    server(listing([{ name: 'Alpha', id: '<oc:id>1234</oc:id>' }]));
    expect(
      await resolveById(session, '/Projects', 'oc-fileid:1234'),
    ).toBeNull();
  });

  it('fails the way a listing fails, never answering null for a parent it could not read [WDSRC-R32]', async () => {
    server(new Response('', { status: 404 }));
    await expect(
      resolveById(session, '/Projects', 'oc-fileid:1'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  describe('in a listing that was cut', () => {
    /** 10,001 folders, one past the bound, each with the id its place gives. */
    const crowded = () =>
      listing(
        Array.from({ length: 10_001 }, (_, index) => ({
          name: `p${String(index).padStart(5, '0')}`,
          id: fileid(index + 1),
        })),
      );

    it('finds a folder that is inside what was listed [WDSRC-R32]', async () => {
      server(crowded());
      expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toEqual({
        name: 'p00000',
        path: '/Projects/p00000',
        remoteId: 'oc-fileid:1',
      });
    });

    it('fails, and does not answer that no folder has the id, when the id is not inside what was listed [WDSRC-R32 WDSRC-R31]', async () => {
      server(crowded());
      await expect(
        resolveById(session, '/Projects', 'oc-fileid:10001'),
      ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
    });

    it('fails the same way when the server says it cut the listing [WDSRC-R32 WDSRC-R31]', async () => {
      const answer = listing([{ name: 'A', id: fileid(1) }]);
      answer.headers.set('Tale-Truncated', '1');
      server(answer);
      await expect(
        resolveById(session, '/Projects', 'oc-fileid:2'),
      ).rejects.toMatchObject({ code: 'LISTING_TOO_LARGE' });
    });

    it('still finds nothing, without a failure, in a cut listing that is not keyed by id [WDSRC-R32]', async () => {
      server(
        listing(
          Array.from({ length: 10_001 }, (_, index) => ({
            name: `p${String(index).padStart(5, '0')}`,
          })),
        ),
      );
      expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toBeNull();
    });

    it('does not believe an id in a cut listing where some folders have none [WDSRC-R32]', async () => {
      // A listing that was whole would answer the one folder with the id; a
      // cut one is believed only when every folder it holds has an id.
      server(
        listing(
          Array.from({ length: 10_001 }, (_, index) => ({
            name: `p${String(index).padStart(5, '0')}`,
            ...(index === 0 ? { id: fileid(1) } : {}),
          })),
        ),
      );
      expect(await resolveById(session, '/Projects', 'oc-fileid:1')).toBeNull();
    });
  });

  it('is what a caller holds behind the provider interface [WDSRC-R32]', async () => {
    server(
      renamed(),
      renamed(),
      new Response(
        `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/Projects/Beta/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>${fileid(1235)}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
        { status: 207 },
      ),
    );
    const listed = await webdavPropertiesProvider.listSubfolders(
      session,
      '/Projects',
    );
    expect(listed.folders.map((folder) => folder.name)).toEqual([
      'Alpha 2027',
      'Beta',
    ]);
    expect(
      await webdavPropertiesProvider.resolveById(
        session,
        '/Projects',
        'oc-fileid:1235',
      ),
    ).toMatchObject({ name: 'Beta' });
    expect(
      await webdavPropertiesProvider.readFolderId(session, '/Projects/Beta'),
    ).toBe('oc-fileid:1235');
  });
});
