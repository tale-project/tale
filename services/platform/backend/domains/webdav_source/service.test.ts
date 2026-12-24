// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importFilesFrom } from '../../core/cloud_import/import_files.ts';
import {
  decryptSecret,
  type EncryptedSecret,
} from '../../core/lib/secret_box.ts';
import {
  encodeSession,
  listFolder,
  openFile,
  probeConnection,
  statEntry,
  walkTree,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  basicAuthorization,
  folderItemId,
  folderKey,
  folderScope,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { runSyncConfigJobWith } from '../onedrive/service.ts';
import { projectSyncOwnerRefusal } from './project-owner.ts';
import {
  WEBDAV_SOURCE,
  WEBDAV_SYNC_ADAPTER,
  readWebdavConnection,
  resolveWebdavSession,
  revokeWebdavConnection,
  runWebdavSyncConfigJob,
  saveWebdavConnection,
} from './service.ts';

// Only the engine's run is replaced: the job is held to what it hands it.
vi.mock('../onedrive/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onedrive/service.ts')>()),
  runSyncConfigJobWith: vi.fn(),
}));
vi.mock('./project-owner.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-owner.ts')>()),
  projectSyncOwnerRefusal: vi.fn(),
}));

vi.mock('../../core/webdav_source/client.ts', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../core/webdav_source/client.ts')
  >()),
  probeConnection: vi.fn(),
  statEntry: vi.fn(),
  walkTree: vi.fn(),
  listFolder: vi.fn(),
  openFile: vi.fn(),
}));

const ref = { organizationId: 'org-1', userId: 'user-1' };
const BASE = 'https://nas.example.com:5006';

interface Statement {
  text: string;
  values: unknown[];
}

interface Row {
  encryptedData: unknown;
  status: 'active' | 'needs-reauth' | 'revoked';
  accountLabel: string | null;
  updatedAt: number;
}

/** A grants table of one row, remembering every statement it was sent. */
function grantsTable(initial: Row | null = null) {
  let row = initial;
  const statements: Statement[] = [];
  const fn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    statements.push({ text, values });
    if (text.includes('SELECT encrypted_data')) {
      return Promise.resolve(row === null ? [] : [row]);
    }
    if (text.includes('INSERT INTO app.user_cloud_authorizations')) {
      row = {
        encryptedData: values[3],
        status: 'active',
        accountLabel: String(values[4]),
        updatedAt: Date.now(),
      };
      return Promise.resolve([]);
    }
    if (text.includes("status = 'needs-reauth'") && row !== null) {
      row = { ...row, status: 'needs-reauth' };
      return Promise.resolve([]);
    }
    if (text.includes("status = 'revoked'") && row !== null) {
      // The sealed value is replaced only where the statement sets it, so a
      // revoke that forgot to is seen by what the table still holds.
      row = {
        ...row,
        status: 'revoked',
        ...(text.includes('encrypted_data =')
          ? { encryptedData: values[0] }
          : {}),
      };
      return Promise.resolve([{ id: 'g-1' }]);
    }
    return Promise.resolve([]);
  };
  fn.json = (value: unknown) => value;
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: fn as unknown as Sql,
    statements,
    row: () => row,
  };
}

