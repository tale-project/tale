// @vitest-environment node

/**
 * A sync that files into a PROJECT: the same engine the drives run, told to
 * write one project's tree and documents instead of the library hub. These
 * hold what that means — what the sync stamps, what it leaves alone, when it
 * waits, what it reads and who may make or change its row — and that a sync
 * with no project is exactly what it was.
 */

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  importFilesFrom,
  type ImportSourceDescriptor,
} from '../../core/cloud_import/import_files.ts';
import { buildSyncImportItems } from '../../core/onedrive/reconcile_folder_sync.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import {
  dismissCloudSyncFailureNotifications,
  notifyUser,
  projectReadersAmong,
} from '../collab/service.ts';
import {
  findHubFolderByPath,
  reapEmptyAncestorFolders,
} from '../folders/paths.ts';
import { purgeDocument } from '../retention/service.ts';
import {
  createSyncImportDeps,
  deactivateSyncConfigsForPath,
  runSyncConfigJobWith,
  SyncScopeConflictError,
  upsertSyncConfigRow,
  type SyncConfigRow,
  type SyncProviderAdapter,
} from './service.ts';
import { loadSyncHealthIndex } from './sync-health.ts';

vi.mock('../../jobs/enqueue.ts', () => ({ addJobInTx: vi.fn() }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../../lib/org-config.ts', () => ({
  resolveOrgSlug: vi.fn().mockResolvedValue('acme'),
}));
vi.mock('../collab/service.ts', () => ({
  notifyUser: vi.fn(),
  dismissCloudSyncFailureNotifications: vi.fn(),
  // Everyone asked about can read the project, unless a test says otherwise.
  projectReadersAmong: vi.fn((_db: unknown, args: { userIds: string[] }) =>
    Promise.resolve(args.userIds),
  ),
}));
vi.mock('../legal_holds/service.ts', () => ({
  assertNotHeld: vi.fn().mockResolvedValue(undefined),
  LegalHoldError: class LegalHoldError extends Error {},
}));
vi.mock('../retention/service.ts', () => ({
  purgeDocument: vi.fn().mockResolvedValue(undefined),
}));
// Partial: the module also exports the folder-depth bound a transitive
// import reads at load time.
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

/** A recording stand-in whose `sql.unsafe` fragments read inline, so a
 * statement is asserted as it was sent: `text` with `$` for each parameter,
 * `values` the parameters alone. Each statement is answered by `answer`. */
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

/** The webdav source's table, which can hold a project's sync, with the
 * spies a test asks "was it called?" of — read here, not off the adapter. */
function trackedAdapter(overrides: Partial<SyncProviderAdapter> = {}) {
  const resolveToken = vi.fn(() =>
    Promise.resolve({ success: true as const, token: 'tok' }),
  );
  const listFolderContents = vi.fn(() =>
    Promise.resolve({
      success: true,
      files: [{ id: 'f-1', name: 'a.txt', size: 3 }],
    }),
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
    sourceProvider: 'webdav_remote',
    configTable: 'app.webdav_sync_configs',
    configJobName: 'webdav.sync_config',
    singletonPrefix: 'webdav-sync-',
    projectScoped: true,
    metadataItemIdKeys: ['webdavItemId'],
    resolveToken,
    listFolderContents,
    getFileMetadata: () => Promise.resolve({ success: true, data: {} }),
    buildDownloadUrl: () => 'https://nas.invalid/x',
    runImport,
    ...overrides,
  };
  return { adapter, resolveToken, listFolderContents, runImport };
}

const adapterFor = (
  overrides: Partial<SyncProviderAdapter> = {},
): SyncProviderAdapter => trackedAdapter(overrides).adapter;

/** The WebDAV source's own descriptor, as its real import pipeline runs it. */
const SOURCE: ImportSourceDescriptor<'webdav_remote'> = {
  sourceProvider: 'webdav_remote',
  itemIdMetadataKey: 'webdavItemId',
  logTag: 'test.importFiles',
};

const PROJECT_CONFIG: SyncConfigRow = {
  id: 'cfg-1',
  organizationId: 'org-1',
  userId: 'owner-1',
  itemType: 'folder',
  itemId: 'webdav:https://nas.example#/Projects/Alpha',
  itemName: 'Alpha',
  // A project's sync files at the project's root: it has no library path.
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
};

/** The same server folder synced into the library: a folder of its own. */
const LIBRARY_CONFIG: SyncConfigRow = {
  ...PROJECT_CONFIG,
  itemPath: 'Library/Alpha',
  projectId: null,
};

/** The job's own reads: the claim fence (which hands back the previous
 * outcome) and the config row; every other statement answers nothing. */
function jobSql(
  config: SyncConfigRow,
  extra: (statement: Statement) => unknown[] | undefined = () => undefined,
) {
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
    return extra(statement);
  });
}

const outcomeStamp = (statements: Statement[]): Statement | undefined =>
  statements.find(named('UPDATE app.webdav_sync_configs SET status ='));

/** A mirror of the project's sync, whose file `externalItemId` names. */
const mirror = (id: string, externalItemId: string) => ({
  id,
  externalItemId,
  fileRef: `blob-${id}`,
  folderId: null,
  projectId: 'proj-1',
  historyFiles: [],
  contentHash: null,
  metadata: { sourceMode: 'auto', syncConfigId: 'cfg-1' },
});
/** The folder lists `f-1` only: this mirror's file left it, this one's did
 * not. */
const DEPARTED = mirror('doc-departed', 'left');
const LISTED = mirror('doc-listed', 'f-1');
/** A database that holds these mirrors in the project, for a run that reads
 * them to decide what left the folder. */
