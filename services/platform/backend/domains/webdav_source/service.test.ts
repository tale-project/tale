// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importFilesFrom } from '../../core/cloud_import/import_files.ts';
import {
  encodeSession,
  openFile,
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
import {
  WEBDAV_SOURCE,
  WEBDAV_SYNC_ADAPTER,
  readWebdavConnection,
  resolveWebdavSession,
  revokeWebdavConnection,
  saveWebdavConnection,
} from './service.ts';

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
      row = { ...row, status: 'revoked', encryptedData: values[0] };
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
    await expect(revokeWebdavConnection(table.sql, ref)).resolves.toBe(true);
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

  it('takes “gone” only from the server saying so [WDSRC-R10]', async () => {
    const id = webdavItemId(BASE, '/Shared/a.pdf');
    vi.mocked(statEntry).mockRejectedValueOnce(
      new WebdavSourceError('NOT_FOUND', 'not found'),
    );
    expect(await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, token)).toMatchObject({
      success: false,
      notFound: true,
    });
    for (const code of ['UNREACHABLE', 'SERVER_ERROR', 'FORBIDDEN'] as const) {
      vi.mocked(statEntry).mockRejectedValueOnce(
        new WebdavSourceError(code, 'trouble'),
      );
      const meta = await WEBDAV_SYNC_ADAPTER.getFileMetadata(id, token);
      expect(meta.success).toBe(false);
      expect(meta.notFound).toBeUndefined();
    }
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
