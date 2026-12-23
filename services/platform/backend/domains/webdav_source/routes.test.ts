// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import { importFilesFrom } from '../../core/cloud_import/import_files.ts';
import {
  listFolder,
  probeConnection,
  statEntry,
  walkTree,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  basicAuthorization,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import type { DavEntry } from '../../core/webdav_source/propfind.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { chargeOrgRateLimit } from '../../lib/rate-limit-response.ts';
import { createWebdavSourceRoutes } from './routes.ts';
import {
  markWebdavNeedsReauth,
  resolveWebdavSession,
  saveWebdavConnection,
} from './service.ts';

/**
 * The WebDAV source's doors. Auth, the budget and the grant are stubbed; the
 * server's answers are what the client module would give. What is held here is
 * what a door promises whoever stands behind it: nothing is saved that the
 * server did not accept, a refusal from the server is an answer and never a
 * 401, and a sync is registered, not run, inside the request.
 */

vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('sessionBundle', {
        user: { id: 'user-1', email: 'ada@example.com' },
      });
      await next();
    },
}));

// The member's role is the test's to set; the ability guard is the real one,
// so the doors' own promise about who may use them is held here.
const member = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('orgId', 'org-1');
      c.set('orgMember', { role: member.role });
      await next();
    },
}));

vi.mock('../../lib/rate-limit-response.ts', () => ({
  chargeOrgRateLimit: vi.fn(async () => null),
}));

vi.mock('../../jobs/enqueue.ts', () => ({
  addJobInTx: vi.fn(async () => 'job'),
}));

vi.mock('../cloud_import/import-audience.ts', () => ({
  resolveImportAudience: vi.fn(async () => ({
    ok: true,
    destination: null,
    teamId: undefined,
  })),
}));

vi.mock('../folders/paths.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../folders/paths.ts')>()),
  buildHubFolderPath: vi.fn(async () => 'Finance'),
}));

vi.mock('../../core/cloud_import/import_files.ts', () => ({
  importFilesFrom: vi.fn(async () => ({
    success: true,
    results: [],
    totalFiles: 0,
    successCount: 0,
    failedCount: 0,
    skippedCount: 0,
  })),
}));

vi.mock('../../core/webdav_source/client.ts', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../core/webdav_source/client.ts')
  >()),
  probeConnection: vi.fn(),
  listFolder: vi.fn(),
  statEntry: vi.fn(),
  walkTree: vi.fn(),
}));

// The project syncs the library's registration has to keep out of: a read of
// the database, answered here (none unless a test says one is there).
const findOverlappingWebdavSync = vi.hoisted(() => vi.fn());
vi.mock('./project-sync.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-sync.ts')>()),
  findOverlappingWebdavSync,
}));

const upsertSyncConfig = vi.fn(async () => 'cfg-1');
const getOrCreateFolderPath = vi.fn(async () => 'folder-1');

vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  resolveWebdavSession: vi.fn(),
  saveWebdavConnection: vi.fn(async () => ({
    accountLabel: 'ada@nas.example.com:5006',
  })),
  markWebdavNeedsReauth: vi.fn(async () => {}),
  readWebdavConnection: vi.fn(async () => ({
    connected: true,
    status: 'active',
    baseUrl: 'https://nas.example.com:5006',
    username: 'ada',
    accountLabel: 'ada@nas.example.com:5006',
  })),
  createWebdavImportDeps: vi.fn(() => ({
    upsertSyncConfig,
    getOrCreateFolderPath,
  })),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test doubles; auth and the store are mocked
const deps = { sql: {} as Sql, auth: {} as Auth };
const BASE = 'https://nas.example.com:5006';
const session: WebdavSession = {
  baseUrl: BASE,
  authorization: basicAuthorization('ada', 'pw'),
  operatorAllowed: false,
};

const call = (
  method: string,
  route: string,
  body?: unknown,
): Promise<Response> =>
  Promise.resolve(
    createWebdavSourceRoutes(deps).request(route, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const folderEntry = (path: string): DavEntry => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  isCollection: true,
  size: 0,
});