const holding =
  (docs: Record<string, unknown>[]) =>
  (s: Statement): unknown[] | undefined => {
    if (s.text.includes('created_by AS "createdBy"')) {
      const row = docs.find((doc) => doc.id === s.values[0]);
      return row === undefined ? [] : [{ ...row, createdBy: null }];
    }
    if (
      s.text.includes('FROM app.documents') &&
      s.text.includes('source_provider = $')
    ) {
      return docs;
    }
    return undefined;
  };

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the deps of a sync that files into a project', () => {
  const projectDeps = (sql: Sql) =>
    createSyncImportDeps(sql, adapterFor(), 'org-1', { projectId: 'proj-1' });
  const hubDeps = (sql: Sql) =>
    createSyncImportDeps(sql, adapterFor(), 'org-1');
  const create = {
    organizationId: 'org-1',
    title: 'Offer.pdf',
    fileId: 'blob-1',
    sourceProvider: 'webdav_remote',
    externalItemId: 'webdav:https://nas.example#/Projects/Alpha/Offer.pdf',
    createdBy: 'owner-1',
    folderId: 'folder-1',
  };
  // The insert's parameters, in column order: org, title, file, mime,
  // extension, provider, external id, hash, team, team tags, PROJECT, …
  const TEAM_TAGS = 9;
  const PROJECT = 10;

  it('stamps the project on a document it creates, with no team and no audience read [ODRIVE-R10]', async () => {
    const { sql, statements } = recordingSql((s) =>
      s.text.startsWith('INSERT INTO app.documents') ? [{ id: 'doc-1' }] : [],
    );

    const id = await projectDeps(sql).createDocument(create);

    expect(id).toBe('doc-1');
    const insert = statements.find(named('INSERT INTO app.documents'));
    expect(insert?.values[PROJECT]).toBe('proj-1');
    expect(insert?.values[TEAM_TAGS]).toEqual([]);
    // The project decides who sees the document: nothing asks the landing
    // folder for a team.
    expect(statements.some(named('SELECT team_tags'))).toBe(false);
  });

  it('files a sync with no project into the library, as it always did [ODRIVE-R10]', async () => {
    const { sql, statements } = recordingSql((s) =>
      s.text.startsWith('INSERT INTO app.documents') ? [{ id: 'doc-1' }] : [],
    );

    await hubDeps(sql).createDocument(create);

    const insert = statements.find(named('INSERT INTO app.documents'));
    expect(insert?.values[PROJECT]).toBeNull();
    expect(statements.some(named('SELECT team_tags'))).toBe(true);
  });

  it('creates the folders it files into inside the project, never the library [ODRIVE-R10]', async () => {
    const { sql, statements } = recordingSql((s) =>
      s.text.startsWith('INSERT INTO app.folders') ? [{ id: 'f-1' }] : [],
    );

    await projectDeps(sql).getOrCreateFolderPath?.('org-1', ['Alpha'], 'u-1');

    const insert = statements.find(named('INSERT INTO app.folders'));
    expect(insert?.values).toContain('proj-1');
    for (const statement of statements) {
      expect(statement.text).not.toContain('project_id IS NULL');
    }
  });

  it('leaves the team columns of a refreshed project document alone [ODRIVE-R10]', async () => {
    const { sql, statements } = recordingSql((s) => {
      if (s.text.includes('FROM app.documents WHERE id = $')) {
        return [
          {
            id: 'doc-1',
            externalItemId: 'x',
            fileRef: 'blob-old',
            folderId: null,
            projectId: 'proj-1',
            historyFiles: [],
            contentHash: null,
            metadata: {},
          },
        ];
      }
      // A folder that carries a team: a library sync would stamp it.
      if (s.text.includes('FROM app.folders')) return [{ teamTags: ['t-1'] }];
      return [];
    });

    await projectDeps(sql).updateDocument({
      documentId: 'doc-1',
      title: 'Offer.pdf',
      fileId: 'blob-old',
      sourceProvider: 'webdav_remote',
      externalItemId: 'x',
      folderId: 'folder-1',
    });

    const update = statements.find(named('UPDATE app.documents SET'));
    expect(update?.text).toContain('team_id = team_id');
    expect(update?.text).toContain('team_tags = team_tags');
    expect(update?.text).toContain('folder_path = $');
    expect(statements.some(named('SELECT team_tags'))).toBe(false);
  });

  describe('a document of the same source file outside the project', () => {
    const found = (projectId: string | null) =>
      recordingSql((s) =>
        s.text.includes('FROM app.documents') &&
        s.text.includes('external_item_id = $')
          ? [
              {
                id: 'doc-1',
                contentHash: null,
                metadata: {},
                folderId: null,
                projectId,
              },
            ]
          : [],
      );

    it.each([
      ['the library', null],
      ['another project', 'proj-2'],
    ])(
      'is not the project’s to adopt when it is in %s [ODRIVE-R11]',
      async (_where, projectId) => {
        const { sql } = found(projectId);
        await expect(
          projectDeps(sql).findDocumentByExternalId({
            organizationId: 'org-1',
            externalItemId: 'x',
          }),
        ).rejects.toBeInstanceOf(SyncScopeConflictError);
      },
    );

    it('says where the other document may be: the library, another project, or what a deleted project left [ODRIVE-R11]', async () => {
      // A project deleted with its content leaves each document expired and
      // in no project, which the file's next sync meets as the library's.
      const { sql } = found(null);
      const error = await projectDeps(sql)
        .findDocumentByExternalId({
          organizationId: 'org-1',
          externalItemId: 'x',
        })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(SyncScopeConflictError);
      const message = error instanceof Error ? error.message : '';
      expect(message).toMatch(/already a document outside this project/);
      expect(message).toMatch(/library/);
      expect(message).toMatch(/another project/);
      expect(message).toMatch(/deleted project/);
      expect(message).toMatch(/retention/);
      // It names no place it cannot know the document is in.
      expect(message).not.toMatch(/in the library or in another project\./);
    });

    it('is the project’s own when it carries the project [ODRIVE-R11]', async () => {
      const { sql } = found('proj-1');
      const doc = await projectDeps(sql).findDocumentByExternalId({
        organizationId: 'org-1',
        externalItemId: 'x',
      });
      expect(doc).toMatchObject({ folderId: null });
    });

    it('is still the library sync’s to find when it is the library’s own [ODRIVE-R11]', async () => {
      // A sync with no project reads what it always read of the library's own
      // documents: the library's behaviour is not this change's to make.
      const { sql } = found(null);
      const doc = await hubDeps(sql).findDocumentByExternalId({
        organizationId: 'org-1',
        externalItemId: 'x',
      });
      expect(doc).not.toBeNull();
    });

    it('is refused a refresh, and nothing is written [ODRIVE-R11]', async () => {
      const { sql, statements } = recordingSql((s) =>
        s.text.includes('FROM app.documents WHERE id = $')
          ? [
              {
                id: 'doc-1',
                externalItemId: 'x',
                fileRef: 'blob-old',
                folderId: null,
                projectId: null,
                historyFiles: [],
                contentHash: null,
                metadata: {},
              },
            ]
          : [],
      );

      await expect(
        projectDeps(sql).updateDocument({
          documentId: 'doc-1',
          title: 'Offer.pdf',
          fileId: 'blob-new',
          sourceProvider: 'webdav_remote',
          externalItemId: 'x',
        }),
      ).rejects.toBeInstanceOf(SyncScopeConflictError);
      expect(statements.some(named('UPDATE app.documents'))).toBe(false);
    });

    it('is not refreshed by a create that lost the insert to it either [ODRIVE-R11]', async () => {
      const { sql, statements } = recordingSql((s) => {
        // The unique key answers no row: the file is a document already…
        if (s.text.startsWith('INSERT INTO app.documents')) return [];
        // …held by the library.
        if (s.text.startsWith('SELECT id FROM app.documents')) {
          return [{ id: 'doc-1' }];
        }
        if (s.text.includes('FROM app.documents WHERE id = $')) {
          return [
            {
              id: 'doc-1',
              externalItemId: 'x',
              fileRef: 'blob-old',
              folderId: null,
              projectId: null,
              historyFiles: [],
              contentHash: null,
              metadata: {},
            },
          ];
        }
        return [];
      });

      await expect(
        projectDeps(sql).createDocument(create),
      ).rejects.toBeInstanceOf(SyncScopeConflictError);
      expect(statements.some(named('UPDATE app.documents'))).toBe(false);
    });
  });

  describe('the sync row', () => {
    const target = {
      itemType: 'folder' as const,
      itemId: 'webdav:https://nas.example#/Projects/Alpha',
      itemName: 'Alpha',
      itemPath: 'Alpha',
      organizationId: 'org-1',
      userId: 'owner-1',
      targetBucket: 'documents',
    };

    it('is read by a run of the project, never written [ODRIVE-R14]', async () => {
      const { sql, statements } = recordingSql((s) =>
        s.text.startsWith('SELECT id FROM app.webdav_sync_configs')
          ? [{ id: 'cfg-1' }]
          : [],
      );

      const id = await projectDeps(sql).upsertSyncConfig(target);

      expect(id).toBe('cfg-1');
      expect(statements).toHaveLength(1);
      expect(statements[0]?.text).toContain('project_id = $');
      expect(statements[0]?.values).toContain('proj-1');
    });

    it('stops the run whose sync is gone — a deleted project’s run brings nothing back [ODRIVE-R14]', async () => {
      const { sql, statements } = recordingSql();

      await expect(projectDeps(sql).upsertSyncConfig(target)).rejects.toThrow(
        /removed while it ran/,
      );
      expect(statements.some(named('INSERT INTO'))).toBe(false);
    });

    it('is never taken over by the library’s import of the same item [ODRIVE-R14]', async () => {
      const { sql, statements } = recordingSql();
      await upsertSyncConfigRow(sql, 'app.webdav_sync_configs', target, {
        hubOnly: true,
      });
      expect(statements[0]?.text).toContain(
        'WHERE cfg.project_id IS NULL RETURNING id',
      );

      // A table without the column asks nothing of it.
      const drive = recordingSql();
      await upsertSyncConfigRow(drive.sql, 'app.onedrive_sync_configs', target);
      expect(drive.statements[0]?.text).not.toContain('project_id');
    });

    it('is the library import’s to make for a sync that has no project [ODRIVE-R14]', async () => {
      const { sql, statements } = recordingSql(() => [{ id: 'cfg-9' }]);
      const id = await hubDeps(sql).upsertSyncConfig(target);
      expect(id).toBe('cfg-9');
      expect(statements[0]?.text).toContain(
        'INSERT INTO app.webdav_sync_configs',
      );
      expect(statements[0]?.text).toContain('WHERE cfg.project_id IS NULL');
    });
  });
});

