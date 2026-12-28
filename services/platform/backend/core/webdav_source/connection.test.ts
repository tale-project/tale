import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { canonicalExternalKey } from '../../../lib/shared/utils/external-key.ts';
import { PROJECT_EXTERNAL_ITEM_ID_MAX } from '../../domains/projects/service.ts';
import {
  WebdavSourceError,
  baseName,
  basicAuthorization,
  checkWebdavSourceHost,
  folderItemId,
  folderKey,
  folderScope,
  isFolderItemId,
  normalizeBaseUrl,
  normalizeRemotePath,
  parentPath,
  parseFolderItemId,
  parseWebdavItemId,
  remoteUrl,
  sameRemotePath,
  webdavItemId,
  webdavSourceHosts,
} from './connection.ts';
import { readMultistatus } from './propfind.ts';

describe('normalizeBaseUrl', () => {
  it('gives one identity to every spelling of a server', () => {
    const spellings = [
      'https://NAS.example.com:5006',
      'https://nas.example.com:5006/',
      '  https://nas.example.com:5006//  ',
      'https://nas.example.com:5006/?x=1#frag',
    ];
    for (const spelling of spellings) {
      expect(normalizeBaseUrl(spelling)).toBe('https://nas.example.com:5006');
    }
  });

  it('drops a default port and keeps the path prefix a server mounts its files under', () => {
    expect(normalizeBaseUrl('https://cloud.example.com:443/')).toBe(
      'https://cloud.example.com',
    );
    expect(
      normalizeBaseUrl('https://cloud.example.com/remote.php/dav/files/ada/'),
    ).toBe('https://cloud.example.com/remote.php/dav/files/ada');
  });

  it.each([
    ['', 'Enter the server address'],
    ['   ', 'Enter the server address'],
    ['nas.example.com', 'not a valid URL'],
    ['ftp://nas.example.com', 'must start with https://'],
    ['https://ada:secret@nas.example.com', 'Leave the user name and password'],
    [`https://nas.example.com/${'a'.repeat(2_100)}`, 'too long'],
  ])('refuses %j', (raw, sentence) => {
    expect(() => normalizeBaseUrl(raw)).toThrow(WebdavSourceError);
    expect(() => normalizeBaseUrl(raw)).toThrow(sentence);
  });
});

describe('remote paths', () => {
  it('normalizes to a rooted path with no trailing slash', () => {
    expect(normalizeRemotePath('Docs//2026/')).toBe('/Docs/2026');
    expect(normalizeRemotePath('')).toBe('/');
    expect(normalizeRemotePath('/')).toBe('/');
  });

  it.each(['/a/../b', '..', '/a/./b', '/a\\b'])(
    'refuses a path that leaves the connected folder: %j',
    (raw) => {
      expect(() => normalizeRemotePath(raw)).toThrow(WebdavSourceError);
    },
  );

  it('keeps the server’s own Unicode spelling and compares composed', () => {
    const composed = '/Zürich/Bericht.pdf';
    const decomposed = composed.normalize('NFD');
    expect(normalizeRemotePath(decomposed)).toBe(decomposed);
    expect(normalizeRemotePath(decomposed)).not.toBe(composed);
    expect(sameRemotePath(decomposed, composed)).toBe(true);
    expect(sameRemotePath('/a', '/b')).toBe(false);
  });

  it('names parents and base names', () => {
    expect(parentPath('/a/b/c.pdf')).toBe('/a/b');
    expect(parentPath('/a')).toBe('/');
    expect(parentPath('/')).toBe('/');
    expect(baseName('/a/b/c.pdf')).toBe('c.pdf');
    expect(baseName('/')).toBe('');
  });

  it('builds a request URL with every segment encoded', () => {
    expect(remoteUrl('https://nas:5006', '/Shared/Q1 #2/ä?.pdf')).toBe(
      'https://nas:5006/Shared/Q1%20%232/%C3%A4%3F.pdf',
    );
    expect(remoteUrl('https://nas:5006', '/Shared', { collection: true })).toBe(
      'https://nas:5006/Shared/',
    );
    expect(remoteUrl('https://nas:5006', '/', { collection: true })).toBe(
      'https://nas:5006/',
    );
    expect(remoteUrl('https://cloud/remote.php/dav/files/ada', '/Docs')).toBe(
      'https://cloud/remote.php/dav/files/ada/Docs',
    );
  });
});