beforeEach(() => {
  findOverlappingWebdavSync.mockResolvedValue(null);
  vi.mocked(statEntry).mockImplementation(async (_session, path) =>
    folderEntry(path),
  );
  vi.stubEnv('TALE_WEBDAV_SOURCE_HOSTS', '');
  vi.mocked(resolveWebdavSession).mockResolvedValue({
    success: true,
    session,
  });
});
afterEach(() => {
  member.role = 'admin';
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('connecting a server', () => {
  const connect = (baseUrl: string, password = 'pw') =>
    call('PUT', '/connection', { baseUrl, username: 'ada', password });

  it('proves the address and password against the server before it keeps them [WDSRC-R1]', async () => {
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'The server refused the password.'),
    );
    const refused = await connect(BASE, 'wrong');
    expect(await refused.json()).toMatchObject({
      success: false,
      code: 'UNAUTHORIZED',
    });
    expect(saveWebdavConnection).not.toHaveBeenCalled();

    vi.mocked(probeConnection).mockResolvedValue(undefined);
    const accepted = await connect(`${BASE}/`, 'right');
    expect(await accepted.json()).toEqual({
      success: true,
      accountLabel: 'ada@nas.example.com:5006',
      baseUrl: BASE,
    });
    expect(saveWebdavConnection).toHaveBeenCalledWith(deps.sql, {
      organizationId: 'org-1',
      userId: 'user-1',
      baseUrl: BASE,
      username: 'ada',
      password: 'right',
    });
  });

  it('refuses a private-network host nobody named, without dialling it [WDSRC-R3]', async () => {
    const res = await connect('https://192.168.1.20:5006');
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'HOST_REFUSED',
    });
    expect(probeConnection).not.toHaveBeenCalled();
    expect(saveWebdavConnection).not.toHaveBeenCalled();
  });

  it('admits the private host the operator named, and tells the client so', async () => {
    vi.stubEnv('TALE_WEBDAV_SOURCE_HOSTS', '192.168.1.20');
    vi.mocked(probeConnection).mockResolvedValue(undefined);
    const res = await connect('http://192.168.1.20:5005');
    expect(await res.json()).toMatchObject({ success: true });
    expect(probeConnection).toHaveBeenCalledWith(
      expect.objectContaining({ operatorAllowed: true }),
    );
  });

  it.each([
    ['https://ada:secret@nas.example.com', 'INVALID_URL'],
    ['nas.example.com', 'INVALID_URL'],
    ['ftp://nas.example.com', 'INVALID_URL'],
  ])('refuses the address %s as %s', async (baseUrl, code) => {
    const res = await connect(baseUrl);
    expect(await res.json()).toMatchObject({ success: false, code });
    expect(probeConnection).not.toHaveBeenCalled();
  });

  it('answers a refusal from the server as an answer, never as a 401 or 403 [WDSRC-R17]', async () => {
    for (const code of [
      'UNAUTHORIZED',
      'FORBIDDEN',
      'NOT_WEBDAV',
      'TLS_ERROR',
      'UNREACHABLE',
    ] as const) {
      vi.mocked(probeConnection).mockRejectedValueOnce(
        new WebdavSourceError(code, 'trouble'),
      );
      const res = await connect(BASE);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: false, code });
    }
  });

  it('never says the password back, to a client or in a refusal [WDSRC-R2]', async () => {
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'The server refused the password.'),
    );
    const refused = await (await connect(BASE, 'Hunter2-secret')).text();
    expect(refused).not.toContain('Hunter2-secret');
    const read = await (await call('GET', '/connection')).text();
    expect(read).not.toMatch(/password|Hunter2/i);
  });

  it('refuses a body that is not an address, a user name and a password', async () => {
    const res = await call('PUT', '/connection', { baseUrl: BASE });
    expect(res.status).toBe(400);
  });
});

