// @vitest-environment node

/**
 * The door that registers a PROJECT's WebDAV sync and the read a connector
 * makes of one parent folder's projects. The config table is stood in for by
 * a small in-memory one that keeps its two unique keys (the server folder per
 * organization, the project per organization), so what is idempotent here is
 * what the database would let be.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findOrganizationMember } from '../../auth/membership.ts';
import { probeConnection, statEntry } from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  baseName,
  folderKey,
  folderScope,
} from '../../core/webdav_source/connection.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import {
  getProjectAuthContext,
  loadProjectOrThrow,
  ProjectError,
  type ProjectAuthContext,
  type ProjectRow,
} from '../projects/service.ts';
import {
  assertMayStopWebdavSync,
  createWebdavProjectSyncConfig,
  findOverlappingWebdavSync,
  listWebdavProjectSyncConfigs,
} from './project-sync.ts';
import {
  markWebdavNeedsReauth,
  readWebdavConnection,
  resolveWebdavSession,
} from './service.ts';

vi.mock('../../auth/membership.ts', () => ({
  findOrganizationMember: vi.fn(),
}));
vi.mock('../../jobs/enqueue.ts', () => ({ addJobInTx: vi.fn() }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../../core/webdav_source/client.ts', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../core/webdav_source/client.ts')
  >()),
  probeConnection: vi.fn(),
  statEntry: vi.fn(),
}));
// The project reads are the projects domain's own; its gates (`assertWritable`,
// `assertProjectActive`) run for real on the rows given here.
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(),
  loadProjectOrThrow: vi.fn(),
}));
vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  resolveWebdavSession: vi.fn(),
  readWebdavConnection: vi.fn(),
  markWebdavNeedsReauth: vi.fn(),
}));

const BASE = 'https://nas.example/dav';
const idOf = (path: string): string => `webdav:${BASE}#${path}`;

interface Row {
  id: string;
  orgId: string;
  userId: string;
  itemId: string;
  itemName: string;
  itemPath: string | null;
  projectId: string | null;
  remoteId: string | null;
  parentPath: string | null;
  status: 'active' | 'inactive' | 'error';
}

interface Statement {
  text: string;
  values: unknown[];
}

/** The config table, with its keys: `(org, item_id)` for every sync and
 * `(org, project_id)` for a project's. */
function configTable(
  initial: Row[] = [],
  /** A sync another door commits between the first look at the project and
   * the insert: the first look finds nothing, the insert loses to it. */
  racing?: Row,
) {
  const rows = [...initial];
  let raced = false;
  const statements: Statement[] = [];
  let nextId = rows.length;
  const view = (row: Row) => ({
    configId: row.id,
    organizationId: row.orgId,
    projectId: row.projectId,
    userId: row.userId,
    itemId: row.itemId,
    itemName: row.itemName,
    itemPath: row.itemPath,
    remoteId: row.remoteId,
    parentPath: row.parentPath,
    status: row.status,
    lastSyncStatus: null,
  });
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = '';
    const params: unknown[] = [];
    strings.forEach((part, index) => {
      text += part;
      if (index >= values.length) return;
      const value = values[index];
      if (typeof value === 'object' && value !== null && '__unsafe' in value) {
        text += String(value.__unsafe);
      } else {
        text += '$';
        params.push(value);
      }
    });
    const statement = {
      text: text.replace(/\s+/g, ' ').trim(),
      values: params,
    };
    statements.push(statement);

    if (statement.text.startsWith('INSERT INTO app.webdav_sync_configs')) {
      // The columns it names, in order: no library path, no storage prefix.
      const [orgId, userId, itemId, itemName, projectId, remoteId, parentPath] =
        params as [
          string,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
        ];
      const taken = rows.some(
        (row) =>
          row.orgId === orgId &&
          (row.itemId === itemId || row.projectId === projectId),
      );
      if (taken) return Promise.resolve([]);
      nextId += 1;
      rows.push({
        id: `cfg-${nextId}`,
        orgId,
        userId,
        itemId,
        itemName,
        itemPath: null,
        projectId,
        remoteId,
        parentPath,
        status: 'active',
      });
      return Promise.resolve([{ id: `cfg-${nextId}` }]);
    }
    if (
      statement.text.includes('WHERE org_id = $ AND project_id = $') &&
      !statement.text.startsWith('INSERT')
    ) {
      const [orgId, projectId] = params;
      if (racing !== undefined && !raced) {
        raced = true;
        rows.push(racing);
        return Promise.resolve([]);
      }
      return Promise.resolve(
        rows
          .filter((row) => row.orgId === orgId && row.projectId === projectId)
          .map(view),
      );
    }
    if (statement.text.includes('AND parent_path = $')) {
      const [orgId, parent] = params;
      return Promise.resolve(
        rows
          .filter(
            (row) =>
              row.orgId === orgId &&
              row.projectId !== null &&
              row.parentPath === parent,
          )
          .sort((a, b) => a.itemName.localeCompare(b.itemName))
          .map(view),
      );
    }
    if (statement.text.startsWith('UPDATE app.webdav_sync_configs SET')) {
      // What a repeat of the door writes down of where the folder sits now.
      const [parentPath, itemName, , id, orgId] = params as [
        string | null,
        string,
        number,
        string,
        string,
      ];
      const row = rows.find((r) => r.id === id && r.orgId === orgId);
      if (row === undefined) return Promise.resolve([]);
      row.parentPath = parentPath;
      row.itemName = itemName;
      return Promise.resolve([view(row)]);
    }
    if (statement.text.includes('starts_with(item_id')) {
      // The syncs of the organization at, above or below one folder: by item
      // id for a sync known by a path (the folder and each folder above it,
      // and, unless only what holds the folder is asked, anything whose id
      // starts with the folder's own followed by a slash), and by the path it
      // was last seen at for a project's sync known by its folder's key,
      // which holds no path in its id: the folder's own path unless the call
      // names an id that the sync's folder does not have, the folders above
      // it and, unless only what holds the folder is asked, anything below it.
      // A call made for a keyed sync of a member also holds that member's
      // syncs known by a path for ANY address, and lets a stopped library sync
      // go.
      const [
        orgId,
        ids,
        enclosingOnly,
        below,
        keyPrefix,
        exactPath,
        askedId,
        abovePaths,
        enclosingOnlyKeyed,
        belowPath,
        keyedFor,
        keyedForUser,
        itemPrefix,
        heldPaths,
        enclosingOnlyPaths,
        belowPathOfPaths,
        except,
        ,
        keyedForRelease,
      ] = params as [
        string,
        string[],
        boolean,
        string,
        string,
        string,
        string | null,
        string[],
        boolean,
        string,
        string | null,
        string | null,
        string,
        string[],
        boolean,
        string,
        string | null,
        string | null,
        string | null,
      ];
      const seenAt = (row: Row): string =>
        `${row.parentPath === '/' ? '' : row.parentPath}/${row.itemName}`;
      const pathOf = (itemId: string): string =>
        itemId.slice(itemId.indexOf('#') + 1);
      return Promise.resolve(
        rows
          .filter(
            (row) =>
              row.orgId === orgId &&
              (ids.includes(row.itemId) ||
                (!enclosingOnly && row.itemId.startsWith(below)) ||
                (row.projectId !== null &&
                  row.parentPath !== null &&
                  row.itemId.startsWith(keyPrefix) &&
                  ((seenAt(row) === exactPath &&
                    (row.remoteId === null ||
                      askedId === null ||
                      row.remoteId === askedId)) ||
                    abovePaths.includes(seenAt(row)) ||
                    (!enclosingOnlyKeyed &&
                      seenAt(row).startsWith(belowPath)))) ||
                (keyedFor !== null &&
                  row.userId === keyedForUser &&
                  row.itemId.startsWith(itemPrefix) &&
                  (heldPaths.includes(pathOf(row.itemId)) ||
                    (!enclosingOnlyPaths &&
                      pathOf(row.itemId).startsWith(belowPathOfPaths))))) &&
              (except === null || row.projectId !== except) &&
              (row.projectId !== null ||
                row.status !== 'inactive' ||
                keyedForRelease === null) &&
              (!statement.text.includes('AND project_id IS NOT NULL') ||
                row.projectId !== null),
          )
          .map((row) => ({
            configId: row.id,
            projectId: row.projectId,
            itemId: row.itemId,
          })),
      );
    }
    if (statement.text.startsWith('SELECT project_id AS "projectId"')) {
      const [configId, orgId] = params;
      return Promise.resolve(
        rows
          .filter((row) => row.id === configId && row.orgId === orgId)
          .map((row) => ({ projectId: row.projectId })),
      );
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(tag, {
    unsafe: (fragment: string) => ({ __unsafe: fragment }),
    begin: (fn: (tx: unknown) => Promise<unknown>) => fn(tag),
  });
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: sql as unknown as Sql,
    rows,
    statements,
  };
}

