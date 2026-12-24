import path from 'node:path';

import { PROJECT_SHARED_TEAMS_MAX } from '@tale/shared/schemas/projects';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';

import { failureCauseOf, reasonFamily } from '../../engine/core/record/failure';
import { setCodeRunner } from '../../engine/core/runner';
import { nodeTypes } from '../../engine/core/slots';
import { nodeVmRunner } from '../../engine/runners/node-vm';
import { canonicalExternalKey } from '../../shared/utils/external-key';
import type { NativeConnectorContext } from '../dispatcher';
import { ConnectorError } from '../errors';
import { loadConnectors } from '../registry';
import {
  FOLDER_PROJECTS_BUDGET_MS,
  FOLDER_PROJECTS_CONCURRENCY,
  FOLDER_PROJECTS_MAX_FOLDERS,
  folderProjectsNatives,
  projectNameFromFolder,
  type FolderIdReason,
  type FolderProjectRow,
  type FolderProjectsFolder,
  type FolderProjectsOptions,
  type FolderProjectsRefusal,
  type FolderProjectsRun,
  type WorkflowFolderProjectsStore,
} from './platform-folder-projects';

const SERVER = 'https://nas.example.com:5006';
const RUN_STEP = {
  kind: 'workflow',
  runId: 'run_7',
  nodeId: 'sync',
} as const;

/** The scope of the keys of the folders under `/Clients` for one member: a
 * digest of the member and the base folder, with no address in it. */
const SCOPE = '8d8127cc143d8dca';

/** The key a folder's project carries, as the store builds it. */
const keyOf = (id: string) =>
  `webdav-folder:${SCOPE}#${encodeURIComponent(id)}`;

function folderOf(
  name: string,
  id: string | null,
  parent = '/Clients',
): FolderProjectsFolder {
  return {
    name,
    path: `${parent}/${name}`,
    remoteId: id,
    externalItemId: id === null ? null : keyOf(id),
  };
}

/** A call as the executor makes it — by default, a step of run `run_7` in
 * organization `org_1`; `null` for a call that names no caller at all. */
function stepOf(
  overrides: Omit<Partial<NativeConnectorContext>, 'caller'> & {
    caller?: NativeConnectorContext['caller'] | null;
  } = {},
): NativeConnectorContext {
  const { caller = RUN_STEP, ...rest } = overrides;
  return {
    organizationId: 'org_1',
    credentialId: 'platform',
    authMethod: 'platform',
    idempotencyKey: 'run_7/sync/0/0',
    ...(caller !== null && { caller }),
    ...rest,
  } as NativeConnectorContext;
}

/** A project as the platform holds it: what a test changes by hand. */
interface WorldProject {
  id: string;
  organizationId: string;
  key: string;
  name: string;
  archived: boolean;
  teamIds: readonly string[];
}

interface WorldSync {
  organizationId: string;
  projectId: string;
  member: string;
  /** The scope of the key its project carries: which member's and which base
   * folder's keys those are. The listing's own, unless a test says another. */
  scope?: string;
  path: string;
  remoteId: string;
  parentPath: string;
}

/** What the platform holds, shared by the stores opened for it — every
 * organization's projects in one place, so a store that read across
 * organizations would be caught. */
interface World {
  folders: FolderProjectsFolder[];
  idSupport: 'provided' | 'none';
  /** Why the server gives no ids, when it says. */
  reason?: FolderIdReason;
  /** The server cut the listing, whatever its size. */
  truncated: boolean;
  /** The server the listing is read from. */
  baseUrl: string;
  /** The scope of the keys of the listing; the listing hands it back only
   * when the server gives ids. */
  scope: string;
  parentPath: string;
  projects: WorldProject[];
  syncs: WorldSync[];
}

function newWorld(overrides: Partial<World> = {}): World {
  return {
    folders: [],
    idSupport: 'provided',
    truncated: false,
    baseUrl: SERVER,
    scope: SCOPE,
    parentPath: '/Clients',
    projects: [],
    syncs: [],
    ...overrides,
  };
}

/**
 * A store over an in-memory world, one `vi.fn` per member of a run so a test
 * can look at the calls and change an answer. Every member works in the
 * organization the run was opened for, as the platform's store does.
 */
function storeOver(world: World) {
  let serial = 0;
  const opened: Array<{
    organizationId: string;
    runId: string;
    writes: boolean;
    documents?: readonly { name: string; version: number }[];
  }> = [];
  const runs = new Map<string, ReturnType<typeof runOf>>();

  function runOf(organizationId: string) {
    const mine = () =>
      world.projects.filter((p) => p.organizationId === organizationId);
    return {
      listFolders: vi.fn<FolderProjectsRun['listFolders']>(() =>
        Promise.resolve({
          ok: true,
          parentPath: world.parentPath,
          baseUrl: world.baseUrl,
          scope: world.idSupport === 'provided' ? world.scope : null,
          idSupport: world.idSupport,
          ...(world.reason === undefined ? {} : { reason: world.reason }),
          truncated: world.truncated,
          folders: world.folders,
        }),
      ),
      mayMemberSync: vi.fn<FolderProjectsRun['mayMemberSync']>(() =>
        Promise.resolve({ ok: true }),
      ),
      checkBaseFolder: vi.fn<FolderProjectsRun['checkBaseFolder']>(() =>
        Promise.resolve({ ok: true }),
      ),
      checkFolder: vi.fn<FolderProjectsRun['checkFolder']>(() =>
        Promise.resolve({ ok: true }),
      ),
      findProjects: vi.fn<FolderProjectsRun['findProjects']>((keys) =>
        Promise.resolve(
          new Map(
            mine()
              .filter((p) => keys.includes(p.key))
              .map((p) => [
                p.key,
                { id: p.id, name: p.name, archived: p.archived },
              ]),
          ),
        ),
      ),
      createProject: vi.fn<FolderProjectsRun['createProject']>(
        ({ externalItemId, name, teamIds }) => {
          // The unique index on an organization's keys.
          if (mine().some((p) => p.key === externalItemId)) {
            return Promise.resolve({ ok: false, kind: 'key_taken' });
          }
          serial += 1;
          const id = `proj_${serial}`;
          world.projects.push({
            id,
            organizationId,
            key: externalItemId,
            name,
            archived: false,
            teamIds,
          });
          return Promise.resolve({ ok: true, projectId: id });
        },
      ),
      renameProject: vi.fn<FolderProjectsRun['renameProject']>(
        ({ projectId, name }) => {
          const project = mine().find((p) => p.id === projectId);
          if (project !== undefined) project.name = name;
          return Promise.resolve({ ok: true });
        },
      ),
      ensureSync: vi.fn<FolderProjectsRun['ensureSync']>(
        ({ member, projectId, folder, parentPath }) => {
          const existing = world.syncs.some(
            (s) =>
              s.organizationId === organizationId && s.projectId === projectId,
          );
          if (!existing) {
            world.syncs.push({
              organizationId,
              projectId,
              member,
              scope: world.scope,
              path: folder.path,
              remoteId: folder.remoteId,
              parentPath,
            });
          }
          return Promise.resolve({
            ok: true,
            status: existing ? 'existing' : 'created',
          });
        },
      ),
      boundProjects: vi.fn<FolderProjectsRun['boundProjects']>(
        ({ member, scope, parentPath }) =>
          Promise.resolve(
            world.syncs
              .filter(
                (s) =>
                  s.organizationId === organizationId &&
                  s.parentPath === parentPath &&
                  s.member === member &&
                  (s.scope ?? world.scope) === scope,
              )
              .flatMap((s) => {
                const project = mine().find((p) => p.id === s.projectId);
                return project === undefined
                  ? []
                  : [
                      {
                        projectId: s.projectId,
                        projectName: project.name,
                        archived: project.archived,
                        remoteId: s.remoteId,
                        remotePath: s.path,
                      },
                    ];
              }),
          ),
      ),
      archiveProject: vi.fn<FolderProjectsRun['archiveProject']>(
        ({ projectId }) => {
          const project = mine().find((p) => p.id === projectId);
          if (project !== undefined) project.archived = true;
          return Promise.resolve({ ok: true });
        },
      ),
    };
  }

  const store: WorkflowFolderProjectsStore & {
    forRun: ReturnType<typeof vi.fn<WorkflowFolderProjectsStore['forRun']>>;
  } = {
    forRun: vi.fn<WorkflowFolderProjectsStore['forRun']>((args) => {
      opened.push(args);
      return Promise.resolve({ ok: true, run: runFor(args.organizationId) });
    }),
  };
  /** The run of an organization: one per organization, made on first use,
   * so a test can change an answer before the call that reaches it. */
  function runFor(organizationId = 'org_1') {
    let run = runs.get(organizationId);
    if (run === undefined) {
      run = runOf(organizationId);
      runs.set(organizationId, run);
    }
    return run;
  }
  return { store, opened, runFor };
}

interface Answer {
  configured: boolean;
  note?: string;
  created: number;
  renamed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  gone: number;
  truncated: boolean;
  folders: FolderProjectRow[];
}

interface PreviewAnswer {
  idSupport: 'provided' | 'none';
  truncated: boolean;
  folders: Array<{
    name: string;
    path: string;
    remoteId: string | null;
    projectId: string | null;
    projectName: string | null;
  }>;
}

