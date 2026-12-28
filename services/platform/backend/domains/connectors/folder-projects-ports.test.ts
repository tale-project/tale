// @vitest-environment node

/**
 * The ports the folder-projects store runs on, as the platform joins them: the
 * file source's connection and identity provider, and the doors of a project's
 * sync. The store is tested over doubles of these shapes; this holds the join
 * itself — that every port reaches the real function it stands for, that the
 * answers and refusals of a door are read the way the store reads them, and
 * that no port is left a stub that stops the connector.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { probeConnection } from '../../core/webdav_source/client.ts';
import {
  folderKey,
  folderScope,
  WebdavSourceError,
} from '../../core/webdav_source/connection.ts';
import type {
  FolderIdentityProvider,
  FolderListing,
} from '../../core/webdav_source/folder_identity.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import { ProjectError } from '../projects/service.ts';
import {
  createWebdavProjectSyncConfig,
  findOverlappingWebdavSync,
  listWebdavProjectSyncConfigs,
  SYNCED_ONCE_SENTENCE,
  type WebdavProjectSyncConfig,
} from '../webdav_source/project-sync.ts';
import {
  markWebdavNeedsReauth,
  readWebdavConnection,
  resolveWebdavSession,
} from '../webdav_source/service.ts';
import {
  liveFolderProjectsPorts,
  type FolderProjectsPorts,
} from './folder-projects-ports.ts';

vi.mock('../webdav_source/project-sync.ts', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../webdav_source/project-sync.ts')
  >()),
  createWebdavProjectSyncConfig: vi.fn(),
  findOverlappingWebdavSync: vi.fn(),
  listWebdavProjectSyncConfigs: vi.fn(),
}));

const SQL = {} as Sql;
const SESSION = {
  baseUrl: 'https://nas.example.com:5006',
  authorization: 'Basic x',
  operatorAllowed: true,
};

function config(
  overrides: Partial<WebdavProjectSyncConfig> = {},
): WebdavProjectSyncConfig {
  return {
    configId: 'cfg_1',
    organizationId: 'org_1',
    projectId: 'proj_1',
    userId: 'user_ada',
    itemId: 'webdav:https://nas.example.com:5006#/clients/Acme AG',
    remotePath: '/clients/Acme AG',
    itemName: 'Acme AG',
    itemPath: null,
    remoteId: 'oc-fileid:1001',
    parentPath: '/clients',
    status: 'active',
    lastSyncStatus: null,
    ...overrides,
  };
}

const ASK = {
  organizationId: 'org_1',
  userId: 'user_ada',
  projectId: 'proj_1',
  remotePath: '/clients/Acme AG',
  remoteId: 'oc-fileid:1001',
  parentPath: '/clients',
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('every port reaches the function it stands for [CONN-R38]', () => {
  it('joins the connection, the key and the scope to the file source’s own functions [CONN-R38]', () => {
    const ports = liveFolderProjectsPorts();
    // Read by name: a port is the very function, not a method of `ports`.
    const wired = (name: keyof FolderProjectsPorts): unknown =>
      Reflect.get(ports, name);
    expect(wired('resolveSession')).toBe(resolveWebdavSession);
    expect(wired('markNeedsReauth')).toBe(markWebdavNeedsReauth);
    expect(wired('readConnection')).toBe(readWebdavConnection);
    expect(wired('probeConnection')).toBe(probeConnection);
    expect(wired('folderScope')).toBe(folderScope);
    expect(wired('folderKey')).toBe(folderKey);
  });

  it('reads a listing through the identity provider it is given, and through the WebDAV properties one by default [CONN-R36]', async () => {
    const listing: FolderListing = {
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: 'oc-fileid:100',
      folders: [
        { name: 'Acme AG', path: '/clients/Acme AG', remoteId: 'oc-fileid:1' },
      ],
    };
    const listSubfolders = vi.fn(() => Promise.resolve(listing));
    const identity: FolderIdentityProvider = {
      listSubfolders,
      readFolderId: vi.fn(() => Promise.resolve(null)),
      resolveById: vi.fn(() => Promise.resolve(null)),
    };
    const ports = liveFolderProjectsPorts(identity);
    await expect(ports.listSubfolders(SESSION, '/clients')).resolves.toBe(
      listing,
    );
    expect(listSubfolders).toHaveBeenCalledWith(SESSION, '/clients');
    // Without a provider the port is the file source's own, not a stub.
    expect(() => liveFolderProjectsPorts()).not.toThrow();
  });

  it('asks the sync doors of a project’s folder with the organization, member, project, folder and parent it is given [CONN-R38]', async () => {
    vi.mocked(createWebdavProjectSyncConfig).mockResolvedValue({
      outcome: 'created',
      config: config(),
    });
    vi.mocked(listWebdavProjectSyncConfigs).mockResolvedValue([]);
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    const ports = liveFolderProjectsPorts();
    await ports.ensureProjectSync(SQL, ASK);
    await ports.listProjectSyncs(SQL, {
      organizationId: 'org_1',
      parentPath: '/clients',
    });
    await ports.findHeldSync(SQL, {
      organizationId: 'org_1',
      baseUrl: SESSION.baseUrl,
      remotePath: '/clients',
    });
    expect(createWebdavProjectSyncConfig).toHaveBeenCalledWith(SQL, ASK);
    expect(listWebdavProjectSyncConfigs).toHaveBeenCalledWith(SQL, {
      organizationId: 'org_1',
      parentPath: '/clients',
    });
    expect(findOverlappingWebdavSync).toHaveBeenCalledWith(SQL, {
      organizationId: 'org_1',
      baseUrl: SESSION.baseUrl,
      remotePath: '/clients',
    });
  });

  it('leaves no port a stub that stops the connector: the module names none [CONN-R38]', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'folder-projects-ports.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/SourceNotJoined|notJoined|not joined/i);
    const ports = liveFolderProjectsPorts();
    // Every port is a function, and none of them is made on the spot to
    // refuse: each reaches code that does the work or refuses for a reason.
    for (const [name, port] of Object.entries(ports)) {
      expect(typeof port, name).toBe('function');
    }
    expect(Object.keys(ports).sort()).toEqual([
      'ensureProjectSync',
      'findHeldSync',
      'folderKey',
      'folderScope',
      'listProjectSyncs',
      'listSubfolders',
      'markNeedsReauth',
      'probeConnection',
      'readConnection',
      'resolveSession',
    ]);
  });

  it('answers every port a call can make without a stub’s refusal [CONN-R38]', async () => {
    vi.mocked(createWebdavProjectSyncConfig).mockResolvedValue({
      outcome: 'existing',
      config: config(),
    });
    vi.mocked(listWebdavProjectSyncConfigs).mockResolvedValue([]);
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    const identity: FolderIdentityProvider = {
      listSubfolders: vi.fn(() =>
        Promise.resolve({
          idSupport: 'none' as const,
          reason: 'unsupported' as const,
          truncated: false,
          parentRemoteId: null,
          folders: [],
        }),
      ),
      readFolderId: vi.fn(() => Promise.resolve(null)),
      resolveById: vi.fn(() => Promise.resolve(null)),
    };
    const ports = liveFolderProjectsPorts(identity);
    const calls = await Promise.allSettled([
      ports.listSubfolders(SESSION, '/clients'),
      ports.ensureProjectSync(SQL, ASK),
      ports.listProjectSyncs(SQL, {
        organizationId: 'org_1',
        parentPath: '/clients',
      }),
      ports.findHeldSync(SQL, {
        organizationId: 'org_1',
        baseUrl: SESSION.baseUrl,
        remotePath: '/clients',
      }),
    ]);
    for (const call of calls) {
      expect(call.status).toBe('fulfilled');
    }
  });
});

describe('a door’s answer is read the way the store reads it [CONN-R38]', () => {
  const ports = liveFolderProjectsPorts();

  it.each(['created', 'existing'] as const)(
    'says %s when the door does [CONN-R38]',
    async (outcome) => {
      vi.mocked(createWebdavProjectSyncConfig).mockResolvedValue({
        outcome,
        config: config(),
      });
      await expect(ports.ensureProjectSync(SQL, ASK)).resolves.toEqual({
        status: outcome,
      });
    },
  );

  it('reports a sync that points at another folder, and where, and never moves it [CONN-R38]', async () => {
    vi.mocked(createWebdavProjectSyncConfig).mockResolvedValue({
      outcome: 'other_folder',
      config: config({ remotePath: '/clients/Acme (old)' }),
    });
    await expect(ports.ensureProjectSync(SQL, ASK)).resolves.toEqual({
      status: 'repoint_needed',
      pointsAt: '/clients/Acme (old)',
    });
    // A sync whose folder is not named by a path says its folder's name.
    vi.mocked(createWebdavProjectSyncConfig).mockResolvedValue({
      outcome: 'other_folder',
      config: config({ remotePath: null, itemName: 'Acme (old)' }),
    });
    await expect(ports.ensureProjectSync(SQL, ASK)).resolves.toEqual({
      status: 'repoint_needed',
      pointsAt: 'Acme (old)',
    });
  });

  it('reads a project archived before its sync as archived, not as a failure [CONN-R42]', async () => {
    vi.mocked(createWebdavProjectSyncConfig).mockRejectedValue(
      new ProjectError('PROJECT_ARCHIVED', 'Project is archived', 403),
    );
    await expect(ports.ensureProjectSync(SQL, ASK)).resolves.toEqual({
      status: 'archived',
    });
  });

  it.each([
    [
      'a sync that holds the folder',
      new SyncConfigError('SYNC_CONFIG_CONFLICT', SYNCED_ONCE_SENTENCE, 409),
      SYNCED_ONCE_SENTENCE,
    ],
    [
      'a folder that the server no longer gives the id the call names',
      new SyncConfigError(
        'SYNC_REMOTE_ID_MISMATCH',
        'The server does not give the folder at that path the id it was asked to follow.',
        409,
      ),
      'The server does not give the folder at that path the id it was asked to follow.',
    ],
    [
      'a parent that is not the folder’s own',
      new SyncConfigError(
        'SYNC_PARENT_MISMATCH',
        'The sync root is not a direct subfolder of the parent folder given.',
      ),
      'The sync root is not a direct subfolder of the parent folder given.',
    ],
    [
      'a role that may not change the project',
      new ProjectError(
        'PROJECT_FORBIDDEN',
        'You cannot edit this project.',
        403,
      ),
      'You cannot edit this project.',
    ],
    [
      'a folder the server no longer has',
      new WebdavSourceError('NOT_FOUND', '"/clients/Acme AG" was not found.'),
      '"/clients/Acme AG" was not found.',
    ],
  ])(
    'says %s as a refusal in the refusal’s own sentence [CONN-R38]',
    async (_case, error, detail) => {
      vi.mocked(createWebdavProjectSyncConfig).mockRejectedValue(error);
      await expect(ports.ensureProjectSync(SQL, ASK)).resolves.toEqual({
        status: 'refused',
        detail,
      });
    },
  );

  it('lets a fault through: a refused sync is a sentence, a broken database is not [CONN-R38]', async () => {
    vi.mocked(createWebdavProjectSyncConfig).mockRejectedValue(
      new Error('database down'),
    );
    await expect(ports.ensureProjectSync(SQL, ASK)).rejects.toThrow(
      'database down',
    );
  });
});

describe('the syncs under a base folder are read as the store needs them [CONN-R39]', () => {
  const ports = liveFolderProjectsPorts();

  it('gives each sync’s project, member, folder id and last known path, and no address [CONN-R39]', async () => {
    vi.mocked(listWebdavProjectSyncConfigs).mockResolvedValue([
      config(),
      config({ projectId: 'proj_2', userId: 'user_lena', remoteId: null }),
    ]);
    const syncs = await ports.listProjectSyncs(SQL, {
      organizationId: 'org_1',
      parentPath: '/clients',
    });
    expect(syncs).toEqual([
      {
        projectId: 'proj_1',
        userId: 'user_ada',
        remoteId: 'oc-fileid:1001',
        remotePath: '/clients/Acme AG',
      },
      {
        projectId: 'proj_2',
        userId: 'user_lena',
        remoteId: null,
        remotePath: '/clients/Acme AG',
      },
    ]);
    expect(JSON.stringify(syncs)).not.toContain('nas.example.com');
  });

  it('says a folder by its name under the parent when the sync keeps no path [CONN-R39]', async () => {
    vi.mocked(listWebdavProjectSyncConfigs).mockResolvedValue([
      config({ remotePath: null, itemName: 'Acme AG' }),
    ]);
    await expect(
      ports.listProjectSyncs(SQL, {
        organizationId: 'org_1',
        parentPath: '/clients',
      }),
    ).resolves.toMatchObject([{ remotePath: '/clients/Acme AG' }]);
    vi.mocked(listWebdavProjectSyncConfigs).mockResolvedValue([
      config({ remotePath: null, itemName: 'Acme AG' }),
    ]);
    await expect(
      ports.listProjectSyncs(SQL, { organizationId: 'org_1', parentPath: '/' }),
    ).resolves.toMatchObject([{ remotePath: '/Acme AG' }]);
  });
});

describe('a sync that holds a folder is answered with the door’s sentence [CONN-R47] [CONN-R48]', () => {
  const ports = liveFolderProjectsPorts();
  const ask = {
    organizationId: 'org_1',
    baseUrl: SESSION.baseUrl,
    remotePath: '/clients',
  };

  it('answers none when nothing holds the folder [CONN-R47]', async () => {
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    await expect(
      ports.findHeldSync(SQL, { ...ask, enclosingOnly: true }),
    ).resolves.toBeNull();
    await expect(ports.findHeldSync(SQL, ask)).resolves.toBeNull();
  });

  it('answers the sentence the sync door refuses with, and no id of the sync that holds it [CONN-R47]', async () => {
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue({
      configId: 'cfg_secret',
      projectId: null,
      itemId: 'webdav:https://nas.example.com:5006#/',
    });
    const held = await ports.findHeldSync(SQL, {
      ...ask,
      enclosingOnly: true,
    });
    expect(held).toEqual({ detail: SYNCED_ONCE_SENTENCE });
    expect(JSON.stringify(held)).not.toContain('cfg_secret');
  });

  it('reads the file source’s one overlap read, asking only what holds the folder when it is told to [CONN-R47] [CONN-R48]', async () => {
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    await ports.findHeldSync(SQL, { ...ask, enclosingOnly: true });
    expect(findOverlappingWebdavSync).toHaveBeenLastCalledWith(SQL, {
      ...ask,
      enclosingOnly: true,
    });
    // Without the flag it is the read the door makes for a folder of its own:
    // what is at, inside or above it.
    await ports.findHeldSync(SQL, ask);
    expect(findOverlappingWebdavSync).toHaveBeenLastCalledWith(SQL, ask);
  });

  it('tells the read the id the server gives the folder, as the door does, so a folder made again under a gone folder’s name is not held by that one’s sync [CONN-R48]', async () => {
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    const folder = {
      ...ask,
      remotePath: '/clients/Beta GmbH',
      remoteId: 'oc-fileid:1002',
    };
    await ports.findHeldSync(SQL, folder);
    expect(findOverlappingWebdavSync).toHaveBeenLastCalledWith(SQL, folder);
  });

  it('tells the read whose connection the folder’s sync would run under, so the door reads the folder as it reads the sync of a project [CONN-R47] [CONN-R48]', async () => {
    vi.mocked(findOverlappingWebdavSync).mockResolvedValue(null);
    const keyed = { ...ask, enclosingOnly: true, keyedFor: 'user_ada' };
    await ports.findHeldSync(SQL, keyed);
    expect(findOverlappingWebdavSync).toHaveBeenLastCalledWith(SQL, keyed);
  });
});