const project = (overrides: Partial<ProjectRow> = {}): ProjectRow =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the gates read
  ({
    id: 'proj-1',
    organizationId: 'org-1',
    name: 'Alpha',
    teamIds: [],
    teamId: null,
    sharedWithTeamIds: [],
    archivedAt: null,
    ...overrides,
  }) as ProjectRow;

const as = (role: string, teamIds: string[] = []): ProjectAuthContext => ({
  organizationId: 'org-1',
  userId: 'ada',
  role,
  teamIds,
});

const ASK = {
  organizationId: 'org-1',
  userId: 'ada',
  projectId: 'proj-1',
  remotePath: '/Projects/Alpha',
};

function connected() {
  // What the member's saved connection names, read without dialling.
  vi.mocked(readWebdavConnection).mockResolvedValue({
    connected: true,
    status: 'active',
    baseUrl: BASE,
    username: 'ada',
  });
  vi.mocked(resolveWebdavSession).mockResolvedValue({
    success: true,
    session: {
      baseUrl: BASE,
      authorization: 'Basic x',
      operatorAllowed: true,
    },
  });
  vi.mocked(probeConnection).mockResolvedValue(undefined);
  vi.mocked(statEntry).mockResolvedValue({
    path: '/Projects/Alpha',
    name: 'Alpha',
    size: 0,
    isCollection: true,
  });
}

/** The ids a server gives the folders of a project's parent: the parent has
 * one, and so has Alpha, under either of the names it has had. */
const FOLDER_IDS: Record<string, string | undefined> = {
  '/Projects': 'oc-fileid:100',
  '/Projects/Alpha': 'oc-fileid:8841',
  '/Projects/Alpha 2027': 'oc-fileid:8841',
  '/Projects/Beta': 'oc-fileid:8842',
  '/Clients': 'oc-fileid:100',
  '/Clients/Alpha': 'oc-fileid:8841',
};

/** A server that answers for each path the id it is given above, and none for
 * a path that is not. Every path is a folder. */
function serverGivesIds(ids: Record<string, string | undefined> = FOLDER_IDS) {
  vi.mocked(statEntry).mockImplementation((_session, path) => {
    const id = ids[path];
    return Promise.resolve({
      path,
      name: baseName(path),
      size: 0,
      isCollection: true,
      ...(id === undefined ? {} : { fileId: id }),
    });
  });
}

/** The key a project's sync is known by: the member, the id the server gives
 * the folder it sits under, and the folder's own. */
function keyOf(
  remoteId: string,
  parentRemoteId: string | null = 'oc-fileid:100',
  memberId = 'ada',
): string {
  return folderKey(
    folderScope({ memberId, parentRemoteId, normalizedBase: BASE }),
    remoteId,
  );
}

/** What the connector asks for Alpha, with the id and the parent it listed. */
const WITH_ID = {
  ...ASK,
  remoteId: 'oc-fileid:8841',
  parentPath: '/Projects',
};

/** Who asks: a member of the organization with this role, in these teams. */
function asking(role: string, teamIds: string[] = []) {
  vi.mocked(findOrganizationMember).mockResolvedValue({
    id: 'm-1',
    organizationId: 'org-1',
    userId: 'ada',
    role,
  });
  vi.mocked(getProjectAuthContext).mockResolvedValue(as(role, teamIds));
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  vi.clearAllMocks();
  asking('editor');
  vi.mocked(loadProjectOrThrow).mockResolvedValue(project());
  connected();
});

describe('registering a project’s sync: who may', () => {
  it('registers it for an editor who can change the project [WDSRC-R20]', async () => {
    const { sql, rows } = configTable();

    const result = await createWebdavProjectSyncConfig(sql, ASK);

    expect(result.outcome).toBe('created');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId: 'org-1',
      userId: 'ada',
      projectId: 'proj-1',
      itemId: idOf('/Projects/Alpha'),
      status: 'active',
    });
  });

  it.each([
    ['a plain member', 'member'],
    ['a disabled seat', 'disabled'],
  ])(
    'refuses %s before the server is dialled [WDSRC-R20]',
    async (_who, role) => {
      asking(role);
      const { sql, rows } = configTable();

      const error = await refusal(createWebdavProjectSyncConfig(sql, ASK));

      expect(error).toBeInstanceOf(SyncConfigError);
      expect(error).toMatchObject({ code: 'RBAC_FORBIDDEN', status: 403 });
      expect(resolveWebdavSession).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
    },
  );

  it('refuses someone who is no member of the organization [WDSRC-R20]', async () => {
    vi.mocked(findOrganizationMember).mockResolvedValue(null);
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'RBAC_FORBIDDEN' });
    expect(rows).toHaveLength(0);
  });

  it('answers a project of another organization as not found [WDSRC-R20]', async () => {
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ organizationId: 'org-2' }),
    );
    const { sql, rows } = configTable();

    const error = await refusal(createWebdavProjectSyncConfig(sql, ASK));

    expect(error).toBeInstanceOf(ProjectError);
    expect(error).toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('refuses an editor outside the teams the project is restricted to [WDSRC-R20]', async () => {
    asking('editor', ['team-b']);
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ teamIds: ['team-a'] }),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'PROJECT_FORBIDDEN' });
    expect(rows).toHaveLength(0);
  });

  it('refuses an archived project, whoever asks [WDSRC-R20]', async () => {
    asking('owner');
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ archivedAt: 1_700_000_000_000 }),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });
});

describe('registering a project’s sync: the folder and the connection', () => {
  it('registers nothing without a saved connection, and says to connect [WDSRC-R21]', async () => {
    vi.mocked(resolveWebdavSession).mockResolvedValue({
      success: false,
      error: 'Connect it again from Documents.',
      needsReauth: true,
    });
    const { sql, rows } = configTable();

    const error = await refusal(createWebdavProjectSyncConfig(sql, ASK));

    expect(error).toBeInstanceOf(WebdavSourceError);
    expect(error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(rows).toHaveLength(0);
  });

  it('says so when the deployment no longer admits the host [WDSRC-R21]', async () => {
    vi.mocked(resolveWebdavSession).mockResolvedValue({
      success: false,
      error: 'That host is not allowed.',
    });
    const { sql } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'HOST_REFUSED' });
  });

  it('marks the connection when the server refuses its password at the top folder [WDSRC-R21]', async () => {
    vi.mocked(probeConnection).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'Wrong password.'),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(markWebdavNeedsReauth).toHaveBeenCalledWith(sql, {
      organizationId: 'org-1',
      userId: 'ada',
    });
    expect(rows).toHaveLength(0);
  });

  it('reads a refusal below the top folder as the folder’s permission, not the password [WDSRC-R21]', async () => {
    vi.mocked(statEntry).mockRejectedValue(
      new WebdavSourceError('UNAUTHORIZED', 'Refused.'),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('registers nothing for a folder the account cannot see [WDSRC-R21]', async () => {
    vi.mocked(statEntry).mockRejectedValue(
      new WebdavSourceError('NOT_FOUND', 'Not found.'),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'NOT_FOUND' });
    expect(rows).toHaveLength(0);
  });

  it('refuses a path that is a file [WDSRC-R21]', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Projects/Alpha',
      name: 'Alpha',
      size: 10,
      isCollection: false,
    });
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'SYNC_ROOT_NOT_A_FOLDER' });
    expect(rows).toHaveLength(0);
  });

  it('refuses the whole server and a path that leaves the connected folder before dialling [WDSRC-R21]', async () => {
    const { sql } = configTable();

    expect(
      await refusal(
        createWebdavProjectSyncConfig(sql, { ...ASK, remotePath: '/' }),
      ),
    ).toMatchObject({ code: 'SYNC_ROOT_INVALID' });
    expect(
      await refusal(
        createWebdavProjectSyncConfig(sql, {
          ...ASK,
          remotePath: '/Projects/../Secret',
        }),
      ),
    ).toMatchObject({ code: 'INVALID_URL' });
    expect(resolveWebdavSession).not.toHaveBeenCalled();
  });
});