function harness(world: World, options?: FolderProjectsOptions) {
  const over = storeOver(world);
  const natives = folderProjectsNatives(over.store, options);
  const input = { member: 'user_ada', baseFolder: '/Clients' };
  return {
    ...over,
    sync: async (
      extra: Record<string, unknown> = {},
      ctx: NativeConnectorContext = stepOf(),
    ) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the native answers the shape its connector declares
      (await natives['folder-projects.sync'](
        { ...input, ...extra },
        ctx,
      )) as Answer,
    preview: async (
      extra: Record<string, unknown> = {},
      ctx: NativeConnectorContext = stepOf(),
    ) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the native answers the shape its connector declares
      (await natives['folder-projects.preview'](
        { ...input, ...extra },
        ctx,
      )) as PreviewAnswer,
    natives,
  };
}

async function refusalOf(promise: Promise<unknown>): Promise<ConnectorError> {
  const caught = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(ConnectorError);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked above
  return caught as ConnectorError;
}

/** What a step failure says about its cause, in the run record's words. */
function causeOf(error: ConnectorError) {
  const cause = failureCauseOf(error);
  expect(cause, `${error.message} names no cause`).toBeDefined();
  return cause;
}

const ACME = folderOf('Acme AG', '1001');
const BETA = folderOf('Beta GmbH', '1002');
const CHARLIE = folderOf('Charlie SA', '1003');

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a step acts as its automation run, and only as one [CONN-R33]', () => {
  it('opens the run for the call’s organization and the step’s run, and writes only for sync [CONN-R33]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.sync();
    await h.preview();
    expect(h.opened).toEqual([
      { organizationId: 'org_1', runId: 'run_7', writes: true },
      { organizationId: 'org_1', runId: 'run_7', writes: false },
    ]);
  });

  it('tells the store which subautomations the step sits in, so it can ask who saved each [CONN-R46]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    const documents = [
      { name: 'middle', version: 2 },
      { name: 'inner', version: 7 },
    ];
    await h.sync({}, stepOf({ caller: { ...RUN_STEP, documents } }));
    await h.preview({}, stepOf({ caller: { ...RUN_STEP, documents } }));
    // A step of the run's own document tells it nothing of the kind.
    await h.sync();
    expect(h.opened).toEqual([
      { organizationId: 'org_1', runId: 'run_7', writes: true, documents },
      { organizationId: 'org_1', runId: 'run_7', writes: false, documents },
      { organizationId: 'org_1', runId: 'run_7', writes: true },
    ]);
  });

  it('refuses a call that is not a step of a run, before anything is opened [CONN-R33]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    // A preview is the one action an agent's bridge would dispatch, as a
    // user, were its connector ever offered: it is refused like the write.
    for (const call of [h.sync, h.preview]) {
      for (const caller of [
        null,
        { kind: 'system', reason: 'maintenance' } as const,
        { kind: 'user', userId: 'user_ada' } as const,
      ]) {
        const error = await refusalOf(call({}, stepOf({ caller })));
        expect(error.code).toBe('CALLER_UNKNOWN');
      }
    }
    expect(h.store.forRun).not.toHaveBeenCalled();
  });

  it('takes the organization from the call, never from the input [CONN-R33]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    const error = await refusalOf(h.sync({ organizationId: 'org_2' }));
    expect(error.code).toBe('INPUT_INVALID');
    expect(error.message).toContain('organizationId');
    expect(h.store.forRun).not.toHaveBeenCalled();
    await h.sync();
    expect(h.opened.map((entry) => entry.organizationId)).toEqual(['org_1']);
  });

  it('says a person who may not change projects cannot run it, and lists nothing [CONN-R33]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.store.forRun.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'not_allowed' },
    });
    const error = await refusalOf(h.sync());
    expect(causeOf(error)?.reason).toBe('FOLDER_PROJECTS_NOT_ALLOWED');
    expect(reasonFamily('FOLDER_PROJECTS_NOT_ALLOWED')).toBe('connector_error');
  });

  it('says plainly when the run is gone [CONN-R33]', async () => {
    const h = harness(newWorld());
    h.store.forRun.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'no_run' },
    });
    const error = await refusalOf(h.sync());
    expect(error.message).toContain('run no longer exists');
  });
});

describe('the member must be active and their connection must work [CONN-R34]', () => {
  const refusals: Array<
    [string, FolderProjectsRefusal, string, Record<string, unknown>]
  > = [
    [
      'a member of another organization',
      { kind: 'member_unknown', member: 'user_eve' },
      'FOLDER_PROJECTS_MEMBER_UNKNOWN',
      { member: 'user_eve' },
    ],
    [
      'no connection, or a password the server refused',
      {
        kind: 'no_connection',
        detail: 'The WebDAV server is not connected. Connect it again.',
      },
      'FOLDER_PROJECTS_NO_CONNECTION',
      { detail: 'The WebDAV server is not connected. Connect it again.' },
    ],
    [
      'a server that does not answer',
      { kind: 'server_away', detail: 'The server did not answer in time.' },
      'FOLDER_PROJECTS_SERVER_AWAY',
      { detail: 'The server did not answer in time.' },
    ],
    [
      'a base folder the server cannot list',
      { kind: 'listing_failed', detail: '"/Clients" was not found.' },
      'FOLDER_PROJECTS_LISTING_FAILED',
      { detail: '"/Clients" was not found.' },
    ],
  ];

  it.each(refusals)(
    'fails the step with a plain cause for %s, and writes nothing [CONN-R34]',
    async (_case, refusal, reason, params) => {
      const h = harness(newWorld({ folders: [ACME] }));
      h.store.forRun.mockResolvedValueOnce({ ok: false, refusal });
      for (const call of [h.sync, h.preview]) {
        h.store.forRun.mockResolvedValueOnce({ ok: false, refusal });
        const error = await refusalOf(call());
        expect(error.code).toBe('LIVE_BODY_FAILED');
        expect(causeOf(error)).toMatchObject({ reason, params });
      }
    },
  );

  it('fails the listing like any refusal, and no project is made or changed [CONN-R34]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.sync();
    const run = h.runFor();
    run.listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'server_away', detail: 'The server did not answer.' },
    });
    run.createProject.mockClear();
    run.renameProject.mockClear();
    run.ensureSync.mockClear();
    run.boundProjects.mockClear();
    await refusalOf(h.sync());
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.renameProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(run.boundProjects).not.toHaveBeenCalled();
  });

  it('fails before anything is made when the member cannot edit the projects it would make [CONN-R45]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    const run = h.runFor();
    run.mayMemberSync.mockResolvedValueOnce({ ok: false, why: 'teams' });
    const error = await refusalOf(h.sync({ teamIds: ['team_sales'] }));
    expect(error.code).toBe('LIVE_BODY_FAILED');
    expect(causeOf(error)).toMatchObject({
      reason: 'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
      params: { member: 'user_ada', why: 'teams' },
    });
    expect(run.findProjects).not.toHaveBeenCalled();
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(world.projects).toEqual([]);
    expect(reasonFamily('FOLDER_PROJECTS_MEMBER_CANNOT_SYNC')).toBe(
      'connector_error',
    );
  });

  it('names a member whose role may not add files to the knowledge base as such [CONN-R45]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.runFor().mayMemberSync.mockResolvedValueOnce({ ok: false, why: 'role' });
    const error = await refusalOf(h.sync());
    expect(causeOf(error)).toMatchObject({
      reason: 'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
      params: { member: 'user_ada', why: 'role' },
    });
  });

  it('says the member by the name the organization has for them, and by the id only when it has none [CONN-R45]', async () => {
    const named = harness(newWorld({ folders: [ACME] }));
    named.runFor().mayMemberSync.mockResolvedValueOnce({
      ok: false,
      why: 'role',
      name: 'Ada Lovelace',
    });
    expect(causeOf(await refusalOf(named.sync()))).toMatchObject({
      reason: 'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
      params: { member: 'Ada Lovelace', why: 'role' },
    });
    const unnamed = harness(newWorld({ folders: [ACME] }));
    unnamed.runFor().mayMemberSync.mockResolvedValueOnce({
      ok: false,
      why: 'role',
    });
    expect(causeOf(await refusalOf(unnamed.sync()))).toMatchObject({
      params: { member: 'user_ada', why: 'role' },
    });
  });

  it('asks the member’s rights for the teams the projects would open to, each once [CONN-R45]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.sync({ teamIds: ['team_a', 'team_b', 'team_a'] });
    expect(h.runFor().mayMemberSync).toHaveBeenCalledWith({
      member: 'user_ada',
      teamIds: ['team_a', 'team_b'],
    });
  });

  it('asks nothing of the member’s rights for a preview, which writes nothing [CONN-R45]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.preview();
    expect(h.runFor().mayMemberSync).not.toHaveBeenCalled();
  });

  it('counts a server that is away as a service that may answer next time, a refused password as one that will not [CONN-R34]', () => {
    expect(reasonFamily('FOLDER_PROJECTS_SERVER_AWAY')).toBe(
      'connector_unavailable',
    );
    expect(reasonFamily('FOLDER_PROJECTS_NO_CONNECTION')).toBe(
      'connector_error',
    );
    expect(reasonFamily('FOLDER_PROJECTS_LISTING_FAILED')).toBe(
      'connector_error',
    );
    expect(reasonFamily('FOLDER_PROJECTS_MEMBER_UNKNOWN')).toBe(
      'connector_error',
    );
  });
});

