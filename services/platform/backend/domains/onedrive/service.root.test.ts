// @vitest-environment node

/**
 * A source that knows its synced folder by an id that outlives the folder's
 * name (a project's WebDAV sync) is asked, at the start of every run, where
 * the folder is now. These hold what the engine does with the answer: the run
 * lists, probes, imports and prunes by what the source found, a folder the
 * source cannot find fails the run before it lists anything, and a source that
 * has no such question runs as every drive always did.
 */

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dismissCloudSyncFailureNotifications,
  notifyUser,
} from '../collab/service.ts';
import { purgeDocument } from '../retention/service.ts';
import {
  runSyncConfigJobWith,
  syncOneConfigWith,
  type RootResolution,
  type SyncConfigRow,
  type SyncProviderAdapter,
} from './service.ts';

vi.mock('../../jobs/enqueue.ts', () => ({ addJobInTx: vi.fn() }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../../lib/org-config.ts', () => ({
  resolveOrgSlug: vi.fn().mockResolvedValue('acme'),
}));
vi.mock('../collab/service.ts', () => ({
  notifyUser: vi.fn(),
  dismissCloudSyncFailureNotifications: vi.fn(),
}));
vi.mock('../legal_holds/service.ts', () => ({
  assertNotHeld: vi.fn().mockResolvedValue(undefined),
  LegalHoldError: class LegalHoldError extends Error {},
}));
vi.mock('../retention/service.ts', () => ({
  purgeDocument: vi.fn().mockResolvedValue(undefined),
}));
vi.mock(import('../folders/paths.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  findHubFolderByPath: vi.fn().mockResolvedValue('hub-root'),
  reapEmptyAncestorFolders: vi.fn().mockResolvedValue(undefined),
}));

interface Statement {
  text: string;
  values: unknown[];
}

interface Unsafe {
  __unsafe: string;
}

const isUnsafe = (value: unknown): value is Unsafe =>
  typeof value === 'object' && value !== null && '__unsafe' in value;

/** A recording stand-in whose `sql.unsafe` fragments read inline: `text` has
 * `$` for each parameter, `values` the parameters alone. */
function recordingSql(
  answer: (statement: Statement) => unknown[] | undefined = () => undefined,
): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = '';
    const params: unknown[] = [];
    strings.forEach((part, index) => {
      text += part;
      if (index >= values.length) return;
      const value = values[index];
      if (isUnsafe(value)) text += value.__unsafe;
      else {
        text += '$';
        params.push(value);
      }
    });
    const statement = {
      text: text.replace(/\s+/g, ' ').trim(),
      values: params,
    };
    statements.push(statement);
    return Promise.resolve(answer(statement) ?? []);
  };
  const sql = Object.assign(tag, {
    unsafe: (fragment: string): Unsafe => ({ __unsafe: fragment }),
    json: (value: unknown) => value,
    begin: (fn: (tx: unknown) => Promise<unknown>) => fn(tag),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: sql as unknown as Sql, statements };
}

const named = (text: string) => (s: Statement) => s.text.includes(text);

/** A project's sync, as the engine reads its row: keyed by its folder, which
 * is known by its id and the folder it sits under. */
const KEY = 'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1234';
const CONFIG: SyncConfigRow = {
  id: 'cfg-1',
  organizationId: 'org-1',
  userId: 'ada',
  itemType: 'folder',
  itemId: KEY,
  itemName: 'Alpha',
  itemPath: null,
  targetBucket: 'documents',
  storagePrefix: null,
  teamId: null,
  status: 'active',
  lastSyncAt: null,
  lastSyncStatus: 'success',
  errorMessage: null,
  errorSince: null,
  failureNotifiedAt: null,
  projectId: 'proj-1',
  projectArchivedAt: null,
  remoteId: 'oc-fileid:1234',
  parentPath: '/Projects',
};

const FOUND: RootResolution = { success: true, token: 'tok-rooted' };
const LOST: RootResolution = {
  success: false,
  error:
    'No folder inside "/Projects" has the id of the folder this project syncs.',
};

/** The mirrors this sync owns, which a prune would remove if it ran. */
const MIRRORS = [
  {
    id: 'doc-owned',
    externalItemId: `${KEY}/offer.pdf`,
    fileRef: 'blob-1',
    folderId: null,
    projectId: 'proj-1',
    historyFiles: [],
    contentHash: 'h1',
    metadata: { sourceMode: 'auto', syncConfigId: 'cfg-1' },
  },
];

