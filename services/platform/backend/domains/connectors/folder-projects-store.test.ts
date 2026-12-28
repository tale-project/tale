// @vitest-environment node

/**
 * The folder-projects natives over the platform's projects, syncs and WebDAV
 * connections: whom a run acts as, what a refused connection or listing
 * turns into, and that every query and write carries the call's
 * organization. The domain services are doubles and `sql` records what it
 * was asked; the real-Postgres proof of the unique keys and the transactions
 * is the integration lane's.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  folderKey,
  folderScope,
  WebdavSourceError,
  type WebdavSourceErrorCode,
} from '../../core/webdav_source/connection.ts';
import { authorizeActorRun } from '../automations/dispatch-store.ts';
import { connectionRefusalOf } from '../automations/member-connection.ts';
import { getRun } from '../automations/store.ts';
import {
  archiveProject,
  createProject,
  getProjectAuthContext,
  ProjectError,
  updateProjectIdentity,
} from '../projects/service.ts';
import type { FolderProjectsPorts } from './folder-projects-ports.ts';
import { pgFolderProjectsStore } from './folder-projects-store.ts';

vi.mock('@tale/shared/db/serializable', () => ({
  transactSerializable: (_sql: unknown, work: (tx: object) => unknown) =>
    work({ transaction: true }),
}));
vi.mock('../automations/store.ts', () => ({ getRun: vi.fn() }));
vi.mock('../automations/dispatch-store.ts', () => ({
  authorizeActorRun: vi.fn(),
}));
vi.mock('../automations/member-connection.ts', () => ({
  connectionRefusalOf: vi.fn(),
}));
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  archiveProject: vi.fn(),
  createProject: vi.fn(),
  getProjectAuthContext: vi.fn(),
  updateProjectIdentity: vi.fn(),
}));
vi.mock('../webdav_source/service.ts', () => ({
  WEBDAV_RECONNECT_SENTENCE: 'Connect the WebDAV server again.',
  markWebdavNeedsReauth: vi.fn(),
  readWebdavConnection: vi.fn(),
  resolveWebdavSession: vi.fn(),
}));

const SYSTEM = {
  organizationId: 'org_1',
  userId: 'system',
  role: 'owner',
  teamIds: [],
};
const ADA = {
  organizationId: 'org_1',
  userId: 'user_ada',
  role: 'editor',
  teamIds: ['team_sales'],
};
const SESSION = {
  baseUrl: 'https://nas.example.com:5006',
  authorization: 'Basic x',
  operatorAllowed: true,
};
/** The id the server gives `/clients`, the base folder of these listings. */
const CLIENTS_ID = 'oc-fileid:100';
/** The scope of Ada's keys for the folders of `/clients`: a digest of her user
 * id and the base folder's id, and of no address. */
const ADA_SCOPE = '8d8127cc143d8dca';

/** `sql` as a tagged template that answers what a test queued and records
 * what it was asked and with which values. */
function recordingSql(...answers: unknown[][]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const queued = [...answers];
  const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join('?'), values });
    return Promise.resolve(queued.shift() ?? []);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub of the tagged template the store calls
  return { sql: sql as unknown as Sql, queries };
}

function portsDouble() {
  const ports = {
    resolveSession: vi.fn<FolderProjectsPorts['resolveSession']>(() =>
      Promise.resolve({ success: true, session: SESSION }),
    ),
    markNeedsReauth: vi.fn<FolderProjectsPorts['markNeedsReauth']>(() =>
      Promise.resolve(),
    ),
    probeConnection: vi.fn<FolderProjectsPorts['probeConnection']>(() =>
      Promise.resolve(),
    ),
    readConnection: vi.fn<FolderProjectsPorts['readConnection']>(() =>
      Promise.resolve({ connected: true, status: 'active' }),
    ),
    listSubfolders: vi.fn<FolderProjectsPorts['listSubfolders']>(() =>
      Promise.resolve({
        idSupport: 'provided',
        truncated: false,
        parentRemoteId: CLIENTS_ID,
        folders: [
          {
            name: 'Acme AG',
            path: '/clients/Acme AG',
            remoteId: 'oc-fileid:1001',
          },
        ],
      }),
    ),
    // The file source's own: a key made here is the key made in production.
    folderScope: vi.fn<FolderProjectsPorts['folderScope']>(folderScope),
    folderKey: vi.fn<FolderProjectsPorts['folderKey']>(folderKey),
    ensureProjectSync: vi.fn<FolderProjectsPorts['ensureProjectSync']>(() =>
      Promise.resolve({ status: 'created' }),
    ),
    listProjectSyncs: vi.fn<FolderProjectsPorts['listProjectSyncs']>(() =>
      Promise.resolve([]),
    ),
    findHeldSync: vi.fn<FolderProjectsPorts['findHeldSync']>(() =>
      Promise.resolve(null),
    ),
  };
  return ports;
}

/** An error the way `authorizeActorRun` raises one for an actor it cannot
 * name: its class is private to its module, so it is known by its name. */
function actorRefusal() {
  return Object.assign(new Error('The caller is not a member.'), {
    name: 'ActorAuthError',
  });
}

function serverRefusal(code: WebdavSourceErrorCode, message: string) {
  return new WebdavSourceError(code, message);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getRun).mockResolvedValue({
    name: 'clients-from-the-nas',
    version: 3,
    startedBy: 'trigger:trg_hourly',
  } as never);
  vi.mocked(getProjectAuthContext).mockResolvedValue(SYSTEM as never);
  vi.mocked(authorizeActorRun).mockResolvedValue(ADA as never);
  // The rule of whose connection a run may use is the automations domain's
  // own and tested there; here it says yes unless a test says otherwise.
  vi.mocked(connectionRefusalOf).mockResolvedValue(null);
});

async function open(
  options: {
    sql?: Sql;
    ports?: FolderProjectsPorts;
    writes?: boolean;
    organizationId?: string;
    documents?: ReadonlyArray<{ name: string; version: number }>;
  } = {},
) {
  const sql = options.sql ?? recordingSql().sql;
  const ports = options.ports ?? portsDouble();
  const opened = await pgFolderProjectsStore(sql, ports).forRun({
    organizationId: options.organizationId ?? 'org_1',
    runId: 'run_7',
    writes: options.writes ?? true,
    ...(options.documents === undefined
      ? {}
      : { documents: options.documents }),
  });
  if (!opened.ok) {
    throw new Error(`the run was refused: ${JSON.stringify(opened.refusal)}`);
  }
  return opened.run;
}