describe('the base folder is a path inside the connection [CONN-R35]', () => {
  it.each(['', '   '])(
    'refuses %j as the base folder of a preview before anything is opened [CONN-R35]',
    async (baseFolder) => {
      const h = harness(newWorld({ folders: [ACME] }));
      const error = await refusalOf(h.preview({ baseFolder }));
      expect(error.code).toBe('INPUT_INVALID');
      expect(h.store.forRun).not.toHaveBeenCalled();
    },
  );

  it('says a base folder that leaves the connection does not fit the action [CONN-R35]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.store.forRun.mockResolvedValueOnce({
      ok: false,
      refusal: {
        kind: 'base_folder_invalid',
        detail: 'The path leads outside the connected folder.',
      },
    });
    const error = await refusalOf(h.sync({ baseFolder: '/Clients/../..' }));
    expect(error.code).toBe('INPUT_INVALID');
    expect(causeOf(error)).toMatchObject({
      reason: 'CONNECTOR_INPUT_REFUSED',
      params: {
        connector: 'folder-projects',
        action: 'folder-projects.sync',
        property: '/baseFolder',
      },
    });
  });

  it('hands the store the base folder as typed, and names the one it answers with from then on [CONN-R35]', async () => {
    const h = harness(newWorld({ folders: [ACME], parentPath: '/Clients' }));
    await h.sync({ baseFolder: '  clients/ ' });
    const run = h.runFor();
    expect(run.listFolders).toHaveBeenCalledWith({
      member: 'user_ada',
      baseFolder: 'clients/',
    });
    // The server's own spelling of the folder, as the store normalised it.
    expect(run.ensureSync.mock.calls[0]?.[0].parentPath).toBe('/Clients');
    expect(run.boundProjects).toHaveBeenCalledWith({
      member: 'user_ada',
      scope: SCOPE,
      parentPath: '/Clients',
    });
  });

  it('handles exactly the folders the listing gives, in path order, with no deeper walk [CONN-R35]', async () => {
    const h = harness(newWorld({ folders: [CHARLIE, ACME, BETA] }));
    const answer = await h.sync();
    expect(answer.folders.map((row) => row.path)).toEqual([
      '/Clients/Acme AG',
      '/Clients/Beta GmbH',
      '/Clients/Charlie SA',
    ]);
    expect(h.runFor().listFolders).toHaveBeenCalledTimes(1);
  });
});

describe('a folder is matched by the id its server gives it [CONN-R36]', () => {
  it('refuses a server that gives no ids, and writes nothing [CONN-R36]', async () => {
    const h = harness(
      newWorld({
        idSupport: 'none',
        folders: [folderOf('Acme AG', null), folderOf('Beta GmbH', null)],
      }),
    );
    const error = await refusalOf(h.sync());
    expect(causeOf(error)?.reason).toBe('FOLDER_PROJECTS_NO_FOLDER_IDS');
    const run = h.runFor();
    expect(run.findProjects).not.toHaveBeenCalled();
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
  });

  it.each([
    ['unsupported', 'unsupported', 'gives its folders no id'],
    [undefined, 'unsupported', 'gives its folders no id'],
    ['missing', 'missing', 'some of its folders no id'],
    ['duplicate', 'duplicate', 'two folders the same id'],
  ] as const)(
    'says why the ids of a listing cannot be used (%s), and writes nothing [CONN-R36]',
    async (given, why, words) => {
      const h = harness(
        newWorld({
          idSupport: 'none',
          ...(given === undefined ? {} : { reason: given }),
          folders: [folderOf('Acme AG', '7'), folderOf('Beta GmbH', null)],
        }),
      );
      const error = await refusalOf(h.sync());
      expect(causeOf(error)).toMatchObject({
        reason: 'FOLDER_PROJECTS_NO_FOLDER_IDS',
        params: { why },
      });
      // The engine's own English says what the server did, in the same words.
      expect(error.message).toContain(words);
      expect(h.runFor().createProject).not.toHaveBeenCalled();
    },
  );

  it('still lists the folders in a preview, and says the server gives no ids [CONN-R36]', async () => {
    const h = harness(
      newWorld({
        idSupport: 'none',
        folders: [folderOf('Acme AG', null), folderOf('Beta GmbH', null)],
      }),
    );
    const answer = await h.preview();
    expect(answer).toEqual({
      idSupport: 'none',
      truncated: false,
      folders: [
        {
          name: 'Acme AG',
          path: '/Clients/Acme AG',
          remoteId: null,
          projectId: null,
          projectName: null,
        },
        {
          name: 'Beta GmbH',
          path: '/Clients/Beta GmbH',
          remoteId: null,
          projectId: null,
          projectName: null,
        },
      ],
    });
    expect(h.runFor().findProjects).not.toHaveBeenCalled();
  });

  it('keys the project by the folder’s id and never by its name or path [CONN-R36]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    expect(world.projects.map((p) => p.key)).toEqual([keyOf('1001')]);
    // The same folder renamed and moved on the server keeps its id: it is
    // still the one project.
    world.folders = [folderOf('Acme Holding AG', '1001', '/Clients')];
    const again = await h.sync();
    expect(world.projects).toHaveLength(1);
    expect(again).toMatchObject({ created: 0, renamed: 1 });
  });

  // A listing the server's reader calls `provided` has an id for every
  // folder, each its own. A provider that says so and still breaks it fails
  // those folders alone: no folder is ever keyed by its path.
  it('fails only the folder a listing that claims ids gave none [CONN-R36]', async () => {
    const world = newWorld({ folders: [ACME, folderOf('Bad', null), BETA] });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 2, failed: 1 });
    const bad = answer.folders.find((row) => row.name === 'Bad');
    expect(bad).toMatchObject({ action: 'failed', projectId: null });
    expect(bad?.error).toContain('no id');
    expect(world.projects).toHaveLength(2);
  });

  it('fails the folders that share an id in a listing that claims ids, since a project cannot tell them apart [CONN-R36]', async () => {
    const world = newWorld({
      folders: [folderOf('One', '77'), folderOf('Two', '77'), BETA],
    });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 1, failed: 2 });
    expect(
      answer.folders
        .filter((row) => row.action === 'failed')
        .map((row) => row.name),
    ).toEqual(['One', 'Two']);
    expect(world.projects.map((p) => p.name)).toEqual(['Beta GmbH']);
  });

  it('counts a twin beyond the cap too [CONN-R36]', async () => {
    // Exactly 500 folders are handled, each with an id of its own, and the
    // 501st shares the id of the first: only the whole listing shows it.
    const world = newWorld({
      folders: [
        ...Array.from({ length: FOLDER_PROJECTS_MAX_FOLDERS }, (_, at) =>
          folderOf(`Client ${String(at).padStart(4, '0')}`, `${5000 + at}`),
        ),
        folderOf('Twin beyond the cap', '5000'),
      ],
    });
    const answer = await harness(world).sync();
    expect(answer.truncated).toBe(true);
    expect(answer.folders).toHaveLength(FOLDER_PROJECTS_MAX_FOLDERS);
    expect(answer.folders[0]).toMatchObject({
      name: 'Client 0000',
      action: 'failed',
    });
    expect(world.projects.map((project) => project.key)).not.toContain(
      keyOf('5000'),
    );
    expect(answer.created).toBe(FOLDER_PROJECTS_MAX_FOLDERS - 1);
  });
});