/** A fake source: every call is spied, and the folder lists one file. */
function source(overrides: Partial<SyncProviderAdapter> = {}) {
  const resolveToken = vi.fn(() =>
    Promise.resolve({ success: true as const, token: 'tok' }),
  );
  const resolveRoot = vi.fn<NonNullable<SyncProviderAdapter['resolveRoot']>>(
    () => Promise.resolve(FOUND),
  );
  const listFolderContents = vi.fn<SyncProviderAdapter['listFolderContents']>(
    () =>
      Promise.resolve({
        success: true,
        files: [{ id: `${KEY}/offer.pdf`, name: 'offer.pdf', size: 3 }],
      }),
  );
  const getFileMetadata = vi.fn<SyncProviderAdapter['getFileMetadata']>(() =>
    Promise.resolve({ success: true, data: {} }),
  );
  const runImport = vi.fn<SyncProviderAdapter['runImport']>(() =>
    Promise.resolve({
      success: true,
      successCount: 0,
      failedCount: 0,
      skippedCount: 1,
      results: [],
    }),
  );
  const adapter: SyncProviderAdapter = {
    displayName: 'WebDAV',
    pathIdentity: true,
    projectScoped: true,
    sourceProvider: 'webdav_remote',
    configTable: 'app.webdav_sync_configs',
    configJobName: 'webdav.sync_config',
    singletonPrefix: 'webdav-sync-',
    metadataItemIdKeys: ['webdavItemId'],
    resolveToken,
    resolveRoot,
    listFolderContents,
    getFileMetadata,
    buildDownloadUrl: () => 'https://nas.invalid/x',
    runImport,
    ...overrides,
  };
  return {
    adapter,
    resolveToken,
    resolveRoot,
    listFolderContents,
    getFileMetadata,
    runImport,
  };
}

/** The job's own reads: the claim fence, the config row, and the documents the
 * sync owns when a prune looks for them. */
function jobSql(config: SyncConfigRow) {
  return recordingSql((statement) => {
    if (statement.text.includes("SET last_sync_status = 'running'")) {
      return [{ id: config.id, previousSyncStatus: config.lastSyncStatus }];
    }
    if (
      statement.text.startsWith('SELECT id, org_id AS "organizationId"') &&
      statement.text.includes('WHERE id = $ LIMIT 1')
    ) {
      return [{ ...config, lastSyncStatus: 'running' }];
    }
    if (statement.text.includes('AND source_provider = $')) return MIRRORS;
    return undefined;
  });
}