describe('a run acts as the person who started it, or as the automation [CONN-R33]', () => {
  it('acts as the system owner for a run a trigger started [CONN-R33]', async () => {
    const { sql } = recordingSql();
    const store = pgFolderProjectsStore(sql, portsDouble());
    const opened = await store.forRun({
      organizationId: 'org_1',
      runId: 'run_7',
      writes: true,
    });
    expect(opened.ok).toBe(true);
    expect(getRun).toHaveBeenCalledWith(sql, 'org_1', 'run_7');
    expect(getProjectAuthContext).toHaveBeenCalledWith(sql, {
      organizationId: 'org_1',
      userId: 'system',
      role: 'owner',
    });
    expect(authorizeActorRun).not.toHaveBeenCalled();
  });

  it('acts with the rights of the person who started the run [CONN-R33]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      startedBy: 'user:user_ada',
    } as never);
    const run = await open();
    vi.mocked(createProject).mockResolvedValue('proj_1');
    await run.createProject({
      externalItemId: 'k1',
      name: 'Acme AG',
      teamIds: [],
    });
    expect(authorizeActorRun).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      'user_ada',
      'membership',
    );
    expect(createProject).toHaveBeenCalledWith(
      expect.anything(),
      ADA,
      expect.anything(),
      { reservedExternalItemId: true },
    );
    expect(getProjectAuthContext).not.toHaveBeenCalled();
  });

  it('reads an API key’s start as the member it names [CONN-R33]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      startedBy: 'api-key:user_ada',
    } as never);
    const opened = await pgFolderProjectsStore(
      recordingSql().sql,
      portsDouble(),
    ).forRun({ organizationId: 'org_1', runId: 'run_7', writes: true });
    expect(opened.ok).toBe(true);
    expect(authorizeActorRun).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      'user_ada',
      'membership',
    );
  });

  it('refuses a person who may not create projects when the call writes, not when it only reads [CONN-R33]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      startedBy: 'user:user_vic',
    } as never);
    vi.mocked(authorizeActorRun).mockResolvedValue({
      ...ADA,
      userId: 'user_vic',
      role: 'member',
    } as never);
    const store = pgFolderProjectsStore(recordingSql().sql, portsDouble());
    await expect(
      store.forRun({ organizationId: 'org_1', runId: 'run_7', writes: true }),
    ).resolves.toEqual({ ok: false, refusal: { kind: 'not_allowed' } });
    await expect(
      store.forRun({ organizationId: 'org_1', runId: 'run_7', writes: false }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('answers a run that is gone, a person who left, and a run nobody who may change projects started, as a run with nobody to act as [CONN-R33]', async () => {
    const store = pgFolderProjectsStore(recordingSql().sql, portsDouble());
    const ask = () =>
      store.forRun({ organizationId: 'org_1', runId: 'run_7', writes: true });
    vi.mocked(getRun).mockResolvedValueOnce(null);
    await expect(ask()).resolves.toEqual({
      ok: false,
      refusal: { kind: 'no_run' },
    });
    vi.mocked(getRun).mockResolvedValueOnce({
      startedBy: 'user:user_gone',
    } as never);
    vi.mocked(authorizeActorRun).mockRejectedValueOnce(actorRefusal());
    await expect(ask()).resolves.toEqual({
      ok: false,
      refusal: { kind: 'no_run' },
    });
    vi.mocked(getRun).mockResolvedValueOnce({
      startedBy: 'dispatch:proj_1',
    } as never);
    await expect(ask()).resolves.toEqual({
      ok: false,
      refusal: { kind: 'no_run' },
    });
  });

  it('lets a failure that is not a refusal of the actor through [CONN-R33]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      startedBy: 'user:user_ada',
    } as never);
    vi.mocked(authorizeActorRun).mockRejectedValue(new Error('database down'));
    await expect(
      pgFolderProjectsStore(recordingSql().sql, portsDouble()).forRun({
        organizationId: 'org_1',
        runId: 'run_7',
        writes: true,
      }),
    ).rejects.toThrow('database down');
  });
});

describe('the member and the connection a listing needs [CONN-R34]', () => {
  it('refuses a member who is not active in the organization, before any server is asked [CONN-R34]', async () => {
    const ports = portsDouble();
    const run = await open({ ports });
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    await expect(
      run.listFolders({ member: 'user_eve', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: { kind: 'member_unknown', member: 'user_eve' },
    });
    expect(authorizeActorRun).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      'user_eve',
      'membership',
    );
    expect(ports.resolveSession).not.toHaveBeenCalled();
    expect(ports.listSubfolders).not.toHaveBeenCalled();
  });

  it.each(['user:user_ada', 'api-key:user_ada'])(
    'takes %s for no member: a step names a user id, and a connection is looked up by it [CONN-R34]',
    async (member) => {
      // `authorizeActorRun` reads a door's spelling as the user behind it, so
      // it finds Ada; her connection is under `user_ada`, not under this
      // spelling, and the step would wait for a connection that never comes.
      const ports = portsDouble();
      const run = await open({ ports });
      await expect(
        run.listFolders({ member, baseFolder: '/clients' }),
      ).resolves.toEqual({
        ok: false,
        refusal: { kind: 'member_unknown', member },
      });
      expect(ports.resolveSession).not.toHaveBeenCalled();
    },
  );

  it('opens the connection of the member of THIS organization [CONN-R34]', async () => {
    const ports = portsDouble();
    const run = await open({ ports, organizationId: 'org_9' });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(ports.resolveSession).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_9',
      userId: 'user_ada',
    });
  });

  it('says a refused connection in the connection’s own sentence [CONN-R34]', async () => {
    const ports = portsDouble();
    ports.resolveSession.mockResolvedValue({
      success: false,
      error: 'The WebDAV server is not connected.',
      needsReauth: true,
    });
    // The member did connect once; the server stopped accepting it.
    ports.readConnection.mockResolvedValue({
      connected: false,
      status: 'needs-reauth',
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: {
        kind: 'no_connection',
        detail: 'The WebDAV server is not connected.',
      },
    });
    expect(ports.listSubfolders).not.toHaveBeenCalled();
  });

  it.each<[WebdavSourceErrorCode, string, Record<string, unknown>, boolean]>([
    [
      'HOST_REFUSED',
      'This deployment does not allow connecting to that address.',
      {
        kind: 'no_connection',
        detail: 'This deployment does not allow connecting to that address.',
      },
      false,
    ],
    [
      'UNREACHABLE',
      'The server did not answer in time.',
      { kind: 'server_away', detail: 'The server did not answer in time.' },
      false,
    ],
    [
      'SERVER_ERROR',
      'The server answered 503.',
      { kind: 'server_away', detail: 'The server answered 503.' },
      false,
    ],
    [
      'NOT_FOUND',
      '"/clients" was not found.',
      { kind: 'listing_failed', detail: '"/clients" was not found.' },
      false,
    ],
    [
      'FORBIDDEN',
      'The server refused access to "/clients".',
      {
        kind: 'listing_failed',
        detail: 'The server refused access to "/clients".',
      },
      false,
    ],
    [
      'LISTING_TOO_LARGE',
      'The folder holds more than a listing can.',
      {
        kind: 'listing_failed',
        detail: 'The folder holds more than a listing can.',
      },
      false,
    ],
  ])(
    'turns a server’s %s into a refusal that says what to do, and asks for a new sign-in only for a refused password [CONN-R34]',
    async (code, message, refusal, reauth) => {
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(serverRefusal(code, message));
      const run = await open({ ports });
      await expect(
        run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
      ).resolves.toEqual({ ok: false, refusal });
      expect(ports.markNeedsReauth).toHaveBeenCalledTimes(reauth ? 1 : 0);
      if (reauth) {
        expect(ports.markNeedsReauth).toHaveBeenCalledWith(expect.anything(), {
          organizationId: 'org_1',
          userId: 'user_ada',
        });
      }
    },
  );

  describe('a refused password met below the top folder', () => {
    const refused = serverRefusal(
      'UNAUTHORIZED',
      'The server refused the user name or password.',
    );
    const ask = (ports: FolderProjectsPorts) =>
      open({ ports }).then((run) =>
        run.listFolders({ member: 'user_ada', baseFolder: '/Finance' }),
      );

    it('is the folder’s own permission when the top folder takes the password, and the connection is left alone [CONN-R34]', async () => {
      // Apache answers 401, not 403, to an account it knows that may not
      // read a folder: Mia's password is right and her Documents page must
      // not ask her to type it again.
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(refused);
      await expect(ask(ports)).resolves.toEqual({
        ok: false,
        refusal: {
          kind: 'listing_failed',
          detail: expect.stringContaining('may lack permission'),
        },
      });
      expect(ports.probeConnection).toHaveBeenCalledWith(SESSION);
      expect(ports.markNeedsReauth).not.toHaveBeenCalled();
    });

    it('is a refused password when the top folder refuses it too, and asks the member to connect again [CONN-R34]', async () => {
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(refused);
      ports.probeConnection.mockRejectedValue(refused);
      await expect(ask(ports)).resolves.toEqual({
        ok: false,
        refusal: {
          kind: 'no_connection',
          detail: 'Connect the WebDAV server again.',
        },
      });
      expect(ports.markNeedsReauth).toHaveBeenCalledTimes(1);
      expect(ports.markNeedsReauth).toHaveBeenCalledWith(expect.anything(), {
        organizationId: 'org_1',
        userId: 'user_ada',
      });
    });

    it('says what the top folder says when it answers otherwise, and marks nothing [CONN-R34]', async () => {
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(refused);
      ports.probeConnection.mockRejectedValue(
        serverRefusal('UNREACHABLE', 'The server did not answer in time.'),
      );
      await expect(ask(ports)).resolves.toEqual({
        ok: false,
        refusal: {
          kind: 'server_away',
          detail: 'The server did not answer in time.',
        },
      });
      expect(ports.markNeedsReauth).not.toHaveBeenCalled();
    });

    it('asks the top folder nothing for any other refusal [CONN-R34]', async () => {
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(
        serverRefusal('NOT_FOUND', '"/Finance" was not found.'),
      );
      await ask(ports);
      expect(ports.probeConnection).not.toHaveBeenCalled();
    });

    it('does not take a fault of the platform for an answer of the top folder [CONN-R34]', async () => {
      const ports = portsDouble();
      ports.listSubfolders.mockRejectedValue(refused);
      ports.probeConnection.mockRejectedValue(new TypeError('x is undefined'));
      await expect(ask(ports)).rejects.toThrow(TypeError);
    });
  });

  it('does not take a fault of the platform for a refusal of the server [CONN-R34]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockRejectedValue(new TypeError('x is undefined'));
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).rejects.toThrow(TypeError);
  });
});