describe('a folder’s project is made, and named after the folder [CONN-R37]', () => {
  it('makes the missing project named after the folder, open to everyone by default [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    const answer = await h.sync();
    expect(answer).toMatchObject({
      created: 2,
      renamed: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      gone: 0,
      truncated: false,
    });
    expect(world.projects.map((p) => [p.name, p.key, p.teamIds])).toEqual([
      ['Acme AG', keyOf('1001'), []],
      ['Beta GmbH', keyOf('1002'), []],
    ]);
    expect(answer.folders[0]).toMatchObject({
      name: 'Acme AG',
      path: '/Clients/Acme AG',
      remoteId: '1001',
      action: 'created',
    });
  });

  it('opens a new project to the teams named, each once [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME] });
    await harness(world).sync({ teamIds: ['team_a', 'team_b', 'team_a'] });
    expect(world.projects[0]?.teamIds).toEqual(['team_a', 'team_b']);
  });

  it('takes as many teams as a project’s audience holds, and no more [CONN-R37]', async () => {
    const audience = PROJECT_SHARED_TEAMS_MAX + 1;
    const teams = (count: number) =>
      Array.from({ length: count }, (_, at) => `team_${at}`);
    const h = harness(newWorld({ folders: [ACME] }));
    await expect(h.sync({ teamIds: teams(audience) })).resolves.toMatchObject({
      created: 1,
    });
    const error = await refusalOf(h.sync({ teamIds: teams(audience + 1) }));
    expect(error.code).toBe('INPUT_INVALID');
    expect(error.message).toContain('teamIds');
  });

  it('never changes the teams of a project that exists [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync({ teamIds: ['team_a'] });
    const second = await h.sync({ teamIds: ['team_b'] });
    expect(second).toMatchObject({ created: 0, unchanged: 1 });
    expect(world.projects).toHaveLength(1);
    expect(world.projects[0]?.teamIds).toEqual(['team_a']);
  });

  it('renames a project to its folder’s name, resetting a hand-made rename [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    const [project] = world.projects;
    if (project === undefined) throw new Error('the first pass made a project');
    project.name = 'Customer A (renamed by hand)';
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 0, renamed: 1, unchanged: 0 });
    expect(project.name).toBe('Acme AG');
    expect(h.runFor().renameProject).toHaveBeenCalledWith({
      projectId: project.id,
      name: 'Acme AG',
    });
  });

  it('writes nothing for a project already named after its folder [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    const run = h.runFor();
    run.createProject.mockClear();
    run.renameProject.mockClear();
    const answer = await h.sync();
    expect(answer).toMatchObject({
      created: 0,
      renamed: 0,
      unchanged: 2,
      failed: 0,
    });
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.renameProject).not.toHaveBeenCalled();
    expect(world.syncs).toHaveLength(2);
  });

  it('treats a project made a moment ago by another run as the folder’s own [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    const [mine] = world.projects;
    if (mine === undefined) throw new Error('the first pass made a project');
    // The next pass looked first and saw nothing, then lost the race.
    const run = h.runFor();
    run.findProjects.mockResolvedValueOnce(new Map());
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 0, unchanged: 1, failed: 0 });
    expect(world.projects).toHaveLength(1);
    expect(answer.folders[0]?.projectId).toBe(mine.id);
  });

  it('cuts a folder name past what a project name holds, with an ellipsis [CONN-R37]', () => {
    const long = 'Müller Treuhand und Revisionsstelle '.repeat(4);
    const name = projectNameFromFolder(long);
    expect(name).not.toBeNull();
    expect(name?.length).toBeLessThanOrEqual(80);
    expect(name?.endsWith('…')).toBe(true);
    // The cut never ends in the space it left behind.
    expect(name?.endsWith(' …')).toBe(false);
    expect(long.startsWith(name?.slice(0, -1) ?? '?')).toBe(true);
  });

  it('keeps a name of exactly 80 characters whole, and never splits a pair [CONN-R37]', () => {
    const eighty = 'n'.repeat(80);
    expect(projectNameFromFolder(eighty)).toBe(eighty);
    const emoji = '😀'.repeat(60);
    const cut = projectNameFromFolder(emoji);
    expect(cut?.length).toBeLessThanOrEqual(80);
    expect(cut?.isWellFormed()).toBe(true);
    expect(cut?.endsWith('…')).toBe(true);
  });

  it('composes, trims and keeps a control character out of the name [CONN-R37]', () => {
    // "Zu" + "e" + combining diaeresis: decomposed as a Mac writes it.
    const mac = '  Z\u0075\u0308rich  ';
    expect(mac.trim()).not.toBe(mac.trim().normalize('NFC'));
    expect(projectNameFromFolder(mac)).toBe('Z\u00fcrich');
    expect(projectNameFromFolder('Acme\n AG\u0000')).toBe('Acme  AG');
    expect(projectNameFromFolder(' \t ')).toBeNull();
    expect(projectNameFromFolder('')).toBeNull();
  });

  it('fails a folder whose name is nothing once cleaned, and goes on [CONN-R37]', async () => {
    const world = newWorld({ folders: [folderOf(' \t ', '9'), ACME] });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
  });

  it('takes the marks that redraw a name out of it, and keeps the joiners real scripts need [CONN-R37]', () => {
    // A right-to-left override turns "Invoices ‮gpj.exe" into a name that
    // reads "Invoices exe.jpg" in a list; an isolate hides its own text.
    expect(projectNameFromFolder('Invoices \u202Egpj.exe')).toBe(
      'Invoices gpj.exe',
    );
    expect(projectNameFromFolder('A\u2066B\u2069C\u202AD\u202CE')).toBe(
      'ABCDE',
    );
    // A joiner makes one family of three people, and a non-joiner is how
    // Persian writes a compound.
    expect(projectNameFromFolder('👨\u200D👩\u200D👧 Familie')).toBe(
      '👨\u200D👩\u200D👧 Familie',
    );
    expect(projectNameFromFolder('می\u200Cخواهم')).toBe('می\u200Cخواهم');
  });

  it('makes a name that a project keeps as it is, when a mark came between a letter and its accent [CONN-R37]', () => {
    // The accent composes with its letter only once the override between
    // them is out. A name composed before that is not the one a project
    // stores (a project's name is kept composed and trimmed, as every key
    // is), and the pass would find it "renamed" at every run and write
    // nothing.
    expect(projectNameFromFolder('e\u202A\u0301x')).toBe('\u00e9x');
    for (const folderName of [
      'e\u202A\u0301x',
      'A\u2066\u030Ab\u2069',
      'n\u202E\u0303 ',
      'e\u202A\u0301'.repeat(100),
    ]) {
      const made = projectNameFromFolder(folderName);
      expect(made).toBe(made === null ? null : canonicalExternalKey(made));
    }
  });

  it.each([
    ['a zero-width space', '\u200B'],
    ['a word joiner and a byte order mark', '\u2060\uFEFF'],
    ['a joiner alone', '\u200D'],
    ['an override alone', '\u202E'],
    ['spaces around marks that draw nothing', ' \u200B \u00A0 '],
  ])(
    'makes no name of %s, which would render as nothing [CONN-R37]',
    (_what, folderName) => {
      expect(projectNameFromFolder(folderName)).toBeNull();
    },
  );

  it('fails a folder whose name draws nothing, and goes on [CONN-R37]', async () => {
    const world = newWorld({ folders: [folderOf('\u200B', '9'), ACME] });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    expect(world.projects.map((project) => project.name)).toEqual(['Acme AG']);
  });

  // The name is cut to what a project holds, and the cut keeps the first 79
  // units: a run of marks that draw nothing that long ahead of a visible tail
  // leaves a name that is an ellipsis and nothing else.
  it.each([
    ['zero-width joiners', '\u200D'],
    ['soft hyphens', '\u00AD'],
    ['zero-width spaces', '\u200B'],
  ])(
    'makes no name of a visible tail behind %s that fill what the cut keeps [CONN-R37]',
    (_what, mark) => {
      for (const count of [79, 80, 200]) {
        expect(
          projectNameFromFolder(`${mark.repeat(count)}Invoices`),
        ).toBeNull();
      }
    },
  );

  it('keeps a name whose visible part the cut still reaches [CONN-R37]', () => {
    const name = projectNameFromFolder(`${'\u200D'.repeat(78)}Invoices`);
    expect(name).toBe(`${'\u200D'.repeat(78)}I…`);
  });

  it('fails a folder whose name draws nothing in the part a project keeps, and goes on [CONN-R37]', async () => {
    const world = newWorld({
      folders: [folderOf(`${'\u200D'.repeat(79)}Invoices`, '9'), ACME],
    });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    expect(world.projects.map((project) => project.name)).toEqual(['Acme AG']);
  });

  it('writes a folder path that failed into the log on one line, whatever the server called it [CONN-R40]', async () => {
    const world = newWorld({
      folders: [folderOf('Acme\nforged [folder-projects] line\u202E', '9')],
    });
    const h = harness(world);
    h.runFor().createProject.mockRejectedValueOnce(new Error('insert failed'));
    await refusalOf(h.sync());
    const lines = warn.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Acme');
    // No line break and no mark that redraws the text: one line, one entry.
    expect(lines[0]).not.toMatch(/[\p{Cc}\u202A-\u202E]/u);
  });

  it('writes the path and the reason as one string, so that a percent sign in a name is no directive of the console [CONN-R40]', async () => {
    const world = newWorld({
      folders: [folderOf('Acme %s %c %d %j %% GmbH', '9')],
    });
    const h = harness(world);
    h.runFor().createProject.mockRejectedValueOnce(
      new Error('insert %s failed\nforged line'),
    );
    await refusalOf(h.sync());

    // With a second argument the console would read the path's `%s` as a place
    // for the reason and `%c` as a style that swallows it.
    expect(warn.mock.calls).toHaveLength(1);
    expect(warn.mock.calls[0]).toHaveLength(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('Acme %s %c %d %j %% GmbH');
    expect(line).toContain('insert %s failed forged line');
    expect(line).not.toMatch(/[\p{Cc}\u202A-\u202E]/u);
  });

  it('reports a project the platform refused, with the platform’s sentence [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    world.projects.length = 0;
    world.syncs.length = 0;
    const run = h.runFor();
    run.createProject.mockResolvedValueOnce({
      ok: false,
      kind: 'refused',
      detail: 'Unknown team in project sharing',
    });
    const answer = await h.sync({ teamIds: ['team_gone'] });
    expect(answer.folders[0]).toMatchObject({
      action: 'failed',
      error: 'Unknown team in project sharing',
      projectId: null,
    });
    expect(answer).toMatchObject({ created: 1, failed: 1 });
  });

  it('answers the same on a second run as the first left it, writing nothing twice [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME, BETA, CHARLIE] });
    const h = harness(world);
    const first = await h.sync();
    const projects = structuredClone(world.projects);
    const syncs = structuredClone(world.syncs);
    const second = await h.sync();
    expect(first).toMatchObject({ created: 3, unchanged: 0 });
    expect(second).toMatchObject({ created: 0, renamed: 0, unchanged: 3 });
    expect(world.projects).toEqual(projects);
    expect(world.syncs).toEqual(syncs);
  });
});

describe('each project gets one sync of its folder [CONN-R38]', () => {
  it('makes each project’s sync for its folder, under the member’s connection [CONN-R38]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    const [acme, beta] = world.projects;
    expect(world.syncs).toEqual([
      {
        organizationId: 'org_1',
        projectId: acme?.id,
        member: 'user_ada',
        scope: SCOPE,
        path: '/Clients/Acme AG',
        remoteId: '1001',
        parentPath: '/Clients',
      },
      {
        organizationId: 'org_1',
        projectId: beta?.id,
        member: 'user_ada',
        scope: SCOPE,
        path: '/Clients/Beta GmbH',
        remoteId: '1002',
        parentPath: '/Clients',
      },
    ]);
  });

  it('asks again for a project that exists, which answers it has one [CONN-R38]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    await h.sync();
    expect(world.syncs).toHaveLength(1);
    expect(h.runFor().ensureSync).toHaveBeenCalledTimes(2);
  });

  it('reports a sync that points elsewhere, never moves it [CONN-R38]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    const synced = structuredClone(world.syncs);
    h.runFor().ensureSync.mockResolvedValueOnce({
      ok: true,
      status: 'repoint_needed',
      pointsAt: '/Clients/Acme (old)',
    });
    const answer = await h.sync();
    expect(answer).toMatchObject({ failed: 1, unchanged: 1 });
    expect(world.syncs).toEqual(synced);
    expect(answer.folders[0]).toMatchObject({
      action: 'failed',
      projectId: world.projects[0]?.id,
    });
    expect(answer.folders[0]?.error).toContain('/Clients/Acme (old)');
    expect(answer.folders[0]?.error).toContain('left as it is');
  });

  it('fails a folder whose sync was refused, naming its project and saying why [CONN-R38]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    h.runFor().ensureSync.mockResolvedValueOnce({
      ok: false,
      kind: 'refused',
      detail: 'The connection is not the one this project is synced with.',
    });
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    expect(answer.folders[0]).toMatchObject({
      action: 'failed',
      error: 'The connection is not the one this project is synced with.',
    });
    expect(answer.folders[0]?.projectId).toEqual(expect.any(String));
  });
});