const outcomeStamp = (statements: Statement[]): Statement | undefined =>
  statements.find(named('UPDATE app.webdav_sync_configs SET status ='));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a run asks its source where the synced folder is [ODRIVE-R18]', () => {
  it('lists, probes and imports with the token the source answered, not the one it resolved [ODRIVE-R18]', async () => {
    const wontList = vi.fn<SyncProviderAdapter['listFolderContents']>(() =>
      Promise.resolve({ success: false }),
    );
    const s = source({ listFolderContents: wontList });

    await expect(
      syncOneConfigWith(recordingSql().sql, s.adapter, CONFIG),
    ).rejects.toThrow('Failed to list folder contents');

    expect(s.resolveRoot).toHaveBeenCalledWith(
      expect.anything(),
      CONFIG,
      'tok',
    );
    expect(wontList).toHaveBeenCalledWith({
      itemId: KEY,
      token: 'tok-rooted',
      recursive: true,
    });
    // The probe of a folder that would not list is the same run's.
    expect(s.getFileMetadata).toHaveBeenCalledWith(KEY, 'tok-rooted');

    const ok = source();
    await syncOneConfigWith(recordingSql().sql, ok.adapter, CONFIG);
    expect(ok.runImport).toHaveBeenCalledOnce();
    expect(ok.runImport.mock.calls[0]?.[1]).toMatchObject({
      token: 'tok-rooted',
      projectId: 'proj-1',
    });
  });

  it('asks after the token is resolved and before anything is listed [ODRIVE-R18]', async () => {
    const s = source();

    await syncOneConfigWith(recordingSql().sql, s.adapter, CONFIG);

    const order = (spy: { mock: { invocationCallOrder: number[] } }) =>
      spy.mock.invocationCallOrder[0] ?? 0;
    expect(order(s.resolveToken)).toBeLessThan(order(s.resolveRoot));
    expect(order(s.resolveRoot)).toBeLessThan(order(s.listFolderContents));
  });

  it('fails the run with the source’s own sentence when it cannot find the folder, and lists, imports and removes nothing [ODRIVE-R18]', async () => {
    const s = source({
      resolveRoot: vi.fn(() => Promise.resolve(LOST)),
    });
    const { sql, statements } = jobSql(CONFIG);

    await runSyncConfigJobWith(sql, s.adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(s.listFolderContents).not.toHaveBeenCalled();
    expect(s.runImport).not.toHaveBeenCalled();
    expect(purgeDocument).not.toHaveBeenCalled();
    expect(statements.some(named('DELETE FROM app.documents'))).toBe(false);
    // Told like any run that could not read its source: the row says so, with
    // the sentence, and the failure episode opens.
    const stamp = outcomeStamp(statements);
    expect(stamp?.values).toContain('error');
    expect(stamp?.values).toContain(LOST.error);
  });

  it('closes the failure on the first run that finds the folder again [ODRIVE-R18]', async () => {
    const failing: SyncConfigRow = {
      ...CONFIG,
      status: 'error',
      lastSyncStatus: 'error',
      errorMessage: LOST.error,
      errorSince: 1_700_000_000_000,
      failureNotifiedAt: 1_700_003_600_000,
    };
    const s = source();
    const { sql, statements } = jobSql(failing);

    await runSyncConfigJobWith(sql, s.adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    // Found at its new name: the run reads on, and the episode and its notice
    // end as for any sync that works again.
    expect(s.runImport).toHaveBeenCalledOnce();
    const stamp = outcomeStamp(statements);
    expect(stamp?.values).toContain('active');
    expect(stamp?.values).toContain('success');
    expect(stamp?.values).not.toContain(LOST.error);
    expect(dismissCloudSyncFailureNotifications).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1', userId: 'ada', configId: 'cfg-1' },
    );
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it('leaves a run that did not win the claim alone, so one sync is never looked for twice at once [ODRIVE-R18]', async () => {
    const s = source();
    // Another run holds the claim: the fence hands this job no row.
    const { sql, statements } = recordingSql();

    await runSyncConfigJobWith(sql, s.adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(s.resolveToken).not.toHaveBeenCalled();
    expect(s.resolveRoot).not.toHaveBeenCalled();
    expect(s.listFolderContents).not.toHaveBeenCalled();
    expect(outcomeStamp(statements)).toBeUndefined();
  });

  it('reads the id and the parent folder the row holds, and hands them to the source [ODRIVE-R18]', async () => {
    const s = source();
    const { sql, statements } = jobSql(CONFIG);

    await runSyncConfigJobWith(sql, s.adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const read = statements.find(
      (statement) =>
        statement.text.startsWith('SELECT id, org_id AS "organizationId"') &&
        statement.text.includes('WHERE id = $ LIMIT 1'),
    );
    expect(read?.text).toContain('app.webdav_sync_configs.remote_id');
    expect(read?.text).toContain('app.webdav_sync_configs.parent_path');
    expect(s.resolveRoot.mock.calls[0]?.[1]).toMatchObject({
      remoteId: 'oc-fileid:1234',
      parentPath: '/Projects',
      projectId: 'proj-1',
    });
  });

  it('does not ask while the project is archived: nobody is contacted [ODRIVE-R18]', async () => {
    const s = source();
    const { sql } = jobSql({ ...CONFIG, projectArchivedAt: 1_700_000_000_000 });

    await runSyncConfigJobWith(sql, s.adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(s.resolveToken).not.toHaveBeenCalled();
    expect(s.resolveRoot).not.toHaveBeenCalled();
    expect(s.listFolderContents).not.toHaveBeenCalled();
  });

  it('does not ask when the token was refused: the connection comes first [ODRIVE-R18]', async () => {
    const s = source({
      resolveToken: vi.fn(() =>
        Promise.resolve({
          success: false as const,
          error: 'Connect it again.',
          needsReauth: true,
        }),
      ),
    });

    await expect(
      syncOneConfigWith(recordingSql().sql, s.adapter, CONFIG),
    ).rejects.toThrow('Connect it again.');

    expect(s.resolveRoot).not.toHaveBeenCalled();
  });

  it('runs a source with no such question as it always did, on the token it resolved [ODRIVE-R18]', async () => {
    const s = source();
    const adapter: SyncProviderAdapter = { ...s.adapter };
    delete adapter.resolveRoot;

    await syncOneConfigWith(recordingSql().sql, adapter, {
      ...CONFIG,
      itemId: 'webdav:https://nas.example#/Projects/Alpha',
    });

    expect(s.listFolderContents).toHaveBeenCalledWith({
      itemId: 'webdav:https://nas.example#/Projects/Alpha',
      token: 'tok',
      recursive: true,
    });
    expect(s.runImport.mock.calls[0]?.[1]).toMatchObject({ token: 'tok' });
  });
});