describe('the member’s rights reach the projects a sync would make [CONN-R45]', () => {
  const member = (role: string, teamIds: string[]) =>
    vi.mocked(authorizeActorRun).mockResolvedValue({
      organizationId: 'org_1',
      userId: 'user_ada',
      role,
      teamIds,
    } as never);
  const check = async (teamIds: string[]) =>
    (await open()).mayMemberSync({ member: 'user_ada', teamIds });

  it.each(['editor', 'developer'])(
    'lets %s make projects open to everyone, and ones open to a team they belong to [CONN-R45]',
    async (role) => {
      member(role, ['team_sales']);
      await expect(check([])).resolves.toEqual({ ok: true });
      await expect(check(['team_sales', 'team_hr'])).resolves.toEqual({
        ok: true,
      });
    },
  );

  it('refuses an editor outside every team the projects would be open to [CONN-R45]', async () => {
    member('editor', ['team_support']);
    await expect(check(['team_sales'])).resolves.toEqual({
      ok: false,
      why: 'teams',
    });
  });

  it.each(['owner', 'admin'])(
    'never holds %s to a team, as no project does [CONN-R45]',
    async (role) => {
      member(role, []);
      await expect(check(['team_sales'])).resolves.toEqual({ ok: true });
    },
  );

  it('refuses a role that may not add files to the knowledge base, whatever the teams [CONN-R45]', async () => {
    member('member', ['team_sales']);
    await expect(check([])).resolves.toEqual({ ok: false, why: 'role' });
    await expect(check(['team_sales'])).resolves.toEqual({
      ok: false,
      why: 'role',
    });
  });

  it('refuses a member who is none, as one whose role may not [CONN-R45]', async () => {
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    await expect(check([])).resolves.toEqual({ ok: false, why: 'role' });
  });

  it('names the member it refuses as the organization does, so the sentence reads a person and not an id [CONN-R45]', async () => {
    member('member', []);
    const { sql, queries } = recordingSql([
      { id: 'user_ada', name: 'Ada Lovelace', email: 'ada@example.com' },
    ]);
    const run = await open({ sql, organizationId: 'org_9' });
    await expect(
      run.mayMemberSync({ member: 'user_ada', teamIds: [] }),
    ).resolves.toEqual({ ok: false, why: 'role', name: 'Ada Lovelace' });
    expect(queries[0]?.values).toEqual(['org_9', ['user_ada']]);
  });

  it('asks for no name when the member may, or is none [CONN-R45]', async () => {
    member('editor', []);
    const allowed = recordingSql();
    await (
      await open({ sql: allowed.sql })
    ).mayMemberSync({
      member: 'user_ada',
      teamIds: [],
    });
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    const none = recordingSql();
    await (
      await open({ sql: none.sql })
    ).mayMemberSync({
      member: 'user_ada',
      teamIds: [],
    });
    expect([...allowed.queries, ...none.queries]).toEqual([]);
  });

  it('asks about the member once, whatever else the run asks of them [CONN-R45]', async () => {
    member('editor', []);
    const run = await open();
    vi.mocked(authorizeActorRun).mockClear();
    await run.mayMemberSync({ member: 'user_ada', teamIds: [] });
    await run.mayMemberSync({ member: 'user_ada', teamIds: ['team_a'] });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(authorizeActorRun).toHaveBeenCalledTimes(1);
  });
});

describe('a member who connected nothing is not set up yet [CONN-R44]', () => {
  const missing = {
    success: false,
    error: 'The WebDAV server is not connected.',
    needsReauth: true,
  } as const;

  it.each([
    ['never made one', { connected: false }],
    ['disconnected it', { connected: false }],
  ] as const)(
    'tells a member who %s from a refused connection, and asks no server [CONN-R44]',
    async (_case, view) => {
      const ports = portsDouble();
      ports.resolveSession.mockResolvedValue(missing);
      ports.readConnection.mockResolvedValue(view);
      const run = await open({ ports });
      const listing = await run.listFolders({
        member: 'user_ada',
        baseFolder: '/clients',
      });
      expect(listing).toMatchObject({
        ok: false,
        refusal: { kind: 'not_connected' },
      });
      expect(
        listing.ok ? '' : 'detail' in listing.refusal && listing.refusal.detail,
      ).toContain('has not connected a WebDAV server');
      expect(ports.listSubfolders).not.toHaveBeenCalled();
      expect(ports.markNeedsReauth).not.toHaveBeenCalled();
    },
  );

  it('reads the connection of the member of THIS organization, only once the session was refused [CONN-R44]', async () => {
    const ports = portsDouble();
    const run = await open({ ports, organizationId: 'org_9' });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(ports.readConnection).not.toHaveBeenCalled();
    ports.resolveSession.mockResolvedValue(missing);
    ports.readConnection.mockResolvedValue({ connected: false });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(ports.readConnection).toHaveBeenCalledTimes(1);
    expect(ports.readConnection).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_9',
      userId: 'user_ada',
    });
  });

  it('keeps a connection the server refused, or one nobody can read, a failure [CONN-R44]', async () => {
    const ports = portsDouble();
    ports.resolveSession.mockResolvedValue(missing);
    // The connection was made once: the server refused its password, or the
    // sealed secret could not be read. Somebody has to connect it again.
    ports.readConnection.mockResolvedValue({
      connected: false,
      status: 'needs-reauth',
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({
      ok: false,
      refusal: { kind: 'no_connection' },
    });
  });

  it('keeps a host the deployment no longer admits a failure, and does not read the connection for it [CONN-R44]', async () => {
    const ports = portsDouble();
    ports.resolveSession.mockResolvedValue({
      success: false,
      error: 'This deployment does not allow connecting to nas.lan.',
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: {
        kind: 'no_connection',
        detail: 'This deployment does not allow connecting to nas.lan.',
      },
    });
    expect(ports.readConnection).not.toHaveBeenCalled();
  });
});

describe('the base folder is a path inside the connection [CONN-R35]', () => {
  it.each(['/clients/../..', '..', '/a/./b', 'a\\b'])(
    'refuses %j before a query is made or a server is asked [CONN-R35]',
    async (baseFolder) => {
      const { sql, queries } = recordingSql();
      const ports = portsDouble();
      const run = await open({ sql, ports });
      queries.length = 0;
      vi.mocked(authorizeActorRun).mockClear();
      const answer = await run.listFolders({ member: 'user_ada', baseFolder });
      expect(answer).toMatchObject({
        ok: false,
        refusal: { kind: 'base_folder_invalid' },
      });
      expect(queries).toEqual([]);
      expect(authorizeActorRun).not.toHaveBeenCalled();
      expect(ports.resolveSession).not.toHaveBeenCalled();
      expect(ports.listSubfolders).not.toHaveBeenCalled();
    },
  );

  it('names the base folder the way the server addresses it, once, for every later call [CONN-R35]', async () => {
    const ports = portsDouble();
    const run = await open({ ports });
    const answer = await run.listFolders({
      member: 'user_ada',
      baseFolder: 'clients/',
    });
    expect(answer).toMatchObject({ ok: true, parentPath: '/clients' });
    expect(ports.listSubfolders).toHaveBeenCalledWith(SESSION, '/clients');
  });

  it('keeps the server’s own spelling of a folder, never recomposing it [CONN-R35]', async () => {
    const ports = portsDouble();
    const decomposed = 'Z\u0075\u0308rich';
    const run = await open({ ports });
    await run.listFolders({ member: 'user_ada', baseFolder: decomposed });
    expect(ports.listSubfolders).toHaveBeenCalledWith(
      SESSION,
      `/${decomposed}`,
    );
  });
});