describe('a project whose folder is gone is reported, and archived only when asked [CONN-R39]', () => {
  async function afterBetaVanished(onFolderGone?: 'leave' | 'archive') {
    const world = newWorld({ folders: [ACME, BETA, CHARLIE] });
    const h = harness(world);
    await h.sync();
    world.folders = [ACME, CHARLIE];
    const answer = await h.sync(
      onFolderGone === undefined ? {} : { onFolderGone },
    );
    return { world, h, answer };
  }

  it('only reports it by default, and writes nothing for it [CONN-R39]', async () => {
    const { world, h, answer } = await afterBetaVanished();
    const beta = world.projects.find((p) => p.name === 'Beta GmbH');
    expect(answer).toMatchObject({ gone: 1, unchanged: 2, failed: 0 });
    expect(answer.folders.at(-1)).toEqual({
      name: 'Beta GmbH',
      path: '/Clients/Beta GmbH',
      remoteId: '1002',
      projectId: beta?.id,
      action: 'gone',
    });
    expect(beta?.archived).toBe(false);
    expect(h.runFor().archiveProject).not.toHaveBeenCalled();
  });

  it('archives it when asked, and never deletes anything [CONN-R39]', async () => {
    const { world, h, answer } = await afterBetaVanished('archive');
    const beta = world.projects.find((p) => p.name === 'Beta GmbH');
    expect(answer).toMatchObject({ gone: 1 });
    expect(beta?.archived).toBe(true);
    expect(world.projects).toHaveLength(3);
    expect(h.runFor().archiveProject).toHaveBeenCalledTimes(1);
    // Next pass: it is archived, so it is no longer news.
    const next = await h.sync({ onFolderGone: 'archive' });
    expect(next).toMatchObject({ gone: 0, unchanged: 2 });
  });

  it('finds nothing gone when the listing fails [CONN-R39]', async () => {
    const { world, h } = await afterBetaVanished();
    h.runFor().listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'server_away', detail: 'The server did not answer.' },
    });
    h.runFor().boundProjects.mockClear();
    await refusalOf(h.sync({ onFolderGone: 'archive' }));
    expect(h.runFor().boundProjects).not.toHaveBeenCalled();
    expect(world.projects.every((p) => !p.archived)).toBe(true);
  });

  it('finds nothing gone when the listing comes back empty, as a share that is away does [CONN-R39]', async () => {
    const { world, h } = await afterBetaVanished();
    world.folders = [];
    h.runFor().boundProjects.mockClear();
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer).toMatchObject({ gone: 0, created: 0, failed: 0 });
    expect(answer.folders).toEqual([]);
    expect(h.runFor().boundProjects).not.toHaveBeenCalled();
    expect(world.projects.every((p) => !p.archived)).toBe(true);
  });

  it('finds nothing gone when the listing is cut at the cap [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    world.folders = Array.from(
      { length: FOLDER_PROJECTS_MAX_FOLDERS + 1 },
      (_, at) => folderOf(`Z ${String(at).padStart(4, '0')}`, `${9000 + at}`),
    );
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer).toMatchObject({ truncated: true, gone: 0 });
    expect(world.projects.filter((p) => p.archived)).toEqual([]);
  });

  it('finds nothing gone when the server cut the listing, however few folders it holds [CONN-R39]', async () => {
    const { world, h } = await afterBetaVanished();
    // Beta is missing from what the server returned, and so is anything it
    // did not reach: the server says the listing is a cut of the folder.
    world.truncated = true;
    h.runFor().boundProjects.mockClear();
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer).toMatchObject({ truncated: true, gone: 0, failed: 0 });
    expect(h.runFor().boundProjects).not.toHaveBeenCalled();
    expect(world.projects.filter((p) => p.archived)).toEqual([]);
  });

  it('finds nothing gone while a folder in the listing has no id [CONN-R39]', async () => {
    const { world, h } = await afterBetaVanished();
    world.folders = [ACME, folderOf('Charlie SA', null)];
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer.gone).toBe(0);
    expect(world.projects.filter((p) => p.archived)).toEqual([]);
  });

  it('never calls a sync made without an id gone, nor an archived project [CONN-R39]', async () => {
    const { world, h } = await afterBetaVanished();
    world.syncs.push(
      {
        organizationId: 'org_1',
        projectId: 'proj_legacy',
        member: 'user_ada',
        path: '/Clients/Legacy',
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a sync made before ids were read has none
        remoteId: null as unknown as string,
        parentPath: '/Clients',
      },
      {
        organizationId: 'org_1',
        projectId: 'proj_old',
        member: 'user_ada',
        path: '/Clients/Old',
        remoteId: '4040',
        parentPath: '/Clients',
      },
    );
    world.projects.push(
      {
        id: 'proj_legacy',
        organizationId: 'org_1',
        key: 'legacy',
        name: 'Legacy',
        archived: false,
        teamIds: [],
      },
      {
        id: 'proj_old',
        organizationId: 'org_1',
        key: 'old',
        name: 'Old',
        archived: true,
        teamIds: [],
      },
    );
    const answer = await h.sync();
    expect(answer.gone).toBe(1);
    expect(answer.folders.filter((row) => row.action === 'gone')).toHaveLength(
      1,
    );
  });

  it('asks for the syncs of the member’s own connection under the base folder, with the scope of the keys it read [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME], scope: '0123456789abcdef' });
    const h = harness(world);
    await h.sync();
    expect(h.runFor().boundProjects).toHaveBeenCalledWith({
      member: 'user_ada',
      scope: '0123456789abcdef',
      parentPath: '/Clients',
    });
  });

  it('keeps another server’s and another member’s projects out of this one’s gone list [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    // The same parent path on a second server, and on the same server for a
    // second member: neither is this connection's to call gone.
    world.syncs.push(
      {
        organizationId: 'org_1',
        projectId: 'proj_geneva',
        member: 'user_ada',
        scope: 'fedcba9876543210',
        path: '/Clients/Geneva Ltd',
        remoteId: '9001',
        parentPath: '/Clients',
      },
      {
        organizationId: 'org_1',
        projectId: 'proj_lena',
        member: 'user_lena',
        scope: SCOPE,
        path: '/Clients/Lena AG',
        remoteId: '9002',
        parentPath: '/Clients',
      },
    );
    world.projects.push(
      ...['proj_geneva', 'proj_lena'].map((id) => ({
        id,
        organizationId: 'org_1',
        key: id,
        name: id,
        archived: false,
        teamIds: [],
      })),
    );
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer.gone).toBe(0);
    expect(world.projects.filter((p) => p.archived)).toEqual([]);
  });

  it('keeps another base folder’s projects out of this one’s gone list [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    world.syncs.push({
      organizationId: 'org_1',
      projectId: 'proj_elsewhere',
      member: 'user_ada',
      path: '/Suppliers/Zed',
      remoteId: '8080',
      parentPath: '/Suppliers',
    });
    const answer = await h.sync();
    expect(answer.gone).toBe(0);
  });

  it('reports a project it could not archive, and goes on with the next [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME, BETA, CHARLIE] });
    const h = harness(world);
    await h.sync();
    world.folders = [ACME];
    h.runFor().archiveProject.mockResolvedValueOnce({
      ok: false,
      detail: 'Only an administrator can archive a project.',
    });
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer.gone).toBe(1);
    expect(answer.failed).toBe(1);
    expect(answer.folders.filter((row) => row.action === 'failed')).toEqual([
      expect.objectContaining({
        name: 'Beta GmbH',
        error: 'Only an administrator can archive a project.',
      }),
    ]);
    expect(world.projects.find((p) => p.name === 'Charlie SA')?.archived).toBe(
      true,
    );
  });

  it('still answers what it did when the bound projects cannot be read, and says so in the log [CONN-R39]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    h.runFor().boundProjects.mockRejectedValueOnce(
      new Error('connection lost'),
    );
    const answer = await h.sync();
    expect(answer).toMatchObject({ unchanged: 2, gone: 0 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be read'),
      'connection lost',
    );
  });
});