describe('a project has one sync', () => {
  it('makes the sync with no folder of its own in the project, and queues the first run [WDSRC-R22]', async () => {
    const { sql, rows, statements } = configTable();

    const { outcome, config } = await createWebdavProjectSyncConfig(sql, ASK);

    expect(outcome).toBe('created');
    expect(config).toMatchObject({
      projectId: 'proj-1',
      itemName: 'Alpha',
      remotePath: '/Projects/Alpha',
      status: 'active',
    });
    // The project IS the server's folder: the sync has no library path, and
    // no folder named for the server's is made in the project.
    expect(config.itemPath).toBeNull();
    expect(
      statements.filter((s) => s.text.includes('app.folders')),
    ).toHaveLength(0);
    expect(addJobInTx).toHaveBeenCalledWith(
      expect.anything(),
      'webdav.sync_config',
      { organizationId: 'org-1', configId: rows[0]?.id },
      { singletonKey: `webdav-sync-${rows[0]?.id}` },
    );
    expect(emitHintInTx).toHaveBeenCalledOnce();
  });

  it('answers the sync it has when asked again, and asks nothing of the server [WDSRC-R22]', async () => {
    const { sql, rows } = configTable();
    const first = await createWebdavProjectSyncConfig(sql, ASK);
    vi.clearAllMocks();
    asking('editor');
    vi.mocked(loadProjectOrThrow).mockResolvedValue(project());

    const again = await createWebdavProjectSyncConfig(sql, ASK);

    expect(again.outcome).toBe('existing');
    expect(again.config).toEqual(first.config);
    expect(rows).toHaveLength(1);
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(probeConnection).not.toHaveBeenCalled();
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  describe('when the server the connection names is not the one the sync was made for', () => {
    const synced = {
      id: 'cfg-1',
      orgId: 'org-1',
      userId: 'ada',
      itemId: idOf('/Projects/Alpha'),
      itemName: 'Alpha',
      itemPath: null,
      projectId: 'proj-1',
      remoteId: null,
      parentPath: null,
      status: 'active' as const,
    };

    it('answers another folder, for the same path on another address, and dials nothing [WDSRC-R22]', async () => {
      // The NAS was connected again under another address: the sync fails on
      // every run, and a connector that asks for the same path must not read
      // that as the folder it already syncs.
      vi.mocked(readWebdavConnection).mockResolvedValue({
        connected: true,
        status: 'active',
        baseUrl: 'https://nas.example/webdav',
      });
      const { sql, rows, statements } = configTable([synced]);

      const result = await createWebdavProjectSyncConfig(sql, ASK);

      expect(result.outcome).toBe('other_folder');
      expect(result.config.configId).toBe('cfg-1');
      expect(result.config.itemId).toBe(idOf('/Projects/Alpha'));
      expect(rows).toEqual([synced]);
      expect(resolveWebdavSession).not.toHaveBeenCalled();
      expect(probeConnection).not.toHaveBeenCalled();
      expect(statements.some((s) => s.text.startsWith('UPDATE'))).toBe(false);
    });

    it('still answers the same folder when the connection names the same address [WDSRC-R22]', async () => {
      const { sql } = configTable([synced]);

      expect((await createWebdavProjectSyncConfig(sql, ASK)).outcome).toBe(
        'existing',
      );
    });

    it('answers the same folder when there is no saved connection to compare with [WDSRC-R22]', async () => {
      vi.mocked(readWebdavConnection).mockResolvedValue({ connected: false });
      const { sql } = configTable([synced]);

      expect((await createWebdavProjectSyncConfig(sql, ASK)).outcome).toBe(
        'existing',
      );
    });
  });

  it('keeps the sync as it was when asked for another folder, and says so [WDSRC-R22]', async () => {
    serverGivesIds();
    const { sql, rows, statements } = configTable();
    const first = await createWebdavProjectSyncConfig(sql, WITH_ID);
    vi.clearAllMocks();
    asking('editor');
    vi.mocked(loadProjectOrThrow).mockResolvedValue(project());

    const other = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remotePath: '/Projects/Beta',
      remoteId: 'oc-fileid:8842',
      parentPath: '/Projects',
    });

    expect(other.outcome).toBe('other_folder');
    // Unchanged: the folder, the id and the owner are the first sync's.
    expect(other.config).toEqual(first.config);
    expect(other.config.remotePath).toBe('/Projects/Alpha');
    expect(other.config.remoteId).toBe('oc-fileid:8841');
    expect(rows).toHaveLength(1);
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(statements.filter((s) => s.text.startsWith('UPDATE'))).toHaveLength(
      0,
    );
  });

  it('does not wake a sync that was stopped [WDSRC-R22]', async () => {
    const { sql, statements } = configTable([
      {
        id: 'cfg-1',
        orgId: 'org-1',
        userId: 'ada',
        itemId: idOf('/Projects/Alpha'),
        itemName: 'Alpha',
        itemPath: null,
        projectId: 'proj-1',
        remoteId: null,
        parentPath: null,
        status: 'inactive',
      },
    ]);

    const result = await createWebdavProjectSyncConfig(sql, ASK);

    expect(result.outcome).toBe('existing');
    expect(result.config.status).toBe('inactive');
    expect(statements.some((s) => s.text.startsWith('UPDATE'))).toBe(false);
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('answers the winner when a second door for the same project loses the insert [WDSRC-R22]', async () => {
    const { sql, rows } = configTable([], {
      id: 'cfg-winner',
      orgId: 'org-1',
      userId: 'noah',
      itemId: idOf('/Projects/Alpha'),
      itemName: 'Alpha',
      itemPath: null,
      projectId: 'proj-1',
      remoteId: null,
      parentPath: null,
      status: 'active',
    });

    const result = await createWebdavProjectSyncConfig(sql, ASK);

    expect(result.outcome).toBe('existing');
    expect(result.config.configId).toBe('cfg-winner');
    expect(rows).toHaveLength(1);
    expect(addJobInTx).not.toHaveBeenCalled();
  });
});

describe('a server folder is synced once', () => {
  const library = {
    id: 'cfg-lib',
    orgId: 'org-1',
    userId: 'noah',
    itemId: idOf('/Projects/Alpha'),
    itemName: 'Alpha',
    itemPath: 'Library/Alpha',
    projectId: null,
    remoteId: null,
    parentPath: null,
    status: 'active' as const,
  };

  it('refuses a folder the library already syncs, and changes nothing [WDSRC-R23]', async () => {
    const { sql, rows } = configTable([library]);

    const error = await refusal(createWebdavProjectSyncConfig(sql, ASK));

    expect(error).toBeInstanceOf(SyncConfigError);
    expect(error).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT', status: 409 });
    expect(rows).toEqual([library]);
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('refuses a folder another project already syncs [WDSRC-R23]', async () => {
    const { sql, rows } = configTable([
      { ...library, id: 'cfg-beta', projectId: 'proj-2', itemPath: null },
    ]);

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, ASK)),
    ).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT' });
    expect(rows).toHaveLength(1);
  });

  it('lets another organization sync the same path of its own server [WDSRC-R23]', async () => {
    const { sql, rows } = configTable([{ ...library, orgId: 'org-2' }]);

    const result = await createWebdavProjectSyncConfig(sql, ASK);

    expect(result.outcome).toBe('created');
    expect(rows).toHaveLength(2);
  });

  describe('and so is a folder inside or above one that is synced', () => {
    // A file is one document of the organization, so a folder at, inside or
    // above one the library or a project syncs would meet its files in the
    // other place on every run.
    it.each([
      ['a folder above it', '/Projects'],
      ['the whole server', '/'],
      ['a folder inside it', '/Projects/Alpha/2026'],
      ['a single file inside it', '/Projects/Alpha/Offer.pdf'],
    ])(
      'refuses a folder when the library syncs %s, before the server is dialled [WDSRC-R23]',
      async (_where, held) => {
        const heldByTheLibrary = { ...library, itemId: idOf(held) };
        const { sql, rows } = configTable([heldByTheLibrary]);

        const error = await refusal(createWebdavProjectSyncConfig(sql, ASK));

        expect(error).toBeInstanceOf(SyncConfigError);
        expect(error).toMatchObject({
          code: 'SYNC_CONFIG_CONFLICT',
          status: 409,
        });
        expect(rows).toEqual([heldByTheLibrary]);
        expect(probeConnection).not.toHaveBeenCalled();
        expect(addJobInTx).not.toHaveBeenCalled();
      },
    );

    it('refuses a folder inside or above the folder of another project [WDSRC-R23]', async () => {
      for (const held of ['/Projects', '/Projects/Alpha/2026']) {
        const { sql, rows } = configTable([
          {
            ...library,
            id: 'cfg-beta',
            itemId: idOf(held),
            itemPath: null,
            projectId: 'proj-2',
          },
        ]);

        expect(
          await refusal(createWebdavProjectSyncConfig(sql, ASK)),
        ).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT' });
        expect(rows).toHaveLength(1);
      }
    });

    it('counts a sync that was stopped, since its documents are where they were [WDSRC-R23]', async () => {
      const { sql } = configTable([
        { ...library, itemId: idOf('/Projects'), status: 'inactive' },
      ]);

      expect(
        await refusal(createWebdavProjectSyncConfig(sql, ASK)),
      ).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT' });
    });

    it('lets a sibling, a name that only starts like it, and the same path of another server be [WDSRC-R23]', async () => {
      const { sql, rows } = configTable([
        { ...library, id: 'cfg-1', itemId: idOf('/Projects/Beta') },
        { ...library, id: 'cfg-2', itemId: idOf('/Projects/Alpha2') },
        {
          ...library,
          id: 'cfg-3',
          itemId: 'webdav:https://other.example/dav#/Projects',
        },
      ]);

      const result = await createWebdavProjectSyncConfig(sql, ASK);

      expect(result.outcome).toBe('created');
      expect(rows).toHaveLength(4);
    });
  });
});

describe('a project’s sync known by its folder’s key holds its folder as a path does [WDSRC-R23]', () => {
  // The key holds no path, so the folder is held by where it was last seen:
  // the folder it sits under and its name.
  const beta: Row = {
    id: 'cfg-beta',
    orgId: 'org-1',
    userId: 'noah',
    itemId: keyOf('oc-fileid:8842', 'oc-fileid:100', 'noah'),
    itemName: 'Beta',
    itemPath: null,
    projectId: 'proj-2',
    remoteId: 'oc-fileid:8842',
    parentPath: '/Projects',
    status: 'active',
  };
  const asksFor = (db: Sql, remotePath: string, projectsOnly = false) =>
    findOverlappingWebdavSync(db, {
      organizationId: 'org-1',
      baseUrl: BASE,
      remotePath,
      ...(projectsOnly ? { projectsOnly: true } : {}),
    });

  it.each([
    ['the same folder', '/Projects/Beta'],
    ['a folder above it', '/Projects'],
    ['a folder inside it', '/Projects/Beta/2026'],
    ['a file inside it', '/Projects/Beta/Offer.pdf'],
  ])(
    'refuses a project’s sync for %s, before the server is dialled [WDSRC-R23]',
    async (_where, asked) => {
      const { sql, rows } = configTable([beta]);

      const error = await refusal(
        createWebdavProjectSyncConfig(sql, { ...ASK, remotePath: asked }),
      );

      expect(error).toMatchObject({
        code: 'SYNC_CONFIG_CONFLICT',
        status: 409,
      });
      expect(rows).toEqual([beta]);
      expect(probeConnection).not.toHaveBeenCalled();
    },
  );

  it('lets a folder that has another id take the name the sync last saw its folder under, and keeps the sync it is beside as it was [WDSRC-R23]', async () => {
    // Beta's folder was deleted and another made under its name: the server
    // gives the new folder an id of its own, so it is not the folder Beta's
    // sync holds, and it gets a sync of its own beside the one that can no
    // longer find its folder.
    serverGivesIds({ ...FOLDER_IDS, '/Projects/Beta': 'oc-fileid:9999' });
    const { sql, rows } = configTable([beta]);

    const made = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remotePath: '/Projects/Beta',
      remoteId: 'oc-fileid:9999',
      parentPath: '/Projects',
    });

    expect(made.outcome).toBe('created');
    expect(made.config.itemId).toBe(keyOf('oc-fileid:9999'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(beta);
    expect(rows[1]).toMatchObject({
      projectId: 'proj-1',
      remoteId: 'oc-fileid:9999',
      itemName: 'Beta',
      parentPath: '/Projects',
    });
  });

  it('still refuses the folder the sync holds when the call names its id, before the server is dialled [WDSRC-R23]', async () => {
    const { sql, rows } = configTable([beta]);

    const error = await refusal(
      createWebdavProjectSyncConfig(sql, {
        ...ASK,
        remotePath: '/Projects/Beta',
        remoteId: 'oc-fileid:8842',
        parentPath: '/Projects',
      }),
    );

    expect(error).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT', status: 409 });
    expect(rows).toEqual([beta]);
    expect(probeConnection).not.toHaveBeenCalled();
  });

  it('takes an id as another folder’s only when the server is asked to confirm it, so an id without the parent leaves the path held [WDSRC-R23]', async () => {
    const { sql, rows } = configTable([beta]);

    const error = await refusal(
      createWebdavProjectSyncConfig(sql, {
        ...ASK,
        remotePath: '/Projects/Beta',
        remoteId: 'oc-fileid:9999',
      }),
    );

    expect(error).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT' });
    expect(rows).toEqual([beta]);
    expect(probeConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['a folder above it', '/Projects', '/'],
    ['a folder inside it', '/Projects/Beta/2026', '/Projects/Beta'],
  ])(
    'holds %s whatever id the asked folder has [WDSRC-R23]',
    async (_where, asked, parent) => {
      const { sql, rows } = configTable([beta]);

      const error = await refusal(
        createWebdavProjectSyncConfig(sql, {
          ...ASK,
          remotePath: asked,
          remoteId: 'oc-fileid:9999',
          parentPath: parent,
        }),
      );

      expect(error).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT' });
      expect(rows).toEqual([beta]);
      expect(probeConnection).not.toHaveBeenCalled();
    },
  );

  it('reads the id it is asked with: another id at the held path is no overlap, the same id, none and a sync that kept none are [WDSRC-R23]', async () => {
    const { sql } = configTable([beta]);
    const asks = (remotePath: string, remoteId?: string) =>
      findOverlappingWebdavSync(sql, {
        organizationId: 'org-1',
        baseUrl: BASE,
        remotePath,
        ...(remoteId === undefined ? {} : { remoteId }),
      });

    expect(await asks('/Projects/Beta', 'oc-fileid:9999')).toBeNull();
    expect(await asks('/Projects/Beta', 'oc-fileid:8842')).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await asks('/Projects/Beta')).toMatchObject({
      configId: 'cfg-beta',
    });
    // The folders above and below the held path are held whatever the id.
    expect(await asks('/Projects', 'oc-fileid:9999')).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await asks('/Projects/Beta/2026', 'oc-fileid:9999')).toMatchObject({
      configId: 'cfg-beta',
    });
    // A sync that kept no id cannot say its folder is another one.
    const { sql: unkeyed } = configTable([{ ...beta, remoteId: null }]);
    expect(
      await findOverlappingWebdavSync(unkeyed, {
        organizationId: 'org-1',
        baseUrl: BASE,
        remotePath: '/Projects/Beta',
        remoteId: 'oc-fileid:9999',
      }),
    ).toMatchObject({ configId: 'cfg-beta' });
  });

  it('lets a sibling, a name that only starts like the folder’s, and another project’s folder under another parent be [WDSRC-R23]', async () => {
    serverGivesIds();
    for (const held of [
      { ...beta, itemName: 'Alpha2' },
      { ...beta, itemName: 'Gamma' },
      { ...beta, parentPath: '/Archive' },
    ]) {
      const { sql } = configTable([held]);

      const result = await createWebdavProjectSyncConfig(sql, WITH_ID);

      expect(result.outcome).toBe('created');
    }
  });

  it('keeps the library out of the folder, and anything above it, by the same reading [WDSRC-R23]', async () => {
    const { sql } = configTable([beta]);

    for (const asked of [
      '/Projects/Beta',
      '/Projects/Beta/2026',
      '/Projects',
    ]) {
      expect(await asksFor(sql, asked, true)).toMatchObject({
        configId: 'cfg-beta',
        projectId: 'proj-2',
      });
    }
    // A sibling of the folder, and the folder of nothing, are the library's.
    expect(await asksFor(sql, '/Projects/Alpha', true)).toBeNull();
    expect(await asksFor(sql, '/Archive', true)).toBeNull();
  });

  it('asked only what holds a folder, holds it by the sync’s folder and by each folder above it, never by what lies below it [WDSRC-R23]', async () => {
    // A pass that makes a project for each folder inside a base folder asks it
    // once before anything is made: the projects' own syncs below the base
    // folder are not what it looks for, a sync of the base folder or above it
    // is.
    const { sql } = configTable([beta]);
    const holds = (remotePath: string) =>
      findOverlappingWebdavSync(sql, {
        organizationId: 'org-1',
        baseUrl: BASE,
        remotePath,
        enclosingOnly: true,
      });

    expect(await holds('/Projects/Beta')).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await holds('/Projects/Beta/2026')).toMatchObject({
      configId: 'cfg-beta',
    });
    // Beta's folder lies below `/Projects` and the server's top: asked for
    // them as a base folder, it is one of the projects' own syncs.
    expect(await holds('/Projects')).toBeNull();
    expect(await holds('/')).toBeNull();
    // Not asked so, it is held, as a second sync of the base folder meets it.
    expect(await asksFor(sql, '/Projects')).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await holds('/Projects/Alpha')).toBeNull();
  });

  it('holds the whole server through a project’s sync, and no other organization’s [WDSRC-R23]', async () => {
    const { sql } = configTable([
      beta,
      { ...beta, id: 'cfg-x', orgId: 'org-2' },
    ]);

    expect(await asksFor(sql, '/', true)).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(
      await findOverlappingWebdavSync(sql, {
        organizationId: 'org-3',
        baseUrl: BASE,
        remotePath: '/',
        projectsOnly: true,
      }),
    ).toBeNull();
  });

  it('holds a folder at the top of the server under its own name [WDSRC-R23]', async () => {
    const { sql } = configTable([
      { ...beta, parentPath: '/', itemName: 'Beta' },
    ]);

    expect(await asksFor(sql, '/Beta', true)).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await asksFor(sql, '/Beta/2026', true)).toMatchObject({
      configId: 'cfg-beta',
    });
    expect(await asksFor(sql, '/Beta2', true)).toBeNull();
  });
});