describe('the base folder is named as the server spells it, once [CONN-R35]', () => {
  const composed = 'Z\u00fcrich';
  const decomposed = 'Zu\u0308rich';

  it('names it by the parent of the folders the server listed, not by what the member typed [CONN-R35]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [
        {
          name: 'Acme AG',
          path: `/${decomposed}/Acme AG`,
          remoteId: 'oc-fileid:1001',
        },
      ],
    });
    const run = await open({ ports });
    const answer = await run.listFolders({
      member: 'user_ada',
      baseFolder: `/${composed}`,
    });
    // The server is asked for the path the member typed; every later call
    // names the folder as the server writes it, so the sync made for a folder
    // is found again under the base folder it was made for.
    expect(ports.listSubfolders).toHaveBeenCalledWith(SESSION, `/${composed}`);
    expect(answer).toMatchObject({ ok: true, parentPath: `/${decomposed}` });
  });

  it('keeps the base folder the member typed when the server lists no folder in it [CONN-R35]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [],
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: `/${composed}/` }),
    ).resolves.toMatchObject({ ok: true, parentPath: `/${composed}` });
  });

  it('names the folder above a base folder that is the server’s top folder as the top folder [CONN-R35]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [
        { name: 'Acme AG', path: '/Acme AG', remoteId: 'oc-fileid:1001' },
      ],
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/' }),
    ).resolves.toMatchObject({ ok: true, parentPath: '/' });
  });
});

describe('the scope and the key of a listing [CONN-R36]', () => {
  it('hands the scope of its keys back, and none when the server gives no ids [CONN-R36]', async () => {
    const ports = portsDouble();
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({ ok: true, scope: ADA_SCOPE });
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'none',
      reason: 'unsupported',
      truncated: false,
      parentRemoteId: null,
      folders: [{ name: 'Acme AG', path: '/clients/Acme AG', remoteId: null }],
    });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({ ok: true, scope: null });
  });

  it('fails a folder whose id no key can be made of alone, with a sentence, and keys the others [CONN-R36]', async () => {
    const ports = portsDouble();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
        },
        { name: 'Zed Ltd', path: '/clients/Zed Ltd', remoteId: 'oc-fileid:9' },
      ],
    });
    const real = ports.folderKey.getMockImplementation();
    ports.folderKey.mockImplementation((scope, remoteId) => {
      if (remoteId === 'oc-fileid:9') {
        throw new Error("The folder's id is too long to name a project by.");
      }
      return real === undefined ? '' : real(scope, remoteId);
    });
    const run = await open({ ports });
    const answer = await run.listFolders({
      member: 'user_ada',
      baseFolder: '/clients',
    });
    expect(answer).toMatchObject({
      ok: true,
      folders: [
        {
          name: 'Acme AG',
          externalItemId: `webdav-folder:${ADA_SCOPE}#oc-fileid%3A1001`,
        },
        {
          name: 'Zed Ltd',
          remoteId: 'oc-fileid:9',
          externalItemId: null,
          keyError: expect.stringContaining('cannot name a project'),
        },
      ],
    });
    // The answer is a sentence for a person, never the thrown message.
    expect(JSON.stringify(answer)).not.toContain('too long to name');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('lets a fault of the scope through: it is the platform’s, never a folder’s [CONN-R36]', async () => {
    const ports = portsDouble();
    ports.folderScope.mockImplementation(() => {
      throw new Error('A folder scope needs the user id of one member.');
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).rejects.toThrow('A folder scope needs');
  });
});

describe('a folder is matched by the id its server gives it [CONN-R36]', () => {
  const ask = (ports: FolderProjectsPorts, member = 'user_ada') =>
    open({ ports }).then((run) =>
      run.listFolders({ member, baseFolder: '/clients' }),
    );

  it('builds each folder’s key from the member, the id of the base folder and the folder’s id [CONN-R36]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
        },
        { name: 'Odd', path: '/clients/Odd', remoteId: null },
      ],
    });
    await expect(ask(ports)).resolves.toEqual({
      ok: true,
      parentPath: '/clients',
      baseUrl: 'https://nas.example.com:5006',
      scope: ADA_SCOPE,
      idSupport: 'provided',
      truncated: false,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
          externalItemId: `webdav-folder:${ADA_SCOPE}#oc-fileid%3A1001`,
        },
        {
          name: 'Odd',
          path: '/clients/Odd',
          remoteId: null,
          externalItemId: null,
        },
      ],
    });
    // One scope for the listing, and one key for the folder that has an id.
    expect(ports.folderScope).toHaveBeenCalledTimes(1);
    expect(ports.folderScope).toHaveBeenCalledWith({
      memberId: 'user_ada',
      parentRemoteId: CLIENTS_ID,
      normalizedBase: 'https://nas.example.com:5006',
    });
    expect(ports.folderKey).toHaveBeenCalledTimes(1);
    expect(ports.folderKey).toHaveBeenCalledWith(ADA_SCOPE, 'oc-fileid:1001');
  });

  it('shows no address, path or name in a key [CONN-R36]', async () => {
    const answer = await ask(portsDouble());
    const key = answer.ok ? answer.folders[0]?.externalItemId : undefined;
    expect(key).toMatch(/^webdav-folder:[0-9a-f]{16}#oc-fileid%3A1001$/);
    for (const shown of [
      'nas',
      'example',
      '5006',
      'clients',
      'Acme',
      'user_ada',
    ]) {
      expect(key).not.toContain(shown);
    }
  });

  it('passes no base folder id on when the server gives none, so that the scope turns to the address [CONN-R36]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: false,
      parentRemoteId: null,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
        },
      ],
    });
    await ask(ports);
    expect(ports.folderScope).toHaveBeenCalledWith({
      memberId: 'user_ada',
      parentRemoteId: null,
      normalizedBase: 'https://nas.example.com:5006',
    });
  });

  it('keeps a folder’s key when the folder, the base folder or the server’s address is renamed, and changes it for another member [CONN-R36]', async () => {
    const ports = portsDouble();
    const folder = (path: string, name: string) => ({
      idSupport: 'provided' as const,
      truncated: false,
      parentRemoteId: CLIENTS_ID,
      folders: [{ name, path, remoteId: 'oc-fileid:1001' }],
    });
    ports.listSubfolders
      .mockResolvedValueOnce(folder('/clients/Acme AG', 'Acme AG'))
      // The folder and its base folder were renamed on the server.
      .mockResolvedValueOnce(
        folder('/customers/Acme Holding AG', 'Acme Holding AG'),
      )
      .mockResolvedValueOnce(folder('/clients/Acme AG', 'Acme AG'));
    // The second listing reaches the NAS by its IP address, the first and the
    // third by its host name.
    ports.resolveSession
      .mockResolvedValueOnce({ success: true, session: SESSION })
      .mockResolvedValueOnce({
        success: true,
        session: { ...SESSION, baseUrl: 'https://192.168.1.20:5006' },
      })
      .mockResolvedValueOnce({ success: true, session: SESSION });
    const run = await open({ ports });
    const keyOf = (answer: Awaited<ReturnType<typeof run.listFolders>>) =>
      answer.ok ? answer.folders[0]?.externalItemId : undefined;
    const before = await run.listFolders({
      member: 'user_ada',
      baseFolder: '/clients',
    });
    const after = await run.listFolders({
      member: 'user_ada',
      baseFolder: '/customers',
    });
    expect(keyOf(before)).toBe(`webdav-folder:${ADA_SCOPE}#oc-fileid%3A1001`);
    expect(keyOf(after)).toBe(keyOf(before));
    // Lena reads the same folder with her own connection: her projects are
    // her own.
    vi.mocked(authorizeActorRun).mockResolvedValue({
      ...ADA,
      userId: 'user_lena',
    } as never);
    const lena = await run.listFolders({
      member: 'user_lena',
      baseFolder: '/clients',
    });
    expect(keyOf(lena)).toMatch(
      /^webdav-folder:[0-9a-f]{16}#oc-fileid%3A1001$/,
    );
    expect(keyOf(lena)).not.toBe(keyOf(before));
  });

  it('gives the same folder another key under another base folder [CONN-R36]', async () => {
    const ports = portsDouble();
    const under = (parentRemoteId: string) => ({
      idSupport: 'provided' as const,
      truncated: false,
      parentRemoteId,
      folders: [
        { name: 'Acme AG', path: '/clients/Acme AG', remoteId: 'oc-fileid:7' },
      ],
    });
    ports.listSubfolders
      .mockResolvedValueOnce(under(CLIENTS_ID))
      .mockResolvedValueOnce(under('oc-fileid:101'));
    const run = await open({ ports });
    const keyOf = (answer: Awaited<ReturnType<typeof run.listFolders>>) =>
      answer.ok ? answer.folders[0]?.externalItemId : undefined;
    const first = keyOf(
      await run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    );
    const second = keyOf(
      await run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    );
    expect(first).toMatch(/^webdav-folder:[0-9a-f]{16}#oc-fileid%3A7$/);
    expect(second).toMatch(/^webdav-folder:[0-9a-f]{16}#oc-fileid%3A7$/);
    expect(second).not.toBe(first);
  });

  it('gives no folder an id when the server gives none, whatever it listed [CONN-R36]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'none',
      truncated: false,
      parentRemoteId: null,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
        },
      ],
    });
    const answer = await ask(ports);
    expect(answer).toMatchObject({
      ok: true,
      idSupport: 'none',
      folders: [{ remoteId: null, externalItemId: null }],
    });
    expect(ports.folderScope).not.toHaveBeenCalled();
    expect(ports.folderKey).not.toHaveBeenCalled();
  });
});