describe('a document of a project, met by a sync with no project', () => {
  const hubDeps = (sql: Sql, overrides: Partial<SyncProviderAdapter> = {}) =>
    createSyncImportDeps(sql, adapterFor(overrides), 'org-1');
  /** Alpha's mirror of `offer.txt`, as the database holds it: bound to Alpha's
   * sync, and unchanged since the file's last stamp. */
  const MIRROR_OF_ALPHA = {
    id: 'doc-1',
    contentHash: null,
    metadata: {
      sourceMode: 'auto',
      syncConfigId: 'cfg-alpha',
      sourceFingerprint: '3:1',
    },
    folderId: null,
    projectId: 'proj-1',
    historyFiles: [],
  };
  const findsAlphasMirror = (s: Statement) =>
    s.text.includes('FROM app.documents') &&
    s.text.includes('external_item_id = $')
      ? [MIRROR_OF_ALPHA]
      : undefined;
  const lookup = {
    organizationId: 'org-1',
    externalItemId: 'webdav:https://nas.example#/Projects/Alpha/offer.txt',
  };

  it('is not the library’s to adopt, move or refresh [ODRIVE-R11]', async () => {
    const { sql } = recordingSql(findsAlphasMirror);

    const found = hubDeps(sql).findDocumentByExternalId(lookup);

    await expect(found).rejects.toBeInstanceOf(SyncScopeConflictError);
    await expect(found).rejects.toThrow(/already a document of a project/);
  });

  it('is refused a refresh by the library, and nothing is written [ODRIVE-R11]', async () => {
    const { sql, statements } = recordingSql((s) =>
      s.text.includes('FROM app.documents WHERE id = $')
        ? [{ ...MIRROR_OF_ALPHA, externalItemId: 'x', fileRef: 'blob-old' }]
        : [],
    );

    await expect(
      hubDeps(sql).updateDocument({
        documentId: 'doc-1',
        title: 'offer.txt',
        fileId: 'blob-new',
        sourceProvider: 'webdav_remote',
        externalItemId: 'x',
        folderId: 'library-folder',
      }),
    ).rejects.toBeInstanceOf(SyncScopeConflictError);
    expect(statements.some(named('UPDATE app.documents'))).toBe(false);
  });

  it('is not refreshed by a library create that lost the insert to it either [ODRIVE-R11]', async () => {
    const { sql, statements } = recordingSql((s) => {
      // The unique key answers no row: the file is a document already…
      if (s.text.startsWith('INSERT INTO app.documents')) return [];
      // …held by a project.
      if (s.text.startsWith('SELECT id FROM app.documents')) {
        return [{ id: 'doc-1' }];
      }
      if (s.text.includes('FROM app.documents WHERE id = $')) {
        return [
          { ...MIRROR_OF_ALPHA, externalItemId: 'x', fileRef: 'blob-old' },
        ];
      }
      return [];
    });

    await expect(
      hubDeps(sql).createDocument({
        organizationId: 'org-1',
        title: 'offer.txt',
        fileId: 'blob-new',
        sourceProvider: 'webdav_remote',
        externalItemId: lookup.externalItemId,
        createdBy: 'noah-1',
      }),
    ).rejects.toBeInstanceOf(SyncScopeConflictError);
    expect(statements.some(named('UPDATE app.documents'))).toBe(false);
  });

  it('is left exactly as it is by a library run over the folder that holds it, which counts the file as failed [ODRIVE-R11]', async () => {
    // Noah syncs the whole share while Alpha already mirrors a folder of it:
    // the file is unchanged, so the pipeline would adopt it into the library's
    // sync and file it in a library folder.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sql, statements } = recordingSql((s) => {
      if (s.text.startsWith('INSERT INTO app.webdav_sync_configs')) {
        return [{ id: 'cfg-library' }];
      }
      return findsAlphasMirror(s);
    });
    const deps = {
      ...hubDeps(sql),
      getFileMetadata: () =>
        Promise.resolve({ success: true, data: { size: 3, modifiedAt: 1 } }),
    };

    const result = await importFilesFrom(
      SOURCE,
      {
        items: buildSyncImportItems(
          {
            configId: 'cfg-library',
            itemId: 'webdav:https://nas.example#/Projects',
            itemName: 'Projects',
            itemPath: 'Projects',
          },
          [
            {
              id: lookup.externalItemId,
              name: 'offer.txt',
              size: 3,
              relativePath: 'Alpha/offer.txt',
            },
          ],
        ),
        organizationId: 'org-1',
        importType: 'sync',
        token: 'tok',
        userId: 'noah-1',
      },
      deps,
    );

    expect(result).toMatchObject({
      successCount: 0,
      skippedCount: 0,
      failedCount: 1,
    });
    expect(result.results[0]?.error).toMatch(/already a document of a project/);
    // Not bound to the library's sync, not re-filed, not refreshed: nothing
    // of the project's document is written.
    expect(
      statements.filter((s) =>
        /^(UPDATE app\.(documents|file_metadata)|DELETE FROM app\.documents)/.test(
          s.text,
        ),
      ),
    ).toEqual([]);
  });

  it('is still found by a sync of a table that holds no project’s sync, as ever [ODRIVE-R11]', async () => {
    // The drives' tables have no project column: their syncs read what they
    // always read, and this change gives them no new refusal.
    const { sql } = recordingSql(findsAlphasMirror);

    const doc = await hubDeps(sql, {
      projectScoped: false,
    }).findDocumentByExternalId(lookup);

    expect(doc).not.toBeNull();
  });
});

describe('a library folder’s path is not a project’s [ODRIVE-R14]', () => {
  it('deleting a library folder stops no project’s sync', async () => {
    const { sql, statements } = recordingSql();

    await deactivateSyncConfigsForPath(sql, 'org-1', 'Alpha');

    const webdav = statements.find(named('UPDATE app.webdav_sync_configs'));
    expect(webdav?.text).toContain('AND project_id IS NULL');
    // The drives' tables have no such column and never read it.
    for (const statement of statements.filter(
      (s) => !s.text.includes('app.webdav_sync_configs'),
    )) {
      expect(statement.text).not.toContain('project_id');
    }
  });

  it('flags and locks no library folder with a project sync’s path', async () => {
    const { sql, statements } = recordingSql();

    await loadSyncHealthIndex(sql, 'org-1');

    const webdav = statements.find(named('app.webdav_sync_configs'));
    expect(webdav?.text).toContain('AND cfg.project_id IS NULL');
    expect(
      statements.find(named('app.onedrive_sync_configs'))?.text,
    ).not.toContain('project_id');
  });
});