describe('item ids [WDSRC-R11]', () => {
  it('names the server and the path, so two servers never collide', () => {
    const a = webdavItemId('https://nas-a:5006', '/Shared/plan.pdf');
    const b = webdavItemId('https://nas-b:5006', '/Shared/plan.pdf');
    expect(a).not.toBe(b);
    expect(a).toBe('webdav:https://nas-a:5006#/Shared/plan.pdf');
  });

  it('round-trips a path that itself holds a #', () => {
    const id = webdavItemId('https://nas:5006', '/Q1/offer #3.pdf');
    expect(parseWebdavItemId(id)).toEqual({
      baseUrl: 'https://nas:5006',
      path: '/Q1/offer #3.pdf',
    });
  });

  it.each([
    '',
    'onedrive:123',
    'webdav:#/a',
    'webdav:https://nas',
    'webdav:x#a',
  ])('does not read %j as one of its own', (id) => {
    expect(parseWebdavItemId(id)).toBeNull();
  });
});

describe('folder keys [WDSRC-R33]', () => {
  const base = 'https://nas.example.com:5006';
  const parent = 'oc-fileid:100';
  const scopeOf = (args: Partial<Parameters<typeof folderScope>[0]> = {}) =>
    folderScope({
      memberId: 'user_ada',
      parentRemoteId: parent,
      normalizedBase: base,
      ...args,
    });
  const digest = (text: string) =>
    createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);

  it('is 16 hex digits of the digest of the member and the folder the folders are listed in [WDSRC-R33]', () => {
    expect(scopeOf()).toBe('8d8127cc143d8dca');
    expect(scopeOf()).toBe(digest('user_ada\noc-fileid:100'));
  });

  it("is made of the parent folder's id, never of the address, when the server gives the parent one [WDSRC-R33]", () => {
    // The same server reached at its IP address, later by its host name.
    for (const normalizedBase of [
      'https://192.168.1.20:5006',
      'https://nas.example.com',
      'https://nas.example.com/remote.php/dav/files/ada',
    ]) {
      expect(scopeOf({ normalizedBase })).toBe(scopeOf());
    }
  });

  it('turns to the connection’s canonical address only when the server gives the parent no id [WDSRC-R33]', () => {
    const fallback = scopeOf({ parentRemoteId: null });
    expect(fallback).toBe('a58f62f6bac3e267');
    expect(fallback).toBe(digest(`user_ada\nbase:${base}`));
    expect(fallback).not.toBe(scopeOf());
    expect(
      scopeOf({
        parentRemoteId: null,
        normalizedBase: 'https://192.168.1.20:5006',
      }),
    ).not.toBe(fallback);
  });

  it('gives two members, and two parent folders, two scopes [WDSRC-R33]', () => {
    expect(scopeOf({ memberId: 'user_noah' })).toBe('3d78457f117c31c4');
    expect(scopeOf({ memberId: 'user_noah' })).not.toBe(scopeOf());
    expect(scopeOf({ parentRemoteId: 'oc-fileid:101' })).not.toBe(scopeOf());
    // The source rides in the id: another property for the same number is
    // another folder.
    expect(scopeOf({ parentRemoteId: 'oc-id:100' })).not.toBe(scopeOf());
    // The member and the place cannot run into each other: a letter moved
    // across the line break between them is another scope.
    expect(
      scopeOf({ memberId: 'user_ad', parentRemoteId: 'aoc-fileid:100' }),
    ).not.toBe(scopeOf());
  });

  it.each([
    ['a member that is blank', { memberId: '  ' }, 'user id of one member'],
    ['no member', { memberId: '' }, 'user id of one member'],
    [
      'a member with a line break, which would blur the member and the place',
      { memberId: 'user_ada\noc-fileid:100' },
      'user id of one member',
    ],
    [
      'a blank parent id, which every server would give alike',
      { parentRemoteId: ' ' },
      "parent folder's own id",
    ],
    [
      'an address in another spelling, which would give one server two scopes',
      { parentRemoteId: null, normalizedBase: 'HTTPS://NAS.example.com:5006/' },
      'canonical address',
    ],
  ])('refuses %s [WDSRC-R33]', (_, args, sentence) => {
    expect(() => scopeOf(args)).toThrow(sentence);
  });

  it('does not look at the address when the parent has an id of its own [WDSRC-R33]', () => {
    expect(() => scopeOf({ normalizedBase: 'not an address' })).not.toThrow();
  });

  it("names the scope and the folder's id, and nothing of its server, path or name [WDSRC-R33]", () => {
    const key = folderKey(scopeOf(), 'oc-fileid:1234');
    expect(key).toBe('webdav-folder:8d8127cc143d8dca#oc-fileid%3A1234');
    // Alpha, in /Projects on nas.example.com:5006, for user_ada.
    for (const shown of [
      'nas',
      'example',
      '5006',
      'https',
      'Projects',
      'Alpha',
      'user_ada',
    ]) {
      expect(key).not.toContain(shown);
    }
    // A server that serves the id as a URI has it written whole, so that the
    // key reads back to one id.
    expect(folderKey(scopeOf(), 'resource-id:urn:uuid:7/8 9#0')).toBe(
      'webdav-folder:8d8127cc143d8dca#resource-id%3Aurn%3Auuid%3A7%2F8%209%230',
    );
  });

  it('stays the same when the folder, its parent or the server is renamed or moved, and differs for another folder, parent or member [WDSRC-R33]', () => {
    // Nothing of a path, a name or an address is among what makes a key: the
    // member, the id of the parent and the id of the folder are.
    const key = folderKey(scopeOf(), 'oc-fileid:1234');
    expect(
      folderKey(
        scopeOf({ normalizedBase: 'https://192.168.1.20' }),
        'oc-fileid:1234',
      ),
    ).toBe(key);
    expect(folderKey(scopeOf(), 'oc-fileid:1235')).not.toBe(key);
    expect(
      folderKey(scopeOf({ memberId: 'user_noah' }), 'oc-fileid:1234'),
    ).not.toBe(key);
    expect(
      folderKey(scopeOf({ parentRemoteId: 'oc-fileid:101' }), 'oc-fileid:1234'),
    ).not.toBe(key);
    // The source rides in the id: a server that moves from one property to
    // another does not hand out one key for two folders.
    expect(folderKey(scopeOf(), 'oc-id:1234')).not.toBe(key);
  });

  it('is the form a project stores a key in, whatever the id is made of [WDSRC-R33]', () => {
    for (const id of [
      'oc-fileid:1234',
      'oc-id:Zürich ',
      'resource-id:é日 #?',
    ]) {
      const key = folderKey(scopeOf(), id);
      expect(canonicalExternalKey(key)).toBe(key);
      expect(key).toMatch(/^webdav-folder:[0-9a-f]{16}#[\x21-\x7e]+$/);
    }
  });

  it('is never longer than a project can store, for the longest id a server can give, and refuses rather than cuts [WDSRC-R33]', () => {
    // What a project stores of its outside identity is the project's own cap,
    // read from where the project keeps it: a key built on a copy of the
    // number would be refused by the project, or by this, the day it moves.
    const cap = PROJECT_EXTERNAL_ITEM_ID_MAX;
    // The longest id the reader takes: 200 characters as a key writes them,
    // under the longest source, made of the character that grows the most
    // among those a URI holds.
    const longest = `<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:resource-id><d:href>${':'.repeat(66)}ab</d:href></d:resource-id></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const read = readMultistatus(
      `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/x/</d:href></d:response><d:response><d:href>/x/sub/</d:href>${longest}</d:response></d:multistatus>`,
      { basePath: '', requestPath: '/x', maxChildren: 10 },
    );
    const id = read.children[0]?.fileId;
    expect(id).toBe(`resource-id:${':'.repeat(66)}ab`);
    expect(folderKey(scopeOf(), id ?? '').length).toBeLessThan(cap);
    // And a hand-made id that fills what is left of the cap is the last one
    // taken.
    const room = cap - (folderKey(scopeOf(), 'i').length - 1);
    expect(folderKey(scopeOf(), 'i'.repeat(room))).toHaveLength(cap);
    expect(() => folderKey(scopeOf(), 'i'.repeat(room + 1))).toThrow(
      'too long to name a project by',
    );
  });

  it('refuses a scope that is none, an id that is none and an id that is broken text [WDSRC-R33]', () => {
    for (const scope of [
      '',
      base,
      '8D8127CC143D8DCA',
      '8d8127cc143d8dc',
      '8d8127cc143d8dca0',
    ]) {
      expect(() => folderKey(scope, 'oc-fileid:1')).toThrow('needs the scope');
    }
    // Every folder without an id would be keyed alike.
    expect(() => folderKey(scopeOf(), '')).toThrow('needs the folder');
    expect(() => folderKey(scopeOf(), '   ')).toThrow('needs the folder');
    expect(() => folderKey(scopeOf(), 'oc-fileid:1\ud834')).toThrow(
      'well-formed',
    );
  });
});

describe('the id of a file of a project’s sync [WDSRC-R35]', () => {
  const key = folderKey(
    folderScope({
      memberId: 'user_ada',
      parentRemoteId: 'oc-fileid:100',
      normalizedBase: 'https://nas.example.com:5006',
    }),
    'oc-fileid:1234',
  );

  it('is the folder’s key and the path below the folder, each segment encoded [WDSRC-R35]', () => {
    expect(folderItemId(key)).toBe(key);
    expect(folderItemId(key, ['2026', 'Q1', 'plan.pdf'])).toBe(
      `${key}/2026/Q1/plan.pdf`,
    );
    expect(folderItemId(key, ['offer #3 (final)?.pdf', '100%', 'é'])).toBe(
      `${key}/offer%20%233%20(final)%3F.pdf/100%25/%C3%A9`,
    );
  });

  it('holds no address, no name of the folder and no ancestor of it [WDSRC-R35]', () => {
    const id = folderItemId(key, ['plan.pdf']);
    expect(id).toBe(`${key}/plan.pdf`);
    for (const named of ['nas.example.com', 'Projects', 'Alpha', 'https']) {
      expect(id).not.toContain(named);
    }
    // The same folder reached at another address has the same key where the
    // server gives its parent an id, so the file has the same id: only the key
    // and what is below the folder are in it.
    const atAnotherAddress = folderKey(
      folderScope({
        memberId: 'user_ada',
        parentRemoteId: 'oc-fileid:100',
        normalizedBase: 'https://nas.example.org',
      }),
      'oc-fileid:1234',
    );
    expect(folderItemId(atAnotherAddress, ['plan.pdf'])).toBe(id);
  });

  it('reads back the key and the segments it was made of, whatever they hold [WDSRC-R35]', () => {
    for (const segments of [
      [],
      ['plan.pdf'],
      ['2026', 'Q1', 'plan.pdf'],
      ['offer #3 (final)?.pdf', '100%', '日本語', 'a b'],
      ['%2F', '%41', '..a', 'a..', '...'],
    ]) {
      expect(parseFolderItemId(folderItemId(key, segments))).toEqual({
        key,
        segments,
      });
    }
  });

  it('keeps a name that looks like an escape as that name, not as what it would decode to [WDSRC-R35]', () => {
    const id = folderItemId(key, ['%2e%2e']);
    expect(id).toBe(`${key}/%252e%252e`);
    expect(parseFolderItemId(id)?.segments).toEqual(['%2e%2e']);
  });

  it('is told from a path id of a library sync, and from an id that is no id of its own [WDSRC-R35]', () => {
    expect(isFolderItemId(key)).toBe(true);
    expect(isFolderItemId(`${key}/a.pdf`)).toBe(true);
    expect(isFolderItemId(webdavItemId('https://nas:5006', '/a.pdf'))).toBe(
      false,
    );
    expect(parseWebdavItemId(`${key}/a.pdf`)).toBeNull();
    expect(
      parseFolderItemId(webdavItemId('https://nas:5006', '/a')),
    ).toBeNull();
    expect(parseFolderItemId('')).toBeNull();
  });

  it.each([
    ['a key with no scope', 'webdav-folder:#oc-fileid%3A1'],
    [
      'a scope that is no digest',
      'webdav-folder:ZZZZZZZZZZZZZZZZ#oc-fileid%3A1',
    ],
    ['a key with no id', 'webdav-folder:8d8127cc143d8dca#'],
    ['a key with no #', 'webdav-folder:8d8127cc143d8dca'],
    ['an empty segment', `${key}//a.pdf`],
    ['a trailing slash', `${key}/a.pdf/`],
    ['a step to the parent', `${key}/../a.pdf`],
    ['a step to the parent, written as an escape', `${key}/%2e%2e/a.pdf`],
    ['a step to the folder itself', `${key}/./a.pdf`],
    ['a slash written as an escape', `${key}/a%2Fb`],
    ['an escape that is no text', `${key}/%E0%A4%A`],
  ])(
    'does not read %s as an id of a project’s file [WDSRC-R35]',
    (_what, id) => {
      expect(parseFolderItemId(id)).toBeNull();
    },
  );

  it('refuses to make an id from what is no key, or from a segment that is not one level [WDSRC-R35]', () => {
    expect(() => folderItemId('webdav:https://nas#/a')).toThrow(
      'needs the key',
    );
    expect(() => folderItemId(`${key}/a`)).toThrow('needs the key');
    for (const segment of ['', '.', '..', 'a/b']) {
      expect(() => folderItemId(key, [segment])).toThrow('no empty');
    }
  });
});

