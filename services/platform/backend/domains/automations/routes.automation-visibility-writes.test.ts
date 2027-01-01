// @vitest-environment node

/**
 * The automation visibility rule on the app's writes by name (AUTO-R27). A
 * write on an automation installed only in projects the member cannot read
 * answers like one on a name nothing was saved under, and changes nothing.
 * A save is the exception a taken name forces: it is refused as taken. The
 * stored rows are faked by name; the rule itself is the real one.
 */

import { Hono, type Context } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';

const HIDDEN = 'p-hidden';
const SHARED = 'p-shared';
const INSTALLED: Record<string, string[]> = {
  'ops/outside': [HIDDEN],
  'ops/inside': [SHARED],
  'ops/nowhere': [],
};
const UNKNOWN = 'ops/unknown';

const store = vi.hoisted(() => ({
  automationExists: vi.fn(),
  automationTombstone: vi.fn(),
  beginRun: vi.fn(),
  bindingProjectIds: vi.fn(),
  deleteAutomationCascade: vi.fn(),
  deleteTrigger: vi.fn(),
  deploy: vi.fn(),
  deployedVersion: vi.fn(),
  listAutomations: vi.fn(),
  listTriggers: vi.fn(),
  saveVersion: vi.fn(),
  setAutomationProjects: vi.fn(),
  setTrigger: vi.fn(),
  versionRow: vi.fn(),
}));

vi.mock('./store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store.ts')>()),
  ...store,
}));
vi.mock('./project-visibility.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-visibility.ts')>()),
  readableProjectIds: async () => [SHARED],
}));
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: async () => ({
    organizationId: 'o1',
    userId: 'u1',
    role: 'developer',
    teamIds: [],
  }),
}));
vi.mock('../../core/connector_credentials/connector_catalog.ts', () => ({
  loadConnectorDefinitions: () => [],
}));
vi.mock('../../core/automations/upload_impl.ts', () => ({
  uploadAutomationImpl: vi.fn(),
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', {
        user: { id: 'u1', email: 'u@example.test' },
      } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'o1');
      c.set('orgMember', { role: 'developer' } as never);
      await next();
    },
}));

import { uploadAutomationImpl } from '../../core/automations/upload_impl.ts';
import { pgAutomationStore } from './dispatch-store.ts';
import {
  managedConfigurationHash,
  managedDefinitionValue,
} from './managed-configuration-value.ts';
import { writeManagedAutomation } from './managed-configuration.ts';
import { createAutomationRoutes } from './routes.ts';
import { uploadAutomationPg } from './upload.ts';

/** A database that holds the member and nothing beyond the faked rows. */
const sql = (async (strings: TemplateStringsArray) =>
  strings.join('?').includes('FROM "member"')
    ? [{ role: 'developer' }]
    : []) as never;

const document = (name: string) => ({
  name,
  nodes: [
    {
      id: 'double',
      type: 'transform',
      input: { n: '{{ input.n }}' },
      code: 'return input.n * 2;',
    },
  ],
  output: '{{ nodes.double.output }}',
});

async function send(
  method: string,
  name: string,
  suffix: string,
  body?: unknown,
) {
  const app = new Hono().route(
    '/api/app/automations',
    createAutomationRoutes({ sql, auth: {} as never }),
  );
  const response = await app.request(`/api/app/automations/${name}${suffix}`, {
    method,
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return {
    status: response.status,
    body: (await response.text()).replaceAll(name, '<name>'),
  };
}

const saved = (name: string): boolean => Object.hasOwn(INSTALLED, name);

beforeEach(() => {
  vi.clearAllMocks();
  store.automationExists.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => saved(name),
  );
  store.automationTombstone.mockResolvedValue(null);
  store.bindingProjectIds.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => INSTALLED[name] ?? [],
  );
  store.deployedVersion.mockResolvedValue(undefined);
  store.listAutomations.mockResolvedValue(
    Object.entries(INSTALLED).map(([name, projectIds]) => ({
      name,
      latestVersion: 1,
      deployedVersion: null,
      projectIds,
    })),
  );
  store.listTriggers.mockImplementation(
    async (_sql: unknown, _org: string, name: string) =>
      saved(name)
        ? [{ kind: 'webhook', enabled: true, input: { secret: 'stored' } }]
        : [],
  );
  store.versionRow.mockImplementation(
    async (_sql: unknown, _org: string, name: string, version?: number) =>
      saved(name) && (version ?? 1) === 1
        ? {
            name,
            version: 1,
            document: document(name),
            message: null,
            testsPassed: null,
            presentation: null,
            settings: null,
            taskContract: null,
            createdBy: 'user:u2',
            createdAt: 1,
          }
        : null,
  );
  store.beginRun.mockImplementation(
    async (_sql: unknown, args: { name: string }) =>
      saved(args.name) ? { runId: 'r1', version: 1 } : null,
  );
  store.saveVersion.mockImplementation(
    async (
      tx: unknown,
      args: {
        name: string;
        authorize?: (tx: unknown, latest: number | null) => Promise<void>;
      },
    ) => {
      await args.authorize?.(tx, saved(args.name) ? 1 : null);
      return { name: args.name, version: saved(args.name) ? 2 : 1 };
    },
  );
  store.deploy.mockImplementation(
    async (_sql: unknown, args: { name: string; version: number }) => ({
      name: args.name,
      version: args.version,
    }),
  );
  store.setTrigger.mockResolvedValue({ kind: 'event' });
  store.deleteTrigger.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => saved(name),
  );
  store.setAutomationProjects.mockResolvedValue(undefined);
  store.deleteAutomationCascade.mockResolvedValue({ versions: 1 });
});

