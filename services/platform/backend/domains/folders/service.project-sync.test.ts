// @vitest-environment node

/**
 * A project's tree is its sync's to keep. The sync rebuilds the folder it
 * fills on every run, so a rename of a folder at, inside or above it would
 * not hold and a delete would only be redone: the app refuses both, the way
 * it refuses a rename in a synced library tree, and the folder list says
 * which folder the sync fills and how it is doing.
 */

import type { Sql, TransactionSql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { deleteFolderCascade } from '../documents/service.ts';
import { loadProjectSyncHealth } from '../onedrive/sync-health.ts';
import type { ProjectAuthContext } from '../projects/service.ts';
import {
  assertProjectFolderNotSyncManaged,
  decorateProjectFolders,
  FolderError,
  renameFolder,
  type FolderRow,
} from './service.ts';

vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../onedrive/sync-health.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onedrive/sync-health.ts')>()),
  loadProjectSyncHealth: vi.fn(
    (await importOriginal<typeof import('../onedrive/sync-health.ts')>())
      .loadProjectSyncHealth,
  ),
}));

const ORG = 'org-1';

const folder = (id: string, overrides: Partial<FolderRow> = {}): FolderRow => ({
  id,
  organizationId: ORG,
  name: id,
  parentId: null,
  teamId: null,
  teamTags: [],
  projectId: 'proj-1',
  createdBy: 'user-1',
  createdAt: 1,
  ...overrides,
});

/** The project's tree: the folder the sync fills, a folder inside it, a
 * folder a person made beside it, and a folder of theirs that merely shares
 * the root's name. */
const FOLDERS: Record<string, FolderRow> = {
  alpha: folder('alpha', { name: 'Alpha' }),
  inside: folder('inside', { name: '2026', parentId: 'alpha' }),
  notes: folder('notes', { name: 'Notes' }),
  twin: folder('twin', { name: 'Alpha', parentId: 'notes' }),
  library: folder('library', { projectId: null }),
};
const PATHS: Record<string, string> = {
  alpha: 'Alpha',
  inside: 'Alpha/2026',
  notes: 'Notes',
  twin: 'Notes/Alpha',
};

const SYNC_ROW = {
  id: 'cfg-1',
  itemPath: 'Alpha',
  status: 'active',
  lastSyncStatus: 'success',
  lastSyncAt: 5,
  errorSince: null,
  errorMessage: null,
  ownerUserId: 'user-1',
  ownerName: 'Ada',
  ownerEmail: null,
};

interface Statement {
  text: string;
  values: unknown[];
}

function fakeDb(
  options: { sync?: Record<string, unknown> | null; failOn?: string } = {},
): { db: TransactionSql & Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const sync = options.sync === undefined ? SYNC_ROW : options.sync;
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    if (options.failOn !== undefined && text.includes(options.failOn)) {
      return Promise.reject(new Error('reached the statement after the gate'));
    }
    // The table is interpolated (`FROM ? cfg`): it is a value of the template.
    if (
      values.includes('app.webdav_sync_configs') &&
      text.includes('cfg.project_id = ?')
    ) {
      return Promise.resolve(sync === null ? [] : [sync]);
    }
    if (text.includes("string_agg(name, '/'")) {
      const asked = values.find(Array.isArray);
      const ids = Array.isArray(asked) ? asked.map(String) : [];
      return Promise.resolve(
        ids.flatMap((id) =>
          PATHS[id] === undefined ? [] : [{ folderId: id, path: PATHS[id] }],
        ),
      );
    }
    if (text.includes('FROM app.folders WHERE id = ? LIMIT 1')) {
      const found = FOLDERS[String(values[1])];
      return Promise.resolve(found ? [found] : []);
    }
    if (text.includes('FROM app.projects WHERE id = ? LIMIT 1')) {
      return Promise.resolve([
        {
          id: 'proj-1',
          organizationId: ORG,
          teamIds: [],
          teamId: null,
          sharedWithTeamIds: [],
          archivedAt: null,
        },
      ]);
    }
    return Promise.resolve([]);
  };
  const db = Object.assign(run, { unsafe: (text: string) => text });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for the postgres.js handle
  return { db: db as unknown as TransactionSql & Sql, statements };
}

