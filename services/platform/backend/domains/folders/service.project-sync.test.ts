// @vitest-environment node

/**
 * A project's synced content sits at the project's root, with no folder of
 * its own, so what the sync keeps is the folders it made for the server's
 * subfolders: the ones holding files it mirrors, and the ones above those. The
 * sync rebuilds that tree on every run, so the app refuses a rename and a delete
 * there, the way it refuses a rename in a synced library tree; what a person
 * put in the project is theirs. The project says how its sync is doing, since
 * no folder can.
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
  getProjectSync,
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

/** The project's tree: `2026` and its `Q1` were made by the sync (a mirror
 * sits in `Q1`), `Notes` is a person's own with a file of theirs, `Drafts` a
 * person's folder inside the synced `2026`. */
const FOLDERS: Record<string, FolderRow> = {
  y2026: folder('y2026', { name: '2026' }),
  q1: folder('q1', { name: 'Q1', parentId: 'y2026' }),
  notes: folder('notes', { name: 'Notes' }),
  drafts: folder('drafts', { name: 'Drafts', parentId: 'y2026' }),
  library: folder('library', { projectId: null }),
};
/** What the sync's mirrors hold up: the folder holding one, and the folders
 * above it. */
const SYNCED = ['q1', 'y2026'];

const SYNC_ROW = {
  id: 'cfg-1',
  itemPath: null,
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
  options: {
    sync?: Record<string, unknown> | null;
    synced?: readonly string[];
    failOn?: string;
    project?: Record<string, unknown>;
  } = {},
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
    if (text.startsWith('WITH RECURSIVE held AS')) {
      return Promise.resolve((options.synced ?? SYNCED).map((id) => ({ id })));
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
          ...options.project,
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

describe('the folders a project’s sync fills', () => {
  it.each([
    ['one that holds a file the sync mirrors', 'q1'],
    ['one above it', 'y2026'],
  ])('are not renamed or deleted: %s [FOLDER-R9]', async (_what, id) => {
    const { db } = fakeDb();

    const error = await refusal(
      assertProjectFolderNotSyncManaged(db, ORG, folder(id)),
    );

    expect(error).toBeInstanceOf(FolderError);
    expect(error).toMatchObject({ code: 'FOLDER_SYNC_MANAGED', status: 409 });
  });

  it('leave a person’s own folders alone, beside the sync’s or inside it [FOLDER-R9]', async () => {
    const { db } = fakeDb();

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('notes')),
    ).resolves.toBeUndefined();
    // Made by a person inside a folder the sync made: holds none of its files.
    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('drafts')),
    ).resolves.toBeUndefined();
  });

  it('are found by this sync’s own mirrors, in this project alone [FOLDER-R9]', async () => {
    const { db, statements } = fakeDb();

    await assertProjectFolderNotSyncManaged(db, ORG, folder('notes'));

    const held = statements.find((s) => s.text.startsWith('WITH RECURSIVE'));
    expect(held?.text).toContain("d.metadata->>'syncConfigId' = ?");
    expect(held?.text).toContain("d.metadata->>'sourceMode' = 'auto'");
    expect(held?.text).toContain('d.project_id = ?');
    expect(held?.values).toEqual(
      expect.arrayContaining([ORG, 'proj-1', 'cfg-1']),
    );
  });

  it('manage nothing once the sync is stopped, or when the project has none [FOLDER-R9]', async () => {
    const { db, statements } = fakeDb({ sync: null });

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, folder('q1')),
    ).resolves.toBeUndefined();
    // A stopped sync is not read at all: only `active` and `error` syncs are,
    // and nothing is asked about the folders then.
    expect(statements[0]?.text).toContain("status IN ('active', 'error')");
    expect(statements[0]?.text).toContain('cfg.project_id = ?');
    expect(statements).toHaveLength(1);
  });

  it('leave a library folder to its own rule, asking nothing [FOLDER-R9]', async () => {
    const { db, statements } = fakeDb();

    await expect(
      assertProjectFolderNotSyncManaged(db, ORG, FOLDERS.library as FolderRow),
    ).resolves.toBeUndefined();
    expect(statements).toHaveLength(0);
  });

  it('refuse a rename and write nothing, while a person’s folder is renamed [FOLDER-R9]', async () => {
    const synced = fakeDb();
    expect(
      await refusal(renameFolder(synced.db, editor, 'q1', 'Renamed')),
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

  it('are kept by the app’s delete, and not asked of the REST door’s [FOLDER-R9]', async () => {
    // Asked, the delete stops at the gate, before it touches a document.
    const asked = fakeDb();
    expect(
      await refusal(
        deleteFolderCascade(asked.db, editor, 'y2026', {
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
      await refusal(deleteFolderCascade(unasked.db, editor, 'y2026')),
    ).toMatchObject({ message: 'reached the statement after the gate' });
    expect(vi.mocked(loadProjectSyncHealth)).not.toHaveBeenCalled();
  });
});

describe('the folder list of a project with a sync', () => {
  const all = (): FolderRow[] =>
    ['y2026', 'q1', 'notes', 'drafts'].map((id) =>
      structuredClone(FOLDERS[id] as FolderRow),
    );

  it('marks the folders its sync fills, and no folder of a person’s [FOLDER-R10]', async () => {
    const { db } = fakeDb();

    const listed = await decorateProjectFolders(db, ORG, 'proj-1', all());
    const marked = (id: string) =>
      listed.find((f) => f.id === id)?.inSyncedTree === true;

    expect(marked('y2026')).toBe(true);
    expect(marked('q1')).toBe(true);
    expect(marked('notes')).toBe(false);
    expect(marked('drafts')).toBe(false);
    // The mark is all a folder carries: how the sync is doing is the
    // project's, not a folder's.
    for (const row of listed) {
      expect(row).not.toHaveProperty('sync');
      expect(row).not.toHaveProperty('syncConfigId');
    }
  });

  it('reads the folders it fills in one query [FOLDER-R10]', async () => {
    const { db, statements } = fakeDb();

    await decorateProjectFolders(db, ORG, 'proj-1', all());

    expect(
      statements.filter((s) => s.text.startsWith('WITH RECURSIVE held')),
    ).toHaveLength(1);
  });

  it('lists a project with no sync, or a stopped one, as it is [FOLDER-R10]', async () => {
    const { db, statements } = fakeDb({ sync: null });
    const folders = all();

    const listed = await decorateProjectFolders(db, ORG, 'proj-1', folders);

    expect(listed).toBe(folders);
    // Only the sync was asked about.
    expect(statements).toHaveLength(1);
  });

  it('lists a project whose sync has filed nothing yet as it is [FOLDER-R10]', async () => {
    const { db } = fakeDb({ synced: [] });
    const folders = all();

    expect(await decorateProjectFolders(db, ORG, 'proj-1', folders)).toBe(
      folders,
    );
  });
});

describe('how a project’s sync is doing', () => {
  it('is told to anyone who can read the project, a failing sync too [FOLDER-R11]', async () => {
    const { db } = fakeDb({
      sync: {
        ...SYNC_ROW,
        status: 'error',
        lastSyncStatus: 'needs-reauth',
        errorSince: 9,
        errorMessage: 'Connect it again.',
      },
    });

    const sync = await getProjectSync(db, editor, 'proj-1');

    expect(sync).toMatchObject({
      configId: 'cfg-1',
      provider: 'webdav_remote',
      status: 'failed',
      needsReauth: true,
      errorMessage: 'Connect it again.',
      ownerName: 'Ada',
    });
  });

  it('tells a sync that left files out as that, with how many and why, and as no failure [FOLDER-R11]', async () => {
    const { db } = fakeDb({
      sync: {
        ...SYNC_ROW,
        lastSyncStatus: 'partial: 1 file(s) failed',
        errorMessage: 'Annex A.txt: This file is already a document elsewhere.',
      },
    });

    const sync = await getProjectSync(db, editor, 'proj-1');

    expect(sync).toMatchObject({
      configId: 'cfg-1',
      status: 'partial',
      filesFailed: 1,
      needsReauth: false,
      errorMessage: 'Annex A.txt: This file is already a document elsewhere.',
      ownerName: 'Ada',
    });
  });

  it('is null for a project with no sync that is syncing [FOLDER-R11]', async () => {
    const { db } = fakeDb({ sync: null });

    expect(await getProjectSync(db, editor, 'proj-1')).toBeNull();
  });

  it('is refused to someone who cannot read the project, and unknown to another organization [FOLDER-R11]', async () => {
    vi.mocked(loadProjectSyncHealth).mockClear();
    const restricted = fakeDb({ project: { teamIds: ['team-a'] } });
    expect(
      await refusal(getProjectSync(restricted.db, editor, 'proj-1')),
    ).toMatchObject({ code: 'PROJECT_FORBIDDEN' });
    // Nothing of the sync was read for them.
    expect(vi.mocked(loadProjectSyncHealth)).not.toHaveBeenCalled();

    const foreign = fakeDb({ project: { organizationId: 'org-2' } });
    expect(
      await refusal(getProjectSync(foreign.db, editor, 'proj-1')),
    ).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });
});