describe('what holds a folder, asked apart from what lies below it', () => {
  const held = (itemPath: string, overrides: Partial<Row> = {}): Row => ({
    id: `cfg-${itemPath}`,
    orgId: 'org-1',
    userId: 'noah',
    itemId: idOf(itemPath),
    itemName: 'held',
    itemPath: null,
    projectId: null,
    remoteId: null,
    parentPath: null,
    status: 'active',
    ...overrides,
  });
  const ask = (
    rows: Row[],
    args: { enclosingOnly?: boolean; baseUrl?: string } = {},
  ) =>
    findOverlappingWebdavSync(configTable(rows).sql, {
      organizationId: 'org-1',
      baseUrl: args.baseUrl ?? BASE,
      remotePath: '/Clients',
      ...(args.enclosingOnly === undefined
        ? {}
        : { enclosingOnly: args.enclosingOnly }),
    });

  it('counts the folder itself and each folder above it, the whole server included [WDSRC-R23]', async () => {
    for (const path of ['/Clients', '/', '/Clients/']) {
      const found = await ask([held(path === '/Clients/' ? '/' : path)], {
        enclosingOnly: true,
      });
      expect(found, path).toMatchObject({
        itemId: idOf(path === '/Clients/' ? '/' : path),
      });
    }
  });

  it('counts a stopped sync and a project’s sync as it counts a library one [WDSRC-R23]', async () => {
    await expect(
      ask([held('/Clients', { status: 'inactive' })], { enclosingOnly: true }),
    ).resolves.not.toBeNull();
    await expect(
      ask([held('/', { projectId: 'proj-9' })], { enclosingOnly: true }),
    ).resolves.toMatchObject({ projectId: 'proj-9' });
  });

  it('leaves out what lies below the folder, which a pass over the folder makes itself [WDSRC-R23]', async () => {
    // Each folder directly inside `/Clients` has a project and a sync of its
    // own, and a sync deeper still is below it as well: none of them holds
    // `/Clients`, though every one of them overlaps it.
    const below = [
      held('/Clients/Acme AG', { projectId: 'proj-1' }),
      held('/Clients/Acme AG/2026'),
    ];
    await expect(ask(below, { enclosingOnly: true })).resolves.toBeNull();
    await expect(ask(below)).resolves.not.toBeNull();
    await expect(ask(below, { enclosingOnly: false })).resolves.not.toBeNull();
  });

  it('leaves out a sibling, a name that only starts like the folder, another server and another organization [WDSRC-R23]', async () => {
    const elsewhere = [
      held('/Archive'),
      held('/Clients2'),
      held('/Clients', {
        id: 'cfg-other-server',
        itemId: 'webdav:https://other.example/dav#/Clients',
      }),
      held('/Clients', { id: 'cfg-other-org', orgId: 'org-2' }),
    ];
    await expect(ask(elsewhere, { enclosingOnly: true })).resolves.toBeNull();
  });
});

