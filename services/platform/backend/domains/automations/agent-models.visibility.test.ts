// @vitest-environment node

/**
 * A model without tools is refused on an agent step, except where the latest
 * version already names it (`agent-models.ts`). That exception reads what is
 * stored, so for an automation hidden from the saver the refusal would tell
 * which models it uses (AUTO-R27). Every door that saves by name therefore
 * answers for the name first: a hidden automation that uses such a model and
 * one that does not are refused alike, and neither is read. Doors, rule and
 * store are the real ones; the database is a stand-in that holds four
 * automations, and the catalog knows one model, which takes no tools.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelToolsRefusedError } from '../../../lib/shared/providers/chat_turn_models.ts';
import { appOrigin } from '../../lib/write-origin.ts';

const NO_TOOLS = 'microsoft/phi-4';
const HIDDEN = 'p-hidden';
const SHARED = 'p-shared';

vi.mock('./llm-serving.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./llm-serving.ts')>()),
  resolveAgentServingForOrganization: vi.fn(async () => {
    throw new ModelToolsRefusedError(NO_TOOLS);
  }),
}));
vi.mock('./audit.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./audit.ts')>()),
  auditDefinitionWrite: vi.fn(async () => undefined),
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

import { refuseHiddenSave } from './project-visibility.ts';
import { outsideManagedProject, saveVersion } from './store.ts';
import { commitTemplateInstance } from './templates.ts';
import { uploadAutomationPg } from './upload.ts';

const step = {
  id: 'write',
  type: 'agent',
  model: NO_TOOLS,
  prompt: 'Write the letter.',
};
const document = (name: string, nodes: unknown[] = [step]) => ({
  version: 1,
  name,
  nodes,
});

const STORED: Record<string, { project: string; nodes: unknown[] }> = {
  'hr/uses-it': { project: HIDDEN, nodes: [step] },
  'hr/without': { project: HIDDEN, nodes: [] },
  'ops/uses-it': { project: SHARED, nodes: [step] },
  'ops/without': { project: SHARED, nodes: [] },
};

/** The names whose stored document was read, and those a version was written
 * under. */
let read: string[] = [];
let written: unknown[] = [];

const query = (
  strings: TemplateStringsArray,
  ...values: unknown[]
): Promise<unknown[]> => {
  const text = strings.join('?');
  const name = Object.keys(STORED).find((known) => values.includes(known));
  const stored = name === undefined ? undefined : STORED[name];
  const rows = (): unknown[] => {
    if (text.includes('INSERT INTO app.automations')) {
      written.push(values[1]);
      return [{ version: 2 }];
    }
    if (text.includes('SELECT max(version)')) {
      return [{ latest: stored === undefined ? null : 1 }];
    }
    if (text.includes('SELECT id FROM app.projects')) return [{ id: SHARED }];
    if (name === undefined || stored === undefined) return [];
    if (text.includes('FROM app.automation_project_bindings')) {
      const asked = values.find(
        (value) => value === HIDDEN || value === SHARED,
      );
      return asked === undefined || asked === stored.project
        ? [{ projectId: stored.project }]
        : [];
    }
    if (text.includes('SELECT name, version, document')) {
      read.push(name);
      return [{ name, version: 1, document: document(name, stored.nodes) }];
    }
    return [];
  };
  return Promise.resolve(rows());
};
const sql = Object.assign(query, {
  json: (value: unknown) => value,
  begin: (work: (tx: unknown) => Promise<unknown>) => work(sql),
}) as unknown as Sql;

const origin = appOrigin('u1');
const save = (
  name: string,
  over: Partial<Parameters<typeof saveVersion>[1]>,
): Promise<unknown> =>
  saveVersion(sql, {
    organizationId: 'o1',
    name,
    document: document(name),
    origin,
    ...over,
  });

interface Door {
  door: string;
  /** What it refuses the name of a hidden automation with. */
  hidden: string;
  /** What it answers once the models are fine on an automation that names the
   * model already; none for a create, which never goes on from a version. */
  visible?: string;
  open: (name: string) => Promise<unknown>;
}

/** Every way to save by name. */
const DOORS: Door[] = [
  {
    door: 'a save in the editor or by an agent',
    hidden: 'AUTOMATION_NAME_TAKEN',
    visible: 'saved',
    open: (name) =>
      save(name, {
        authorize: refuseHiddenSave({
          organizationId: 'o1',
          name,
          readable: new Set([SHARED]),
        }),
      }),
  },
  {
    door: 'an upload',
    hidden: 'AUTOMATION_NAME_TAKEN',
    visible: 'saved',
    open: (name) =>
      uploadAutomationPg(
        sql,
        {
          organizationId: 'o1',
          orgSlug: 'acme',
          userId: 'u1',
          role: 'developer',
        },
        {
          files: [
            { name: 'workflow.json', content: JSON.stringify(document(name)) },
          ],
        },
      ),
  },
  {
    door: 'managed configuration',
    hidden: 'AUTOMATION_PROJECT_UNKNOWN',
    // The next thing it asks: whether the version it was planned on still is
    // the latest.
    visible: 'AUTOMATION_VERSION_STALE',
    open: (name) =>
      save(name, {
        managed: {
          projectId: SHARED,
          expectedHash: null,
          refuseDeleted: async () => outsideManagedProject(),
        },
      }),
  },
  {
    door: 'a create',
    hidden: 'AUTOMATION_NAME_TAKEN',
    open: (name) => save(name, { create: true }),
  },
  {
    door: 'a create from a template',
    hidden: 'AUTOMATION_NAME_TAKEN',
    open: (name) =>
      commitTemplateInstance(sql, {
        organizationId: 'o1',
        name,
        origin,
        prepared: {
          document: document(name),
          message: 'Created from the template "Letters".',
          presentation: { name: 'Letters' },
          templateSlug: 'letters',
          missingConnectors: [],
        } as never,
        checked: {},
        start: false,
      }),
  },
];

/** What a door answers, with the name taken out. */
const answer = async ({ open }: Door, name: string) =>
  open(name).then(
    () => ({ code: 'saved' }),
    (error: {
      code?: string;
      status?: number;
      message: string;
      data?: unknown;
    }) => ({
      code: error.code,
      status: error.status,
      message: error.message.replaceAll(name, '<name>'),
      data: error.data,
    }),
  );

beforeEach(() => {
  read = [];
  written = [];
  // The upload's validation warns that the stand-in has no provider to ask.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('a model without tools under the name of a hidden automation [AUTO-R27]', () => {
  it.each(DOORS)(
    '$door is refused with $hidden whether or not that automation uses it',
    async (door) => {
      const uses = await answer(door, 'hr/uses-it');
      expect(uses).toMatchObject({ code: door.hidden, status: 409 });
      expect(await answer(door, 'hr/without')).toEqual(uses);
      expect(read).toEqual([]);
      expect(written).toEqual([]);
    },
  );
});

describe('a model without tools under a name the saver may go on from', () => {
  const refused = { code: 'CHAT_MODEL_TOOLS_UNSUPPORTED', status: 400 };

  it.each(DOORS)('$door is refused for a new automation', async (door) => {
    expect(await answer(door, 'ops/new')).toMatchObject(refused);
    expect(written).toEqual([]);
  });

  it.each(DOORS.filter(({ visible }) => visible !== undefined))(
    '$door may keep the model the latest version names, and add none',
    async (door) => {
      expect(await answer(door, 'ops/without')).toMatchObject(refused);
      expect(written).toEqual([]);
      expect(await answer(door, 'ops/uses-it')).toMatchObject({
        code: door.visible,
      });
    },
  );
});