describe('basicAuthorization', () => {
  it('encodes user name and password as UTF-8 (RFC 7617)', () => {
    expect(basicAuthorization('ada', 'p:ss')).toBe(
      `Basic ${Buffer.from('ada:p:ss').toString('base64')}`,
    );
    expect(basicAuthorization('jürg', 'ä')).toBe(
      `Basic ${Buffer.from('jürg:ä', 'utf8').toString('base64')}`,
    );
  });
});

describe('the hosts a deployment lets members connect to [WDSRC-R3]', () => {
  const env = (value: string | undefined): NodeJS.ProcessEnv =>
    value === undefined ? {} : { TALE_WEBDAV_SOURCE_HOSTS: value };

  it('reads the operator’s list, however it is separated', () => {
    expect(
      webdavSourceHosts(env('NAS.lan, 192.168.1.20;  [fd00::5]\n10.0.0.9.')),
    ).toEqual(['nas.lan', '192.168.1.20', 'fd00::5', '10.0.0.9']);
    expect(webdavSourceHosts(env(undefined))).toEqual([]);
    expect(webdavSourceHosts(env(''))).toEqual([]);
  });

  it('lets a member connect to a public host over https', () => {
    expect(
      checkWebdavSourceHost('https://nas.example.com:5006', env(undefined)),
    ).toEqual({ host: 'nas.example.com', operatorAllowed: false });
  });

  it('refuses plain http to a public host, and says who can allow it', () => {
    expect(() =>
      checkWebdavSourceHost('http://nas.example.com:5005', env(undefined)),
    ).toThrow(/https:\/\/.*TALE_WEBDAV_SOURCE_HOSTS/s);
  });

  it.each([
    'https://192.168.1.20:5006',
    'https://10.0.0.5',
    'https://127.0.0.1:5006',
    'https://localhost:5006',
    'https://diskstation.local:5006',
    'https://[fd00::5]:5006',
  ])('refuses a private-network host nobody named: %s', (url) => {
    expect(() => checkWebdavSourceHost(url, env(undefined))).toThrow(
      /private network.*TALE_WEBDAV_SOURCE_HOSTS/s,
    );
  });

  it('admits a private host the operator named — plain http too', () => {
    expect(
      checkWebdavSourceHost('http://192.168.1.20:5005', env('192.168.1.20')),
    ).toEqual({ host: '192.168.1.20', operatorAllowed: true });
    expect(
      checkWebdavSourceHost('https://[fd00::5]:5006', env('fd00::5')),
    ).toEqual({ host: 'fd00::5', operatorAllowed: true });
  });

  it('names a host exactly: its neighbour on the network is not admitted', () => {
    expect(() =>
      checkWebdavSourceHost('http://192.168.1.21:5005', env('192.168.1.20')),
    ).toThrow(WebdavSourceError);
  });

  it.each([
    'https://169.254.169.254',
    'https://metadata.google.internal',
    'http://[fd00:ec2::254]',
  ])('never admits a cloud metadata service, named or not: %s', (url) => {
    const named = new URL(url).hostname.replace(/^\[|\]$/g, '');
    expect(() => checkWebdavSourceHost(url, env(named))).toThrow(
      /metadata service/,
    );
  });

  it.each([
    'http://169.254.1.1',
    'http://0.0.0.0:5005',
    'http://0.1.2.3',
    'http://224.0.0.1',
    'http://[fe80::1]',
    'http://[::]',
    'http://[::ffff:169.254.1.1]',
  ])(
    'never admits a link-local, reserved or "this network" address, named or not: %s',
    (url) => {
      const named = new URL(url).hostname.replace(/^\[|\]$/g, '');
      expect(() => checkWebdavSourceHost(url, env(named))).toThrow(
        /link-local, reserved/,
      );
      expect(() => checkWebdavSourceHost(url, env(undefined))).toThrow(
        WebdavSourceError,
      );
    },
  );

  it('admits a loopback address only when the operator named it', () => {
    // Where a test server sits; the container's firewall never opens it, so
    // this is the application's own gate and the operator's to open.
    expect(() =>
      checkWebdavSourceHost('http://127.0.0.1:5005', env(undefined)),
    ).toThrow(/private network/);
    expect(
      checkWebdavSourceHost('http://127.0.0.1:5005', env('127.0.0.1')),
    ).toEqual({ host: '127.0.0.1', operatorAllowed: true });
  });
});