const editor: ProjectAuthContext = {
  organizationId: ORG,
  userId: 'user-1',
  role: 'editor',
  teamIds: [],
};

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('the tree a project’s sync fills', () => {
  it.each([
    ['the folder the sync fills', 'alpha'],
    ['a folder inside it', 'inside'],
  ])('is not renamed or deleted at %s [FOLDER-R9]', async (_where, id) => {
    const { db } = fakeDb();

    const error = await refusal(
      assertProjectFolderNotSyncManaged(db, ORG, folder(id)),
    );

    expect(error).toBeInstanceOf(FolderError);
    expect(error).toMatchObject({ code: 'FOLDER_SYNC_MANAGED', status: 409 });
  });

  it('refuses a folder above the one the sync fills, too [FOLDER-R9]', async () => {
    // The root a sync fills may sit deeper than the project's top.
    const { db } = fakeDb({ sync: { ...SYNC_ROW, itemPath: 'Alpha/2026' } });

    expect(
      await refusal(
        assertProjectFolderNotSyncManaged(db, ORG, folder('alpha')),
      ),
    ).toMatchObject({ code: 'FOLDER_SYNC_MANAGED' });
  });

  it('leaves a person’s own folders alone, whatever they are called [FOLDER-R9]', async () => {
    const { db } = fakeDb();

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('notes')),
    ).resolves.toBeUndefined();
    // A folder that merely shares the root's name, elsewhere in the tree.
    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('twin')),
    ).resolves.toBeUndefined();
  });

  it('manages nothing once the sync is stopped, or when the project has none [FOLDER-R9]', async () => {
    const { db, statements } = fakeDb({ sync: null });

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('alpha')),
    ).resolves.toBeUndefined();
    // A stopped sync is not read at all: only `active` and `error` syncs are.
    expect(statements[0]?.text).toContain("status IN ('active', 'error')");
    expect(statements[0]?.text).toContain('cfg.project_id = ?');
  });

  it('asks nothing for a library folder, whose rule is its own [FOLDER-R9]', async () => {
    const { db, statements } = fakeDb();

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, FOLDERS.library as FolderRow),
    ).resolves.toBeUndefined();
    expect(statements).toHaveLength(0);
  });

  it('refuses a rename inside it and writes nothing, and renames a folder of the person’s own [FOLDER-R9]', async () => {
    const synced = fakeDb();
    expect(
      await refusal(renameFolder(synced.db, editor, 'inside', 'Renamed')),
    ).toMatchObject({ code: 'FOLDER_SYNC_MANAGED' });
    expect(
      synced.statements.some((s) => s.text.startsWith('UPDATE app.folders')),
    ).toBe(false);

    const own = fakeDb();
    await renameFolder(own.db, editor, 'notes', 'Renamed');
    expect(
      own.statements.some((s) => s.text.startsWith('UPDATE app.folders')),
    ).toBe(true);
  });

  it('is kept by the app’s delete, and not asked of the REST door’s [FOLDER-R9]', async () => {
    // Asked, the delete stops at the gate, before it touches a document.
    const asked = fakeDb();
    expect(
      await refusal(
        deleteFolderCascade(asked.db, editor, 'alpha', {
          refuseSyncedProjectTree: true,
        }),
      ),
    ).toMatchObject({ code: 'FOLDER_SYNC_MANAGED' });
    expect(vi.mocked(loadProjectSyncHealth)).toHaveBeenCalled();

    // Not asked, it goes past where the gate stands: the first read of the
    // documents below is reached (the fake ends it there).
    vi.mocked(loadProjectSyncHealth).mockClear();
    const unasked = fakeDb({ failOn: 'FROM app.documents' });
    expect(
      await refusal(deleteFolderCascade(unasked.db, editor, 'alpha')),
    ).toMatchObject({ message: 'reached the statement after the gate' });
    expect(vi.mocked(loadProjectSyncHealth)).not.toHaveBeenCalled();
  });
});

describe('the folder list of a project with a sync', () => {
  const all = (): FolderRow[] =>
    ['alpha', 'inside', 'notes', 'twin'].map((id) =>
      structuredClone(FOLDERS[id] as FolderRow),
    );

  it('says which folder the sync fills, how it is doing, and what is its tree [FOLDER-R10]', async () => {
    const { db } = fakeDb();

    const listed = await decorateProjectFolders(db, ORG, 'proj-1', all());
    const byId = new Map(listed.map((f) => [f.id, f]));

    expect(byId.get('alpha')).toMatchObject({
      syncConfigId: 'cfg-1',
      inSyncedTree: true,
      sync: {
        configId: 'cfg-1',
        provider: 'webdav_remote',
        status: 'healthy',
        ownerName: 'Ada',
      },
    });
    expect(byId.get('inside')).toMatchObject({ inSyncedTree: true });
    expect(byId.get('inside')).not.toHaveProperty('syncConfigId');
    // The person's own folders carry nothing — not even the one that shares
    // the root's name below another folder.
    expect(byId.get('notes')).not.toHaveProperty('inSyncedTree');
    expect(byId.get('twin')).not.toHaveProperty('inSyncedTree');
    expect(byId.get('twin')).not.toHaveProperty('sync');
  });

  it('flags a sync that stopped working on the folder it fills [FOLDER-R10]', async () => {
    const { db } = fakeDb({
      sync: {
        ...SYNC_ROW,
        status: 'error',
        lastSyncStatus: 'needs-reauth',
        errorSince: 9,
        errorMessage: 'Connect it again.',
      },
    });

    const listed = await decorateProjectFolders(db, ORG, 'proj-1', all());

    expect(listed.find((f) => f.id === 'alpha')?.sync).toMatchObject({
      status: 'failed',
      needsReauth: true,
      errorMessage: 'Connect it again.',
    });
  });

  it('reads every folder’s path in one query [FOLDER-R10]', async () => {
    const { db, statements } = fakeDb();

    await decorateProjectFolders(db, ORG, 'proj-1', all());

    expect(
      statements.filter((s) => s.text.includes("string_agg(name, '/'")),
    ).toHaveLength(1);
  });

  it('leaves the list as it is when the project has no sync [FOLDER-R10]', async () => {
    const { db, statements } = fakeDb({ sync: null });
    const folders = all();

    const listed = await decorateProjectFolders(db, ORG, 'proj-1', folders);

    expect(listed).toBe(folders);
    // Nothing was asked for the paths.
    expect(statements).toHaveLength(1);
  });
});