describe('what the server said of a listing is passed on [CONN-R36]', () => {
  it.each(['unsupported', 'missing', 'duplicate'] as const)(
    'says why a listing has no usable ids (%s), as the server’s reader did [CONN-R36]',
    async (reason) => {
      const ports = portsDouble();
      ports.listSubfolders.mockResolvedValue({
        idSupport: 'none',
        reason,
        truncated: false,
        parentRemoteId: null,
        folders: [],
      });
      const run = await open({ ports });
      await expect(
        run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
      ).resolves.toMatchObject({ ok: true, idSupport: 'none', reason });
    },
  );

  it('says nothing of why when the listing has ids, or the reader did not say [CONN-R36]', async () => {
    const ports = portsDouble();
    const run = await open({ ports });
    const answer = await run.listFolders({
      member: 'user_ada',
      baseFolder: '/clients',
    });
    expect(answer).toMatchObject({ ok: true, idSupport: 'provided' });
    expect(answer).not.toHaveProperty('reason');
  });

  it('says which server the folders were read from, so a sync that holds the base folder is looked for on that server [CONN-R47]', async () => {
    const ports = portsDouble();
    ports.resolveSession.mockResolvedValue({
      success: true,
      session: { ...SESSION, baseUrl: 'https://geneva.example.com' },
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({
      ok: true,
      baseUrl: 'https://geneva.example.com',
    });
  });

  it('says a listing the server cut is cut, however few folders it holds [CONN-R39]', async () => {
    const ports = portsDouble();
    ports.listSubfolders.mockResolvedValue({
      idSupport: 'provided',
      truncated: true,
      parentRemoteId: CLIENTS_ID,
      folders: [
        {
          name: 'Acme AG',
          path: '/clients/Acme AG',
          remoteId: 'oc-fileid:1001',
        },
      ],
    });
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({ ok: true, truncated: true });
  });
});

describe('a folder’s project is found, made and renamed [CONN-R37]', () => {
  it('finds projects by their canonical keys in this organization only, answering under the keys asked [CONN-R37]', async () => {
    const decomposed = `webdav-folder:${ADA_SCOPE}#Z\u0075\u0308rich`;
    const composed = decomposed.normalize('NFC');
    const { sql, queries } = recordingSql([
      {
        externalItemId: composed,
        id: 'proj_1',
        name: 'Zürich',
        archivedAt: null,
      },
      {
        externalItemId: `webdav-folder:${ADA_SCOPE}#2`,
        id: 'proj_2',
        name: 'Old',
        archivedAt: 1_700_000_000_000,
      },
    ]);
    const run = await open({ sql, organizationId: 'org_9' });
    queries.length = 0;
    const found = await run.findProjects([
      decomposed,
      `webdav-folder:${ADA_SCOPE}#2`,
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.values).toEqual([
      'org_9',
      [composed, `webdav-folder:${ADA_SCOPE}#2`],
    ]);
    expect(queries[0]?.text).toContain('org_id =');
    expect(found.get(decomposed)).toEqual({
      id: 'proj_1',
      name: 'Zürich',
      archived: false,
    });
    expect(found.get(`webdav-folder:${ADA_SCOPE}#2`)).toMatchObject({
      archived: true,
    });
  });

  it('asks nothing when there is nothing to find [CONN-R37]', async () => {
    const { sql, queries } = recordingSql();
    const run = await open({ sql });
    queries.length = 0;
    await expect(run.findProjects([])).resolves.toEqual(new Map());
    expect(queries).toEqual([]);
  });

  it('creates the project under the run’s principal, open to the teams named, with a task prefix that gives way [CONN-R37]', async () => {
    vi.mocked(createProject).mockResolvedValue('proj_new');
    const run = await open();
    await expect(
      run.createProject({
        externalItemId: `webdav-folder:${ADA_SCOPE}#oc-fileid%3A1001`,
        name: 'Acme AG',
        teamIds: ['team_sales'],
      }),
    ).resolves.toEqual({ ok: true, projectId: 'proj_new' });
    // The one door that may make a project under a key the platform keeps for
    // a folder: it says so.
    expect(createProject).toHaveBeenCalledWith(
      expect.anything(),
      SYSTEM,
      {
        name: 'Acme AG',
        externalItemId: `webdav-folder:${ADA_SCOPE}#oc-fileid%3A1001`,
        teamIds: ['team_sales'],
        deriveKeyOnCollision: true,
      },
      { reservedExternalItemId: true },
    );
  });

  it('derives the task prefix again when a create beside it took the one it had [CONN-R37]', async () => {
    vi.mocked(createProject)
      .mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), {
          code: '23505',
          constraint_name: 'projects_org_key',
        }),
      )
      .mockResolvedValueOnce('proj_new');
    const run = await open();
    await expect(
      run.createProject({ externalItemId: 'k1', name: 'Acme AG', teamIds: [] }),
    ).resolves.toEqual({ ok: true, projectId: 'proj_new' });
    expect(createProject).toHaveBeenCalledTimes(2);
  });

  it('gives up on a task prefix after three tries and says the next run tries again [CONN-R37]', async () => {
    vi.mocked(createProject).mockRejectedValue(
      Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint_name: 'projects_org_key',
      }),
    );
    const run = await open();
    const answer = await run.createProject({
      externalItemId: 'k1',
      name: 'Acme AG',
      teamIds: [],
    });
    expect(answer).toMatchObject({ ok: false, kind: 'refused' });
    expect(createProject).toHaveBeenCalledTimes(3);
  });

  it('answers a key a project already holds as taken, from the check and from the index [CONN-R37]', async () => {
    const run = await open();
    vi.mocked(createProject).mockRejectedValueOnce(
      new ProjectError(
        'PROJECT_DUPLICATE_EXTERNAL_ID',
        'A project with externalItemId "k1" already exists',
        409,
      ),
    );
    await expect(
      run.createProject({ externalItemId: 'k1', name: 'A', teamIds: [] }),
    ).resolves.toEqual({ ok: false, kind: 'key_taken' });
    for (const constraint of [
      'projects_org_external_item',
      'projects_org_external_item_canonical',
    ]) {
      vi.mocked(createProject).mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), {
          code: '23505',
          constraint_name: constraint,
        }),
      );
      await expect(
        run.createProject({ externalItemId: 'k1', name: 'A', teamIds: [] }),
      ).resolves.toEqual({ ok: false, kind: 'key_taken' });
    }
  });

  it('says what the project domain refused in its own words, and lets a fault through [CONN-R37]', async () => {
    const run = await open();
    vi.mocked(createProject).mockRejectedValueOnce(
      new ProjectError(
        'PROJECT_SHARING_INVALID',
        'Unknown team in project sharing',
      ),
    );
    await expect(
      run.createProject({ externalItemId: 'k1', name: 'A', teamIds: ['x'] }),
    ).resolves.toEqual({
      ok: false,
      kind: 'refused',
      detail: 'Unknown team in project sharing',
    });
    vi.mocked(createProject).mockRejectedValueOnce(new Error('database down'));
    await expect(
      run.createProject({ externalItemId: 'k1', name: 'A', teamIds: [] }),
    ).rejects.toThrow('database down');
  });

  it('renames through the project’s own identity update, which writes nothing for a name already right [CONN-R37]', async () => {
    vi.mocked(updateProjectIdentity).mockResolvedValue(undefined);
    const run = await open();
    await expect(
      run.renameProject({ projectId: 'proj_1', name: 'Acme Holding AG' }),
    ).resolves.toEqual({ ok: true });
    expect(updateProjectIdentity).toHaveBeenCalledWith(
      expect.anything(),
      SYSTEM,
      { projectId: 'proj_1', name: 'Acme Holding AG' },
    );
  });

  it('answers an archived project as archived, and another refusal in its words [CONN-R37]', async () => {
    const run = await open();
    vi.mocked(updateProjectIdentity).mockRejectedValueOnce(
      new ProjectError('PROJECT_ARCHIVED', 'Project is archived', 403),
    );
    await expect(
      run.renameProject({ projectId: 'proj_1', name: 'A' }),
    ).resolves.toEqual({ ok: false, kind: 'archived' });
    vi.mocked(updateProjectIdentity).mockRejectedValueOnce(
      new ProjectError('RBAC_FORBIDDEN', 'Editor role required', 403),
    );
    await expect(
      run.renameProject({ projectId: 'proj_1', name: 'A' }),
    ).resolves.toEqual({
      ok: false,
      kind: 'refused',
      detail: 'Editor role required',
    });
  });
});