const session: WebdavSession = {
  baseUrl: BASE,
  authorization: basicAuthorization('ada', 'pw'),
  operatorAllowed: false,
};
const token = encodeSession(session);

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_SECRET_HEX', 'test-key-material');
  vi.stubEnv('TALE_WEBDAV_SOURCE_HOSTS', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

async function saved(password = 'S3cret-pw') {
  const table = grantsTable();
  await saveWebdavConnection(table.sql, {
    ...ref,
    baseUrl: BASE,
    username: 'ada',
    password,
  });
  return table;
}

describe('the member’s connection', () => {
  it('is stored sealed, and no read of it gives the password back [WDSRC-R2]', async () => {
    const table = await saved('S3cret-pw');
    expect(JSON.stringify(table.row())).not.toContain('S3cret-pw');
    const view = await readWebdavConnection(table.sql, ref);
    expect(view).toMatchObject({
      connected: true,
      status: 'active',
      baseUrl: BASE,
      username: 'ada',
      accountLabel: 'ada@nas.example.com:5006',
    });
    expect(JSON.stringify(view)).not.toContain('S3cret-pw');
  });

  it('opens as a session the sync can dial', async () => {
    const table = await saved();
    const resolved = await resolveWebdavSession(table.sql, ref);
    expect(resolved).toEqual({
      success: true,
      session: {
        baseUrl: BASE,
        authorization: basicAuthorization('ada', 'S3cret-pw'),
        operatorAllowed: false,
      },
    });
  });

  it('answers “connect it again” when there is none', async () => {
    const resolved = await resolveWebdavSession(grantsTable().sql, ref);
    expect(resolved).toMatchObject({ success: false, needsReauth: true });
  });

  it('is gone for good once disconnected: the password is replaced, not flagged [WDSRC-R5]', async () => {
    const table = await saved('S3cret-pw');
    const sealed = table.row()?.encryptedData;
    expect(decryptSecret(sealed as EncryptedSecret)).toContain('S3cret-pw');
    await expect(revokeWebdavConnection(table.sql, ref)).resolves.toBe(true);
    // The stored value itself is another one, and opens into no password.
    const after = table.row()?.encryptedData;
    expect(after).not.toEqual(sealed);
    expect(decryptSecret(after as EncryptedSecret)).not.toContain('S3cret-pw');
    expect(JSON.stringify(table.row())).not.toContain('S3cret-pw');
    expect(await readWebdavConnection(table.sql, ref)).toEqual({
      connected: false,
    });
    expect(await resolveWebdavSession(table.sql, ref)).toMatchObject({
      success: false,
      needsReauth: true,
    });
  });

  it('is read as needing a reconnect when the encryption key changed', async () => {
    const table = await saved();
    vi.stubEnv('ENCRYPTION_SECRET_HEX', 'another-key-material');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const resolved = await resolveWebdavSession(table.sql, ref);
    expect(resolved).toMatchObject({ success: false, needsReauth: true });
    expect(table.row()?.status).toBe('needs-reauth');
    expect(errors).toHaveBeenCalled();
  });

  it('stops serving a host the operator took off the list, without blaming the password [WDSRC-R4]', async () => {
    vi.stubEnv('TALE_WEBDAV_SOURCE_HOSTS', '192.168.1.20');
    const table = grantsTable();
    await saveWebdavConnection(table.sql, {
      ...ref,
      baseUrl: 'http://192.168.1.20:5005',
      username: 'ada',
      password: 'pw',
    });
    expect(await resolveWebdavSession(table.sql, ref)).toMatchObject({
      success: true,
      session: { operatorAllowed: true },
    });
    vi.stubEnv('TALE_WEBDAV_SOURCE_HOSTS', '');
    const after = await resolveWebdavSession(table.sql, ref);
    expect(after).toMatchObject({ success: false });
    expect(after).not.toHaveProperty('needsReauth');
    expect(table.row()?.status).toBe('active');
  });
});

describe('a sync run’s connection', () => {
  it('is proven with one request before the run reads anything', async () => {
    const table = await saved();
    vi.mocked(probeConnection).mockResolvedValue(undefined);
    const result = await WEBDAV_SYNC_ADAPTER.resolveToken(table.sql, ref);
    expect(result).toMatchObject({ success: true });
    expect(probeConnection).toHaveBeenCalledTimes(1);
  });

  it('is marked for reconnecting, and says so, when the server refuses the password [WDSRC-R13]', async () => {
    const table = await saved();
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    const result = await WEBDAV_SYNC_ADAPTER.resolveToken(table.sql, ref);
    expect(result).toMatchObject({ success: false, needsReauth: true });
    expect(table.row()?.status).toBe('needs-reauth');
  });

  it('is retried, not blamed on the password, when the server is only away [WDSRC-R14]', async () => {
    const table = await saved();
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError(
        'UNREACHABLE',
        'The server did not answer in time.',
      ),
    );
    const result = await WEBDAV_SYNC_ADAPTER.resolveToken(table.sql, ref);
    expect(result).toEqual({
      success: false,
      error: 'The server did not answer in time.',
    });
    expect(table.row()?.status).toBe('active');
  });
});