describe('one folder’s failure never stops the others [CONN-R40]', () => {
  it('reports a folder that fails and goes on, and the step still succeeds [CONN-R40]', async () => {
    const world = newWorld({ folders: [ACME, BETA, CHARLIE] });
    const h = harness(world);
    h.runFor().createProject.mockRejectedValueOnce(
      new Error('insert failed: duplicate key value (secret=hunter2)'),
    );
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 2, failed: 1 });
    const failed = answer.folders.find((row) => row.action === 'failed');
    expect(failed?.name).toBe('Acme AG');
    // The row says it in plain words; the database's own text stays in the log.
    expect(failed?.error).toContain('server log');
    expect(failed?.error).not.toContain('hunter2');
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/\/Clients\/Acme AG.*insert failed/),
    );
  });

  it('fails the step when every folder failed, with the first folder’s sentence [CONN-R40]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    world.projects.length = 0;
    world.syncs.length = 0;
    h.runFor().createProject.mockResolvedValue({
      ok: false,
      kind: 'refused',
      detail: 'Unknown team in project sharing',
    });
    const error = await refusalOf(h.sync({ teamIds: ['team_gone'] }));
    const cause = causeOf(error);
    expect(cause?.reason).toBe('FOLDER_PROJECTS_ALL_FAILED');
    expect(cause?.params.detail).toBe(
      'All 2 folders failed. The first: Unknown team in project sharing',
    );
    expect(world.projects).toEqual([]);
  });

  it('does not fail the step for a folder that failed beside one that was skipped [CONN-R40]', async () => {
    const world = newWorld({ folders: [ACME, folderOf('Bad', null)] });
    const h = harness(world);
    const first = await h.sync();
    expect(first).toMatchObject({ created: 1, failed: 1 });
    const [acme] = world.projects;
    if (acme === undefined) throw new Error('the first pass made a project');
    acme.archived = true;
    const second = await h.sync();
    expect(second).toMatchObject({ skipped: 1, failed: 1 });
  });

  it('does not fail the step when there is nothing to do [CONN-R40]', async () => {
    const answer = await harness(newWorld({ folders: [] })).sync();
    expect(answer).toEqual({
      configured: true,
      created: 0,
      renamed: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      gone: 0,
      truncated: false,
      folders: [],
    });
  });

  it('handles four folders at a time, never more [CONN-R40]', async () => {
    const world = newWorld({
      folders: Array.from({ length: 10 }, (_, at) =>
        folderOf(`Client ${String(at).padStart(2, '0')}`, `${100 + at}`),
      ),
    });
    const h = harness(world);
    await h.sync();
    world.projects.length = 0;
    world.syncs.length = 0;
    let inFlight = 0;
    let peak = 0;
    const run = h.runFor();
    const make = run.createProject.getMockImplementation();
    run.createProject.mockImplementation(async (args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      if (make === undefined) throw new Error('no implementation');
      return make(args);
    });
    const answer = await h.sync();
    expect(answer.created).toBe(10);
    expect(peak).toBe(FOLDER_PROJECTS_CONCURRENCY);
    // The numbers the spec states: four at a time, 500 folders, five minutes.
    expect(FOLDER_PROJECTS_CONCURRENCY).toBe(4);
    expect(FOLDER_PROJECTS_MAX_FOLDERS).toBe(500);
    expect(FOLDER_PROJECTS_BUDGET_MS).toBe(5 * 60 * 1000);
  });

  it('handles at most 500 folders, in path order, and says it cut the list [CONN-R40]', async () => {
    const all = Array.from(
      { length: FOLDER_PROJECTS_MAX_FOLDERS + 3 },
      (_, at) =>
        folderOf(`Client ${String(at).padStart(4, '0')}`, `${2000 + at}`),
    );
    const world = newWorld({ folders: [...all].reverse() });
    const h = harness(world);
    const answer = await h.sync();
    expect(answer.truncated).toBe(true);
    expect(answer.folders).toHaveLength(FOLDER_PROJECTS_MAX_FOLDERS);
    expect(answer.folders[0]?.name).toBe('Client 0000');
    expect(answer.folders.at(-1)?.name).toBe(
      `Client ${String(FOLDER_PROJECTS_MAX_FOLDERS - 1).padStart(4, '0')}`,
    );
    const previewed = await h.preview();
    expect(previewed.truncated).toBe(true);
    expect(previewed.folders).toHaveLength(FOLDER_PROJECTS_MAX_FOLDERS);
  });

  it('says a listing the server cut is cut, in a preview and in a sync, whatever its size [CONN-R40]', async () => {
    const world = newWorld({ folders: [ACME, BETA], truncated: true });
    const h = harness(world);
    expect((await h.preview()).truncated).toBe(true);
    const answer = await h.sync();
    expect(answer).toMatchObject({ truncated: true, created: 2 });
  });

  it('stops starting folders once its time is spent, and reports each one it did not reach [CONN-R40]', async () => {
    const world = newWorld({
      folders: Array.from({ length: 5 }, (_, at) =>
        folderOf(`Client ${at}`, `${300 + at}`),
      ),
    });
    // The clock moves a second at every look at it: the deadline is taken
    // at 0 s + 2.5 s, and folder k looks at it at k seconds.
    let clock = -1000;
    const h = harness(world, {
      now: () => {
        clock += 1000;
        return clock;
      },
      budgetMs: 2500,
    });
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 2, failed: 3 });
    expect(answer.folders.filter((row) => row.action === 'failed')).toEqual(
      ['Client 2', 'Client 3', 'Client 4'].map((name) =>
        expect.objectContaining({
          name,
          projectId: null,
          error: expect.stringContaining('ran out of time'),
        }),
      ),
    );
    expect(world.projects).toHaveLength(2);
  });

  it('fails the step when the time was spent before any folder was reached [CONN-R40]', async () => {
    const h = harness(newWorld({ folders: [ACME, BETA] }), { budgetMs: 0 });
    const error = await refusalOf(h.sync());
    expect(causeOf(error)?.reason).toBe('FOLDER_PROJECTS_ALL_FAILED');
  });

  it('stops when its server shuts down, starting no further folder [CONN-R40]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    const controller = new AbortController();
    controller.abort();
    const error = await refusalOf(
      h.sync({}, stepOf({ signal: controller.signal })),
    );
    expect(error.code).toBe('INTERRUPTED');
    expect(world.projects).toEqual([]);
  });
});

describe('another organization’s projects are never read or changed [CONN-R41]', () => {
  it('keeps two organizations with the same folder ids apart [CONN-R41]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync({}, stepOf({ organizationId: 'org_1' }));
    const second = await h.sync({}, stepOf({ organizationId: 'org_2' }));
    expect(second).toMatchObject({ created: 2, unchanged: 0 });
    expect(world.projects.map((p) => p.organizationId)).toEqual([
      'org_1',
      'org_1',
      'org_2',
      'org_2',
    ]);
    // Org 1's hand-made rename is not reset by org 2's pass.
    const own = world.projects.find((p) => p.organizationId === 'org_1');
    if (own === undefined) throw new Error('org_1 has projects');
    own.name = 'Renamed in org 1';
    await h.sync({}, stepOf({ organizationId: 'org_2' }));
    expect(own.name).toBe('Renamed in org 1');
    expect(h.opened.map((entry) => entry.organizationId)).toEqual([
      'org_1',
      'org_2',
      'org_2',
    ]);
  });

  it('keeps another organization’s syncs out of what is gone [CONN-R41]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync({}, stepOf({ organizationId: 'org_1' }));
    world.folders = [ACME];
    // Org 2 never synced Beta: nothing of org 1's is its to report or archive.
    await h.sync({}, stepOf({ organizationId: 'org_2' }));
    const answer = await h.sync(
      { onFolderGone: 'archive' },
      stepOf({ organizationId: 'org_2' }),
    );
    expect(answer.gone).toBe(0);
    expect(
      world.projects.filter((p) => p.organizationId === 'org_1' && p.archived),
    ).toEqual([]);
  });

  it('refuses only the folder whose key a project already holds out of reach [CONN-R41]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    world.projects.length = 0;
    world.syncs.length = 0;
    const run = h.runFor();
    run.createProject.mockResolvedValueOnce({ ok: false, kind: 'key_taken' });
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    expect(answer.folders[0]).toMatchObject({
      name: 'Acme AG',
      action: 'failed',
      projectId: null,
    });
    expect(answer.folders[0]?.error).toContain('could not be matched');
  });
});

describe('an archived project is neither renamed nor synced [CONN-R42]', () => {
  it('skips it and says so, writing nothing for it [CONN-R42]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    const acme = world.projects.find((p) => p.name === 'Acme AG');
    if (acme === undefined) throw new Error('the first pass made Acme');
    acme.archived = true;
    acme.name = 'Acme (before it was archived)';
    const run = h.runFor();
    run.renameProject.mockClear();
    run.ensureSync.mockClear();
    const answer = await h.sync();
    expect(answer).toMatchObject({ skipped: 1, unchanged: 1, failed: 0 });
    expect(answer.folders[0]).toEqual({
      name: 'Acme AG',
      path: '/Clients/Acme AG',
      remoteId: '1001',
      projectId: acme.id,
      action: 'skipped',
    });
    expect(acme.name).toBe('Acme (before it was archived)');
    expect(run.renameProject).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectId: acme.id }),
    );
    expect(run.ensureSync).toHaveBeenCalledTimes(1);
  });

  it('skips a project that was archived between the lookup and the write [CONN-R42]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    const [acme] = world.projects;
    if (acme === undefined) throw new Error('the first pass made Acme');
    acme.name = 'Renamed by hand';
    h.runFor().renameProject.mockResolvedValueOnce({
      ok: false,
      kind: 'archived',
    });
    const answer = await h.sync();
    expect(answer).toMatchObject({ skipped: 1, renamed: 0, failed: 0 });
  });

  it('skips a project whose sync the platform refuses as archived [CONN-R42]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    h.runFor().ensureSync.mockResolvedValueOnce({
      ok: false,
      kind: 'archived',
    });
    const answer = await h.sync();
    expect(answer).toMatchObject({ skipped: 1, failed: 0 });
  });

  it('does not fail a step whose every folder is archived [CONN-R42]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    for (const project of world.projects) project.archived = true;
    const answer = await h.sync();
    expect(answer).toMatchObject({ skipped: 2, failed: 0, created: 0 });
  });
});