describe('browsing a server', () => {
  it('lists a folder with its folders first, each named by server and path', async () => {
    vi.mocked(listFolder).mockResolvedValue([
      { path: '/Shared/b.pdf', name: 'b.pdf', isCollection: false, size: 5 },
      { path: '/Shared/zeta', name: 'zeta', isCollection: true, size: 0 },
      { path: '/Shared/alpha', name: 'alpha', isCollection: true, size: 0 },
    ]);
    const res = await call('POST', '/list-files', {
      folderId: webdavItemId(BASE, '/Shared'),
    });
    const body = (await res.json()) as {
      success: boolean;
      folder: { path: string; name: string };
      items: { name: string; isFolder: boolean; id: string }[];
    };
    expect(body.success).toBe(true);
    expect(body.folder).toMatchObject({ path: '/Shared', name: 'Shared' });
    expect(body.items.map((item) => item.name)).toEqual([
      'alpha',
      'zeta',
      'b.pdf',
    ]);
    expect(body.items[0]?.id).toBe(webdavItemId(BASE, '/Shared/alpha'));
    expect(listFolder).toHaveBeenCalledWith(session, '/Shared', { ids: true });
  });

  it('opens the server’s root when no folder is named', async () => {
    vi.mocked(listFolder).mockResolvedValue([]);
    await call('POST', '/list-files', {});
    expect(listFolder).toHaveBeenCalledWith(session, '/', { ids: true });
  });

  it('carries the stable id a server gave an item, and nothing where it gave none [WDSRC-R34]', async () => {
    vi.mocked(listFolder).mockResolvedValue([
      {
        path: '/Shared/alpha',
        name: 'alpha',
        isCollection: true,
        size: 0,
        fileId: 'oc-fileid:1234',
      },
      {
        path: '/Shared/b.pdf',
        name: 'b.pdf',
        isCollection: false,
        size: 5,
        fileId: 'oc-fileid:1300',
      },
      { path: '/Shared/zeta', name: 'zeta', isCollection: true, size: 0 },
    ]);
    const res = await call('POST', '/list-files', {
      folderId: webdavItemId(BASE, '/Shared'),
    });
    const body = (await res.json()) as {
      items: { name: string; id: string; remoteId?: string }[];
    };
    expect(
      body.items.map((item) => [item.name, item.id, item.remoteId]),
    ).toEqual([
      ['alpha', webdavItemId(BASE, '/Shared/alpha'), 'oc-fileid:1234'],
      ['zeta', webdavItemId(BASE, '/Shared/zeta'), undefined],
      ['b.pdf', webdavItemId(BASE, '/Shared/b.pdf'), 'oc-fileid:1300'],
    ]);
    // A server without ids answers items with no `remoteId` key at all.
    expect(Object.keys(body.items[1] ?? {})).not.toContain('remoteId');
  });

  it('answers “connect it again” when the member has no usable connection', async () => {
    vi.mocked(resolveWebdavSession).mockResolvedValue({
      success: false,
      error: 'reconnect',
      needsReauth: true,
    });
    const res = await call('POST', '/list-files', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'NOT_CONNECTED',
      needsReauth: true,
    });
    expect(listFolder).not.toHaveBeenCalled();
  });

  it('marks the connection when the server stops accepting the saved password', async () => {
    vi.mocked(listFolder).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    // The root refuses it too: it is the password.
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    const res = await call('POST', '/list-files', {});
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'UNAUTHORIZED',
      needsReauth: true,
    });
    expect(markWebdavNeedsReauth).toHaveBeenCalledWith(deps.sql, {
      organizationId: 'org-1',
      userId: 'user-1',
    });
  });

  it('does not send a member to retype a password that was right, for a folder only that account cannot read [WDSRC-R13]', async () => {
    // Apache answers 401, not 403, to an account it knows that lacks the folder.
    vi.mocked(listFolder).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    vi.mocked(probeConnection).mockResolvedValue(undefined);
    const res = await call('POST', '/list-files', {
      folderId: webdavItemId(BASE, '/Shared/Closed'),
    });
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'FORBIDDEN',
    });
    expect(probeConnection).toHaveBeenCalledWith(session);
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
  });

  it('does not blame the password for a server that was only away when the root was asked', async () => {
    vi.mocked(listFolder).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError(
        'UNREACHABLE',
        'The server did not answer in time.',
      ),
    );
    const res = await call('POST', '/list-files', {});
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'UNREACHABLE',
    });
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
  });

  it('does not list a folder of another server address', async () => {
    const res = await call('POST', '/list-files', {
      folderId: webdavItemId('https://elsewhere.example.com', '/Shared'),
    });
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'CONNECTION_MOVED',
    });
    expect(listFolder).not.toHaveBeenCalled();
  });

  it('charges the picker’s own bucket and answers 429 when it is spent', async () => {
    vi.mocked(chargeOrgRateLimit).mockResolvedValueOnce(
      new Response('{}', { status: 429 }),
    );
    const res = await call('POST', '/list-files', {});
    expect(res.status).toBe(429);
    expect(chargeOrgRateLimit).toHaveBeenLastCalledWith(
      deps.sql,
      expect.anything(),
      'external:webdav-source-list',
      'org-1',
    );
    expect(listFolder).not.toHaveBeenCalled();
  });
});