describe('what the sync adapter reads', () => {
  it('lists every file below a folder, named by server and path [WDSRC-R11]', async () => {
    vi.mocked(walkTree).mockResolvedValue([
      {
        relativePath: 'Q1/plan.pdf',
        entry: {
          path: '/Shared/Q1/plan.pdf',
          name: 'plan.pdf',
          isCollection: false,
          size: 12,
          modifiedAt: 1_700_000_000_000,
          contentType: 'application/pdf',
        },
      },
    ]);
    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: webdavItemId(BASE, '/Shared'),
      token,
      recursive: true,
    });
    expect(listed).toEqual({
      success: true,
      files: [
        {
          id: `webdav:${BASE}#/Shared/Q1/plan.pdf`,
          name: 'plan.pdf',
          size: 12,
          mimeType: 'application/pdf',
          lastModified: 1_700_000_000_000,
          relativePath: 'Q1/plan.pdf',
        },
      ],
    });
    expect(walkTree).toHaveBeenCalledWith(session, '/Shared');
  });

  it('fails, and lists nothing, for a sync made for another server address [WDSRC-R12]', async () => {
    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: webdavItemId('https://old-address.example.com', '/Shared'),
      token,
      recursive: true,
    });
    expect(listed.success).toBe(false);
    expect(listed.files).toBeUndefined();
    expect(listed.error).toMatch(/another server address/);
    expect(walkTree).not.toHaveBeenCalled();

    // …and it is never read as "gone", which would remove its mirrors.
    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      webdavItemId('https://old-address.example.com', '/Shared'),
      token,
    );
    expect(meta.success).toBe(false);
    expect(meta.notFound).toBeUndefined();
  });

  it('never reads a path the server does not have as a deletion, since a share that is away answers alike [WDSRC-R10]', async () => {
    const id = webdavItemId(BASE, '/Shared/a.pdf');
    expect(WEBDAV_SYNC_ADAPTER.pathIdentity).toBe(true);
    vi.mocked(statEntry).mockRejectedValueOnce(
      new WebdavSourceError('NOT_FOUND', '"/Shared/a.pdf" was not found.'),
    );
    const missing = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, token);
    expect(missing).toMatchObject({
      success: false,
      error: expect.stringMatching(
        /not found on the server.*Nothing was removed/,
      ),
    });
    expect(missing.notFound).toBeUndefined();
    for (const code of ['UNREACHABLE', 'SERVER_ERROR', 'FORBIDDEN'] as const) {
      vi.mocked(statEntry).mockRejectedValueOnce(
        new WebdavSourceError(code, 'trouble'),
      );
      const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, token);
      expect(meta.success).toBe(false);
      expect(meta.notFound).toBeUndefined();
    }
    // A refused password is still told as that: the import asks for it again.
    vi.mocked(statEntry).mockRejectedValueOnce(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    expect(await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, token)).toMatchObject({
      success: false,
      unauthorized: true,
    });
  });

  it('says a synced folder that is not there is away, and lists nothing [WDSRC-R19]', async () => {
    vi.mocked(walkTree).mockRejectedValueOnce(
      new WebdavSourceError('NOT_FOUND', '"/Shared" was not found.'),
    );
    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: webdavItemId(BASE, '/Shared'),
      token,
      recursive: true,
    });
    expect(listed.success).toBe(false);
    expect(listed.files).toBeUndefined();
    expect(listed.error).toMatch(
      /synced folder.*not found.*Nothing was removed/,
    );
  });

  it('answers a file’s properties from the run’s own listing, and asks the server only about what it did not name', async () => {
    const run = encodeSession({ ...session, runId: 'run-1' });
    const file = (name: string, size: number) => ({
      relativePath: name,
      entry: {
        path: `/Shared/${name}`,
        name,
        isCollection: false,
        size,
        modifiedAt: 1_700_000_000_000 + size,
        contentType: 'application/pdf',
      },
    });
    vi.mocked(walkTree).mockResolvedValue([
      file('a.pdf', 10),
      file('b.pdf', 20),
    ]);
    await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: webdavItemId(BASE, '/Shared'),
      token: run,
      recursive: true,
    });

    const named = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      webdavItemId(BASE, '/Shared/b.pdf'),
      run,
    );
    expect(named).toEqual({
      success: true,
      data: {
        mimeType: 'application/pdf',
        size: 20,
        modifiedAt: 1_700_000_000_020,
      },
    });
    expect(statEntry).not.toHaveBeenCalled();

    // A file the listing did not name is asked of the server.
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Shared/new.pdf',
      name: 'new.pdf',
      isCollection: false,
      size: 5,
    });
    await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      webdavItemId(BASE, '/Shared/new.pdf'),
      run,
    );
    expect(statEntry).toHaveBeenCalledTimes(1);

    // Another run, and a token with no run at all, are told nothing of it.
    for (const other of [
      encodeSession({ ...session, runId: 'run-2' }),
      token,
    ]) {
      vi.mocked(statEntry).mockClear();
      vi.mocked(statEntry).mockResolvedValue({
        path: '/Shared/b.pdf',
        name: 'b.pdf',
        isCollection: false,
        size: 21,
      });
      const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
        webdavItemId(BASE, '/Shared/b.pdf'),
        other,
      );
      expect(statEntry).toHaveBeenCalledTimes(1);
      expect(meta).toMatchObject({ success: true, data: { size: 21 } });
    }
  });

  describe('how long a run’s listing is kept [ODRIVE-R21]', () => {
    const entry = (name: string) => ({
      relativePath: name,
      entry: {
        path: `/Shared/${name}`,
        name,
        isCollection: false,
        size: 1,
      },
    });
    const id = webdavItemId(BASE, '/Shared/a.pdf');
    const list = (runId: string) =>
      WEBDAV_SYNC_ADAPTER.listFolderContents({
        itemId: webdavItemId(BASE, '/Shared'),
        token: encodeSession({ ...session, runId }),
        recursive: true,
      });
    /** 1 when the run's own listing answered; 2 when the server was asked. */
    const read = async (runId: string) =>
      (
        await WEBDAV_SYNC_ADAPTER.getFileMetadata(
          id,
          encodeSession({ ...session, runId }),
        )
      ).data?.size;

    beforeEach(() => {
      vi.mocked(walkTree).mockResolvedValue([entry('a.pdf')]);
      vi.mocked(statEntry).mockResolvedValue({
        path: '/Shared/a.pdf',
        name: 'a.pdf',
        isCollection: false,
        size: 2,
      });
    });

    it('as long as the run lasts, however many runs list at once', async () => {
      // A worker runs as many syncs at once as it has slots, up to 64.
      for (let n = 0; n < 70; n += 1) await list(`many-${n}`);

      expect(await read('many-0')).toBe(1);
      expect(await read('many-69')).toBe(1);
      expect(statEntry).not.toHaveBeenCalled();
    });

    it('as long as the run asks, however long it takes', async () => {
      vi.useFakeTimers();
      try {
        await list('long');
        // Hours of files, each asked for within minutes of the one before.
        for (let step = 0; step < 8; step += 1) {
          vi.setSystemTime(Date.now() + 30 * 60 * 1000);
          expect(await read('long')).toBe(1);
        }
        expect(statEntry).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('until the run ends, when the engine lets go of it', async () => {
      await list('ended');
      expect(await read('ended')).toBe(1);

      WEBDAV_SYNC_ADAPTER.releaseRun?.(
        encodeSession({ ...session, runId: 'ended' }),
      );

      expect(await read('ended')).toBe(2);
      // Another run's listing is not touched by it.
      await list('beside');
      WEBDAV_SYNC_ADAPTER.releaseRun?.(
        encodeSession({ ...session, runId: 'ended' }),
      );
      expect(await read('beside')).toBe(1);
    });

    it('never past what a run nobody ended could leave behind', async () => {
      vi.useFakeTimers();
      try {
        await list('orphan');
        expect(await read('orphan')).toBe(1);
        vi.setSystemTime(Date.now() + 36 * 60 * 1000);
        expect(await read('orphan')).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets go of a token with no run without a word, and says only that one it cannot read was met', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(() => WEBDAV_SYNC_ADAPTER.releaseRun?.(token)).not.toThrow();
        expect(warn).not.toHaveBeenCalled();
        expect(() =>
          WEBDAV_SYNC_ADAPTER.releaseRun?.('not a token'),
        ).not.toThrow();
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('will not take a folder for a file', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Shared/docs',
      name: 'docs',
      isCollection: true,
      size: 0,
    });
    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      webdavItemId(BASE, '/Shared/docs'),
      token,
    );
    expect(meta).toMatchObject({
      success: false,
      error: expect.stringContaining('is a folder'),
    });
    expect(meta.notFound).toBeUndefined();
  });

  it('reads the size and modified time, no hash: the change key of a server that gives none', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/a.pdf',
      name: 'a.pdf',
      isCollection: false,
      size: 99,
      modifiedAt: 1_700_000_000_000,
      etag: '"abc"',
    });
    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      webdavItemId(BASE, '/a.pdf'),
      token,
    );
    expect(meta).toEqual({
      success: true,
      data: { size: 99, modifiedAt: 1_700_000_000_000 },
    });
  });

  it('streams a file as a response and lets go of the connection', async () => {
    const close = vi.fn(async () => {});
    vi.mocked(openFile).mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '5' }),
      body: new Response('hello').body,
      finalUrl: `${BASE}/a.txt`,
      close,
    });
    const opened = await WEBDAV_SYNC_ADAPTER.openContent?.({
      itemId: webdavItemId(BASE, '/a.txt'),
      token,
    });
    expect(await opened?.response.text()).toBe('hello');
    expect(opened?.response.headers.get('content-length')).toBe('5');
    await opened?.release();
    expect(close).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledWith(session, '/a.txt', {
      timeoutMs: expect.any(Number),
    });
  });

  it('hands the engine a refusal as its status alone, never the server’s page, and lets go at once', async () => {
    const close = vi.fn(async () => {});
    vi.mocked(openFile).mockResolvedValue({
      status: 403,
      statusText: 'Forbidden',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: new Response('<html>403 for /home/ada/.ssh and more</html>').body,
      finalUrl: `${BASE}/a.txt`,
      close,
    });
    const opened = await WEBDAV_SYNC_ADAPTER.openContent?.({
      itemId: webdavItemId(BASE, '/a.txt'),
      token,
    });
    expect(opened?.response.status).toBe(403);
    expect(opened?.response.ok).toBe(false);
    expect(await opened?.response.text()).toBe('');
    expect(close).toHaveBeenCalledTimes(1);
    await opened?.release();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('will not open a file of another server', async () => {
    await expect(
      WEBDAV_SYNC_ADAPTER.openContent?.({
        itemId: webdavItemId('https://other.example.com', '/a.txt'),
        token,
      }),
    ).rejects.toThrow(/another server address/);
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe('what the sync adapter reads of a project’s folder [WDSRC-R35]', () => {
  const KEY = folderKey(
    folderScope({
      memberId: 'ada',
      parentRemoteId: 'oc-fileid:100',
      normalizedBase: BASE,
    }),
    'oc-fileid:1234',
  );
  /** A run that found the folder at `path`. */
  const found = (path: string, address: string = BASE) =>
    encodeSession({
      ...session,
      baseUrl: address,
      runId: 'run-1',
      root: { key: KEY, path },
    });
  const file = (folder: string, relativePath: string) => ({
    relativePath,
    entry: {
      path: `${folder}/${relativePath}`,
      name: relativePath.split('/').at(-1) ?? relativePath,
      isCollection: false,
      size: 12,
      modifiedAt: 1_700_000_000_000,
      contentType: 'application/pdf',
    },
  });

  it('names each file by the folder’s key and its path below the folder, and walks the folder where the run found it [WDSRC-R35]', async () => {
    vi.mocked(walkTree).mockResolvedValue([
      file('/Projects/Alpha', 'plan.pdf'),
      file('/Projects/Alpha', '2026/Q1/offer #3.pdf'),
    ]);

    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: KEY,
      token: found('/Projects/Alpha'),
      recursive: true,
    });

    expect(listed.files?.map((f) => f.id)).toEqual([
      `${KEY}/plan.pdf`,
      `${KEY}/2026/Q1/offer%20%233.pdf`,
    ]);
    expect(listed.files?.map((f) => f.relativePath)).toEqual([
      'plan.pdf',
      '2026/Q1/offer #3.pdf',
    ]);
    expect(walkTree).toHaveBeenCalledWith(
      expect.objectContaining({ root: { key: KEY, path: '/Projects/Alpha' } }),
      '/Projects/Alpha',
    );
  });

  it('gives every file the id it had when the folder is renamed, and when the server is reached at another address [WDSRC-R35 WDSRC-R38]', async () => {
    const ids = async (path: string, address?: string) => {
      vi.mocked(walkTree).mockResolvedValue([
        file(path, 'plan.pdf'),
        file(path, '2026/offer.pdf'),
      ]);
      const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
        itemId: KEY,
        token: found(path, address),
        recursive: true,
      });
      return listed.files?.map((f) => f.id);
    };

    const before = await ids('/Projects/Alpha');

    expect(before).toEqual([`${KEY}/plan.pdf`, `${KEY}/2026/offer.pdf`]);
    expect(await ids('/Projects/Alpha 2027')).toEqual(before);
    expect(await ids('/Archive/2027/Alpha')).toEqual(before);
    expect(await ids('/Projects/Alpha', 'https://nas.example.org')).toEqual(
      before,
    );
    // And the walk was made on the connection the run holds, at the address
    // it holds, for a sync made when the server was somewhere else.
    expect(walkTree).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseUrl: 'https://nas.example.org' }),
      '/Projects/Alpha',
    );
  });

  it('names the files of a folder listed by itself the same way, below the folder it names [WDSRC-R35]', async () => {
    vi.mocked(listFolder).mockResolvedValue([
      {
        path: '/Projects/Alpha 2027/2026/a.pdf',
        name: 'a.pdf',
        isCollection: false,
        size: 1,
      },
      {
        path: '/Projects/Alpha 2027/2026/sub',
        name: 'sub',
        isCollection: true,
        size: 0,
      },
    ]);

    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: folderItemId(KEY, ['2026']),
      token: found('/Projects/Alpha 2027'),
      recursive: false,
    });

    expect(listed.files?.map((f) => f.id)).toEqual([`${KEY}/2026/a.pdf`]);
    expect(listFolder).toHaveBeenCalledWith(
      expect.anything(),
      '/Projects/Alpha 2027/2026',
    );
  });

  it('reads a file’s properties and bytes from the path below the folder the run found [WDSRC-R35]', async () => {
    const run = found('/Projects/Alpha 2027');
    const id = folderItemId(KEY, ['2026', 'plan #1.pdf']);
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Projects/Alpha 2027/2026/plan #1.pdf',
      name: 'plan #1.pdf',
      isCollection: false,
      size: 5,
    });
    const close = vi.fn(async () => {});
    vi.mocked(openFile).mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: new Response('hello').body,
      finalUrl: BASE,
      close,
    });

    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, run);
    const opened = await WEBDAV_SYNC_ADAPTER.openContent?.({
      itemId: id,
      token: run,
    });

    expect(meta).toMatchObject({ success: true, data: { size: 5 } });
    expect(statEntry).toHaveBeenCalledWith(
      expect.anything(),
      '/Projects/Alpha 2027/2026/plan #1.pdf',
    );
    expect(openFile).toHaveBeenCalledWith(
      expect.anything(),
      '/Projects/Alpha 2027/2026/plan #1.pdf',
      expect.anything(),
    );
    await opened?.release();
  });

  it('answers a file from the run’s own listing under the path it listed it at [WDSRC-R35]', async () => {
    const run = found('/Projects/Alpha 2027');
    vi.mocked(walkTree).mockResolvedValue([
      file('/Projects/Alpha 2027', 'plan.pdf'),
    ]);
    await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: KEY,
      token: run,
      recursive: true,
    });

    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      folderItemId(KEY, ['plan.pdf']),
      run,
    );

    expect(meta).toMatchObject({ success: true, data: { size: 12 } });
    expect(statEntry).not.toHaveBeenCalled();
  });

  it('reads the folder itself as a folder, never as gone, which would remove its mirrors [WDSRC-R35]', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Projects/Alpha',
      name: 'Alpha',
      isCollection: true,
      size: 0,
    });

    const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(
      KEY,
      found('/Projects/Alpha'),
    );

    expect(meta.success).toBe(false);
    expect(meta.notFound).toBeUndefined();
  });

  it('will not read a file of a folder the run did not find, and never calls it gone [WDSRC-R35]', async () => {
    const id = folderItemId(KEY, ['plan.pdf']);
    const otherKey = folderKey(
      folderScope({
        memberId: 'ada',
        parentRemoteId: 'oc-fileid:100',
        normalizedBase: BASE,
      }),
      'oc-fileid:9999',
    );
    for (const run of [
      token,
      encodeSession({ ...session, root: { key: otherKey, path: '/Other' } }),
    ]) {
      const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
        itemId: KEY,
        token: run,
        recursive: true,
      });
      expect(listed.success).toBe(false);
      expect(listed.error).toMatch(/not looked up for this run/);

      const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, run);
      expect(meta.success).toBe(false);
      expect(meta.notFound).toBeUndefined();

      await expect(
        WEBDAV_SYNC_ADAPTER.openContent?.({ itemId: id, token: run }),
      ).rejects.toThrow(/not looked up for this run/);
    }
    expect(walkTree).not.toHaveBeenCalled();
    expect(statEntry).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it('refuses an id that names a way out of the folder [WDSRC-R35]', async () => {
    const run = found('/Projects/Alpha');
    for (const id of [`${KEY}/../Beta/a.pdf`, `${KEY}/%2e%2e/a.pdf`]) {
      const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, run);
      expect(meta.success).toBe(false);
    }
    expect(statEntry).not.toHaveBeenCalled();
  });

  it('leaves the path ids of a library sync as they are, even in a run that found a folder [WDSRC-R35]', async () => {
    vi.mocked(walkTree).mockResolvedValue([file('/Shared', 'plan.pdf')]);

    const listed = await WEBDAV_SYNC_ADAPTER.listFolderContents({
      itemId: webdavItemId(BASE, '/Shared'),
      token: found('/Projects/Alpha'),
      recursive: true,
    });

    expect(listed.files?.map((f) => f.id)).toEqual([
      webdavItemId(BASE, '/Shared/plan.pdf'),
    ]);
    expect(walkTree).toHaveBeenCalledWith(expect.anything(), '/Shared');
  });

  it('asks where the folder is at the start of a run, and leaves a sync known by its path alone [WDSRC-R36]', async () => {
    const byPath = {
      id: 'cfg-1',
      organizationId: 'org-1',
      userId: 'ada',
      itemType: 'folder' as const,
      itemId: webdavItemId(BASE, '/Shared'),
      itemName: 'Shared',
      itemPath: 'Shared',
      targetBucket: 'documents',
      storagePrefix: null,
      teamId: null,
      status: 'active' as const,
      lastSyncAt: null,
      lastSyncStatus: null,
      errorMessage: null,
      errorSince: null,
      failureNotifiedAt: null,
    };

    expect(
      await WEBDAV_SYNC_ADAPTER.resolveRoot?.(grantsTable().sql, byPath, token),
    ).toEqual({ success: true, token });
  });
});