const WRITES = [
  ['deploy', 'POST', '/deploy', { version: 1 }, 'deploy'],
  ['restore', 'POST', '/restore', { version: 1 }, 'saveVersion'],
  ['start', 'POST', '/start', { mode: 'mock' }, 'beginRun'],
  [
    'set the trigger of',
    'POST',
    '/trigger',
    { kind: 'webhook', enabled: true },
    'setTrigger',
  ],
  ['remove the trigger of', 'DELETE', '/trigger', undefined, 'deleteTrigger'],
  [
    'install',
    'POST',
    '/projects',
    { projectIds: [SHARED] },
    'setAutomationProjects',
  ],
  ['delete', 'DELETE', '', undefined, 'deleteAutomationCascade'],
] as const;

describe('app writes by name follow the automation visibility rule [AUTO-R27]', () => {
  it.each(WRITES)(
    'does not %s an automation outside the member’s projects, as for an unknown name',
    async (_what, method, suffix, body, write) => {
      const unknown = await send(method, UNKNOWN, suffix, body);
      store[write].mockClear();
      expect(await send(method, 'ops/outside', suffix, body)).toEqual(unknown);
      expect(store[write]).not.toHaveBeenCalled();
    },
  );

  it.each(WRITES)(
    'lets an author %s an automation they can see',
    async (_what, method, suffix, body, write) => {
      for (const name of ['ops/inside', 'ops/nowhere']) {
        store[write].mockClear();
        const result = await send(method, name, suffix, body);
        expect(result.status, result.body).toBeLessThan(300);
        expect(store[write]).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(['/try', '/run-tests'])(
    'does not open a stored version on the bench at %s',
    async (suffix) => {
      const body = { version: 1 };
      const outside = await send('POST', 'ops/outside', suffix, body);
      expect(outside.status).toBe(404);
      expect(outside).toEqual(await send('POST', UNKNOWN, suffix, body));
    },
  );

  it('refuses a save on a hidden automation as a taken name', async () => {
    const save = (name: string) =>
      send('POST', name, '/save', { document: document(name) });
    const refused = await save('ops/outside');
    expect(refused.status).toBe(409);
    expect(refused.body).toContain('AUTOMATION_NAME_TAKEN');
    for (const name of ['ops/inside', 'ops/nowhere', UNKNOWN]) {
      expect((await save(name)).status).toBe(201);
    }
  });

  it('has no definition to deploy from a managed configuration of a hidden automation', async () => {
    const deployManaged = async (name: string) =>
      writeManagedAutomation(
        sql,
        'o1',
        { actor: 'u1', via: 'managed' },
        { role: 'developer', readable: new Set([SHARED]) },
        {
          resource: {
            kind: 'automation-deployment',
            config: {
              name,
              projectId: SHARED,
              definitionSha256: managedConfigurationHash(
                managedDefinitionValue(
                  SHARED,
                  name,
                  await store.versionRow(sql, 'o1', name),
                ),
              ),
            },
          },
          expectedHash: null,
        } as never,
      );
    for (const name of ['ops/outside', UNKNOWN]) {
      await expect(deployManaged(name)).rejects.toMatchObject({
        code: 'AUTOMATION_VERSION_STALE',
      });
    }
    expect(store.deploy).not.toHaveBeenCalled();
    await deployManaged('ops/inside');
    expect(store.deploy).toHaveBeenCalledOnce();
  });

  it('refuses an upload onto a hidden automation as a taken name, and checks against what the member sees', async () => {
    const upload = async (name: string) => {
      let known: unknown;
      vi.mocked(uploadAutomationImpl).mockImplementationOnce(async (host) => {
        known = await host.validationStore?.get(name);
        await host.storeSave({
          automation: document(name),
          message: 'upload',
        } as never);
        return { ok: true, name, version: 1, warnings: [], skills: [] };
      });
      const outcome = await uploadAutomationPg(
        sql,
        {
          organizationId: 'o1',
          orgSlug: 'acme',
          userId: 'u1',
          role: 'developer',
        },
        { storageId: 's3:acme/staged.zip' },
      ).then(
        () => 'saved',
        (error: { code?: string }) => error.code,
      );
      return { outcome, known: known !== null };
    };
    expect(await upload('ops/outside')).toEqual({
      outcome: 'AUTOMATION_NAME_TAKEN',
      known: false,
    });
    expect(await upload('ops/inside')).toEqual({
      outcome: 'saved',
      known: true,
    });
    expect(await upload(UNKNOWN)).toEqual({ outcome: 'saved', known: false });
  });

  it('checks a call to a hidden automation like a call to an unknown one', async () => {
    const check = async (called: string) => {
      const result = await send('POST', 'ops/caller', '/validate', {
        document: {
          name: 'ops/caller',
          nodes: [{ id: 'call', type: 'subautomation', automation: called }],
        },
      });
      return {
        status: result.status,
        body: result.body.replaceAll(called, '<called>'),
      };
    };
    const unknown = await check(UNKNOWN);
    expect(unknown.status).toBe(200);
    expect(await check('ops/outside')).toEqual(unknown);
    expect(await check('ops/inside')).not.toEqual(unknown);
  });

  it('gives the checks no trigger input of a hidden automation', async () => {
    const engine = pgAutomationStore(sql, {
      organizationId: 'o1',
      origin: { actor: 'u1', via: 'app' },
      visibleOnly: true,
    });
    expect(await engine.triggerInput?.('ops/outside')).toBeNull();
    expect(await engine.triggerInput?.('ops/inside')).not.toBeNull();
  });
});