describe('importing', () => {
  const folder = {
    id: webdavItemId(BASE, '/Shared/Contracts'),
    name: 'Contracts',
    isFolder: true,
  };

  it('registers a sync and queues its first run instead of reading the folder in the request [WDSRC-R15]', async () => {
    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'sync',
    });
    expect(await res.json()).toMatchObject({
      success: true,
      queued: 1,
      successCount: 1,
    });
    expect(upsertSyncConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        itemType: 'folder',
        itemId: folder.id,
        itemName: 'Contracts',
        itemPath: 'Contracts',
        organizationId: 'org-1',
        userId: 'user-1',
        targetBucket: 'documents',
      }),
    );
    expect(getOrCreateFolderPath).toHaveBeenCalledWith(
      'org-1',
      ['Contracts'],
      'user-1',
      undefined,
    );
    expect(addJobInTx).toHaveBeenCalledWith(
      deps.sql,
      'webdav.sync_config',
      { organizationId: 'org-1', configId: 'cfg-1' },
      { singletonKey: 'webdav-sync-cfg-1' },
    );
    expect(walkTree).not.toHaveBeenCalled();
    expect(importFilesFrom).not.toHaveBeenCalled();
  });

  it('refuses a sync of a folder a project syncs, or holds, or sits inside, and registers nothing [WDSRC-R23]', async () => {
    findOverlappingWebdavSync.mockResolvedValue({
      configId: 'cfg-project',
      projectId: 'proj-1',
      itemId: webdavItemId(BASE, '/Shared/Contracts/Alpha'),
    });

    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'sync',
    });

    expect(res.status).toBe(200);
    const answer = await res.json();
    expect(answer).toMatchObject({
      success: false,
      code: 'SYNC_CONFIG_CONFLICT',
      successCount: 0,
    });
    expect(answer).not.toHaveProperty('queued');
    // Only the projects' syncs are asked about, in this organization, on this
    // server, for the path the member picked.
    expect(findOverlappingWebdavSync).toHaveBeenCalledWith(deps.sql, {
      organizationId: 'org-1',
      baseUrl: BASE,
      remotePath: '/Shared/Contracts',
      projectsOnly: true,
    });
    expect(upsertSyncConfig).not.toHaveBeenCalled();
    expect(getOrCreateFolderPath).not.toHaveBeenCalled();
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('refuses the whole request when one of several folders overlaps a project’s, before registering any [WDSRC-R23]', async () => {
    const other = {
      id: webdavItemId(BASE, '/Shared/Invoices'),
      name: 'Invoices',
      isFolder: true,
    };
    findOverlappingWebdavSync
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        configId: 'cfg-project',
        projectId: 'proj-1',
        itemId: webdavItemId(BASE, '/Shared/Invoices/2026'),
      });

    const res = await call('POST', '/import', {
      selections: [folder, other],
      importType: 'sync',
    });

    expect(await res.json()).toMatchObject({
      success: false,
      code: 'SYNC_CONFIG_CONFLICT',
    });
    expect(upsertSyncConfig).not.toHaveBeenCalled();
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('charges the import its own bucket, apart from the picker’s, and answers 429 when it is spent', async () => {
    vi.mocked(chargeOrgRateLimit).mockResolvedValueOnce(
      new Response('{}', { status: 429 }),
    );
    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'sync',
    });
    expect(res.status).toBe(429);
    expect(chargeOrgRateLimit).toHaveBeenLastCalledWith(
      deps.sql,
      expect.anything(),
      'external:webdav-source-read',
      'org-1',
    );
    expect(statEntry).not.toHaveBeenCalled();
    expect(upsertSyncConfig).not.toHaveBeenCalled();
  });

  it('brings a one-time import in, folders expanded on the server', async () => {
    vi.mocked(walkTree).mockResolvedValue([
      {
        relativePath: '2026/a.pdf',
        entry: {
          path: '/Shared/Contracts/2026/a.pdf',
          name: 'a.pdf',
          isCollection: false,
          size: 7,
        },
      },
    ]);
    await call('POST', '/import', {
      selections: [folder],
      importType: 'one-time',
    });
    expect(importFilesFrom).toHaveBeenCalledTimes(1);
    const [, args] = vi.mocked(importFilesFrom).mock.calls[0] ?? [];
    expect(args?.importType).toBe('one-time');
    expect(args?.items).toEqual([
      {
        id: webdavItemId(BASE, '/Shared/Contracts/2026/a.pdf'),
        name: 'a.pdf',
        size: 7,
        relativePath: 'Contracts/2026/a.pdf',
        isDirectlySelected: false,
        selectedParentId: folder.id,
        selectedParentName: 'Contracts',
        selectedParentPath: 'Contracts',
      },
    ]);
  });

  it('refuses a one-time import of more than 500 files and says to sync instead [WDSRC-R16]', async () => {
    vi.mocked(walkTree).mockResolvedValue(
      Array.from({ length: 501 }, (_, index) => ({
        relativePath: `f${index}.pdf`,
        entry: {
          path: `/Shared/Contracts/f${index}.pdf`,
          name: `f${index}.pdf`,
          isCollection: false,
          size: 1,
        },
      })),
    );
    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'one-time',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'TOO_MANY_FILES',
      limit: 500,
    });
    expect(importFilesFrom).not.toHaveBeenCalled();
  });

  it('says in a code that the connection ended part-way, and keeps the files done', async () => {
    vi.mocked(walkTree).mockResolvedValue([
      {
        relativePath: 'a.pdf',
        entry: {
          path: '/Shared/Contracts/a.pdf',
          name: 'a.pdf',
          isCollection: false,
          size: 1,
        },
      },
    ]);
    vi.mocked(importFilesFrom).mockResolvedValueOnce({
      success: false,
      results: [
        { fileId: 'x', fileName: 'a.pdf', status: 'success', documentId: 'd1' },
      ],
      totalFiles: 3,
      successCount: 1,
      failedCount: 0,
      skippedCount: 0,
      error:
        'The WebDAV server is not connected. Connect it again from Documents.',
    });
    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'one-time',
    });
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'NOT_CONNECTED',
      needsReauth: true,
      successCount: 1,
      totalFiles: 3,
    });
  });

  it('ends an import at the file the server refused the password for, and marks the connection', async () => {
    vi.mocked(walkTree).mockResolvedValue([]);
    await call('POST', '/import', {
      selections: [{ ...folder, isFolder: false }],
      importType: 'one-time',
    });
    const [, , importDeps] = vi.mocked(importFilesFrom).mock.calls[0] ?? [];
    // Reading the saved connection again before a file changes nothing…
    const again = await importDeps?.resolveToken?.({ forceRefresh: false });
    expect(again).toMatchObject({ success: true });
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
    // …but a password the server has refused cannot be renewed: when the root
    // refuses it too, the import ends there and the connection is marked, as
    // a listing would.
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'refused'),
    );
    const refused = await importDeps?.resolveToken?.({ forceRefresh: true });
    expect(refused).toMatchObject({ success: false, needsReauth: true });
    expect(markWebdavNeedsReauth).toHaveBeenCalledWith(deps.sql, {
      organizationId: 'org-1',
      userId: 'user-1',
    });
  });

  it('leaves the import going, and the password alone, when only one file’s permission was refused', async () => {
    vi.mocked(walkTree).mockResolvedValue([]);
    await call('POST', '/import', {
      selections: [{ ...folder, isFolder: false }],
      importType: 'one-time',
    });
    const [, , importDeps] = vi.mocked(importFilesFrom).mock.calls[0] ?? [];
    vi.mocked(probeConnection).mockResolvedValue(undefined);
    const refused = await importDeps?.resolveToken?.({ forceRefresh: true });
    expect(refused).toMatchObject({ success: false });
    expect(refused).not.toHaveProperty('needsReauth');
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
  });

  it('proves with the member’s own connection that each synced item is there, and takes its kind from the server [WDSRC-R15]', async () => {
    // The request calls it a file; the server says it is a folder.
    const res = await call('POST', '/import', {
      selections: [{ ...folder, isFolder: false }],
      importType: 'sync',
    });
    expect(await res.json()).toMatchObject({ success: true, queued: 1 });
    expect(statEntry).toHaveBeenCalledWith(session, '/Shared/Contracts');
    expect(upsertSyncConfig).toHaveBeenCalledWith(
      expect.objectContaining({ itemType: 'folder' }),
    );
  });

  it.each([
    ['NOT_FOUND', 'NOT_FOUND'],
    ['FORBIDDEN', 'FORBIDDEN'],
    ['UNREACHABLE', 'UNREACHABLE'],
  ])(
    'registers no sync for an item the member’s connection cannot see (%s): another member’s sync is not taken over by an address that was only written',
    async (code, answered) => {
      vi.mocked(statEntry).mockRejectedValue(
        new WebdavSourceError(code as 'NOT_FOUND', 'no'),
      );
      const res = await call('POST', '/import', {
        selections: [
          folder,
          { ...folder, id: webdavItemId(BASE, '/b'), name: 'b' },
        ],
        importType: 'sync',
      });
      expect(await res.json()).toMatchObject({
        success: false,
        code: answered,
        successCount: 0,
      });
      expect(upsertSyncConfig).not.toHaveBeenCalled();
      expect(addJobInTx).not.toHaveBeenCalled();
    },
  );

  it('refuses a selection that belongs to another server address', async () => {
    const res = await call('POST', '/import', {
      selections: [
        { ...folder, id: webdavItemId('https://elsewhere.example.com', '/x') },
      ],
      importType: 'sync',
    });
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'CONNECTION_MOVED',
    });
    expect(upsertSyncConfig).not.toHaveBeenCalled();
  });

  it('answers “connect it again”, with every file counted as not imported, when the connection is gone', async () => {
    vi.mocked(resolveWebdavSession).mockResolvedValue({
      success: false,
      error: 'reconnect',
      needsReauth: true,
    });
    const res = await call('POST', '/import', {
      selections: [folder],
      importType: 'one-time',
    });
    expect(await res.json()).toMatchObject({
      success: false,
      needsReauth: true,
      totalFiles: 1,
      successCount: 0,
    });
    expect(upsertSyncConfig).not.toHaveBeenCalled();
  });
});