describe('the job that runs one sync [ODRIVE-R21]', () => {
  const payload = { organizationId: 'org-1', configId: 'cfg-1' };

  it('runs the engine with this source’s adapter and the signal it was given, the very one', async () => {
    const controller = new AbortController();
    const { sql } = grantsTable();

    await runWebdavSyncConfigJob(sql, payload, { signal: controller.signal });

    expect(runSyncConfigJobWith).toHaveBeenCalledOnce();
    const [passedSql, adapter, passedPayload, options] =
      vi.mocked(runSyncConfigJobWith).mock.calls[0] ?? [];
    expect(passedSql).toBe(sql);
    expect(adapter).toBe(WEBDAV_SYNC_ADAPTER);
    expect(passedPayload).toEqual(payload);
    expect(options?.signal).toBe(controller.signal);
  });

  it('hands the engine no signal when it was given none', async () => {
    await runWebdavSyncConfigJob(grantsTable().sql, payload);

    expect(vi.mocked(runSyncConfigJobWith).mock.calls[0]?.[3]).toEqual({});
  });
});

describe('the question the engine asks about a project’s member [ODRIVE-R20]', () => {
  const asked = {
    organizationId: 'org-1',
    userId: 'user-1',
    projectId: 'proj-1',
  };

  it('is the project rule’s, whose sentence or silence is the engine’s answer', async () => {
    const { sql } = grantsTable();
    vi.mocked(projectSyncOwnerRefusal).mockResolvedValueOnce('A sentence.');
    await expect(WEBDAV_SYNC_ADAPTER.ownerRefusal?.(sql, asked)).resolves.toBe(
      'A sentence.',
    );
    expect(projectSyncOwnerRefusal).toHaveBeenCalledWith(sql, asked);

    vi.mocked(projectSyncOwnerRefusal).mockResolvedValueOnce(null);
    await expect(
      WEBDAV_SYNC_ADAPTER.ownerRefusal?.(sql, asked),
    ).resolves.toBeNull();
  });

  it('is asked at all: without it a project’s sync would run for a member who left', () => {
    expect(WEBDAV_SYNC_ADAPTER.ownerRefusal).toBeTypeOf('function');
  });
});