describe('what holds a folder for a sync known by its folder’s key', () => {
  // A project's sync that is known by its folder's key names its files by that
  // key, so they never meet the documents of a library sync (WDSRC-R35), and a
  // library sync that was stopped holds nothing of the server any more. A
  // library sync of the same member that was made for another address of the
  // server still holds it: it fails now, and mirrors the whole tree again the
  // moment that address is connected again.
  const OLD_ADDRESS = 'https://old.example/dav';
  const libraryAt = (
    path: string,
    overrides: Partial<Row> = {},
    base = BASE,
  ): Row => ({
    id: `cfg-${base}-${path}-${overrides.status ?? 'active'}`,
    orgId: 'org-1',
    userId: 'ada',
    itemId: `webdav:${base}#${path}`,
    itemName: 'held',
    itemPath: 'Library/held',
    projectId: null,
    remoteId: null,
    parentPath: null,
    status: 'active',
    ...overrides,
  });
  const holds = (
    rows: Row[],
    remotePath: string,
    args: { keyedFor?: string; enclosingOnly?: boolean } = {},
  ) =>
    findOverlappingWebdavSync(configTable(rows).sql, {
      organizationId: 'org-1',
      baseUrl: BASE,
      remotePath,
      ...args,
    });

  it('lets a stopped library sync release its folder, the folders above it and the folders below it [WDSRC-R23]', async () => {
    for (const held of [
      '/Projects/Alpha',
      '/Projects',
      '/',
      '/Projects/Alpha/2026',
    ]) {
      const stopped = libraryAt(held, { status: 'inactive' });
      expect(
        await holds([stopped], '/Projects/Alpha', { keyedFor: 'ada' }),
        held,
      ).toBeNull();
      // Asked for no keyed sync, it is held as before: a file known by a path
      // would meet the stopped sync's document.
      expect(await holds([stopped], '/Projects/Alpha'), held).toMatchObject({
        configId: stopped.id,
      });
    }
  });

  it('still holds the folder for a library sync that runs or fails, and for a project’s sync stopped or not [WDSRC-R23]', async () => {
    const holdingRows = [
      libraryAt('/Projects/Alpha', { status: 'active' }),
      libraryAt('/Projects/Alpha', { status: 'error' }),
      libraryAt('/Projects/Alpha', {
        status: 'inactive',
        projectId: 'proj-2',
        itemPath: null,
      }),
    ];
    for (const row of holdingRows) {
      expect(
        await holds([row], '/Projects/Alpha', { keyedFor: 'ada' }),
        `${row.status}/${row.projectId ?? 'library'}`,
      ).toMatchObject({ configId: row.id });
    }
  });

  it('frees a folder in the door once its library sync is stopped, and refuses it while it runs [WDSRC-R23]', async () => {
    serverGivesIds();
    const running = libraryAt('/Projects/Alpha');
    const refused = configTable([running]);
    expect(
      await refusal(createWebdavProjectSyncConfig(refused.sql, WITH_ID)),
    ).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT', status: 409 });

    const stopped = configTable([{ ...running, status: 'inactive' }]);
    const made = await createWebdavProjectSyncConfig(stopped.sql, WITH_ID);

    expect(made.outcome).toBe('created');
    expect(stopped.rows).toHaveLength(2);
  });

  it('holds a folder for the same member’s library sync made for another address of the server [WDSRC-R23]', async () => {
    for (const held of [
      '/Projects/Alpha',
      '/Projects',
      '/',
      '/Projects/Alpha/2026',
    ]) {
      const old = libraryAt(held, {}, OLD_ADDRESS);
      expect(
        await holds([old], '/Projects/Alpha', { keyedFor: 'ada' }),
        held,
      ).toMatchObject({ configId: old.id });
    }
  });

  it('holds only what encloses the folder for the same read of the base folder, and never what lies below it [WDSRC-R23]', async () => {
    const above = libraryAt('/Projects', {}, OLD_ADDRESS);
    const below = libraryAt('/Projects/Alpha/2026', {}, OLD_ADDRESS);

    expect(
      await holds([above], '/Projects/Alpha', {
        keyedFor: 'ada',
        enclosingOnly: true,
      }),
    ).toMatchObject({ configId: above.id });
    expect(
      await holds([below], '/Projects/Alpha', {
        keyedFor: 'ada',
        enclosingOnly: true,
      }),
    ).toBeNull();
  });

  it('leaves out another member’s library sync for another address, a sibling path, a stopped one and any ask that names no member [WDSRC-R23]', async () => {
    const elsewhere = [
      libraryAt('/Projects/Alpha', { userId: 'noah' }, OLD_ADDRESS),
      libraryAt('/Projects/Beta', {}, OLD_ADDRESS),
      libraryAt('/Projects/Alpha2', {}, OLD_ADDRESS),
      libraryAt('/Projects/Alpha', { status: 'inactive' }, OLD_ADDRESS),
    ];
    expect(
      await holds(elsewhere, '/Projects/Alpha', { keyedFor: 'ada' }),
    ).toBeNull();
    // A sync of this member for another address is held only for an ask that
    // is made for that member: another call keeps reading one address.
    expect(
      await holds(
        [libraryAt('/Projects/Alpha', {}, OLD_ADDRESS)],
        '/Projects/Alpha',
      ),
    ).toBeNull();
  });

  it('reads a path that holds a `#` as the whole path, whatever the address is [WDSRC-R23]', async () => {
    const odd = libraryAt('/Projects/Alpha#1', {}, OLD_ADDRESS);

    expect(
      await holds([odd], '/Projects/Alpha#1', { keyedFor: 'ada' }),
    ).toMatchObject({ configId: odd.id });
    expect(
      await holds([odd], '/Projects/Alpha', { keyedFor: 'ada' }),
    ).toBeNull();
  });

  it('refuses the door’s sync for a folder the same member’s library sync holds under another address [WDSRC-R23]', async () => {
    serverGivesIds();
    const old = libraryAt('/Projects', {}, OLD_ADDRESS);
    const { sql, rows } = configTable([old]);

    const error = await refusal(createWebdavProjectSyncConfig(sql, WITH_ID));

    expect(error).toMatchObject({ code: 'SYNC_CONFIG_CONFLICT', status: 409 });
    expect(rows).toEqual([old]);
    expect(probeConnection).not.toHaveBeenCalled();
  });
});

