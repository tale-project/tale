// @vitest-environment node

/**
 * The key a folder's project carries and the key its sync is known by are one
 * string. The pass builds the first from the listing of the base folder, and
 * the sync door builds the second from what it reads of the server when it
 * makes the sync, each from the member, the id the server gives the base
 * folder and the folder's own id; nothing but a test over both can say that
 * what they read agrees. The store, its ports, the identity provider and the
 * door are the real ones here. What is doubled is the server (the hardened
 * client), the services the door gates on, and the config table.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findOrganizationMember } from '../../auth/membership.ts';
import {
  probeConnection,
  readFolder,
  statEntry,
} from '../../core/webdav_source/client.ts';
import {
  baseName,
  folderKey,
  folderScope,
  parentPath as parentOfPath,
} from '../../core/webdav_source/connection.ts';
import { authorizeActorRun } from '../automations/dispatch-store.ts';
import { mayRunUseConnectionOf } from '../automations/member-connection.ts';
import { getRun } from '../automations/store.ts';
import {
  getProjectAuthContext,
  loadProjectOrThrow,
  type ProjectAuthContext,
  type ProjectRow,
} from '../projects/service.ts';
import { resolveWebdavSession } from '../webdav_source/service.ts';
import { pgFolderProjectsStore } from './folder-projects-store.ts';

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
  readFolder: vi.fn(),
  statEntry: vi.fn(),
}));
vi.mock('../automations/store.ts', () => ({ getRun: vi.fn() }));
vi.mock('../automations/dispatch-store.ts', () => ({
  authorizeActorRun: vi.fn(),
}));
vi.mock('../automations/member-connection.ts', () => ({
  mayRunUseConnectionOf: vi.fn(),
}));
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(),
  loadProjectOrThrow: vi.fn(),
}));
vi.mock('../webdav_source/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../webdav_source/service.ts')>()),
  markWebdavNeedsReauth: vi.fn(),
  readWebdavConnection: vi.fn(),
  resolveWebdavSession: vi.fn(),
}));

const BASE = 'https://nas.example.com:5006';
const SESSION = {
  baseUrl: BASE,
  authorization: 'Basic x',
  operatorAllowed: true,
};

/** Ada's rights in the organization: an editor, in no team. */
const ADA: ProjectAuthContext = {
  organizationId: 'org_1',
  userId: 'user_ada',
  role: 'editor',
  teamIds: [],
};

/** The ids a server gives its folders, by path; a path with none is a folder
 * the server gives no id. Every path named is a folder. */
type Served = Record<string, string | undefined>;

function entry(path: string, ids: Served) {
  const id = ids[path];
  return {
    path,
    name: baseName(path),
    size: 0,
    isCollection: true,
    ...(id === undefined ? {} : { fileId: id }),
  };
}

/** A server that lists the folders directly inside a path and answers for one
 * folder alone, each with the id it gives, as a NAS does for the two kinds of
 * request the pass and the door make. */
function serves(ids: Served) {
  vi.mocked(readFolder).mockImplementation((_session, path) =>
    Promise.resolve({
      self: entry(path, ids),
      children: Object.keys(ids)
        .filter((child) => child !== path && parentOfPath(child) === path)
        .map((child) => entry(child, ids)),
      idsRefused: false,
      truncated: false,
    }),
  );
  vi.mocked(statEntry).mockImplementation((_session, path) =>
    Promise.resolve(entry(path, ids)),
  );
}

/** The sync config table, as far as each project's sync is made in it: it
 * answers no overlap, no sync yet for a project, and keeps the row the door
 * inserts for it. */
function configTable() {
  const inserted: { itemId: string; remoteId: string | null }[] = [];
  const rows = new Map<string, Record<string, unknown>>();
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
    const statement = text.replace(/\s+/g, ' ').trim();
    if (statement.startsWith('INSERT INTO app.webdav_sync_configs')) {
      const [orgId, userId, itemId, itemName, projectId, remoteId, parentPath] =
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the columns the insert names, in order
        params as [string, string, string, string, string, string, string];
      inserted.push({ itemId, remoteId });
      rows.set(projectId, {
        configId: `cfg_${rows.size + 1}`,
        organizationId: orgId,
        projectId,
        userId,
        itemId,
        itemName,
        itemPath: null,
        remoteId,
        parentPath,
        status: 'active',
        lastSyncStatus: null,
      });
      return Promise.resolve([{ id: `cfg_${rows.size}` }]);
    }
    if (statement.includes('WHERE org_id = $ AND project_id = $')) {
      const found = rows.get(String(params[1]));
      return Promise.resolve(found === undefined ? [] : [found]);
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(tag, {
    unsafe: (fragment: string) => ({ __unsafe: fragment }),
    begin: (work: (tx: unknown) => Promise<unknown>) => work(tag),
  });
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub of the tagged template the store and the door call
    sql: sql as unknown as Sql,
    inserted,
  };
}

