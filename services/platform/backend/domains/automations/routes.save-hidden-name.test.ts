// @vitest-environment node

/**
 * The save door against the store it really writes to (AUTO-R27). The store
 * drops white space around a name, so the rule for hidden automations has to
 * be asked about the name that is written, not about its spelling in the
 * address: under " hr/onboarding" nothing is installed, and what is installed
 * nowhere is every member's. Route, rule and store are the real ones here;
 * only the database is a stand-in that knows two automations.
 */

import { Hono, type Context } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';

const INSTALLED: Record<string, string> = {
  'hr/onboarding': 'p-hidden',
  'ops/greet': 'p-shared',
};

vi.mock('./project-visibility.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-visibility.ts')>()),
  readableProjectIds: async () => ['p-shared'],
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
vi.mock('./audit.ts', () => ({
  auditDefinitionWrite: vi.fn(async () => undefined),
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

import { createAutomationRoutes } from './routes.ts';

const document = (name: string) => ({
  version: 1,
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

/** The names a version was written under. */
let written: unknown[] = [];

/** Finds rows by the exact name, as the database does. */
const query = (
  strings: TemplateStringsArray,
  ...values: unknown[]
): Promise<unknown[]> => {
  const text = strings.join('?');
  const name = Object.keys(INSTALLED).find((known) => values.includes(known));
  const rows = (): unknown[] => {
    if (text.includes('FROM "member"')) return [{ role: 'developer' }];
    if (text.includes('INSERT INTO app.automations')) {
      written.push(values[1]);
      return [{ version: 8 }];
    }
    if (text.includes('SELECT max(version)')) {
      return [{ latest: name === undefined ? null : 7 }];
    }
    if (name === undefined) return [];
    if (text.includes('FROM app.automation_project_bindings')) {
      return [{ projectId: INSTALLED[name] }];
    }
    return text.includes('FROM app.automations')
      ? [{ name, version: 7, document: document(name), createdBy: 'user:u2' }]
      : [];
  };
  return Promise.resolve(rows());
};
const sql = Object.assign(query, {
  json: (value: unknown) => value,
  begin: (work: (tx: unknown) => Promise<unknown>) => work(sql),
}) as never;

async function save(address: string) {
  const app = new Hono().route(
    '/api/app/automations',
    createAutomationRoutes({ sql, auth: {} as never }),
  );
  const response = await app.request(`/api/app/automations/${address}/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ document: document('ops/mine') }),
  });
  return { status: response.status, body: await response.text() };
}

beforeEach(() => {
  written = [];
});

describe('a save by name asks the visibility rule about the name it writes [AUTO-R27]', () => {
  it.each([
    'hr/onboarding',
    '%20hr/onboarding',
    'hr/onboarding%20',
    '%09hr/onboarding',
    // What else the store drops: a no-break space and a byte order mark.
    '%C2%A0hr/onboarding',
    'hr/onboarding%EF%BB%BF',
  ])('refuses %s as a taken name and writes no version', async (address) => {
    const refused = await save(address);
    expect(refused.status, refused.body).toBe(409);
    expect(refused.body).toContain('AUTOMATION_NAME_TAKEN');
    expect(written).toEqual([]);
  });

  it.each(['ops/greet', '%20ops/greet', 'ops/greet%20'])(
    'saves at %s an automation the member can see, under its name',
    async (address) => {
      const saved = await save(address);
      expect(saved.status, saved.body).toBe(201);
      expect(written).toEqual(['ops/greet']);
    },
  );

  it.each([
    'HR/onboarding',
    'hr/onboarding/',
    'hr//onboarding',
    'hr%252Fonboarding',
    '%2520hr/onboarding',
    '%EF%BD%88r/onboarding',
    'hr/onboarding%E2%80%8B',
  ])('takes %s for no spelling of a stored name', async (address) => {
    const refused = await save(address);
    expect(refused.status, refused.body).toBe(400);
    expect(refused.body).toContain('AUTOMATION_NAME_INVALID');
    expect(written).toEqual([]);
  });
});