describe('a project gets one sync of its folder [CONN-R38]', () => {
  const folder = { path: '/clients/Acme AG', remoteId: 'oc-fileid:1001' };

  it('asks the project syncs for one, under the member’s connection and this organization [CONN-R38]', async () => {
    const ports = portsDouble();
    const run = await open({ ports, organizationId: 'org_9' });
    await expect(
      run.ensureSync({
        member: 'user_ada',
        projectId: 'proj_1',
        folder,
        parentPath: '/clients',
      }),
    ).resolves.toEqual({ ok: true, status: 'created' });
    expect(ports.ensureProjectSync).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_9',
      userId: 'user_ada',
      projectId: 'proj_1',
      remotePath: '/clients/Acme AG',
      remoteId: 'oc-fileid:1001',
      parentPath: '/clients',
    });
  });

  it.each([
    [{ status: 'existing' as const }, { ok: true, status: 'existing' }],
    [
      { status: 'repoint_needed' as const, pointsAt: '/old' },
      { ok: true, status: 'repoint_needed', pointsAt: '/old' },
    ],
    [
      { status: 'refused' as const, detail: 'Not this connection.' },
      { ok: false, kind: 'refused', detail: 'Not this connection.' },
    ],
    // Archived between the lookup and the sync: the native skips the folder,
    // as it does a project it saw archived.
    [{ status: 'archived' as const }, { ok: false, kind: 'archived' }],
  ])('passes %j on as the native reads it [CONN-R38]', async (answer, read) => {
    const ports = portsDouble();
    ports.ensureProjectSync.mockResolvedValue(answer);
    const run = await open({ ports });
    await expect(
      run.ensureSync({
        member: 'user_ada',
        projectId: 'proj_1',
        folder,
        parentPath: '/clients',
      }),
    ).resolves.toEqual(read);
  });

  it('makes no sync for a member who is no longer active, and asks about each member once [CONN-R38]', async () => {
    const ports = portsDouble();
    const run = await open({ ports });
    vi.mocked(authorizeActorRun).mockClear();
    const args = {
      member: 'user_ada',
      projectId: 'proj_1',
      folder,
      parentPath: '/clients',
    };
    await run.ensureSync(args);
    await run.ensureSync({ ...args, projectId: 'proj_2' });
    expect(authorizeActorRun).toHaveBeenCalledTimes(1);
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    ports.ensureProjectSync.mockClear();
    await expect(
      run.ensureSync({ ...args, member: 'user_eve' }),
    ).resolves.toMatchObject({ ok: false, kind: 'refused' });
    expect(ports.ensureProjectSync).not.toHaveBeenCalled();
  });
});

/** The base folder of a pass, and the scope of the keys it listed. */
const ADA_BOUND = {
  member: 'user_ada',
  scope: ADA_SCOPE,
  parentPath: '/clients',
};

/** The key a folder's project carries in Ada's scope. */
const acmeKey = folderKey(ADA_SCOPE, 'oc-fileid:1001');

/** One sync of a project, as the sync domain lists it. */
const ADA_SYNC = {
  projectId: 'proj_1',
  userId: 'user_ada',
  remoteId: 'oc-fileid:1001' as string | null,
  remotePath: '/clients/Acme AG',
};