describe('a step that is not set up yet does nothing and succeeds [CONN-R44]', () => {
  const NOTHING = {
    created: 0,
    renamed: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    gone: 0,
    truncated: false,
    folders: [],
  };

  it.each(['', '   '])(
    'answers a base folder of %j as not set up, opening nothing [CONN-R44]',
    async (baseFolder) => {
      const h = harness(newWorld({ folders: [ACME] }));
      const answer = await h.sync({ baseFolder });
      expect(answer).toEqual({
        ...NOTHING,
        configured: false,
        note: expect.stringContaining('no base folder'),
      });
      expect(h.store.forRun).not.toHaveBeenCalled();
    },
  );

  it('still refuses a call that is no step of a run, whatever its base folder [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    const error = await refusalOf(
      h.sync({ baseFolder: '' }, stepOf({ caller: null })),
    );
    expect(error.code).toBe('CALLER_UNKNOWN');
  });

  it('still refuses an input that does not fit, whatever its base folder [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    const error = await refusalOf(h.sync({ baseFolder: '', member: '' }));
    expect(error.code).toBe('INPUT_INVALID');
    expect(h.store.forRun).not.toHaveBeenCalled();
  });

  it('answers a member with no WebDAV connection as not set up, writing nothing [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    // The run is opened once, as the principal of the step; its listing is
    // the first thing to find out that the member has connected nothing.
    await h.sync();
    const run = h.runFor();
    for (const call of Object.values(run)) call.mockClear();
    run.listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: {
        kind: 'not_connected',
        detail: 'The member has not connected a WebDAV server.',
      },
    });
    const answer = await h.sync();
    expect(answer).toEqual({
      ...NOTHING,
      configured: false,
      note: expect.stringContaining('not connected a WebDAV server'),
    });
    expect(run.findProjects).not.toHaveBeenCalled();
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.renameProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(run.boundProjects).not.toHaveBeenCalled();
    expect(run.archiveProject).not.toHaveBeenCalled();
  });

  it('answers the same without archiving anything, however it is told to treat a gone folder [CONN-R44]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    await h.sync();
    const run = h.runFor();
    run.listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'not_connected', detail: 'Nothing is connected.' },
    });
    const answer = await h.sync({ onFolderGone: 'archive' });
    expect(answer).toMatchObject({ configured: false, gone: 0 });
    expect(world.projects.every((project) => !project.archived)).toBe(true);
  });

  it('keeps a connection the server refused a failure that counts, unlike a connection nobody made [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.store.forRun.mockResolvedValueOnce({
      ok: false,
      refusal: {
        kind: 'no_connection',
        detail: 'The server no longer accepts the saved password.',
      },
    });
    const error = await refusalOf(h.sync());
    expect(causeOf(error)?.reason).toBe('FOLDER_PROJECTS_NO_CONNECTION');
    expect(reasonFamily('FOLDER_PROJECTS_NO_CONNECTION')).toBe(
      'connector_error',
    );
  });

  it('fails a preview for a member with no connection, in the connection’s words [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.preview();
    h.runFor().listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: {
        kind: 'not_connected',
        detail: 'The member has not connected a WebDAV server.',
      },
    });
    const error = await refusalOf(h.preview());
    expect(causeOf(error)).toMatchObject({
      reason: 'FOLDER_PROJECTS_NO_CONNECTION',
      params: { detail: 'The member has not connected a WebDAV server.' },
    });
  });

  it('says a step that is set up is set up, with no note [CONN-R44]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    const answer = await h.sync();
    expect(answer.configured).toBe(true);
    expect(answer).not.toHaveProperty('note');
  });

  describe('the connector’s mock', () => {
    beforeAll(() => {
      setCodeRunner(nodeVmRunner());
      loadConnectors(
        path.join(
          path.dirname(new URL(import.meta.url).pathname),
          '../../../../../configs/platform/system',
        ),
      );
    });

    it('holds the same team cap as the native, which is the project’s own [CONN-R37]', () => {
      const connector = nodeTypes().get('folder-projects.sync')?.connector;
      expect(connector).toBeDefined();
      const shape = z
        .object({
          properties: z.object({
            teamIds: z.object({ maxItems: z.number() }),
          }),
        })
        .parse(connector?.inputSchema);
      expect(shape.properties.teamIds.maxItems).toBe(
        PROJECT_SHARED_TEAMS_MAX + 1,
      );
    });

    it('answers a blank base folder as the native does, so a test run on the mock holds what a run does [CONN-R44]', async () => {
      const connector = nodeTypes().get('folder-projects.sync')?.connector;
      expect(connector).toBeDefined();
      if (connector === undefined) return;
      const h = harness(newWorld({ folders: [ACME] }));
      expect(
        await connector.mock({ member: 'user_ada', baseFolder: '  ' }),
      ).toEqual(await h.sync({ baseFolder: '  ' }));
    });
  });

  it('says one sentence that fits a result row’s limit and names what is missing [CONN-R44]', async () => {
    const h = harness(newWorld());
    const noFolder = await h.sync({ baseFolder: '' });
    const h2 = harness(newWorld());
    await h2.sync();
    h2.runFor().listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'not_connected', detail: 'x' },
    });
    const noServer = await h2.sync();
    for (const answer of [noFolder, noServer]) {
      expect(answer.note?.length ?? 0).toBeGreaterThan(20);
      expect(answer.note?.length ?? 0).toBeLessThanOrEqual(300);
      expect(answer.note).toMatch(/^Not set up yet: /);
    }
    expect(noFolder.note).toContain('base folder');
    expect(noServer.note).toContain('WebDAV server');
  });
});

describe('a preview names each folder’s project and changes nothing [CONN-R37]', () => {
  it('names the project each folder already has, and none for a new folder [CONN-R37]', async () => {
    const world = newWorld({ folders: [BETA] });
    const h = harness(world);
    // Only Beta has a project yet; Acme's folder is new on the server.
    await h.sync();
    world.folders = [BETA, ACME];
    const run = h.runFor();
    const before = [
      run.createProject.mock.calls.length,
      run.renameProject.mock.calls.length,
      run.ensureSync.mock.calls.length,
      run.archiveProject.mock.calls.length,
    ];
    const answer = await h.preview();
    expect(answer.idSupport).toBe('provided');
    expect(answer.truncated).toBe(false);
    expect(answer.folders).toEqual([
      {
        name: 'Acme AG',
        path: '/Clients/Acme AG',
        remoteId: '1001',
        projectId: null,
        projectName: null,
      },
      {
        name: 'Beta GmbH',
        path: '/Clients/Beta GmbH',
        remoteId: '1002',
        projectId: world.projects[0]?.id,
        projectName: 'Beta GmbH',
      },
    ]);
    expect([
      run.createProject.mock.calls.length,
      run.renameProject.mock.calls.length,
      run.ensureSync.mock.calls.length,
      run.archiveProject.mock.calls.length,
    ]).toEqual(before);
    expect(world.projects).toHaveLength(1);
  });

  it('shows a project under its own name even when the folder was renamed [CONN-R37]', async () => {
    const world = newWorld({ folders: [ACME] });
    const h = harness(world);
    await h.sync();
    world.folders = [folderOf('Acme Holding AG', '1001')];
    const answer = await h.preview();
    expect(answer.folders[0]).toMatchObject({
      name: 'Acme Holding AG',
      projectName: 'Acme AG',
    });
  });
});

describe('a person’s own connection is used only by an automation they, or an admin, set up [CONN-R46]', () => {
  const refusal: FolderProjectsRefusal = {
    kind: 'member_not_theirs',
    member: 'user_mia',
    why: 'saved',
  };

  it('fails a sync and a preview with a cause that names the member, and makes nothing [CONN-R46]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    for (const call of [h.sync, h.preview]) {
      h.runFor().listFolders.mockResolvedValueOnce({ ok: false, refusal });
      const error = await refusalOf(call({ member: 'user_mia' }));
      expect(error.code).toBe('LIVE_BODY_FAILED');
      expect(causeOf(error)).toMatchObject({
        reason: 'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
        params: { member: 'user_mia', why: 'saved' },
      });
    }
    const run = h.runFor();
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(world.projects).toEqual([]);
  });

  it('says the member by the name the organization has for them, and by the id only when it has none [CONN-R46]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.runFor().listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { ...refusal, name: 'Mia Meier' },
    });
    expect(
      causeOf(await refusalOf(h.sync({ member: 'user_mia' }))),
    ).toMatchObject({
      params: { member: 'Mia Meier', why: 'saved' },
    });
  });

  it('tells a run someone else started from what someone else saved, in the cause and in the remedy it hints [CONN-R46]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.runFor().listFolders.mockResolvedValueOnce({
      ok: false,
      refusal: { ...refusal, why: 'started' },
    });
    const started = await refusalOf(h.sync({ member: 'user_mia' }));
    expect(causeOf(started)).toMatchObject({
      reason: 'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
      params: { member: 'user_mia', why: 'started' },
    });
    expect(started.message).toContain('started');
    expect(started.hint).toMatch(/start the run/);
    expect(started.hint).not.toMatch(/save and deploy/);

    h.runFor().listFolders.mockResolvedValueOnce({ ok: false, refusal });
    const saved = await refusalOf(h.sync({ member: 'user_mia' }));
    expect(saved.hint).toMatch(/save and deploy a new version/);
  });

  it('follows no renamed folder for a member nobody vouched for: the project keeps its name and its sync is not written [CONN-R46]', async () => {
    // Acme AG was renamed on the NAS since the last pass. A run that is let
    // read the folders would rename the project and write down where the
    // folder sits now in the sync, which is Mia's.
    const world = newWorld({
      folders: [folderOf('Acme Holding AG', '1001')],
      projects: [
        {
          id: 'proj_acme',
          organizationId: 'org_1',
          key: keyOf('1001'),
          name: 'Acme AG',
          archived: false,
          teamIds: [],
        },
      ],
      syncs: [
        {
          organizationId: 'org_1',
          projectId: 'proj_acme',
          member: 'user_mia',
          path: '/Clients/Acme AG',
          remoteId: '1001',
          parentPath: '/Clients',
        },
      ],
    });
    const h = harness(world);
    h.runFor().listFolders.mockResolvedValueOnce({ ok: false, refusal });

    await refusalOf(h.sync({ member: 'user_mia' }));

    const run = h.runFor();
    expect(run.renameProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(run.archiveProject).not.toHaveBeenCalled();
    expect(world.projects[0]?.name).toBe('Acme AG');
    expect(world.syncs[0]?.path).toBe('/Clients/Acme AG');
  });

  it('is a failure the schedule counts, never a step that waits to be set up [CONN-R46]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    h.runFor().listFolders.mockResolvedValueOnce({ ok: false, refusal });
    // A step that waits answers `configured: false` and succeeds; this one
    // throws, so an hourly schedule that names a member nobody vouched for
    // pauses after five runs instead of looking healthy.
    await refusalOf(h.sync({ member: 'user_mia' }));
    expect(reasonFamily('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS')).toBe(
      'connector_error',
    );
  });
});