describe('the run of a project’s sync', () => {
  it('waits while the project is archived: nobody is contacted, nothing is written [ODRIVE-R12]', async () => {
    const { adapter, resolveToken, listFolderContents, runImport } =
      trackedAdapter();
    const archived = {
      ...PROJECT_CONFIG,
      projectArchivedAt: 1_700_000_000_000,
    };
    const { sql, statements } = jobSql(archived);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(resolveToken).not.toHaveBeenCalled();
    expect(listFolderContents).not.toHaveBeenCalled();
    expect(runImport).not.toHaveBeenCalled();
    expect(statements.some(named('app.documents'))).toBe(false);
    expect(statements.some(named('app.folders'))).toBe(false);
    // A plain state on the row, not a failure: the run marker is settled, no
    // episode opens, nobody is told.
    const stamp = outcomeStamp(statements);
    expect(stamp?.values).toContain('paused');
    expect(stamp?.values).not.toContain('error');
    expect(notifyUser).not.toHaveBeenCalled();
    expect(emitHintInTx).not.toHaveBeenCalled();
  });

  it('leaves an open failure as it was while it waits [ODRIVE-R12]', async () => {
    const { adapter, runImport } = trackedAdapter();
    const failing = {
      ...PROJECT_CONFIG,
      status: 'error' as const,
      lastSyncStatus: 'needs-reauth',
      errorSince: 1_700_000_000_000,
      projectArchivedAt: 1_700_000_100_000,
    };
    const { sql, statements } = jobSql(failing);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    // The status that told its owner stays, so a restored project that still
    // fails is not announced again as news.
    const stamp = outcomeStamp(statements);
    expect(stamp?.values).toContain('needs-reauth');
    expect(stamp?.values).not.toContain('paused');
    expect(runImport).not.toHaveBeenCalled();
  });

  it('runs again once the project is restored, with nothing to set up [ODRIVE-R12]', async () => {
    const { adapter, resolveToken, runImport } = trackedAdapter();
    const waiting = { ...PROJECT_CONFIG, lastSyncStatus: 'paused' };
    const { sql, statements } = jobSql(waiting);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(resolveToken).toHaveBeenCalledOnce();
    expect(runImport).toHaveBeenCalledOnce();
    expect(outcomeStamp(statements)?.values).toContain('success');
  });

  it('waits for an archived project the same as for any other archive [PROJ-R7]', async () => {
    // The project's own rule — nothing about an archived project changes —
    // reaches the writer that works by direct SQL: the pause is how.
    const { adapter, runImport } = trackedAdapter();
    const { sql } = jobSql({ ...PROJECT_CONFIG, projectArchivedAt: 1 });

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(runImport).not.toHaveBeenCalled();
  });

  describe('a run that leaves a file out [ODRIVE-R19]', () => {
    const MET_ANOTHER_DOCUMENT = new SyncScopeConflictError('outside-project')
      .message;
    const leavesOut = (
      results: Array<{
        fileId: string;
        fileName: string;
        status: 'success' | 'skipped' | 'error';
        error?: string;
      }>,
    ) =>
      trackedAdapter({
        runImport: vi.fn<SyncProviderAdapter['runImport']>(() =>
          Promise.resolve({
            success: false,
            successCount: results.filter((r) => r.status === 'success').length,
            failedCount: results.filter((r) => r.status === 'error').length,
            skippedCount: 0,
            results,
          }),
        ),
      });
    const stampOf = async (
      adapter: SyncProviderAdapter,
      config: SyncConfigRow = PROJECT_CONFIG,
    ) => {
      const { sql, statements } = jobSql(config);
      await runSyncConfigJobWith(sql, adapter, {
        organizationId: 'org-1',
        configId: 'cfg-1',
      });
      return outcomeStamp(statements)?.values;
    };

    it('keeps the sync on, says how many files it left out and the first one’s reason, and tells nobody [ODRIVE-R19]', async () => {
      const { adapter } = leavesOut([
        { fileId: 'f-1', fileName: 'Offer.txt', status: 'success' },
        {
          fileId: 'f-2',
          fileName: 'Annex A.txt',
          status: 'error',
          error: MET_ANOTHER_DOCUMENT,
        },
      ]);

      const values = await stampOf(adapter);

      // status, last run, outcome, reason, episode start, told at.
      expect(values?.slice(0, 6)).toEqual([
        'active',
        expect.any(Number),
        'partial: 1 file(s) failed',
        `Annex A.txt: ${MET_ANOTHER_DOCUMENT}`,
        null,
        null,
      ]);
      expect(notifyUser).not.toHaveBeenCalled();
    });

    it('is no failure episode: the owner is not told and nothing waits for an hour [ODRIVE-R19]', async () => {
      const { adapter } = leavesOut([
        {
          fileId: 'f-2',
          fileName: 'Annex A.txt',
          status: 'error',
          error: MET_ANOTHER_DOCUMENT,
        },
      ]);

      const values = await stampOf(adapter, {
        ...PROJECT_CONFIG,
        lastSyncStatus: 'partial: 1 file(s) failed',
      });

      expect(values?.[0]).toBe('active');
      expect(values?.[4]).toBeNull();
      expect(notifyUser).not.toHaveBeenCalled();
    });

    it('clears the reason once a run brings in every file [ODRIVE-R19]', async () => {
      const { adapter } = trackedAdapter();

      const values = await stampOf(adapter, {
        ...PROJECT_CONFIG,
        lastSyncStatus: 'partial: 1 file(s) failed',
        errorMessage: `Annex A.txt: ${MET_ANOTHER_DOCUMENT}`,
      });

      expect(values?.slice(0, 6)).toEqual([
        'active',
        expect.any(Number),
        'success',
        null,
        null,
        null,
      ]);
    });

    it('keeps no name or word of a drive’s run that left a file out: only how many, as it always did [ODRIVE-R19]', async () => {
      // The names and the vendor's answer are for a source whose listing says
      // which files it left out; a drive's folder is read by everyone who can
      // open it, and its row held no such text before.
      const { adapter } = trackedAdapter({
        displayName: 'Google Drive',
        sourceProvider: 'google_drive',
        configTable: 'app.google_drive_sync_configs',
        configJobName: 'google_drive.sync_config',
        singletonPrefix: 'google-drive-sync-',
        projectScoped: false,
        runImport: vi.fn<SyncProviderAdapter['runImport']>(() =>
          Promise.resolve({
            success: false,
            successCount: 0,
            failedCount: 1,
            skippedCount: 0,
            results: [
              {
                fileId: 'f-2',
                fileName: 'Annex A.txt',
                status: 'error',
                error:
                  'Failed to download file: 403 {"reason":"cannotDownload"}',
              },
            ],
          }),
        ),
      });
      const { sql, statements } = jobSql(LIBRARY_CONFIG);

      await runSyncConfigJobWith(sql, adapter, {
        organizationId: 'org-1',
        configId: 'cfg-1',
      });

      const stamp = statements.find(
        named('UPDATE app.google_drive_sync_configs SET status ='),
      );
      expect(stamp?.values.slice(0, 6)).toEqual([
        'active',
        expect.any(Number),
        'partial: 1 file(s) failed',
        null,
        null,
        null,
      ]);
    });

    describe('what an open Files tab is told [ODRIVE-R19]', () => {
      const OFFER_REFUSED = [
        {
          fileId: 'f-2',
          fileName: 'Annex A.txt',
          status: 'error' as const,
          error: MET_ANOTHER_DOCUMENT,
        },
      ];
      const PARTIAL = 'partial: 1 file(s) failed';
      /** The entities a run hinted, which is what refreshes an open page. */
      const hinted = () =>
        vi.mocked(emitHintInTx).mock.calls.map(([, hint]) => hint.entity);

      it('hints the folder tree when a run leaves a file out for the first time, though it filed and removed nothing', async () => {
        const { adapter } = leavesOut(OFFER_REFUSED);

        const values = await stampOf(adapter);

        expect(values?.[2]).toBe(PARTIAL);
        // The line and the mark beside it read the sync again; no document
        // changed, so none is hinted.
        expect(hinted()).toEqual(['folder']);
      });

      it('hints it when the run that brings in every file ends the mark, as the tab would keep saying a file was left out', async () => {
        const { adapter } = trackedAdapter();

        const values = await stampOf(adapter, {
          ...PROJECT_CONFIG,
          lastSyncStatus: PARTIAL,
          errorMessage: `Annex A.txt: ${MET_ANOTHER_DOCUMENT}`,
        });

        expect(values?.[2]).toBe('success');
        expect(hinted()).toEqual(['folder']);
      });

      it('hints it at the end of every run that still leaves a file out: a tab read during the run saw the run marker, which reads as healthy', async () => {
        const { adapter } = leavesOut(OFFER_REFUSED);

        await stampOf(adapter, { ...PROJECT_CONFIG, lastSyncStatus: PARTIAL });

        expect(hinted()).toEqual(['folder']);
      });

      it('hints nothing for a run that was healthy and is healthy', async () => {
        const { adapter } = trackedAdapter();

        await stampOf(adapter);

        expect(hinted()).toEqual([]);
      });

      it('hints nothing for a drive’s run that left a file out: its listings never show it', async () => {
        const { adapter } = trackedAdapter({
          displayName: 'Google Drive',
          sourceProvider: 'google_drive',
          configTable: 'app.google_drive_sync_configs',
          configJobName: 'google_drive.sync_config',
          singletonPrefix: 'google-drive-sync-',
          projectScoped: false,
          runImport: vi.fn<SyncProviderAdapter['runImport']>(() =>
            Promise.resolve({
              success: false,
              successCount: 0,
              failedCount: 1,
              skippedCount: 0,
              results: OFFER_REFUSED,
            }),
          ),
        });
        const { sql } = jobSql(LIBRARY_CONFIG);

        await runSyncConfigJobWith(sql, adapter, {
          organizationId: 'org-1',
          configId: 'cfg-1',
        });

        expect(hinted()).toEqual([]);
      });
    });

    it('names the first three files and counts the rest [ODRIVE-R19]', async () => {
      const { adapter } = leavesOut(
        ['a', 'b', 'c', 'd'].map((name) => ({
          fileId: name,
          fileName: `${name}.txt`,
          status: 'error' as const,
          error: 'Refused.',
        })),
      );

      const values = await stampOf(adapter);

      expect(values?.[2]).toBe('partial: 4 file(s) failed');
      expect(values?.[3]).toBe(
        'a.txt: Refused.\nb.txt: Refused.\nc.txt: Refused.\nand 1 more file',
      );
    });
  });

  it('hands the engine the project, and reads only that project’s documents to decide what left [ODRIVE-R13]', async () => {
    const { adapter, runImport } = trackedAdapter();
    const { sql, statements } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(runImport).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({ projectId: 'proj-1', organizationId: 'org-1' }),
    );
    const reads = statements.filter(
      (s) =>
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $'),
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.text).toContain('project_id = $');
    expect(reads[0]?.values).toContain('proj-1');
  });

  it('reads what it always read when no project is named [ODRIVE-R13]', async () => {
    const { adapter, runImport } = trackedAdapter();
    const { sql, statements } = jobSql(LIBRARY_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const call = runImport.mock.calls[0]?.[1];
    expect(call).not.toHaveProperty('projectId');
    // The library's folder keeps its place: files are rooted under the path.
    expect(call?.items[0]).toMatchObject({
      relativePath: 'Library/Alpha/a.txt',
      selectedParentName: 'Alpha',
      selectedParentPath: 'Library/Alpha',
    });
    const read = statements.find(
      (s) =>
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $'),
    );
    // The column list already names `project_id`; what must be absent is a
    // predicate on it.
    expect(read?.text).not.toContain('project_id = $');
  });

  it('reads the library’s documents alone when its source can hold a project’s sync [ODRIVE-R13]', async () => {
    // A library run can only ever prune what carries its own config id, and
    // a project's documents never do: paging every project's mirrors of the
    // organization on each run would be a cost for nothing.
    const { adapter } = trackedAdapter();
    const { sql, statements } = jobSql(LIBRARY_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const read = statements.find(
      (s) =>
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $'),
    );
    expect(read?.text).toContain('project_id IS NULL');
    expect(read?.text).not.toContain('project_id = $');
  });

  it('reads what it always read when its source holds no project’s sync [ODRIVE-R13]', async () => {
    // The drives' tables have no project column to hold a sync: their reads
    // are the organization's documents of the provider, as they were.
    const { adapter } = trackedAdapter({ projectScoped: false });
    const { sql, statements } = jobSql(LIBRARY_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const read = statements.find(
      (s) =>
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $'),
    );
    expect(read).toBeDefined();
    expect(read?.text).not.toContain('project_id IS NULL');
    expect(read?.text).not.toContain('project_id = $');
  });

  it('hands the engine the folder’s files rooted at the project, with no folder of their own [ODRIVE-R15]', async () => {
    const { adapter, runImport } = trackedAdapter({
      listFolderContents: vi.fn(() =>
        Promise.resolve({
          success: true,
          files: [
            { id: 'f-1', name: 'a.txt', size: 3, relativePath: 'a.txt' },
            { id: 'f-2', name: 'b.txt', size: 3, relativePath: '2026/b.txt' },
          ],
        }),
      ),
    });
    const { sql } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const items = runImport.mock.calls[0]?.[1].items ?? [];
    // No folder named for the server's: a top-level file has no folder part,
    // a subfolder hangs directly from the root.
    expect(items.map((item) => item.relativePath)).toEqual([
      'a.txt',
      '2026/b.txt',
    ]);
    for (const item of items) {
      expect(item).toMatchObject({
        selectedParentId: PROJECT_CONFIG.itemId,
        selectedParentName: '',
        selectedParentPath: '',
      });
    }
  });

  /** A mirror whose file left the server, and a file a person put at the
   * root of the project. */
  const MIRROR_OF_THE_PROJECT_SYNC = {
    id: 'doc-mirror',
    externalItemId: 'webdav:https://nas.example#/Projects/Alpha/offer.txt',
    fileRef: 'blob-mirror',
    folderId: null,
    projectId: 'proj-1',
    historyFiles: [],
    contentHash: null,
    metadata: { sourceMode: 'auto', syncConfigId: 'cfg-1' },
  };
  const MIRROR = {
    id: 'doc-gone',
    externalItemId: 'left',
    fileRef: 'blob-1',
    folderId: 'sub-1',
    projectId: 'proj-1',
    historyFiles: [],
    contentHash: null,
    metadata: { sourceMode: 'auto', syncConfigId: 'cfg-1' },
  };
  const MANUAL = {
    id: 'doc-manual',
    externalItemId: null,
    fileRef: 'blob-manual',
    folderId: null,
    projectId: 'proj-1',
    historyFiles: [],
    contentHash: null,
    metadata: { sourceMode: 'manual' },
  };

  /** A run that finds `still-there` on the server and `docs` in the project. */
  async function runWithProjectDocuments(docs: Record<string, unknown>[]) {
    const { adapter } = trackedAdapter({
      listFolderContents: vi.fn(() =>
        Promise.resolve({
          success: true,
          files: [{ id: 'still-there', name: 'a.txt', size: 3 }],
        }),
      ),
    });
    const { sql, statements } = jobSql(PROJECT_CONFIG, (s) => {
      if (s.text.includes('created_by AS "createdBy"')) {
        const row = docs.find((doc) => doc.id === s.values[0]);
        return row === undefined ? [] : [{ ...row, createdBy: null }];
      }
      if (
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $')
      ) {
        return docs;
      }
      return undefined;
    });
    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });
    return { sql, statements };
  }

  it('reaps what a prune empties up to the top of the project’s tree, with no sync root to stop at [ODRIVE-R15]', async () => {
    const { sql } = await runWithProjectDocuments([MIRROR]);

    expect(purgeDocument).toHaveBeenCalledOnce();
    expect(findHubFolderByPath).not.toHaveBeenCalled();
    // …and in the project's own tree alone: it names the project, so a folder
    // that is not the project's is never reaped.
    expect(reapEmptyAncestorFolders).toHaveBeenCalledWith(sql, {
      organizationId: 'org-1',
      startFolderId: 'sub-1',
      projectId: 'proj-1',
    });
  });

  it('removes only the mirrors it made: a file a person put at the root survives a prune [ODRIVE-R16]', async () => {
    // Even a read that handed back the person's file beside the mirror (the
    // real one asks for the sync's own provider and project) prunes the
    // mirror alone: a document is the sync's only when it is bound to it.
    const { statements } = await runWithProjectDocuments([MIRROR, MANUAL]);

    expect(purgeDocument).toHaveBeenCalledOnce();
    expect(vi.mocked(purgeDocument).mock.calls[0]?.[2]).toMatchObject({
      id: 'doc-gone',
    });
    // The root file is not read for removal, reaped around or written.
    expect(
      statements.filter((s) => JSON.stringify(s.values).includes('doc-manual'))
        .length,
    ).toBe(0);
    expect(reapEmptyAncestorFolders).toHaveBeenCalledTimes(1);
  });

  it('says a folder that lists empty kept its mirrors, without pointing at a stop or a sync folder a project does not have [WDSRC-R19]', async () => {
    // A server that knows items by their path cannot tell a share that is
    // away from files that are gone: the run fails and removes nothing. The
    // sentence says how the owner ends the sync — and a project has neither a
    // folder of its own to delete nor, in the app, a screen to stop it from.
    const { adapter } = trackedAdapter({
      pathIdentity: true,
      listFolderContents: vi.fn(() =>
        Promise.resolve({ success: true, files: [] }),
      ),
    });
    const { sql, statements } = jobSql(PROJECT_CONFIG, (s) => {
      if (
        s.text.includes('FROM app.documents') &&
        s.text.includes('source_provider = $')
      ) {
        return [MIRROR_OF_THE_PROJECT_SYNC];
      }
      return undefined;
    });

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    const message = String(
      outcomeStamp(statements)?.values.find(
        (value) =>
          typeof value === 'string' && value.includes('lists no files'),
      ),
    );
    expect(message).toMatch(/so its 1 synced document was kept/);
    expect(message).toMatch(/archive the project to stop the sync trying/);
    expect(message).not.toMatch(/stopped/);
    expect(message).not.toMatch(/sync folder/);
    expect(purgeDocument).not.toHaveBeenCalled();
  });

  it('tells its owner of a failure with the project to open, and no library folder [ODRIVE-R17]', async () => {
    const adapter = adapterFor({
      resolveToken: vi.fn(() =>
        Promise.resolve({
          success: false as const,
          error: 'The server is away',
          needsReauth: true,
        }),
      ),
    });
    const { sql } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(notifyUser).toHaveBeenCalledOnce();
    const notice = vi.mocked(notifyUser).mock.calls[0]?.[1];
    expect(notice?.params).not.toHaveProperty('hubFolderId');
    // The project is where the broken sync is marked: the bell and the email
    // open its Files tab.
    expect(notice?.params).toMatchObject({
      syncConfigId: 'cfg-1',
      projectId: 'proj-1',
    });
    // The listing folder is a library concept: nothing looked one up.
    expect(findHubFolderByPath).not.toHaveBeenCalled();
  });
});