describe('a project whose folder is gone is found among the syncs of the base folder [CONN-R39]', () => {
  it('joins the syncs of the base folder with this organization’s projects, and drops one whose project is not here [CONN-R39]', async () => {
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([
      {
        ...ADA_SYNC,
        projectId: 'proj_1',
        remoteId: 'oc-fileid:1001',
        remotePath: '/clients/Acme AG',
      },
      {
        ...ADA_SYNC,
        projectId: 'proj_2',
        remoteId: 'oc-fileid:1002',
        remotePath: '/clients/Old',
      },
      {
        ...ADA_SYNC,
        projectId: 'proj_other',
        remoteId: 'oc-fileid:9',
        remotePath: '/clients/Zed',
      },
    ]);
    const { sql, queries } = recordingSql([
      {
        id: 'proj_1',
        name: 'Acme AG',
        archivedAt: null,
        externalItemId: acmeKey,
      },
      {
        id: 'proj_2',
        name: 'Old',
        archivedAt: 1_700_000_000_000,
        externalItemId: folderKey(ADA_SCOPE, 'oc-fileid:1002'),
      },
    ]);
    const run = await open({ sql, ports, organizationId: 'org_9' });
    queries.length = 0;
    const bound = await run.boundProjects(ADA_BOUND);
    expect(ports.listProjectSyncs).toHaveBeenCalledWith(sql, {
      organizationId: 'org_9',
      parentPath: '/clients',
    });
    expect(queries[0]?.values).toEqual([
      'org_9',
      ['proj_1', 'proj_2', 'proj_other'],
    ]);
    expect(bound).toEqual([
      {
        projectId: 'proj_1',
        projectName: 'Acme AG',
        archived: false,
        remoteId: 'oc-fileid:1001',
        remotePath: '/clients/Acme AG',
      },
      {
        projectId: 'proj_2',
        projectName: 'Old',
        archived: true,
        remoteId: 'oc-fileid:1002',
        remotePath: '/clients/Old',
      },
    ]);
  });

  it('asks no project when no sync is bound to the base folder [CONN-R39]', async () => {
    const { sql, queries } = recordingSql();
    const run = await open({ sql });
    queries.length = 0;
    await expect(run.boundProjects(ADA_BOUND)).resolves.toEqual([]);
    expect(queries).toEqual([]);
  });

  it('keeps only the syncs of this member’s own connection, whatever the parent path says [CONN-R39]', async () => {
    // The parent path is a path on SOME server: two members who see different
    // folders of one NAS are two sets of syncs under one path, and only one
    // is this pass's to call gone. A sync made without an id can be told
    // gone by nothing, and is never read.
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([
      { ...ADA_SYNC, projectId: 'proj_mine', remoteId: 'oc-fileid:1001' },
      {
        ...ADA_SYNC,
        projectId: 'proj_lena',
        remoteId: 'oc-fileid:3',
        userId: 'user_lena',
      },
      { ...ADA_SYNC, projectId: 'proj_unread', remoteId: null },
    ]);
    const { sql, queries } = recordingSql([
      {
        id: 'proj_mine',
        name: 'Mine',
        archivedAt: null,
        externalItemId: acmeKey,
      },
    ]);
    const run = await open({ sql, ports });
    queries.length = 0;
    const bound = await run.boundProjects(ADA_BOUND);
    expect(bound.map((entry) => entry.projectId)).toEqual(['proj_mine']);
    // Nothing of the others is read, not even their projects.
    expect(queries[0]?.values).toEqual(['org_1', ['proj_mine']]);
  });

  it('keeps only the projects that carry the key this listing gives their folder, so another server’s or another base folder’s never read as gone [CONN-R39]', async () => {
    // A member who connected another NAS under the same share name, a
    // project made by hand, and one that carries no key at all: each is a
    // project with a sync under /clients, and none is a folder of this
    // listing.
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([
      { ...ADA_SYNC, projectId: 'proj_mine', remoteId: 'oc-fileid:1001' },
      { ...ADA_SYNC, projectId: 'proj_geneva', remoteId: 'oc-fileid:2' },
      { ...ADA_SYNC, projectId: 'proj_hand', remoteId: 'oc-fileid:3' },
      { ...ADA_SYNC, projectId: 'proj_keyless', remoteId: 'oc-fileid:4' },
    ]);
    const { sql } = recordingSql([
      {
        id: 'proj_mine',
        name: 'Mine',
        archivedAt: null,
        externalItemId: acmeKey,
      },
      {
        id: 'proj_geneva',
        name: 'Geneva',
        archivedAt: null,
        externalItemId: folderKey('fedcba9876543210', 'oc-fileid:2'),
      },
      {
        id: 'proj_hand',
        name: 'By hand',
        archivedAt: null,
        externalItemId: 'made-by-hand',
      },
      {
        id: 'proj_keyless',
        name: 'No key',
        archivedAt: null,
        externalItemId: null,
      },
    ]);
    const run = await open({ sql, ports });
    const bound = await run.boundProjects(ADA_BOUND);
    expect(bound.map((entry) => entry.projectId)).toEqual(['proj_mine']);
  });

  it('reads a key the way a project stores it, composed and trimmed [CONN-R39]', async () => {
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([ADA_SYNC]);
    const { sql } = recordingSql([
      {
        id: 'proj_1',
        name: 'Acme AG',
        archivedAt: null,
        externalItemId: ` ${acmeKey}`.normalize('NFC'),
      },
    ]);
    const run = await open({ sql, ports });
    await expect(run.boundProjects(ADA_BOUND)).resolves.toHaveLength(1);
  });

  it('skips a sync whose id no key can be made of, and says so, rather than failing the pass [CONN-R39]', async () => {
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([
      ADA_SYNC,
      { ...ADA_SYNC, projectId: 'proj_odd', remoteId: 'oc-fileid:5' },
    ]);
    ports.folderKey.mockImplementation((scope, remoteId) => {
      if (remoteId === 'oc-fileid:5') {
        throw new Error("The folder's id is too long to name a project by.");
      }
      return folderKey(scope, remoteId);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sql } = recordingSql([
      {
        id: 'proj_1',
        name: 'Acme AG',
        archivedAt: null,
        externalItemId: acmeKey,
      },
      { id: 'proj_odd', name: 'Odd', archivedAt: null, externalItemId: 'x' },
    ]);
    const run = await open({ sql, ports });
    const bound = await run.boundProjects(ADA_BOUND);
    expect(bound.map((entry) => entry.projectId)).toEqual(['proj_1']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('proj_odd'),
      expect.stringContaining('too long'),
    );
    warn.mockRestore();
  });

  it('asks no project when every sync under the base folder is another member’s [CONN-R39]', async () => {
    const ports = portsDouble();
    ports.listProjectSyncs.mockResolvedValue([
      { ...ADA_SYNC, projectId: 'proj_lena', userId: 'user_lena' },
    ]);
    const { sql, queries } = recordingSql();
    const run = await open({ sql, ports });
    queries.length = 0;
    await expect(run.boundProjects(ADA_BOUND)).resolves.toEqual([]);
    expect(queries).toEqual([]);
  });

  it('archives through the project’s own archive, as the run’s principal, and says why when it cannot [CONN-R39]', async () => {
    vi.mocked(archiveProject).mockResolvedValue(undefined);
    const run = await open();
    await expect(run.archiveProject({ projectId: 'proj_1' })).resolves.toEqual({
      ok: true,
    });
    expect(archiveProject).toHaveBeenCalledWith(
      expect.anything(),
      SYSTEM,
      'proj_1',
    );
    vi.mocked(archiveProject).mockRejectedValueOnce(
      new ProjectError('ROLE_FORBIDDEN', 'Admin role required', 403),
    );
    await expect(run.archiveProject({ projectId: 'proj_1' })).resolves.toEqual({
      ok: false,
      detail: 'Admin role required',
    });
  });
});

describe('a member’s own connection is lent only to a run they, or an admin, set up [CONN-R46]', () => {
  it('asks the automations domain with this organization, the run and the member, as the run it is [CONN-R46]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      name: 'clients-from-the-nas',
      version: 3,
      startedBy: 'user:user_noah',
    } as never);
    const { sql } = recordingSql();
    // Noah started the run and names Ada, whose connection it would read.
    const run = await open({ sql, organizationId: 'org_9' });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(connectionRefusalOf).toHaveBeenCalledWith(sql, {
      organizationId: 'org_9',
      run: expect.objectContaining({
        name: 'clients-from-the-nas',
        version: 3,
        startedBy: 'user:user_noah',
      }),
      member: 'user_ada',
    });
  });

  it('asks with what the run was started with, which a trigger’s fixed input is part of [CONN-R46]', async () => {
    const input = { member: 'user_ada', baseFolder: '/Clients' };
    vi.mocked(getRun).mockResolvedValue({
      name: 'nightly',
      version: 3,
      startedBy: 'trigger:trg_1',
      input,
    } as never);
    const { sql } = recordingSql();
    const run = await open({ sql });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(connectionRefusalOf).toHaveBeenCalledWith(sql, {
      organizationId: 'org_1',
      run: expect.objectContaining({ startedBy: 'trigger:trg_1', input }),
      member: 'user_ada',
    });
  });

  it('asks about the subautomations the step sits in, as well as the run’s own version [CONN-R46]', async () => {
    vi.mocked(getRun).mockResolvedValue({
      name: 'nightly',
      version: 3,
      startedBy: 'trigger:trg_1',
    } as never);
    const { sql } = recordingSql();
    const documents = [{ name: 'shared-sync', version: 9 }];
    const run = await open({ sql, documents });
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients' });
    expect(connectionRefusalOf).toHaveBeenCalledWith(sql, {
      organizationId: 'org_1',
      run: expect.objectContaining({ name: 'nightly', version: 3 }),
      documents,
      member: 'user_ada',
    });
  });

  it('refuses a run nobody vouched for before the connection is opened or any server asked, and says which cause it is [CONN-R46]', async () => {
    vi.mocked(connectionRefusalOf).mockResolvedValue('saved');
    const ports = portsDouble();
    const run = await open({ ports });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: { kind: 'member_not_theirs', member: 'user_ada', why: 'saved' },
    });
    expect(ports.resolveSession).not.toHaveBeenCalled();
    expect(ports.readConnection).not.toHaveBeenCalled();
    expect(ports.listSubfolders).not.toHaveBeenCalled();
    expect(ports.markNeedsReauth).not.toHaveBeenCalled();
  });

  it('says a run someone else started as that cause [CONN-R46]', async () => {
    vi.mocked(connectionRefusalOf).mockResolvedValue('started');
    const run = await open();
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toMatchObject({
      ok: false,
      refusal: { kind: 'member_not_theirs', why: 'started' },
    });
  });

  it('names the member as the organization does, looked up in this organization, so the sentence reads a person and not an id [CONN-R46]', async () => {
    vi.mocked(connectionRefusalOf).mockResolvedValue('started');
    const { sql, queries } = recordingSql([
      { id: 'user_ada', name: 'Ada Lovelace', email: 'ada@example.com' },
    ]);
    const run = await open({ sql, organizationId: 'org_9' });
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: {
        kind: 'member_not_theirs',
        member: 'user_ada',
        why: 'started',
        name: 'Ada Lovelace',
      },
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.values).toEqual(['org_9', ['user_ada']]);
  });

  it('names a member who has no name by their email, and leaves the id where the organization has nobody by it [CONN-R46]', async () => {
    vi.mocked(connectionRefusalOf).mockResolvedValue('saved');
    const nameless = recordingSql([
      { id: 'user_ada', name: null, email: 'ada@example.com' },
    ]);
    await expect(
      (await open({ sql: nameless.sql })).listFolders({
        member: 'user_ada',
        baseFolder: '/clients',
      }),
    ).resolves.toMatchObject({
      refusal: { name: 'ada@example.com' },
    });
    const nobody = recordingSql([]);
    const answer = await (
      await open({ sql: nobody.sql })
    ).listFolders({
      member: 'user_ada',
      baseFolder: '/clients',
    });
    expect(answer).toEqual({
      ok: false,
      refusal: { kind: 'member_not_theirs', member: 'user_ada', why: 'saved' },
    });
  });

  it('asks nothing of the member table for a member who is not one: that answer keeps the id as it was typed [CONN-R46]', async () => {
    const { sql, queries } = recordingSql();
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    const run = await open({ sql });
    await expect(
      run.listFolders({ member: 'user:user_ada', baseFolder: '/clients' }),
    ).resolves.toEqual({
      ok: false,
      refusal: { kind: 'member_unknown', member: 'user:user_ada' },
    });
    expect(queries).toEqual([]);
  });

  it('asks only about an active member, so a stranger is an unknown member and not a refused one [CONN-R46]', async () => {
    const run = await open();
    vi.mocked(authorizeActorRun).mockRejectedValue(actorRefusal());
    await expect(
      run.listFolders({ member: 'user_eve', baseFolder: '/clients' }),
    ).resolves.toMatchObject({
      ok: false,
      refusal: { kind: 'member_unknown' },
    });
    expect(connectionRefusalOf).not.toHaveBeenCalled();
  });

  it('asks after a path that leaves the connection is refused, which needs no member [CONN-R46]', async () => {
    const run = await open();
    await run.listFolders({ member: 'user_ada', baseFolder: '/clients/..' });
    expect(connectionRefusalOf).not.toHaveBeenCalled();
  });

  it('lets a fault of the rule through, rather than reading it as a refusal [CONN-R46]', async () => {
    vi.mocked(connectionRefusalOf).mockRejectedValue(
      new Error('database down'),
    );
    const run = await open();
    await expect(
      run.listFolders({ member: 'user_ada', baseFolder: '/clients' }),
    ).rejects.toThrow('database down');
  });
});