describe('what a sync remembers of its root', () => {
  it('keeps the server’s id of the folder and the folder it sits under, and gives them back [WDSRC-R24]', async () => {
    serverGivesIds();
    const { sql, statements } = configTable();

    const { config } = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remoteId: '  oc-fileid:8841  ',
      parentPath: '/Projects/',
    });

    expect(config.remoteId).toBe('oc-fileid:8841');
    expect(config.parentPath).toBe('/Projects');
    const insert = statements.find((s) =>
      s.text.startsWith('INSERT INTO app.webdav_sync_configs'),
    );
    expect(insert?.values).toContain('oc-fileid:8841');
    expect(insert?.values).toContain('/Projects');
  });

  it('keeps nothing for an id or a parent that was not given [WDSRC-R24]', async () => {
    const { sql } = configTable();

    const { config } = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remoteId: '   ',
    });

    expect(config.remoteId).toBeNull();
    expect(config.parentPath).toBeNull();
  });

  it('refuses a parent the root does not sit directly under, before dialling [WDSRC-R24]', async () => {
    const { sql, rows } = configTable();

    for (const parentPath of ['/Archive', '/', '/Projects/Alpha']) {
      expect(
        await refusal(
          createWebdavProjectSyncConfig(sql, { ...ASK, parentPath }),
        ),
      ).toMatchObject({ code: 'SYNC_PARENT_MISMATCH' });
    }
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('refuses an id longer than a config keeps [WDSRC-R24]', async () => {
    const { sql } = configTable();

    expect(
      await refusal(
        createWebdavProjectSyncConfig(sql, {
          ...ASK,
          remoteId: 'x'.repeat(513),
        }),
      ),
    ).toMatchObject({ code: 'SYNC_REMOTE_ID_INVALID' });
  });

  it('is known by its path, as every library sync is, when it is given the id or the parent but not both [WDSRC-R24]', async () => {
    serverGivesIds();
    for (const given of [
      { remoteId: 'oc-fileid:8841' },
      { parentPath: '/Projects' },
    ]) {
      const { sql } = configTable();

      const { config } = await createWebdavProjectSyncConfig(sql, {
        ...ASK,
        ...given,
      });

      expect(config.itemId).toBe(idOf('/Projects/Alpha'));
      expect(config.remotePath).toBe('/Projects/Alpha');
    }
  });
});