describe('the run of a project’s sync whose member may no longer sync into it [ODRIVE-R20]', () => {
  const REFUSAL =
    'The member whose connection this sync runs under is no longer a member of this organization, so the sync does not run. Nothing was removed.';
  const refusing = (answer: string | null) => {
    const ownerRefusal = vi.fn<
      NonNullable<SyncProviderAdapter['ownerRefusal']>
    >(() => Promise.resolve(answer));
    return { ...trackedAdapter({ ownerRefusal }), ownerRefusal };
  };
  const run = (adapter: SyncProviderAdapter, config: SyncConfigRow) => {
    const fake = jobSql(config);
    return runSyncConfigJobWith(fake.sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    }).then(() => fake);
  };

  it('stops before it asks the server for anything, says why, and removes nothing', async () => {
    const {
      adapter,
      ownerRefusal,
      resolveToken,
      listFolderContents,
      runImport,
    } = refusing(REFUSAL);

    const { sql, statements } = await run(adapter, PROJECT_CONFIG);

    expect(ownerRefusal).toHaveBeenCalledWith(sql, {
      organizationId: 'org-1',
      userId: 'owner-1',
      projectId: 'proj-1',
    });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(listFolderContents).not.toHaveBeenCalled();
    expect(runImport).not.toHaveBeenCalled();
    expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
      'error',
      expect.any(Number),
      'error',
      REFUSAL,
    ]);
    expect(
      statements.filter((s) =>
        /^(UPDATE app\.(documents|file_metadata)|DELETE FROM app\.documents)/.test(
          s.text,
        ),
      ),
    ).toEqual([]);
  });

  it('goes on as it did when its member may still sync into the project', async () => {
    const { adapter, ownerRefusal, resolveToken, runImport } = refusing(null);

    await run(adapter, PROJECT_CONFIG);

    expect(ownerRefusal).toHaveBeenCalledOnce();
    expect(resolveToken).toHaveBeenCalledOnce();
    expect(runImport).toHaveBeenCalledOnce();
  });

  it('asks about a project’s sync only: a sync of the library never meets it', async () => {
    const { adapter, ownerRefusal, resolveToken } = refusing(REFUSAL);

    await run(adapter, LIBRARY_CONFIG);

    expect(ownerRefusal).not.toHaveBeenCalled();
    expect(resolveToken).toHaveBeenCalledOnce();
  });

  it('asks nothing while the project is archived: the sync rests, as it did [ODRIVE-R12]', async () => {
    const { adapter, ownerRefusal } = refusing(REFUSAL);

    const { statements } = await run(adapter, {
      ...PROJECT_CONFIG,
      projectArchivedAt: 1_700_000_000_000,
    });

    expect(ownerRefusal).not.toHaveBeenCalled();
    expect(outcomeStamp(statements)?.values).toContain('paused');
  });

  it('tells its member nothing once they can no longer open the project', async () => {
    // The failure is an hour old, which is when the owner is told: not
    // someone who cannot read about the project any more.
    const failing = {
      ...PROJECT_CONFIG,
      status: 'error' as const,
      lastSyncStatus: 'error',
      errorSince: Date.now() - 2 * 60 * 60 * 1000,
    };
    vi.mocked(projectReadersAmong).mockResolvedValueOnce([]);
    const { adapter } = refusing(REFUSAL);

    const { statements } = await run(adapter, failing);

    expect(projectReadersAmong).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org-1',
      projectId: 'proj-1',
      userIds: ['owner-1'],
    });
    expect(notifyUser).not.toHaveBeenCalled();
    // The failure itself is stamped and shown on the project's Files tab.
    expect(outcomeStamp(statements)?.values[3]).toBe(REFUSAL);
  });

  it('tells a member who still reads the project, as it did', async () => {
    const failing = {
      ...PROJECT_CONFIG,
      status: 'error' as const,
      lastSyncStatus: 'error',
      errorSince: Date.now() - 2 * 60 * 60 * 1000,
    };
    const { adapter } = refusing(REFUSAL);

    await run(adapter, failing);

    expect(notifyUser).toHaveBeenCalledOnce();
  });

  describe('a notice nobody was given', () => {
    const SERVER_AWAY = 'The server is away';
    /** The row as a run that withheld the notice leaves it: the failure is
     * hours old, and nobody was told. */
    const untold = (hoursAgo: number): SyncConfigRow => ({
      ...PROJECT_CONFIG,
      status: 'error',
      lastSyncStatus: 'error',
      errorMessage: REFUSAL,
      errorSince: Date.now() - hoursAgo * 60 * 60 * 1000,
      failureNotifiedAt: null,
    });
    /** A run of the member who may sync again, whose server is away. */
    const awayRun = (config: SyncConfigRow) => {
      const { adapter } = refusing(null);
      adapter.resolveToken = vi.fn(() =>
        Promise.resolve({ success: false as const, error: SERVER_AWAY }),
      );
      return run(adapter, config);
    };

    it('is not stamped as told: the owner could not read the project, so nobody has been', async () => {
      vi.mocked(projectReadersAmong).mockResolvedValueOnce([]);
      const { adapter } = refusing(REFUSAL);

      const { statements } = await run(adapter, untold(2));

      expect(notifyUser).not.toHaveBeenCalled();
      // The episode's "told at" stays as it was: unset.
      expect(outcomeStamp(statements)?.text).toContain(
        'failure_notified_at_ms = failure_notified_at_ms',
      );
    });

    it('is given to the member at the first failed run after they may read the project again', async () => {
      // The state the run above left, three hours into the failure: the member
      // is back in the project's team, and the server is the one that is away.
      const { statements } = await awayRun(untold(3));

      expect(notifyUser).toHaveBeenCalledOnce();
      expect(vi.mocked(notifyUser).mock.calls[0]?.[1]).toMatchObject({
        userId: 'owner-1',
        titleKey: 'cloudSyncFailed',
        params: expect.objectContaining({
          reason: expect.stringContaining(SERVER_AWAY),
        }),
      });
      expect(outcomeStamp(statements)?.text).not.toContain(
        'failure_notified_at_ms = failure_notified_at_ms',
      );
    });

    it('is not held up by a question about the readers that fails: the failure is stamped, nobody is told, and the next run asks again', async () => {
      vi.mocked(projectReadersAmong).mockRejectedValueOnce(
        new Error('the database is restarting'),
      );
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { adapter } = refusing(REFUSAL);

      const { statements } = await run(adapter, untold(2));

      expect(notifyUser).not.toHaveBeenCalled();
      expect(outcomeStamp(statements)?.values[3]).toBe(REFUSAL);
      expect(outcomeStamp(statements)?.text).toContain(
        'failure_notified_at_ms = failure_notified_at_ms',
      );
      expect(errors).toHaveBeenCalledOnce();
    });
  });

  describe('a member who stops being allowed while a run is going', () => {
    const FILE_MS = 1_000;
    const HEARTBEAT_MS = 1_200;
    const NAMES = ['a.txt', 'b.txt', 'c.txt'];
    /** The folder lists all three: a run that files fewer was told to stop. */
    const THREE_FILES = vi.fn(() =>
      Promise.resolve({
        success: true,
        files: NAMES.map((name, index) => ({
          id: `f-${index + 1}`,
          name,
          size: 3,
        })),
      }),
    );
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** An import that files three files, one a second, and begins none once it
     * is told to stop: as the pipeline's loop does. */
    const slowImport = (filed: string[]) =>
      vi.fn<SyncProviderAdapter['runImport']>(async (_sql, args) => {
        for (const name of NAMES) {
          if (args.signal?.aborted === true) break;
          await new Promise((resolve) => setTimeout(resolve, FILE_MS));
          filed.push(name);
        }
        return {
          success: true,
          successCount: filed.length,
          failedCount: 0,
          skippedCount: 0,
          results: filed.map((name) => ({
            fileId: name,
            fileName: name,
            status: 'success' as const,
          })),
        };
      });
    /** A run of the sync, left to go on for ten seconds of the clock. */
    const goOn = async (
      adapter: SyncProviderAdapter,
      config: SyncConfigRow = PROJECT_CONFIG,
      docs: Record<string, unknown>[] = [],
    ) => {
      const { sql, statements } = jobSql(config, holding(docs));
      const running = runSyncConfigJobWith(
        sql,
        adapter,
        { organizationId: 'org-1', configId: 'cfg-1' },
        { heartbeatMs: HEARTBEAT_MS },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await running;
      return statements;
    };
    const allowedAtTheStart = () =>
      vi
        .fn<NonNullable<SyncProviderAdapter['ownerRefusal']>>()
        .mockResolvedValueOnce(null);

    it('stops at the file in hand, fails with the sentence that says why, and removes nothing', async () => {
      const filed: string[] = [];
      const ownerRefusal = allowedAtTheStart().mockResolvedValue(REFUSAL);
      const { adapter } = trackedAdapter({
        ownerRefusal,
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });

      const statements = await goOn(adapter, PROJECT_CONFIG, [
        DEPARTED,
        LISTED,
      ]);

      // Asked at the start, and again at the first heartbeat (1.2 s), while the
      // second file was being read: that file is finished and no third begins.
      expect(ownerRefusal).toHaveBeenCalledTimes(2);
      expect(filed).toEqual(['a.txt', 'b.txt']);
      expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
        'error',
        expect.any(Number),
        'error',
        REFUSAL,
      ]);
      // Not even what left the folder: the member may not run it any more.
      expect(purgeDocument).not.toHaveBeenCalled();
    });

    it('goes on to the end while the member is still allowed, asking again at the heartbeat', async () => {
      const filed: string[] = [];
      const ownerRefusal = vi
        .fn<NonNullable<SyncProviderAdapter['ownerRefusal']>>()
        .mockResolvedValue(null);
      const { adapter } = trackedAdapter({
        ownerRefusal,
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });

      const statements = await goOn(adapter);

      expect(filed).toEqual(NAMES);
      // At the start, and at the heartbeats at 1.2 s and 2.4 s of a run that
      // ends at 3 s.
      expect(ownerRefusal).toHaveBeenCalledTimes(3);
      expect(outcomeStamp(statements)?.values[2]).toBe('success');
    });

    it('goes on when the question cannot be answered, says so in the log and asks again at the next heartbeat', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const filed: string[] = [];
      const ownerRefusal = allowedAtTheStart().mockRejectedValue(
        new Error('the database is restarting'),
      );
      const { adapter } = trackedAdapter({
        ownerRefusal,
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });

      const statements = await goOn(adapter);

      expect(filed).toEqual(NAMES);
      expect(outcomeStamp(statements)?.values[2]).toBe('success');
      // Both heartbeats asked and both said they could not be answered.
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('config cfg-1'),
        'the database is restarting',
      );
    });

    it('asks nothing of a library sync, at the start or at a heartbeat', async () => {
      const filed: string[] = [];
      const ownerRefusal = vi
        .fn<NonNullable<SyncProviderAdapter['ownerRefusal']>>()
        .mockResolvedValue(REFUSAL);
      const { adapter } = trackedAdapter({
        ownerRefusal,
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });

      await goOn(adapter, LIBRARY_CONFIG);

      expect(ownerRefusal).not.toHaveBeenCalled();
      expect(filed).toEqual(NAMES);
    });

    it('is not mistaken for a stop at the time limit: the sentence is the member’s, and the job’s own signal still stops a run as before', async () => {
      const filed: string[] = [];
      const job = new AbortController();
      const { adapter } = trackedAdapter({
        ownerRefusal: allowedAtTheStart().mockResolvedValue(null),
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });
      const { sql, statements } = jobSql(PROJECT_CONFIG);
      const running = runSyncConfigJobWith(
        sql,
        adapter,
        { organizationId: 'org-1', configId: 'cfg-1' },
        { heartbeatMs: HEARTBEAT_MS, signal: job.signal },
      );
      await vi.advanceTimersByTimeAsync(1_200);
      job.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      await running;

      expect(filed).toEqual(['a.txt', 'b.txt']);
      expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
        'active',
        expect.any(Number),
        'stopped',
        null,
      ]);
    });

    describe('with the job’s own signal beside the run’s guard, as production always has', () => {
      /** A run with a job signal the test fires at `jobAbortAt` ms (never when
       * null) and a member who is refused from the first heartbeat (1.2 s). */
      const withJobSignal = async (
        jobAbortAt: number | null,
        heartbeatMs = HEARTBEAT_MS,
      ) => {
        const filed: string[] = [];
        const job = new AbortController();
        const ownerRefusal = allowedAtTheStart().mockResolvedValue(REFUSAL);
        const { adapter } = trackedAdapter({
          ownerRefusal,
          runImport: slowImport(filed),
          listFolderContents: THREE_FILES,
        });
        const { sql, statements } = jobSql(PROJECT_CONFIG);
        const running = runSyncConfigJobWith(
          sql,
          adapter,
          { organizationId: 'org-1', configId: 'cfg-1' },
          { heartbeatMs, signal: job.signal },
        );
        if (jobAbortAt !== null) {
          await vi.advanceTimersByTimeAsync(jobAbortAt);
          job.abort();
        }
        await vi.advanceTimersByTimeAsync(10_000);
        await running;
        return {
          filed,
          ownerRefusal,
          stamp: outcomeStamp(statements)?.values.slice(0, 4),
        };
      };

      it('ends with the member’s sentence when the refusal comes first and the job’s signal never fires', async () => {
        const { filed, stamp } = await withJobSignal(null);

        expect(filed).toEqual(['a.txt', 'b.txt']);
        expect(stamp).toEqual(['error', expect.any(Number), 'error', REFUSAL]);
      });

      it('ends with the member’s sentence when the refusal comes first and the job’s signal fires after it', async () => {
        // 1.2 s: the heartbeat's refusal; 1.5 s: the job's abort. The run's
        // signal keeps the reason of the first, which is the refusal.
        const { stamp } = await withJobSignal(1_500);

        expect(stamp).toEqual(['error', expect.any(Number), 'error', REFUSAL]);
      });

      it('ends as a run that stopped when the job’s signal comes first, though the refusal follows while the file in hand is still read: the next run is refused', async () => {
        // 0.5 s: the job's abort; 0.7 s: the heartbeat's refusal; 1 s: the
        // file in hand ends and the run stops.
        const { stamp, ownerRefusal } = await withJobSignal(500, 700);

        expect(ownerRefusal).toHaveBeenCalledTimes(2);
        expect(stamp).toEqual(['active', expect.any(Number), 'stopped', null]);
      });
    });

    it('asks at the heartbeat every five minutes by default, and asks what it asked at the start', async () => {
      const ownerRefusal = vi
        .fn<NonNullable<SyncProviderAdapter['ownerRefusal']>>()
        .mockResolvedValue(null);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { adapter } = trackedAdapter({
        ownerRefusal,
        listFolderContents: THREE_FILES,
        runImport: vi.fn<SyncProviderAdapter['runImport']>(async () => {
          await gate;
          return {
            success: true,
            successCount: 0,
            failedCount: 0,
            skippedCount: 3,
            results: [],
          };
        }),
      });
      const { sql } = jobSql(PROJECT_CONFIG);
      const running = runSyncConfigJobWith(sql, adapter, {
        organizationId: 'org-1',
        configId: 'cfg-1',
      });

      // The start's question, and not another before the first five minutes.
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(ownerRefusal).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ownerRefusal).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(ownerRefusal).toHaveBeenCalledTimes(3);
      // Every one of them asks the same of the same member and project.
      for (const call of ownerRefusal.mock.calls) {
        expect(call[1]).toEqual({
          organizationId: 'org-1',
          userId: 'owner-1',
          projectId: 'proj-1',
        });
      }

      release();
      await running;
    });

    it('finishes a removal the answer comes in the middle of and ends as the run would have, without a sentence that says nothing was removed: the next run is refused', async () => {
      // The import is over at once; the prune of the departed mirror takes
      // 2 s of the clock, and the heartbeat's refusal arrives at 1.2 s.
      vi.mocked(purgeDocument).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      });
      const ownerRefusal = allowedAtTheStart().mockResolvedValue(REFUSAL);
      const { adapter } = trackedAdapter({
        ownerRefusal,
        listFolderContents: THREE_FILES,
        runImport: vi.fn<SyncProviderAdapter['runImport']>(() =>
          Promise.resolve({
            success: true,
            successCount: 0,
            failedCount: 0,
            skippedCount: 3,
            results: NAMES.map((name, index) => ({
              fileId: `f-${index + 1}`,
              fileName: name,
              status: 'skipped' as const,
            })),
          }),
        ),
      });

      const statements = await goOn(adapter, PROJECT_CONFIG, [
        DEPARTED,
        LISTED,
      ]);

      expect(purgeDocument).toHaveBeenCalledOnce();
      expect(ownerRefusal).toHaveBeenCalledTimes(2);
      // The heartbeat's answer came during the removal: the run is not marked
      // stopped (it had read every file) and says nothing that is not true.
      expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
        'active',
        expect.any(Number),
        'success',
        null,
      ]);
    });

    it('tells the open pages of the files it had filed before the refusal ended it', async () => {
      const filed: string[] = [];
      const { adapter } = trackedAdapter({
        ownerRefusal: allowedAtTheStart().mockResolvedValue(REFUSAL),
        runImport: slowImport(filed),
        listFolderContents: THREE_FILES,
      });

      await goOn(adapter);

      expect(filed).toEqual(['a.txt', 'b.txt']);
      expect(emitHintInTx).toHaveBeenCalledWith(expect.anything(), {
        orgId: 'org-1',
        entity: 'document',
        entityId: null,
      });
    });
  });
});