describe('what the sync adapter’s import does when told to stop [ODRIVE-R21]', () => {
  const file = {
    id: webdavItemId(BASE, '/Shared/a.pdf'),
    name: 'a.pdf',
    size: 10,
    relativePath: 'a.pdf',
    isDirectlySelected: true,
  };
  const run = (signal?: AbortSignal) =>
    WEBDAV_SYNC_ADAPTER.runImport(grantsTable().sql, {
      items: [file],
      organizationId: 'org-1',
      importType: 'one-time',
      token,
      userId: 'user-1',
      ...(signal !== undefined ? { signal } : {}),
    });

  it('begins no file once the run’s signal has fired, and says it read none', async () => {
    const controller = new AbortController();
    controller.abort();

    const outcome = await run(controller.signal);

    expect(statEntry).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
      results: [],
    });
  });

  it('begins the file when the signal has not fired, so the signal is what held it back', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Shared/a.pdf',
      name: 'a.pdf',
      isCollection: false,
      size: 10,
    });

    await run(new AbortController().signal);

    expect(statEntry).toHaveBeenCalled();
  });
});

describe('the import pipeline over a WebDAV source', () => {
  /** Deps for one file: what is stored, and what a download would cost. */
  function fakeDeps(
    existing: {
      contentHash?: string;
      metadata: Record<string, unknown>;
    } | null,
  ) {
    const downloads: string[] = [];
    const created: Record<string, unknown>[] = [];
    return {
      downloads,
      created,
      deps: {
        getFileMetadata: async () => ({
          success: true as const,
          data: { size: 10, modifiedAt: 1_700_000_000_000 },
        }),
        downloadToStorage: async (args: { itemId: string }) => {
          downloads.push(args.itemId);
          return {
            success: true as const,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
            storageId: 's3:blob-1' as never,
            mimeType: 'application/pdf',
            size: 10,
          };
        },
        findDocumentByExternalId: async () =>
          existing === null
            ? null
            : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
              ({ _id: 'doc-1', folderId: null, ...existing } as never),
        createDocument: async (args: Record<string, unknown>) => {
          created.push(args);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
          return 'doc-2' as never;
        },
        updateDocument: async () => {},
        saveFileMetadata: async () => {},
      },
    };
  }

  const item = {
    id: webdavItemId(BASE, '/Shared/a.pdf'),
    name: 'a.pdf',
    size: 10,
    relativePath: 'a.pdf',
    isDirectlySelected: true,
  };
  const args = {
    items: [item],
    organizationId: 'org-1',
    importType: 'one-time' as const,
    token,
    userId: 'user-1',
  };

  it('keeps the server’s own id on the document and names its source', async () => {
    const { deps, created } = fakeDeps(null);
    const result = await importFilesFrom(WEBDAV_SOURCE, args, deps);
    expect(result.successCount).toBe(1);
    expect(created[0]).toMatchObject({
      sourceProvider: 'webdav_remote',
      externalItemId: item.id,
      metadata: expect.objectContaining({ webdavItemId: item.id }),
    });
  });

  it('does not download a file again while its size and modified time are the same [WDSRC-R9]', async () => {
    const first = fakeDeps(null);
    await importFilesFrom(WEBDAV_SOURCE, args, first.deps);
    const metadata = first.created[0]?.metadata;
    const stamp =
      typeof metadata === 'object' &&
      metadata !== null &&
      'sourceFingerprint' in metadata
        ? metadata.sourceFingerprint
        : undefined;
    expect(stamp).toBe('10:1700000000000');

    const again = fakeDeps({ metadata: { sourceFingerprint: stamp } });
    const result = await importFilesFrom(WEBDAV_SOURCE, args, again.deps);
    expect(result.skippedCount).toBe(1);
    expect(again.downloads).toEqual([]);
  });
});