describe('a sync made with the folder’s id is known by the folder’s key [WDSRC-R24]', () => {
  it('is registered under the key of the member, the id of the parent and the id of the folder, which names no address, path or name [WDSRC-R24]', async () => {
    serverGivesIds();
    const { sql, rows, statements } = configTable();

    const { outcome, config } = await createWebdavProjectSyncConfig(
      sql,
      WITH_ID,
    );

    expect(outcome).toBe('created');
    expect(config.itemId).toBe(keyOf('oc-fileid:8841'));
    expect(config).toMatchObject({
      remoteId: 'oc-fileid:8841',
      parentPath: '/Projects',
      itemName: 'Alpha',
      // Where the folder was last seen, made of the parent and the name.
      remotePath: '/Projects/Alpha',
      itemPath: null,
    });
    for (const named of ['nas.example', '/dav', 'https', 'Projects', 'Alpha']) {
      expect(config.itemId).not.toContain(named);
    }
    expect(rows[0]?.itemId).toBe(config.itemId);
    const insert = statements.find((s) =>
      s.text.startsWith('INSERT INTO app.webdav_sync_configs'),
    );
    expect(insert?.values).toContain(config.itemId);
    // The folder is asked for with its id, and so is the folder it sits under.
    expect(statEntry).toHaveBeenCalledWith(
      expect.anything(),
      '/Projects/Alpha',
      {
        ids: true,
      },
    );
    expect(statEntry).toHaveBeenCalledWith(expect.anything(), '/Projects', {
      ids: true,
    });
  });

  it('builds the key on the address only when the server gives the parent no id [WDSRC-R24]', async () => {
    serverGivesIds({ ...FOLDER_IDS, '/Projects': undefined });
    const { sql } = configTable();

    const { config } = await createWebdavProjectSyncConfig(sql, WITH_ID);

    expect(config.itemId).toBe(keyOf('oc-fileid:8841', null));
    expect(config.itemId).not.toBe(keyOf('oc-fileid:8841'));
  });

  it('is another key for another member, who runs the sync under another connection [WDSRC-R24]', async () => {
    serverGivesIds();
    const { sql } = configTable();

    const { config } = await createWebdavProjectSyncConfig(sql, {
      ...WITH_ID,
      userId: 'noah',
    });

    expect(config.itemId).toBe(
      keyOf('oc-fileid:8841', 'oc-fileid:100', 'noah'),
    );
    expect(config.itemId).not.toBe(keyOf('oc-fileid:8841'));
  });

  it('refuses a folder that does not carry the id it was asked to follow, and registers nothing [WDSRC-R24]', async () => {
    const { sql, rows } = configTable();
    // The folder was replaced since it was listed, or the server gives it no
    // id any more: neither is the folder the sync was asked to follow.
    for (const served of ['oc-fileid:9999', undefined]) {
      serverGivesIds({ ...FOLDER_IDS, '/Projects/Alpha': served });

      const error = await refusal(createWebdavProjectSyncConfig(sql, WITH_ID));

      expect(error).toBeInstanceOf(SyncConfigError);
      expect(error).toMatchObject({
        code: 'SYNC_REMOTE_ID_MISMATCH',
        status: 409,
      });
    }
    expect(rows).toHaveLength(0);
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('still refuses a path that is a file, whatever id it is given [WDSRC-R24]', async () => {
    vi.mocked(statEntry).mockResolvedValue({
      path: '/Projects/Alpha',
      name: 'Alpha',
      size: 10,
      isCollection: false,
      fileId: 'oc-fileid:8841',
    });
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, WITH_ID)),
    ).toMatchObject({ code: 'SYNC_ROOT_NOT_A_FOLDER' });
    expect(rows).toHaveLength(0);
  });

  it('reads a refusal of the parent as the folder’s permission, not the password [WDSRC-R24]', async () => {
    vi.mocked(statEntry).mockImplementation((_session, path) =>
      path === '/Projects'
        ? Promise.reject(new WebdavSourceError('UNAUTHORIZED', 'Refused.'))
        : Promise.resolve({
            path,
            name: baseName(path),
            size: 0,
            isCollection: true,
            fileId: 'oc-fileid:8841',
          }),
    );
    const { sql, rows } = configTable();

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, WITH_ID)),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(markWebdavNeedsReauth).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });
});

describe('asking again for a sync known by its folder’s key [WDSRC-R22]', () => {
  /** Alpha's sync, made while the folder was `/Projects/Alpha`. */
  async function made() {
    serverGivesIds();
    const table = configTable();
    const first = await createWebdavProjectSyncConfig(table.sql, WITH_ID);
    vi.clearAllMocks();
    asking('editor');
    vi.mocked(loadProjectOrThrow).mockResolvedValue(project());
    connected();
    return { ...table, first };
  }
  const updates = (statements: Statement[]) =>
    statements.filter((s) => s.text.startsWith('UPDATE'));

  it('answers the sync it has for the same id at a new name, writes down where the folder is, and dials nothing [WDSRC-R22]', async () => {
    const { sql, rows, first, statements } = await made();

    const again = await createWebdavProjectSyncConfig(sql, {
      ...WITH_ID,
      remotePath: '/Projects/Alpha 2027',
    });

    expect(again.outcome).toBe('existing');
    expect(again.config.configId).toBe(first.config.configId);
    // The sync is the same one, known by the same key: only where the folder
    // sits moved.
    expect(again.config.itemId).toBe(first.config.itemId);
    expect(again.config).toMatchObject({
      itemName: 'Alpha 2027',
      remotePath: '/Projects/Alpha 2027',
      parentPath: '/Projects',
      remoteId: 'oc-fileid:8841',
    });
    expect(rows).toHaveLength(1);
    expect(updates(statements)).toHaveLength(1);
    expect(resolveWebdavSession).not.toHaveBeenCalled();
    expect(readWebdavConnection).not.toHaveBeenCalled();
    expect(probeConnection).not.toHaveBeenCalled();
    expect(statEntry).not.toHaveBeenCalled();
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('answers the sync it has when the member connected the server again under another address [WDSRC-R22]', async () => {
    const { sql, first, statements } = await made();
    // The saved connection names another address now, and the same folder is
    // asked for again with the id it has: the sync was never made for an address.
    vi.mocked(readWebdavConnection).mockResolvedValue({
      connected: true,
      status: 'active',
      baseUrl: 'https://nas.example.com',
      username: 'ada',
    });

    const again = await createWebdavProjectSyncConfig(sql, WITH_ID);

    expect(again.outcome).toBe('existing');
    expect(again.config).toEqual(first.config);
    expect(updates(statements)).toHaveLength(0);
    expect(resolveWebdavSession).not.toHaveBeenCalled();
  });

  it('follows the folder it sits under when that was renamed, so the projects are found under the new base [WDSRC-R22]', async () => {
    const { sql, first } = await made();

    const again = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remotePath: '/Clients/Alpha',
      remoteId: 'oc-fileid:8841',
      parentPath: '/Clients',
    });

    expect(again.outcome).toBe('existing');
    expect(again.config.configId).toBe(first.config.configId);
    expect(again.config.itemId).toBe(first.config.itemId);
    expect(again.config).toMatchObject({
      parentPath: '/Clients',
      remotePath: '/Clients/Alpha',
    });
    const under = (parentPath: string) =>
      listWebdavProjectSyncConfigs(sql, {
        organizationId: 'org-1',
        parentPath,
      });
    expect((await under('/Clients')).map((c) => c.configId)).toEqual([
      first.config.configId,
    ]);
    expect(await under('/Projects')).toEqual([]);
  });

  it('says another folder for another id, and writes nothing [WDSRC-R22]', async () => {
    const { sql, first, statements } = await made();

    const other = await createWebdavProjectSyncConfig(sql, {
      ...WITH_ID,
      remotePath: '/Projects/Beta',
      remoteId: 'oc-fileid:8842',
    });

    expect(other.outcome).toBe('other_folder');
    expect(other.config).toEqual(first.config);
    expect(updates(statements)).toHaveLength(0);
  });

  it('writes nothing when it is asked again for the folder where it is [WDSRC-R22]', async () => {
    const { sql, statements } = await made();

    await createWebdavProjectSyncConfig(sql, WITH_ID);
    await createWebdavProjectSyncConfig(sql, WITH_ID);

    expect(updates(statements)).toHaveLength(0);
  });

  it('does not wake a sync that was stopped, though it writes down where its folder is [WDSRC-R22]', async () => {
    const { sql, rows } = await made();
    if (rows[0] !== undefined) rows[0].status = 'inactive';

    const again = await createWebdavProjectSyncConfig(sql, {
      ...WITH_ID,
      remotePath: '/Projects/Alpha 2027',
    });

    expect(again.outcome).toBe('existing');
    expect(again.config.status).toBe('inactive');
    expect(again.config.itemName).toBe('Alpha 2027');
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('keeps the parent it has when the call names none, and compares by path when it names no id [WDSRC-R22]', async () => {
    const { sql } = await made();

    const sameId = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remoteId: 'oc-fileid:8841',
    });
    const samePath = await createWebdavProjectSyncConfig(sql, ASK);
    const otherPath = await createWebdavProjectSyncConfig(sql, {
      ...ASK,
      remotePath: '/Projects/Beta',
    });

    expect(sameId.outcome).toBe('existing');
    expect(sameId.config.parentPath).toBe('/Projects');
    expect(samePath.outcome).toBe('existing');
    expect(otherPath.outcome).toBe('other_folder');
  });

  it('is refused for a project that was archived, as every call is [WDSRC-R20]', async () => {
    const { sql } = await made();
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ archivedAt: 1_700_000_000_000 }),
    );

    expect(
      await refusal(createWebdavProjectSyncConfig(sql, WITH_ID)),
    ).toMatchObject({ code: 'PROJECT_ARCHIVED' });
  });
});