/** Ada's pass over `/Clients`, then the sync of each folder it lists, as the
 * pass makes them: the keys the listing gives the projects, and the item ids
 * the door gave the syncs. */
async function passOver() {
  const { sql, inserted } = configTable();
  const opened = await pgFolderProjectsStore(sql).forRun({
    organizationId: 'org_1',
    runId: 'run_7',
    writes: true,
  });
  if (!opened.ok) {
    throw new Error(`the run was refused: ${JSON.stringify(opened.refusal)}`);
  }
  const listing = await opened.run.listFolders({
    member: 'user_ada',
    baseFolder: '/Clients',
  });
  if (!listing.ok) {
    throw new Error(`the listing was refused: ${JSON.stringify(listing)}`);
  }
  const keys: Array<string | null> = [];
  const synced: Array<{ ok: boolean }> = [];
  for (const [index, folder] of listing.folders.entries()) {
    if (folder.remoteId === null) continue;
    keys.push(folder.externalItemId);
    // Each folder has the project of its own that the pass would have made.
    vi.mocked(loadProjectOrThrow).mockResolvedValue(project(`proj_${index}`));
    synced.push(
      await opened.run.ensureSync({
        member: 'user_ada',
        projectId: `proj_${index}`,
        folder: { path: folder.path, remoteId: folder.remoteId },
        parentPath: listing.parentPath,
      }),
    );
  }
  return { keys, itemIds: inserted.map((row) => row.itemId), synced };
}

const project = (id: string): ProjectRow => {
  const fields: Partial<ProjectRow> = {
    id,
    organizationId: 'org_1',
    name: id,
    teamIds: [],
    teamId: null,
    sharedWithTeamIds: [],
    archivedAt: null,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the gates read
  return fields as ProjectRow;
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getRun).mockResolvedValue({
    name: 'clients-from-the-nas',
    version: 3,
    startedBy: 'trigger:trg_hourly',
  } as never);
  vi.mocked(authorizeActorRun).mockResolvedValue(ADA);
  vi.mocked(getProjectAuthContext).mockResolvedValue(ADA);
  vi.mocked(mayRunUseConnectionOf).mockResolvedValue(true);
  vi.mocked(findOrganizationMember).mockResolvedValue({
    id: 'm_1',
    organizationId: 'org_1',
    userId: 'user_ada',
    role: 'editor',
  });
  vi.mocked(resolveWebdavSession).mockResolvedValue({
    success: true,
    session: SESSION,
  });
  vi.mocked(probeConnection).mockResolvedValue(undefined);
});

describe('the project of a folder and its sync carry one key [CONN-R36] [WDSRC-R33]', () => {
  it('builds the sync’s item id as the listing builds the project’s key, from the id the server gives the base folder [CONN-R36] [WDSRC-R33]', async () => {
    serves({
      '/Clients': 'oc-fileid:100',
      '/Clients/Acme AG': 'oc-fileid:1001',
      '/Clients/Beta GmbH': 'oc-fileid:1002',
    });

    const { keys, itemIds, synced } = await passOver();

    expect(synced).toEqual([
      { ok: true, status: 'created' },
      { ok: true, status: 'created' },
    ]);
    expect(itemIds).toEqual(keys);
    // Neither is a path, a name or an address: the digest of Ada and of the
    // base folder's id, and each folder's own id.
    expect(itemIds).toEqual([
      'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1001',
      'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1002',
    ]);
  });

  it('builds them alike for a server that gives the base folder no id, on the connection’s address [CONN-R36] [WDSRC-R33]', async () => {
    serves({
      '/Clients/Acme AG': 'oc-fileid:1001',
      '/Clients/Beta GmbH': 'oc-fileid:1002',
    });

    const { keys, itemIds } = await passOver();

    expect(itemIds).toHaveLength(2);
    expect(itemIds).toEqual(keys);
    const scope = folderScope({
      memberId: 'user_ada',
      parentRemoteId: null,
      normalizedBase: BASE,
    });
    expect(itemIds).toEqual([
      folderKey(scope, 'oc-fileid:1001'),
      folderKey(scope, 'oc-fileid:1002'),
    ]);
  });
});
