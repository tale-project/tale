import { describe, expect, it } from 'vitest';

import { PROJECT_EXTERNAL_ITEM_ID_MAX } from '../../domains/projects/service.ts';
import {
  WebdavSourceError,
  baseName,
  basicAuthorization,
  checkWebdavSourceHost,
  folderKey,
  normalizeBaseUrl,
  normalizeRemotePath,
  parentPath,
  parseWebdavItemId,
  remoteUrl,
  sameRemotePath,
  webdavItemId,
  webdavSourceHosts,
} from './connection.ts';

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

  it("names the server and the folder's id, and nothing of its path [WDSRC-R33]", () => {
    expect(folderKey(base, 'oc-fileid:1234')).toBe(
      'webdav-folder:https://nas.example.com:5006#oc-fileid:1234',
    );
    expect(folderKey(`${base}/remote.php/dav/files/ada`, 'oc-fileid:7')).toBe(
      'webdav-folder:https://nas.example.com:5006/remote.php/dav/files/ada#oc-fileid:7',
    );
  });

  it('gives one key to every spelling of a server, and another to another server or another id [WDSRC-R33]', () => {
    const key = folderKey(base, 'oc-fileid:1');
    for (const spelling of [
      'HTTPS://NAS.example.com:5006/',
      '  https://nas.example.com:5006//  ',
    ]) {
      expect(folderKey(spelling, 'oc-fileid:1')).toBe(key);
    }
    expect(folderKey('https://other.example.com:5006', 'oc-fileid:1')).not.toBe(
      key,
    );
    expect(folderKey(base, 'oc-fileid:2')).not.toBe(key);
    // The source rides in the id: a server that moves from one property to
    // another does not hand out one key for two folders.
    expect(folderKey(base, 'oc-id:1')).not.toBe(key);
  });

  it('is never longer than a project can store, and refuses rather than cuts [WDSRC-R33]', () => {
    // What a project stores of its outside identity is the project's own cap,
    // read from where the project keeps it: a key built on a copy of the
    // number would be refused by the project, or by this, the day it moves.
    const cap = PROJECT_EXTERNAL_ITEM_ID_MAX;
    // What is left of the cap for the id, after the prefix and the address.
    const room = cap - (folderKey(base, 'i').length - 1);
    expect(folderKey(base, 'i'.repeat(room))).toHaveLength(cap);
    expect(() => folderKey(base, 'i'.repeat(room + 1))).toThrow(
      expect.objectContaining({ code: 'INVALID_URL' }),
    );
  });

  it('refuses a folder without an id, which would key every such folder alike [WDSRC-R33]', () => {
    expect(() => folderKey(base, '')).toThrow('needs the folder');
    expect(() => folderKey(base, '   ')).toThrow('needs the folder');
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