describe('the projects under one parent folder', () => {
  const row = (overrides: Partial<Row>): Row => ({
    id: 'cfg-x',
    orgId: 'org-1',
    userId: 'ada',
    itemId: idOf('/Projects/X'),
    itemName: 'X',
    itemPath: null,
    projectId: 'proj-x',
    remoteId: null,
    parentPath: '/Projects',
    status: 'active',
    ...overrides,
  });

  it('lists the syncs recorded under that folder, of every status, in folder order [WDSRC-R25]', async () => {
    const { sql } = configTable([
      row({
        id: 'c-b',
        itemName: 'Beta',
        projectId: 'p-b',
        remoteId: '2',
        status: 'error',
      }),
      row({
        id: 'c-a',
        itemId: idOf('/Projects/Alpha'),
        itemName: 'Alpha',
        projectId: 'p-a',
        remoteId: '1',
      }),
      row({
        id: 'c-s',
        itemName: 'Stopped',
        projectId: 'p-s',
        status: 'inactive',
      }),
      row({
        id: 'c-g',
        itemName: 'Gamma',
        projectId: 'p-g',
        parentPath: '/Archive',
      }),
    ]);

    const listed = await listWebdavProjectSyncConfigs(sql, {
      organizationId: 'org-1',
      parentPath: '/Projects',
    });

    expect(
      listed.map((c) => [c.itemName, c.projectId, c.remoteId, c.status]),
    ).toEqual([
      ['Alpha', 'p-a', '1', 'active'],
      ['Beta', 'p-b', '2', 'error'],
      ['Stopped', 'p-s', null, 'inactive'],
    ]);
    // A project's sync files at the project's root: it has no library path.
    expect(listed[0]).toMatchObject({
      itemPath: null,
      parentPath: '/Projects',
      remotePath: '/Projects/Alpha',
    });
  });

  it('says where a sync known by its folder’s key last saw its folder, and where it sits when its parent has no path [WDSRC-R25]', async () => {
    const { sql } = configTable([
      row({
        id: 'c-k',
        itemId: keyOf('oc-fileid:8841'),
        itemName: 'Alpha 2027',
        projectId: 'p-k',
        remoteId: 'oc-fileid:8841',
      }),
      row({
        id: 'c-p',
        itemId: idOf('/Projects/Plain'),
        itemName: 'Plain',
        projectId: 'p-p',
      }),
    ]);

    const listed = await listWebdavProjectSyncConfigs(sql, {
      organizationId: 'org-1',
      parentPath: '/Projects',
    });

    expect(listed.map((c) => [c.itemName, c.remotePath, c.remoteId])).toEqual([
      ['Alpha 2027', '/Projects/Alpha 2027', 'oc-fileid:8841'],
      ['Plain', '/Projects/Plain', null],
    ]);
  });

  it('never reads another organization’s syncs, nor the library’s [WDSRC-R25]', async () => {
    const { sql, statements } = configTable([
      row({ id: 'c-mine', itemName: 'Mine', projectId: 'p-1' }),
      row({
        id: 'c-theirs',
        orgId: 'org-2',
        itemName: 'Theirs',
        projectId: 'p-2',
      }),
      row({ id: 'c-lib', itemName: 'Library', projectId: null }),
    ]);

    const listed = await listWebdavProjectSyncConfigs(sql, {
      organizationId: 'org-1',
      parentPath: '/Projects',
    });

    expect(listed.map((c) => c.itemName)).toEqual(['Mine']);
    const read = statements.at(-1);
    expect(read?.text).toContain('org_id = $');
    expect(read?.text).toContain('project_id IS NOT NULL');
  });

  it('finds the folder by its path however it is written [WDSRC-R25]', async () => {
    const { sql } = configTable([row({ itemName: 'Alpha', projectId: 'p-a' })]);

    for (const spelling of [
      '/Projects',
      '/Projects/',
      'Projects',
      '//Projects//',
    ]) {
      const listed = await listWebdavProjectSyncConfigs(sql, {
        organizationId: 'org-1',
        parentPath: spelling,
      });
      expect(listed).toHaveLength(1);
    }
  });
});

describe('stopping a project’s sync', () => {
  const mine = (projectId: string | null) => ({
    id: 'cfg-1',
    orgId: 'org-1',
    userId: 'ada',
    itemId: idOf('/Projects/Alpha'),
    itemName: 'Alpha',
    itemPath: null,
    projectId,
    remoteId: null,
    parentPath: null,
    status: 'active' as const,
  });

  it('is left to whoever may stop the library’s syncs when it files into the library [WDSRC-R26]', async () => {
    const { sql } = configTable([mine(null)]);

    await expect(
      assertMayStopWebdavSync(sql, as('editor'), 'cfg-1'),
    ).resolves.toBeUndefined();
    expect(loadProjectOrThrow).not.toHaveBeenCalled();
  });

  it('takes the right to change the project it files into [WDSRC-R26]', async () => {
    const { sql } = configTable([mine('proj-1')]);

    await expect(
      assertMayStopWebdavSync(sql, as('editor'), 'cfg-1'),
    ).resolves.toBeUndefined();
    expect(
      await refusal(assertMayStopWebdavSync(sql, as('member'), 'cfg-1')),
    ).toMatchObject({ code: 'RBAC_FORBIDDEN' });
  });

  it('refuses someone who cannot reach the project at all [WDSRC-R26]', async () => {
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ teamIds: ['team-a'] }),
    );
    const { sql } = configTable([mine('proj-1')]);

    expect(
      await refusal(
        assertMayStopWebdavSync(sql, as('editor', ['team-b']), 'cfg-1'),
      ),
    ).toMatchObject({ code: 'PROJECT_FORBIDDEN' });
  });

  it('waits for the project to be restored while it is archived [WDSRC-R26]', async () => {
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ archivedAt: 1_700_000_000_000 }),
    );
    const { sql } = configTable([mine('proj-1')]);

    expect(
      await refusal(assertMayStopWebdavSync(sql, as('owner'), 'cfg-1')),
    ).toMatchObject({ code: 'PROJECT_ARCHIVED' });
  });

  it('leaves a sync that is not this organization’s, or not there, to the stop itself [WDSRC-R26]', async () => {
    const { sql } = configTable([{ ...mine('proj-1'), orgId: 'org-2' }]);

    await expect(
      assertMayStopWebdavSync(sql, as('member'), 'cfg-1'),
    ).resolves.toBeUndefined();
    await expect(
      assertMayStopWebdavSync(sql, as('member'), 'nope'),
    ).resolves.toBeUndefined();
    expect(loadProjectOrThrow).not.toHaveBeenCalled();
  });
});