describe('a sync that holds the base folder is looked for once, before anything is made [CONN-R47]', () => {
  it('asks for a sync at or above the base folder on the server read, in this organization [CONN-R47]', async () => {
    const ports = portsDouble();
    const { sql } = recordingSql();
    const run = await open({ sql, ports, organizationId: 'org_9' });
    await expect(
      run.checkBaseFolder({
        baseUrl: SESSION.baseUrl,
        parentPath: '/clients',
        member: 'user_ada',
      }),
    ).resolves.toEqual({ ok: true });
    // The syncs the pass makes are known by their folders' keys and run under
    // this member's connection: the read is made for that sync.
    expect(ports.findHeldSync).toHaveBeenCalledWith(sql, {
      organizationId: 'org_9',
      baseUrl: SESSION.baseUrl,
      remotePath: '/clients',
      enclosingOnly: true,
      keyedFor: 'user_ada',
    });
  });

  it('answers with the sentence the sync’s own door refuses with, when one holds it [CONN-R47]', async () => {
    const ports = portsDouble();
    ports.findHeldSync.mockResolvedValue({
      detail: 'That folder of the server is already synced.',
    });
    const run = await open({ ports });
    await expect(
      run.checkBaseFolder({
        baseUrl: SESSION.baseUrl,
        parentPath: '/',
        member: 'user_ada',
      }),
    ).resolves.toEqual({
      ok: false,
      detail: 'That folder of the server is already synced.',
    });
  });

  it('lets a fault of the read through [CONN-R47]', async () => {
    const ports = portsDouble();
    ports.findHeldSync.mockRejectedValue(new Error('database down'));
    const run = await open({ ports });
    await expect(
      run.checkBaseFolder({
        baseUrl: SESSION.baseUrl,
        parentPath: '/clients',
        member: 'user_ada',
      }),
    ).rejects.toThrow('database down');
  });
});

describe('a sync that holds a folder is looked for before its project is made [CONN-R48]', () => {
  const FOLDER = '/clients/Acme AG';

  it('asks for a sync at, inside or above the folder on the server read, in this organization, with the id the server gives the folder [CONN-R48]', async () => {
    const ports = portsDouble();
    const { sql } = recordingSql();
    const run = await open({ sql, ports, organizationId: 'org_9' });
    await expect(
      run.checkFolder({
        baseUrl: SESSION.baseUrl,
        path: FOLDER,
        remoteId: 'oc-fileid:1001',
        member: 'user_ada',
      }),
    ).resolves.toEqual({ ok: true });
    // The whole read the sync door makes for a folder of its own: no flag
    // narrows it to what lies above, the id is what tells the folder from one
    // that took the name of a gone folder, and the member is the one whose
    // connection the folder's sync would run under.
    expect(ports.findHeldSync).toHaveBeenCalledWith(sql, {
      organizationId: 'org_9',
      baseUrl: SESSION.baseUrl,
      remotePath: FOLDER,
      remoteId: 'oc-fileid:1001',
      keyedFor: 'user_ada',
    });
  });

  it('answers with the sentence the sync’s own door refuses with, when one holds it [CONN-R48]', async () => {
    const ports = portsDouble();
    ports.findHeldSync.mockResolvedValue({
      detail: 'That folder of the server is already synced.',
    });
    const run = await open({ ports });
    await expect(
      run.checkFolder({
        baseUrl: SESSION.baseUrl,
        path: FOLDER,
        remoteId: 'oc-fileid:1001',
        member: 'user_ada',
      }),
    ).resolves.toEqual({
      ok: false,
      detail: 'That folder of the server is already synced.',
    });
  });

  it('lets a fault of the read through [CONN-R48]', async () => {
    const ports = portsDouble();
    ports.findHeldSync.mockRejectedValue(new Error('database down'));
    const run = await open({ ports });
    await expect(
      run.checkFolder({
        baseUrl: SESSION.baseUrl,
        path: FOLDER,
        remoteId: 'oc-fileid:1001',
        member: 'user_ada',
      }),
    ).rejects.toThrow('database down');
  });
});