describe('a sync that holds the base folder stops the pass before anything is made [CONN-R47]', () => {
  const HELD =
    'That folder of the server, or a folder at, inside or above it, is already synced into the library or into a project.';

  it('refuses the whole pass in the sync door’s own sentence, before a project is looked up or made [CONN-R47]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    const run = h.runFor();
    run.checkBaseFolder.mockResolvedValueOnce({ ok: false, detail: HELD });
    const error = await refusalOf(h.sync());
    expect(error.code).toBe('LIVE_BODY_FAILED');
    expect(error.message).toContain(HELD);
    expect(causeOf(error)).toMatchObject({
      reason: 'FOLDER_PROJECTS_BASE_FOLDER_SYNCED',
      params: { detail: HELD },
    });
    expect(run.checkBaseFolder).toHaveBeenCalledWith({
      baseUrl: SERVER,
      parentPath: '/Clients',
      member: 'user_ada',
    });
    expect(run.findProjects).not.toHaveBeenCalled();
    expect(run.createProject).not.toHaveBeenCalled();
    expect(run.ensureSync).not.toHaveBeenCalled();
    expect(run.boundProjects).not.toHaveBeenCalled();
    expect(world.projects).toEqual([]);
    expect(reasonFamily('FOLDER_PROJECTS_BASE_FOLDER_SYNCED')).toBe(
      'connector_error',
    );
  });

  it('asks once for the whole pass, after the member’s rights are known [CONN-R47]', async () => {
    const order: string[] = [];
    const h = harness(newWorld({ folders: [ACME, BETA, CHARLIE] }));
    const run = h.runFor();
    run.mayMemberSync.mockImplementation(() => {
      order.push('rights');
      return Promise.resolve({ ok: true });
    });
    run.checkBaseFolder.mockImplementation(() => {
      order.push('base folder');
      return Promise.resolve({ ok: true });
    });
    run.findProjects.mockImplementation(() => {
      order.push('lookup');
      return Promise.resolve(new Map());
    });
    await h.sync();
    expect(run.checkBaseFolder).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 3)).toEqual(['rights', 'base folder', 'lookup']);
  });

  it('asks nothing for a preview, a base folder without folders, or a server that gives no ids [CONN-R47]', async () => {
    const empty = harness(newWorld({ folders: [] }));
    await empty.sync();
    expect(empty.runFor().checkBaseFolder).not.toHaveBeenCalled();

    const preview = harness(newWorld({ folders: [ACME] }));
    await preview.preview();
    expect(preview.runFor().checkBaseFolder).not.toHaveBeenCalled();

    const noIds = harness(
      newWorld({
        folders: [folderOf('Acme AG', null)],
        idSupport: 'none',
        reason: 'unsupported',
      }),
    );
    await refusalOf(noIds.sync());
    expect(noIds.runFor().checkBaseFolder).not.toHaveBeenCalled();
  });

  it('goes on to make the projects when nothing holds the folder [CONN-R47]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 2, failed: 0 });
  });
});

describe('a folder whose own sync would be refused gets no project [CONN-R48]', () => {
  const HELD =
    'That folder of the server, or a folder at, inside or above it, is already synced into the library or into a project.';
  const holding =
    (...paths: string[]) =>
    (args: { baseUrl: string; path: string }) =>
      Promise.resolve(
        paths.includes(args.path)
          ? ({ ok: false, detail: HELD } as const)
          : ({ ok: true } as const),
      );

  it('fails that folder alone in the sync door’s sentence, makes no project for it and handles the others [CONN-R48]', async () => {
    const world = newWorld({ folders: [ACME, BETA, CHARLIE] });
    const h = harness(world);
    h.runFor().checkFolder.mockImplementation(holding(BETA.path));
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 2, failed: 1 });
    expect(
      answer.folders.find((row) => row.name === 'Beta GmbH'),
    ).toMatchObject({ action: 'failed', projectId: null, error: HELD });
    expect(world.projects.map((p) => p.name).sort()).toEqual([
      'Acme AG',
      'Charlie SA',
    ]);
    expect(h.runFor().ensureSync).toHaveBeenCalledTimes(2);
  });

  it('asks before the project is made, with the server read, the folder’s path and the id the server gives it [CONN-R48]', async () => {
    const order: string[] = [];
    const h = harness(newWorld({ folders: [ACME] }));
    const run = h.runFor();
    run.checkFolder.mockImplementation(() => {
      order.push('folder');
      return Promise.resolve({ ok: true });
    });
    run.createProject.mockImplementation(() => {
      order.push('project');
      return Promise.resolve({ ok: true, projectId: 'proj_1' });
    });
    await h.sync();
    expect(order).toEqual(['folder', 'project']);
    expect(run.checkFolder).toHaveBeenCalledWith({
      baseUrl: SERVER,
      path: ACME.path,
      remoteId: ACME.remoteId,
      member: 'user_ada',
    });
  });

  it('asks nothing for a folder that has its project already, whose sync the door answers itself [CONN-R48]', async () => {
    const world = newWorld({
      folders: [ACME, BETA],
      projects: [
        {
          id: 'proj_acme',
          organizationId: 'org_1',
          key: keyOf('1001'),
          name: 'Acme AG',
          archived: false,
          teamIds: [],
        },
      ],
    });
    const h = harness(world);
    await h.sync();
    expect(h.runFor().checkFolder).toHaveBeenCalledTimes(1);
    expect(h.runFor().checkFolder).toHaveBeenCalledWith({
      baseUrl: SERVER,
      path: BETA.path,
      remoteId: BETA.remoteId,
      member: 'user_ada',
    });
  });

  it('fails the pass in the first folder’s sentence when every folder is held [CONN-R48]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    h.runFor().checkFolder.mockImplementation(holding(ACME.path, BETA.path));
    const error = await refusalOf(h.sync());
    expect(causeOf(error)).toMatchObject({
      reason: 'FOLDER_PROJECTS_ALL_FAILED',
    });
    expect(error.message).toContain('is already synced');
    expect(world.projects).toEqual([]);
  });

  it('fails a folder alone, in no sentence of the read’s own, when the read fails [CONN-R48]', async () => {
    const world = newWorld({ folders: [ACME, BETA] });
    const h = harness(world);
    h.runFor().checkFolder.mockImplementation((args) =>
      args.path === ACME.path
        ? Promise.reject(new Error('database down'))
        : Promise.resolve({ ok: true }),
    );
    const answer = await h.sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    const row = answer.folders.find((entry) => entry.name === 'Acme AG');
    expect(row?.error ?? '').not.toContain('database down');
    expect(world.projects.map((p) => p.name)).toEqual(['Beta GmbH']);
  });

  it('asks nothing for a preview, which makes nothing [CONN-R48]', async () => {
    const h = harness(newWorld({ folders: [ACME] }));
    await h.preview();
    expect(h.runFor().checkFolder).not.toHaveBeenCalled();
  });
});

describe('a folder whose id cannot name a project fails alone [CONN-R36]', () => {
  const SENTENCE =
    'The server gave this folder an id that cannot name a project: it is too long or not plain text. Nothing was changed.';
  const ZED: FolderProjectsFolder = {
    name: 'Zed Ltd',
    path: '/Clients/Zed Ltd',
    remoteId: `oc-fileid:${'9'.repeat(300)}`,
    externalItemId: null,
    keyError: SENTENCE,
  };

  it('says why on its row, makes nothing for it and handles the others [CONN-R36]', async () => {
    const world = newWorld({ folders: [ACME, ZED] });
    const answer = await harness(world).sync();
    expect(answer).toMatchObject({ created: 1, failed: 1 });
    expect(answer.folders.find((row) => row.name === 'Zed Ltd')).toMatchObject({
      action: 'failed',
      projectId: null,
      error: SENTENCE,
    });
    expect(world.projects).toHaveLength(1);
    expect(world.syncs).toHaveLength(1);
  });

  it('lists it in a preview without a project [CONN-R36]', async () => {
    const answer = await harness(newWorld({ folders: [ACME, ZED] })).preview();
    expect(answer.folders.find((row) => row.name === 'Zed Ltd')).toMatchObject({
      projectId: null,
      projectName: null,
    });
  });
});