describe('a run that reaches its time limit [ODRIVE-R21]', () => {
  /** The folder lists two files; the run is told to stop after the first. */
  const TWO_FILES = vi.fn(() =>
    Promise.resolve({
      success: true,
      files: [
        { id: 'f-1', name: 'a.txt', size: 3 },
        { id: 'f-2', name: 'b.txt', size: 3 },
      ],
    }),
  );
  /** An import that read the first of the two files and was told to stop at
   * its end, so the second was never begun. */
  const stoppingImport = (
    controller: AbortController,
    first: { status: 'success' | 'error'; error?: string } = {
      status: 'success',
    },
  ) =>
    vi.fn<SyncProviderAdapter['runImport']>(() => {
      controller.abort();
      return Promise.resolve({
        success: first.status === 'success',
        successCount: first.status === 'success' ? 1 : 0,
        failedCount: first.status === 'error' ? 1 : 0,
        skippedCount: 0,
        results: [
          {
            fileId: 'f-1',
            fileName: 'a.txt',
            ...first,
          },
        ],
      });
    });
  const runStopped = async (
    config: SyncConfigRow,
    docs: Record<string, unknown>[] = [],
    first: { status: 'success' | 'error'; error?: string } = {
      status: 'success',
    },
  ) => {
    const controller = new AbortController();
    const runImport = stoppingImport(controller, first);
    const { adapter } = trackedAdapter({
      runImport,
      listFolderContents: TWO_FILES,
    });
    const { sql, statements } = jobSql(config, holding(docs));
    await runSyncConfigJobWith(
      sql,
      adapter,
      { organizationId: 'org-1', configId: 'cfg-1' },
      { signal: controller.signal },
    );
    return { controller, runImport, statements };
  };

  it('hands the import the run’s signal, keeps what it read and removes only what left the folder', async () => {
    const { controller, runImport } = await runStopped(PROJECT_CONFIG, [
      DEPARTED,
      LISTED,
    ]);

    expect(runImport.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    // The mirror whose file left the folder goes, as in any run; the one whose
    // file is still there stays, read or not.
    expect(purgeDocument).toHaveBeenCalledOnce();
    expect(vi.mocked(purgeDocument).mock.calls[0]?.[2]).toMatchObject({
      id: 'doc-departed',
    });
  });

  it('stamps a run that stopped as a state of its own, not as a failure, and opens no episode', async () => {
    const { statements } = await runStopped(PROJECT_CONFIG);

    // status, last run, outcome, reason, episode start, told at.
    expect(outcomeStamp(statements)?.values.slice(0, 6)).toEqual([
      'active',
      expect.any(Number),
      'stopped',
      null,
      null,
      null,
    ]);
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it('is an ordinary run when it had read every file before the signal fired', async () => {
    // The signal fires during the last file: nothing was left unread, so the
    // run says what it did (here, a file it left out), not that it stopped.
    const controller = new AbortController();
    const runImport = vi.fn<SyncProviderAdapter['runImport']>(() => {
      controller.abort();
      return Promise.resolve({
        success: false,
        successCount: 1,
        failedCount: 1,
        skippedCount: 0,
        results: [
          { fileId: 'f-1', fileName: 'a.txt', status: 'success' },
          {
            fileId: 'f-2',
            fileName: 'b.txt',
            status: 'error',
            error: 'Refused.',
          },
        ],
      });
    });
    const { adapter } = trackedAdapter({
      runImport,
      listFolderContents: TWO_FILES,
    });
    const { sql, statements } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(
      sql,
      adapter,
      { organizationId: 'org-1', configId: 'cfg-1' },
      { signal: controller.signal },
    );

    expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
      'active',
      expect.any(Number),
      'partial: 1 file(s) failed',
      'b.txt: Refused.',
    ]);
  });

  it('says only that it stopped, and leaves the failed files of the run to the next one', async () => {
    // A run told to stop before it read every file is not told for what it
    // read: its stamp carries no failed-file reasons, the next run says them.
    const { statements } = await runStopped(PROJECT_CONFIG, [], {
      status: 'error',
      error: 'Refused.',
    });

    expect(outcomeStamp(statements)?.values.slice(0, 4)).toEqual([
      'active',
      expect.any(Number),
      'stopped',
      null,
    ]);
  });

  it('tells nobody of a second stop, however long the first fill has gone on', async () => {
    // The state the first stop leaves behind, six hours on: a run that is
    // making progress is not a sync that has been failing for an hour.
    const { statements } = await runStopped({
      ...PROJECT_CONFIG,
      lastSyncStatus: 'stopped',
      lastSyncAt: Date.now() - 6 * 60 * 60 * 1000,
    });

    expect(outcomeStamp(statements)?.values[0]).toBe('active');
    expect(outcomeStamp(statements)?.values[2]).toBe('stopped');
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it('ends a failure episode a run before it opened: the server answered, and the bell goes quiet', async () => {
    const failing: SyncConfigRow = {
      ...PROJECT_CONFIG,
      status: 'error',
      lastSyncStatus: 'error',
      errorMessage: 'The server is away',
      errorSince: Date.now() - 6 * 60 * 60 * 1000,
    };

    const { statements } = await runStopped(failing);

    expect(outcomeStamp(statements)?.values.slice(0, 6)).toEqual([
      'active',
      expect.any(Number),
      'stopped',
      null,
      null,
      null,
    ]);
    expect(notifyUser).not.toHaveBeenCalled();
    expect(dismissCloudSyncFailureNotifications).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1', userId: 'owner-1', configId: 'cfg-1' },
    );
  });

  it('hints the open pages of what it filed, as any run does', async () => {
    await runStopped(PROJECT_CONFIG);

    expect(emitHintInTx).toHaveBeenCalledWith(expect.anything(), {
      orgId: 'org-1',
      entity: 'document',
      entityId: null,
    });
  });

  it('is an ordinary run when the signal never fires', async () => {
    const { adapter, runImport } = trackedAdapter();
    const { sql, statements } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(
      sql,
      adapter,
      { organizationId: 'org-1', configId: 'cfg-1' },
      { signal: new AbortController().signal },
    );

    expect(runImport).toHaveBeenCalledOnce();
    expect(outcomeStamp(statements)?.values.slice(0, 3)).toEqual([
      'active',
      expect.any(Number),
      'success',
    ]);
  });
});

describe('the end of a run, whatever it did [ODRIVE-R21]', () => {
  const releasing = (overrides: Partial<SyncProviderAdapter> = {}) => {
    const releaseRun = vi.fn<NonNullable<SyncProviderAdapter['releaseRun']>>();
    return { ...trackedAdapter({ releaseRun, ...overrides }), releaseRun };
  };

  it('lets a source go of what it kept for the run, with the token the run carried', async () => {
    const { adapter, releaseRun } = releasing();
    const { sql } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(releaseRun).toHaveBeenCalledExactlyOnceWith('tok');
  });

  it('does so for a run that failed too', async () => {
    const { adapter, releaseRun } = releasing({
      listFolderContents: vi.fn(() =>
        Promise.resolve({ success: false, error: 'The server is away' }),
      ),
    });
    const { sql } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(releaseRun).toHaveBeenCalledExactlyOnceWith('tok');
  });

  it('has nothing to let go of when no token was opened', async () => {
    const { adapter, releaseRun } = releasing({
      resolveToken: vi.fn(() =>
        Promise.resolve({ success: false as const, error: 'refused' }),
      ),
    });
    const { sql } = jobSql(PROJECT_CONFIG);

    await runSyncConfigJobWith(sql, adapter, {
      organizationId: 'org-1',
      configId: 'cfg-1',
    });

    expect(releaseRun).not.toHaveBeenCalled();
  });
});

describe('the folder a project’s sync fills, filed by the import pipeline', () => {
  /** A run's filing, start to end: the engine's own items for a project, the
   * real import pipeline, the project's deps, and a database that remembers
   * the folders made (it answers a lookup by name, case-folded, as the
   * project's sibling index does). */
  async function fileThem(
    files: { id: string; name: string; relativePath: string }[],
    /** Documents a person already put in the project: a read of the documents
     * that does not ask for a source id finds every one of them. */
    people: { id: string; title: string; externalItemId: null }[] = [],
  ) {
    const folders: { id: string; name: string; parent: unknown }[] = [];
    let documents = 0;
    const { sql, statements } = recordingSql((s) => {
      if (s.text.includes('FROM app.documents')) {
        // The source id is the sync's only key: a person's document carries
        // none, so the lookup by id finds nothing of theirs.
        return s.text.includes('external_item_id = $') ? [] : people;
      }
      if (s.text.startsWith('INSERT INTO app.folders')) {
        const [, name, parent] = s.values;
        const folder = {
          id: `folder-${folders.length + 1}`,
          name: String(name),
          parent,
        };
        folders.push(folder);
        return [{ id: folder.id }];
      }
      if (s.text.startsWith('SELECT id, name FROM app.folders')) {
        // `lower(name) = lower($)`: the name arrives as given and Postgres
        // folds both sides, as the project's sibling index does.
        const [, , parent, asked] = s.values;
        return folders
          .filter(
            (folder) =>
              folder.parent === parent &&
              folder.name.toLowerCase() === String(asked).toLowerCase(),
          )
          .map((folder) => ({ id: folder.id, name: folder.name }));
      }
      if (s.text.startsWith('INSERT INTO app.documents')) {
        documents += 1;
        return [{ id: `doc-${documents}` }];
      }
      if (s.text.startsWith('SELECT id FROM app.webdav_sync_configs')) {
        return [{ id: 'cfg-1' }];
      }
      return undefined;
    });
    const deps = {
      ...createSyncImportDeps(sql, adapterFor(), 'org-1', {
        projectId: 'proj-1',
      }),
      getFileMetadata: () =>
        Promise.resolve({ success: true, data: { size: 3, modifiedAt: 1 } }),
      downloadToStorage: () =>
        Promise.resolve({
          success: true,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a blob ref stands in for the pipeline's brand
          storageId: 'blob-1' as never,
          mimeType: 'text/plain',
          size: 3,
        }),
    };
    const result = await importFilesFrom(
      SOURCE,
      {
        items: buildSyncImportItems(
          {
            configId: 'cfg-1',
            itemId: PROJECT_CONFIG.itemId,
            itemName: 'Alpha',
            rootless: true,
          },
          files.map((file) => ({ ...file, size: 3 })),
        ),
        organizationId: 'org-1',
        importType: 'sync',
        token: 'tok',
        userId: 'owner-1',
      },
      deps,
    );
    return { result, statements };
  }
  // The document insert's parameters, in column order: … title (1), …,
  // project (10), metadata (11), …, folder (13), …
  const TITLE = 1;
  const METADATA = 11;
  const FOLDER = 13;

  const FILES = [
    { id: 'i-1', name: 'offer.txt', relativePath: 'offer.txt' },
    { id: 'i-2', name: 'plan.txt', relativePath: '2026/plan.txt' },
    { id: 'i-3', name: 'q1.txt', relativePath: '2026/Q1/q1.txt' },
  ];

  it('files a top-level file at the root and a subfolder’s files in folders that hang from it, under no folder named for the server’s [ODRIVE-R15]', async () => {
    const { result, statements } = await fileThem(FILES);

    expect(result).toMatchObject({ successCount: 3, failedCount: 0 });
    const made = statements
      .filter(named('INSERT INTO app.folders'))
      .map((s) => [s.values[1], s.values[2] === null ? 'root' : 'under']);
    // `2026` at the root of the project, `Q1` under it, and nothing named
    // `Alpha` — the server's folder is the project, not a folder in it.
    expect(made).toEqual([
      ['2026', 'root'],
      ['Q1', 'under'],
    ]);
    const filed = statements
      .filter(named('INSERT INTO app.documents'))
      .map((s) => [s.values[TITLE], s.values[FOLDER]]);
    expect(filed).toEqual([
      ['offer.txt', null],
      ['plan.txt', 'folder-1'],
      ['q1.txt', 'folder-2'],
    ]);
  });

  it('finds a folder it made again by its name in any case, and folds the name in the database, not in JavaScript [ODRIVE-R15]', async () => {
    const { result, statements } = await fileThem([
      { id: 'i-1', name: 'a.txt', relativePath: 'Q1/a.txt' },
      { id: 'i-2', name: 'b.txt', relativePath: 'q1/b.txt' },
    ]);

    expect(result).toMatchObject({ successCount: 2, failedCount: 0 });
    // One folder for both spellings of `Q1`.
    expect(
      statements
        .filter(named('INSERT INTO app.folders'))
        .map((s) => s.values[1]),
    ).toEqual(['Q1']);
    // Every lookup says the fold itself and sends the name as the server gave it.
    const lookups = statements.filter(
      named('SELECT id, name FROM app.folders'),
    );
    expect(lookups.length).toBeGreaterThan(0);
    for (const lookup of lookups) {
      expect(lookup.text).toContain('lower(name) = lower($)');
    }
    expect(lookups.map((lookup) => lookup.values.at(-1))).toEqual(['Q1', 'q1']);
  });

  it('binds what it files to its sync, to be pruned with it and by nothing else [ODRIVE-R16]', async () => {
    const { statements } = await fileThem(FILES);

    for (const insert of statements.filter(
      named('INSERT INTO app.documents'),
    )) {
      expect(insert.values[METADATA]).toMatchObject({
        sourceMode: 'auto',
        syncConfigId: 'cfg-1',
      });
    }
  });

  it('leaves a file a person put at the root alone, though it bears the same name [ODRIVE-R16]', async () => {
    // A person's `offer.txt` already sits at the project's root. The sync
    // finds its own files by their server id and never by name: it files
    // its `offer.txt` beside the person's, and writes to no existing document
    // or folder.
    const person = {
      id: 'doc-person',
      title: 'offer.txt',
      externalItemId: null,
    };
    const { result, statements } = await fileThem(FILES, [person]);

    // Three documents of its own, the first the same name as the person's.
    expect(result).toMatchObject({ successCount: 3, failedCount: 0 });
    expect(
      statements
        .filter(named('INSERT INTO app.documents'))
        .map((s) => s.values[TITLE]),
    ).toEqual(['offer.txt', 'plan.txt', 'q1.txt']);
    // It asked for each file by its source id, and no read of the documents
    // went by a name.
    const reads = statements.filter((s) =>
      s.text.includes('FROM app.documents'),
    );
    expect(
      reads.filter((s) => s.text.includes('external_item_id = $')),
    ).toHaveLength(FILES.length);
    for (const read of reads) expect(read.text).not.toContain('title');
    // The person's document is in no statement: not read, written or removed;
    // and no document or folder was changed or removed at all.
    expect(
      statements.filter((s) => JSON.stringify(s.values).includes(person.id)),
    ).toEqual([]);
    expect(
      statements.filter((s) =>
        /^(UPDATE app\.(documents|folders)|DELETE FROM app\.(documents|folders))/.test(
          s.text,
        ),
      ),
    ).toEqual([]);
  });
});