describe('who may use the doors', () => {
  const doors: readonly [string, string, unknown?][] = [
    ['GET', '/connection'],
    ['PUT', '/connection', { baseUrl: BASE, username: 'ada', password: 'pw' }],
    ['DELETE', '/connection'],
    ['POST', '/list-files', {}],
    [
      'POST',
      '/import',
      {
        selections: [
          {
            id: webdavItemId(BASE, '/Shared'),
            name: 'Shared',
            isFolder: true,
          },
        ],
        importType: 'one-time',
      },
    ],
    ['POST', '/sync-configs/cfg-1/cancel'],
  ];

  it.each(doors)(
    'turns a member who cannot write to the knowledge base away at %s %s, before anything is dialled [WDSRC-R18]',
    async (method, route, body) => {
      member.role = 'member';
      const res = await call(method, route, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'RBAC_FORBIDDEN' });
      for (const untouched of [
        probeConnection,
        listFolder,
        statEntry,
        walkTree,
        importFilesFrom,
        saveWebdavConnection,
        resolveWebdavSession,
        markWebdavNeedsReauth,
        upsertSyncConfig,
        addJobInTx,
      ]) {
        expect(untouched).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['owner', 'admin', 'developer', 'editor'])(
    'lets a %s read the connection',
    async (role) => {
      member.role = role;
      const res = await call('GET', '/connection');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ connected: true });
    },
  );
});
