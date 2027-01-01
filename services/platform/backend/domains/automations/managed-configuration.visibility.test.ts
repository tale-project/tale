// @vitest-environment node

/**
 * A managed configuration write under a deleted name is refused to everyone
 * and tells only who may know of the deletion about it (AUTO-R27): owners,
 * admins and members who can read a run the automation left. The app's door,
 * the read before the write and the writers are the real ones; the database
 * is a double that answers their statements and keeps what they change.
 */

import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';

const TARGET = 'p-target';
const LEFT = 'p-left';
const DELETED = 'ops/deleted';
const HIDDEN = 'ops/hidden';
const UNKNOWN = 'ops/unknown';

const member = vi.hoisted(() => ({
  role: 'developer',
  projects: [] as string[],
}));

vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: async () => ({
    organizationId: 'o1',
    userId: 'u1',
    role: member.role,
    teamIds: [],
  }),
  assertWritable: () => undefined,
}));
vi.mock('./project-visibility.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-visibility.ts')>()),
  readableProject: async () => ({ id: TARGET, archivedAt: null }),
  readableProjectIds: async () => member.projects,
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', { user: { id: 'u1' } } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'o1');
      c.set('orgMember', { role: member.role } as never);
      await next();
    },
}));

import { createAutomationRoutes } from './routes.ts';

/** Statements that change a row; none may run in a refused write. */
let changes: string[] = [];
/** Whether the delete commits only once the writer's transaction opens. */
let deletedLate = false;

/** Answers a statement from the fixture: `DELETED` left one run in `LEFT`,
 * `HIDDEN` is live and installed there, nothing was saved under the rest. */
function database(inWriter: boolean): Sql {
  const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').trim();
    if (/^(INSERT|UPDATE|DELETE)\b/.test(text)) {
      changes.push(text);
      return [];
    }
    const about = (name: string) => values.includes(name);
    if (text.includes('FROM app.automation_tombstones')) {
      return about(DELETED) && (inWriter || !deletedLate)
        ? [{ deletedAt: 1, deletedBy: 'user:u2' }]
        : [];
    }
    if (text.includes('FROM app.automation_runs')) {
      const visible = values.filter(Array.isArray).flat();
      return about(DELETED) && visible.includes(LEFT) ? [{ id: 'r1' }] : [];
    }
    if (text.includes('FROM app.automation_project_bindings')) {
      return about(HIDDEN) && !about(TARGET) ? [{ projectId: LEFT }] : [];
    }
    if (text.includes('max(version)::int AS latest')) {
      return [{ latest: about(HIDDEN) ? 1 : null }];
    }
    if (text.includes('FROM app.projects')) return [{ id: TARGET }];
    if (text.includes('FROM "member"')) return [{ role: member.role }];
    return [];
  };
  return Object.assign(query, {
    unsafe: (text: string) => text,
    json: (value: unknown) => value,
    begin: async (run: (tx: Sql) => Promise<unknown>) => run(database(true)),
  }) as unknown as Sql;
}

const SHA = 'a'.repeat(64);

const KINDS = {
  'automation-definition': (name: string) => ({
    resource: {
      kind: 'automation-definition',
      config: {
        projectId: TARGET,
        name,
        document: {
          name,
          nodes: [{ id: 'value', type: 'transform', code: 'return 1;' }],
          output: '{{ nodes.value.output }}',
          tests: [{ name: 'value', input: {}, expect: { output: 1 } }],
        },
        settings: null,
        presentation: null,
        taskContract: null,
      },
    },
    expectedHash: null,
  }),
  'automation-deployment': (name: string) => ({
    resource: {
      kind: 'automation-deployment',
      config: { projectId: TARGET, name, definitionSha256: SHA },
    },
    expectedHash: null,
  }),
  'automation-schedule': (name: string) => ({
    resource: {
      kind: 'automation-schedule',
      config: {
        projectId: TARGET,
        name,
        cron: '0 9 * * *',
        timezone: 'UTC',
        enabled: true,
      },
    },
    expectedHash: null,
    definitionSha256: SHA,
  }),
} as const;
type Kind = keyof typeof KINDS;
const ALL = Object.keys(KINDS) as Kind[];

async function apply(kind: Kind, name: string) {
  const response = await new Hono()
    .route(
      '/api/app/automations',
      createAutomationRoutes({ sql: database(false), auth: {} as never }),
    )
    .request(
      `/api/app/automations/${encodeURIComponent(name)}/configuration?projectId=${TARGET}&kind=${kind}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(KINDS[kind](name)),
      },
    );
  const text = (await response.text()).replaceAll(name, '<name>');
  return { status: response.status, body: JSON.parse(text) as unknown };
}

const code = (value: string) => ({
  status: 409,
  body: expect.objectContaining({ error: value }),
});

beforeEach(() => {
  member.role = 'developer';
  member.projects = [TARGET];
  changes = [];
  deletedLate = false;
});

describe('managed writes under a deleted name [AUTO-R27]', () => {
  describe.each([
    ['deleted before the write', false],
    ['deleted between the check and the write', true],
  ])('%s', (_when, late) => {
    beforeEach(() => {
      deletedLate = late;
    });

    it('refuse a definition as a taken name to who may not know', async () => {
      expect(await apply('automation-definition', DELETED)).toEqual(
        code('AUTOMATION_NAME_TAKEN'),
      );
      expect(changes).toEqual([]);
    });

    it.each(['automation-deployment', 'automation-schedule'] as const)(
      'answer who may not know as for an unknown name: %s',
      async (kind) => {
        const unknown = await apply(kind, UNKNOWN);
        expect(unknown.status).toBe(409);
        expect(await apply(kind, DELETED)).toEqual(unknown);
        expect(changes).toEqual([]);
      },
    );
  });

  it.each(
    ALL.flatMap((kind) => [
      [kind, 'an admin', 'admin', [TARGET]] as const,
      [kind, 'a reader of its runs', 'developer', [TARGET, LEFT]] as const,
    ]),
  )(
    'tell who may know that it was deleted: %s, %s',
    async (kind, _who, role, projects) => {
      member.role = role;
      member.projects = [...projects];
      expect(await apply(kind, DELETED)).toEqual(code('AUTOMATION_DELETED'));
      expect(changes).toEqual([]);
    },
  );

  // A deployment has no version to put live once the name is deleted, so it
  // is refused before its writer opens a transaction.
  it.each(['automation-definition', 'automation-schedule'] as const)(
    'are refused by the writer itself to who may know: %s',
    async (kind) => {
      deletedLate = true;
      member.projects = [TARGET, LEFT];
      expect(await apply(kind, DELETED)).toEqual(code('AUTOMATION_DELETED'));
      expect(changes).toEqual([]);
    },
  );

  it('refuse a definition under a hidden automation as they do under a deleted one', async () => {
    const hidden = await apply('automation-definition', HIDDEN);
    expect(hidden).toEqual(code('AUTOMATION_NAME_TAKEN'));
    expect(await apply('automation-definition', DELETED)).toEqual(hidden);
    expect(changes).toEqual([]);
  });
});
