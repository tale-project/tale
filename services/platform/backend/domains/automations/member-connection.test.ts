// @vitest-environment node

/**
 * Whose connection an automation may use: who may name whom, what a trigger's
 * save asks, and what a run asks before it opens a member's own connection.
 * The member table is a double that knows four people; `sql` answers what a
 * test queued and records what it was asked.
 */

import path from 'node:path';

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadConnectorDefinitions } from '../../../lib/connectors/catalog';
import { findOrganizationMember } from '../../auth/membership.ts';
import {
  MEMBER_CONNECTION_STEPS,
  mayNameMember,
  mayNameMemberAs,
  mayRunUseConnectionOf,
  memberNamedBy,
  OWN_CONNECTION_SENTENCE,
  triggerMemberNamer,
  triggerMemberRefusal,
  usesMemberConnection,
} from './member-connection.ts';

vi.mock('../../auth/membership.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/membership.ts')>()),
  findOrganizationMember: vi.fn(),
}));

const SYSTEM_ROOT = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../../../configs/platform/system',
);

/** Who is in the organization, and what they are. */
const SEATS: Record<string, string> = {
  user_mia: 'editor',
  user_noah: 'developer',
  user_lena: 'admin',
  user_otto: 'owner',
  user_dan: 'disabled',
};

/** `sql` as a tagged template that answers what a test queued. */
function queuedSql(...answers: unknown[][]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const queued = [...answers];
  const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join('?'), values });
    return Promise.resolve(queued.shift() ?? []);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub of the tagged template the module calls
  return { sql: sql as unknown as Sql, queries };
}

const WITH_STEP = { nodes: [{ id: 'sync', type: 'folder-projects.sync' }] };
const WITHOUT_STEP = { nodes: [{ id: 'echo', type: 'transform' }] };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findOrganizationMember).mockImplementation(
    (_sql, organizationId, userId) => {
      const role = SEATS[userId];
      return Promise.resolve(
        role === undefined
          ? null
          : { id: `m_${userId}`, organizationId, userId, role },
      );
    },
  );
});

describe('the steps that act with a member’s own connection [AUTO-R81]', () => {
  it('names both steps of Projects from folders [AUTO-R81]', () => {
    expect([...MEMBER_CONNECTION_STEPS]).toEqual([
      'folder-projects.preview',
      'folder-projects.sync',
    ]);
  });

  it('holds every action of the connector, so one added later cannot open a member’s connection unasked [AUTO-R81]', () => {
    const connector = loadConnectorDefinitions({ root: SYSTEM_ROOT }).find(
      (entry) => entry.name === 'folder-projects',
    );
    expect(connector).toBeDefined();
    expect(
      [...MEMBER_CONNECTION_STEPS].sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      (connector?.actions ?? [])
        .map((action) => `folder-projects.${action.name}`)
        .sort((a, b) => a.localeCompare(b)),
    );
  });

  it('finds such a step in a document, and none in another [AUTO-R81]', () => {
    expect(usesMemberConnection(WITH_STEP)).toBe(true);
    expect(usesMemberConnection(WITHOUT_STEP)).toBe(false);
    // A document the store could not have saved is not a reason to throw.
    expect(usesMemberConnection({} as never)).toBe(false);
  });
});

describe('who may name whom [AUTO-R80]', () => {
  it('lets a person name themselves, and an owner or admin name anyone [AUTO-R80]', () => {
    expect(
      mayNameMemberAs({ userId: 'user_mia', role: 'editor' }, 'user_mia'),
    ).toBe(true);
    expect(
      mayNameMemberAs({ userId: 'user_lena', role: 'admin' }, 'user_mia'),
    ).toBe(true);
    expect(
      mayNameMemberAs({ userId: 'user_otto', role: 'owner' }, 'user_mia'),
    ).toBe(true);
  });

  it('keeps every other role to themselves, a developer included [AUTO-R80]', () => {
    for (const role of ['developer', 'editor', 'member', 'disabled']) {
      expect(
        mayNameMemberAs({ userId: 'user_noah', role }, 'user_mia'),
        role,
      ).toBe(false);
    }
  });
});

describe('who a write or a run names is a person with a seat [AUTO-R81]', () => {
  const ask = (actor: string, member = 'user_mia') =>
    mayNameMember(queuedSql().sql, { organizationId: 'org_1', actor, member });

  it('reads a person from every spelling a definition write or a run uses [AUTO-R81]', async () => {
    await expect(ask('user_lena')).resolves.toBe(true);
    await expect(ask('user:user_lena')).resolves.toBe(true);
    await expect(ask('api-key:user_lena')).resolves.toBe(true);
    await expect(ask('user_mia')).resolves.toBe(true);
    await expect(ask('user_noah')).resolves.toBe(false);
  });

  it('lets a write that names no person name no one [AUTO-R81]', async () => {
    for (const actor of [
      'system:migration',
      'trigger:trg_1',
      'dispatch:proj_1',
      '',
    ]) {
      await expect(ask(actor), actor).resolves.toBe(false);
    }
    expect(findOrganizationMember).not.toHaveBeenCalled();
  });

  it('lets a person who left, or whose seat is disabled, name no one — not even themselves [AUTO-R81]', async () => {
    await expect(ask('user_gone', 'user_gone')).resolves.toBe(false);
    await expect(ask('user_dan', 'user_dan')).resolves.toBe(false);
  });

  it('asks the member table of the organization the write is in [AUTO-R81]', async () => {
    await mayNameMember(queuedSql().sql, {
      organizationId: 'org_9',
      actor: 'user_lena',
      member: 'user_mia',
    });
    expect(findOrganizationMember).toHaveBeenCalledWith(
      expect.anything(),
      'org_9',
      'user_lena',
    );
  });
});

describe('the member a trigger’s fixed input names [AUTO-R81]', () => {
  it('reads a name and trims it, and nothing else as a member [AUTO-R81]', () => {
    expect(memberNamedBy({ member: ' user_mia ' })).toBe('user_mia');
    for (const input of [
      null,
      undefined,
      'user_mia',
      [],
      {},
      { member: '' },
      { member: '   ' },
      { member: 7 },
      { member: ['user_mia'] },
    ]) {
      expect(memberNamedBy(input), JSON.stringify(input)).toBeNull();
    }
  });
});

describe('a trigger save that names a member whose connection a step uses [AUTO-R81]', () => {
  const save = (
    actor: string,
    next: unknown,
    previous: unknown = null,
    documents: unknown[] = [WITH_STEP],
  ) => {
    const { sql, queries } = queuedSql(
      documents.map((document) => ({ document })),
    );
    return triggerMemberRefusal(sql, {
      organizationId: 'org_1',
      name: 'clients-from-the-nas',
      actor,
      next,
      previous,
    }).then((refusal) => ({ refusal, queries }));
  };

  it('refuses a developer who names another member, in the rule’s words [AUTO-R81]', async () => {
    const { refusal } = await save('user_noah', { member: 'user_mia' });
    expect(refusal).toContain(OWN_CONNECTION_SENTENCE);
    expect(refusal).toContain('Only that member, or an owner or admin');
  });

  it('lets the member name themselves, and an owner or admin name them [AUTO-R81]', async () => {
    await expect(
      save('user_mia', { member: 'user_mia' }),
    ).resolves.toMatchObject({ refusal: null });
    await expect(
      save('user_lena', { member: 'user_mia' }),
    ).resolves.toMatchObject({ refusal: null });
    await expect(
      save('api-key:user_otto', { member: 'user_mia' }),
    ).resolves.toMatchObject({ refusal: null });
  });

  it('refuses a write that names no person, never allowing for want of one [AUTO-R81]', async () => {
    const { refusal } = await save('system:managed', { member: 'user_mia' });
    expect(refusal).not.toBeNull();
  });

  it('asks nothing of a save that leaves the member as it was, or names none [AUTO-R81]', async () => {
    const same = await save(
      'user_noah',
      { member: 'user_mia', baseFolder: '/B' },
      { member: 'user_mia', baseFolder: '/A' },
    );
    expect(same.refusal).toBeNull();
    expect(same.queries).toEqual([]);
    const none = await save(
      'user_noah',
      { baseFolder: '/A' },
      { member: 'user_mia' },
    );
    expect(none.refusal).toBeNull();
    expect(none.queries).toEqual([]);
    const cleared = await save('user_noah', null, { member: 'user_mia' });
    expect(cleared.refusal).toBeNull();
  });

  it('asks nothing of an automation with no such step — another automation’s `member` is its own business [AUTO-R81]', async () => {
    const { refusal } = await save('user_noah', { member: 'user_mia' }, null, [
      WITHOUT_STEP,
    ]);
    expect(refusal).toBeNull();
  });

  it('reads the newest version and the deployed one of this automation in this organization [AUTO-R81]', async () => {
    const { queries } = await save('user_lena', { member: 'user_mia' });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain('app.automations');
    expect(queries[0]?.text).toContain('app.automation_deployments');
    expect(queries[0]?.values).toContain('org_1');
    expect(queries[0]?.values).toContain('clients-from-the-nas');
  });

  it('finds the step in the deployed version when the newest has none [AUTO-R81]', async () => {
    const { refusal } = await save('user_noah', { member: 'user_mia' }, null, [
      WITHOUT_STEP,
      WITH_STEP,
    ]);
    expect(refusal).not.toBeNull();
  });
});

describe('who answers for the member a trigger names [AUTO-R81]', () => {
  const name = (
    actor: string,
    next: unknown,
    previous: unknown = null,
    recorded: string | null = null,
  ) =>
    triggerMemberNamer(queuedSql().sql, {
      organizationId: 'org_1',
      actor,
      next,
      previous,
      recorded,
    });

  it('records whoever saves a member the trigger did not name, even a person who may not name them [AUTO-R81]', async () => {
    // The save asks nothing of an automation with no step live, so a
    // developer's naming reaches the row; the run that follows asks who it was.
    await expect(
      name('user_noah', { member: 'user_ivy' }, { member: 'user_mia' }),
    ).resolves.toBe('user_noah');
    await expect(name('user_noah', { member: 'user_ivy' })).resolves.toBe(
      'user_noah',
    );
    await expect(
      name('api-key:user_lena', { member: 'user_mia' }),
    ).resolves.toBe('api-key:user_lena');
  });

  it('keeps the one who named the member when a person who may not name them saves it again [AUTO-R81]', async () => {
    await expect(
      name(
        'user_noah',
        { member: 'user_mia', baseFolder: '/B' },
        { member: 'user_mia', baseFolder: '/A' },
        'user_lena',
      ),
    ).resolves.toBe('user_lena');
    // Nobody was recorded for it: nobody still is.
    await expect(
      name('user_noah', { member: 'user_mia' }, { member: 'user_mia' }, null),
    ).resolves.toBeNull();
  });

  it('hands it to the member, or an owner or admin, who saves the same member again over one who may not name them [AUTO-R81]', async () => {
    for (const actor of ['user_mia', 'user_lena', 'api-key:user_otto']) {
      await expect(
        name(
          actor,
          { member: 'user_mia' },
          { member: 'user_mia' },
          'user_noah',
        ),
        actor,
      ).resolves.toBe(actor);
    }
  });

  it('keeps the one who named the member while they may still name them, whoever saves it again [AUTO-R81]', async () => {
    // Mia set her own pass up; an admin who only moves its schedule does not
    // become the one her connection depends on.
    for (const actor of ['user_lena', 'user_otto', 'user_noah']) {
      await expect(
        name(actor, { member: 'user_mia' }, { member: 'user_mia' }, 'user_mia'),
        actor,
      ).resolves.toBe('user_mia');
    }
    await expect(
      name(
        'user_otto',
        { member: 'user_mia' },
        { member: 'user_mia' },
        'api-key:user_lena',
      ),
    ).resolves.toBe('api-key:user_lena');
  });

  it('hands it over from one who can no longer name the member: a person who left, a disabled seat, a pseudonym [AUTO-R81]', async () => {
    for (const recorded of [
      'user_gone',
      'user_dan',
      'erased-user',
      'system:managed',
    ]) {
      await expect(
        name(
          'user_lena',
          { member: 'user_mia' },
          { member: 'user_mia' },
          recorded,
        ),
        recorded,
      ).resolves.toBe('user_lena');
    }
  });

  it('records no one for a trigger that names no member [AUTO-R81]', async () => {
    for (const next of [null, undefined, {}, { member: '  ' }, { member: 7 }]) {
      await expect(
        name('user_lena', next, { member: 'user_mia' }, 'user_lena'),
      ).resolves.toBeNull();
    }
  });

  it('asks the member table only to hand the member back, never for a new one [AUTO-R81]', async () => {
    await name('user_noah', { member: 'user_ivy' }, { member: 'user_mia' });
    expect(findOrganizationMember).not.toHaveBeenCalled();
    await name('user_mia', { member: 'user_mia' }, { member: 'user_mia' });
    expect(findOrganizationMember).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      'user_mia',
    );
  });
});

describe('a run opens a member’s own connection only if they, or an admin, set it up [CONN-R46]', () => {
  const run = (startedBy: string) => ({
    name: 'clients-from-the-nas',
    version: 3,
    startedBy,
  });
  /** What the trigger that started the run holds: the member its fixed input
   * names and who named them. By default Lena named Mia, as an Admin does
   * when she sets the automation up for her. */
  const TRIGGER_OF_LENA = [
    { input: { member: 'user_mia' }, namedBy: 'user_lena' },
  ];
  const may = (
    startedBy: string,
    author: string | null,
    member = 'user_mia',
    trigger: unknown[] = TRIGGER_OF_LENA,
  ) => {
    const { sql, queries } = queuedSql(
      author === null ? [] : [{ createdBy: author }],
      trigger,
    );
    return mayRunUseConnectionOf(sql, {
      organizationId: 'org_1',
      run: run(startedBy),
      member,
    }).then((allowed) => ({ allowed, queries }));
  };

  it('lends the connection to a schedule of a version the member saved, or an admin did [CONN-R46]', async () => {
    await expect(may('trigger:trg_1', 'user_mia')).resolves.toMatchObject({
      allowed: true,
    });
    await expect(may('trigger:trg_1', 'user_lena')).resolves.toMatchObject({
      allowed: true,
    });
    await expect(
      may('trigger:trg_1', 'api-key:user_otto'),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('refuses a version a developer saved for another member, the next run after the save [CONN-R46]', async () => {
    await expect(may('trigger:trg_1', 'user_noah')).resolves.toMatchObject({
      allowed: false,
    });
  });

  it('refuses a version nobody can be named for [CONN-R46]', async () => {
    for (const author of ['system:migration', 'user_gone', 'user_dan']) {
      await expect(may('trigger:trg_1', author), author).resolves.toMatchObject(
        { allowed: false },
      );
    }
    // No such version at all.
    await expect(may('trigger:trg_1', null)).resolves.toMatchObject({
      allowed: false,
    });
  });

  it('asks for the version this run is, in this organization [CONN-R46]', async () => {
    const { queries } = await may('trigger:trg_1', 'user_mia');
    expect(queries).toHaveLength(2);
    expect(queries[0]?.text).toContain('app.automations');
    expect(queries[0]?.values).toEqual(['org_1', 'clients-from-the-nas', 3]);
  });

  it('refuses a schedule whose member a developer named, though an admin saved the version that runs [CONN-R46]', async () => {
    // Lena saved version 1 for Mia. Noah saved a version without the step and
    // deployed it, named Ivy in the trigger (no live version had the step, so
    // the save asked nothing), then put Lena's version 1 live again: its
    // author vouches for Ivy, and the one who named Ivy does not.
    const named = [{ input: { member: 'user_ivy' }, namedBy: 'user_noah' }];
    await expect(
      may('trigger:trg_1', 'user_lena', 'user_ivy', named),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('lends it when the member, or an owner or admin, named the member in the trigger [CONN-R46]', async () => {
    for (const namedBy of [
      'user_mia',
      'user_lena',
      'user:user_otto',
      'api-key:user_lena',
    ]) {
      const named = [{ input: { member: 'user_mia' }, namedBy }];
      await expect(
        may('trigger:trg_1', 'user_lena', 'user_mia', named),
        namedBy,
      ).resolves.toMatchObject({ allowed: true });
    }
  });

  it('refuses a trigger whose member nobody can be named for [CONN-R46]', async () => {
    // A trigger saved before anyone was recorded, a person who left, one whose
    // seat is disabled, a pseudonym of an erasure and a platform write.
    for (const namedBy of [
      null,
      'user_gone',
      'user_dan',
      'erased-user',
      'system:managed',
    ]) {
      const named = [{ input: { member: 'user_mia' }, namedBy }];
      await expect(
        may('trigger:trg_1', 'user_lena', 'user_mia', named),
        String(namedBy),
      ).resolves.toMatchObject({ allowed: false });
    }
  });

  it('leaves a member the trigger does not name to the version’s author [CONN-R46]', async () => {
    // An Admin wrote the member into the document itself: the trigger's input
    // names someone else, or no one, and what it says of who named them is
    // about another member.
    for (const input of [{ member: 'user_otto' }, {}, null]) {
      const named = [{ input, namedBy: 'user_noah' }];
      await expect(
        may('trigger:trg_1', 'user_lena', 'user_mia', named),
      ).resolves.toMatchObject({ allowed: true });
    }
  });

  it('refuses when the trigger is gone, since nothing says who named the member [CONN-R46]', async () => {
    await expect(
      may('trigger:trg_1', 'user_lena', 'user_mia', []),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('asks for the trigger that started the run, in this organization, once the version is vouched for [CONN-R46]', async () => {
    const { queries } = await may('trigger:trg_7', 'user_lena');
    expect(queries).toHaveLength(2);
    expect(queries[1]?.text).toContain('app.automation_triggers');
    expect(queries[1]?.values).toEqual(['org_1', 'trg_7']);
    // A version nobody vouches for ends the question before the trigger's.
    const refused = await may('trigger:trg_7', 'user_noah');
    expect(refused.allowed).toBe(false);
    expect(refused.queries).toHaveLength(1);
  });

  it('asks nothing of a trigger for a run a person started [CONN-R46]', async () => {
    const { allowed, queries } = await may('user:user_mia', 'user_lena');
    expect(allowed).toBe(true);
    expect(queries).toHaveLength(1);
  });

  it('asks the person who started a run as well, because they chose its input [CONN-R46]', async () => {
    // Lena set the automation up for Mia. Noah starts it by hand and names
    // Mia in the input: the version is vouched for, the input is Noah's.
    await expect(may('user:user_noah', 'user_lena')).resolves.toMatchObject({
      allowed: false,
    });
    await expect(may('api-key:user_noah', 'user_lena')).resolves.toMatchObject({
      allowed: false,
    });
    await expect(may('user:user_mia', 'user_lena')).resolves.toMatchObject({
      allowed: true,
    });
    await expect(may('user:user_lena', 'user_lena')).resolves.toMatchObject({
      allowed: true,
    });
    // A bare id is the person too, as a builder that predates the prefix wrote it.
    await expect(may('user_lena', 'user_lena')).resolves.toMatchObject({
      allowed: true,
    });
  });

  it('refuses a person who started it before the version is read [CONN-R46]', async () => {
    const { allowed, queries } = await may('user:user_noah', 'user_noah');
    expect(allowed).toBe(false);
    expect(queries).toEqual([]);
  });

  describe('a step inside a subautomation answers for every document on the way [CONN-R46]', () => {
    /** Who saved each version, in the order they are asked: the run's own,
     * then each subautomation outermost first; then the trigger's row. */
    const through = (
      startedBy: string,
      authors: Array<string | null>,
      documents: Array<{ name: string; version: number }>,
      trigger: unknown[] = TRIGGER_OF_LENA,
    ) => {
      const { sql, queries } = queuedSql(
        ...authors.map((author) =>
          author === null ? [] : [{ createdBy: author }],
        ),
        trigger,
      );
      return mayRunUseConnectionOf(sql, {
        organizationId: 'org_1',
        run: run(startedBy),
        documents,
        member: 'user_mia',
      }).then((allowed) => ({ allowed, queries }));
    };
    const SHARED = { name: 'shared-sync', version: 9 };

    it('refuses a step a developer put in a subautomation, though an admin saved the version that runs [CONN-R46]', async () => {
      // Lena's "nightly" calls "shared-sync", and Noah saved its version 9 with
      // the step that names Mia: the version that runs vouches for Mia, the
      // document that holds the step does not.
      const { allowed } = await through(
        'trigger:trg_1',
        ['user_lena', 'user_noah'],
        [SHARED],
      );
      expect(allowed).toBe(false);
    });

    it('lends it when the member, or an admin, saved each document on the way [CONN-R46]', async () => {
      for (const inner of ['user_mia', 'user_lena', 'api-key:user_otto']) {
        const { allowed } = await through(
          'trigger:trg_1',
          ['user_lena', inner],
          [SHARED],
        );
        expect(allowed, inner).toBe(true);
      }
    });

    it('asks about every subautomation between the run and the step, and refuses one saved by someone who may not [CONN-R46]', async () => {
      const onTheWay = [
        { name: 'middle', version: 2 },
        { name: 'inner', version: 7 },
      ];
      // Noah saved the middle one, which hands the member to an admin's inner
      // one: the member reaches the step through his document.
      await expect(
        through(
          'trigger:trg_1',
          ['user_lena', 'user_noah', 'user_lena'],
          onTheWay,
        ),
      ).resolves.toMatchObject({ allowed: false });
      await expect(
        through(
          'trigger:trg_1',
          ['user_lena', 'user_lena', 'user_lena'],
          onTheWay,
        ),
      ).resolves.toMatchObject({ allowed: true });
    });

    it('asks for each version by its name, in this organization, in the order the run walked them [CONN-R46]', async () => {
      const { queries } = await through(
        'trigger:trg_1',
        ['user_lena', 'user_lena', 'user_lena'],
        [
          { name: 'middle', version: 2 },
          { name: 'inner', version: 7 },
        ],
      );
      expect(queries).toHaveLength(4);
      expect(queries[0]?.values).toEqual(['org_1', 'clients-from-the-nas', 3]);
      expect(queries[1]?.values).toEqual(['org_1', 'middle', 2]);
      expect(queries[2]?.values).toEqual(['org_1', 'inner', 7]);
      expect(queries[3]?.text).toContain('app.automation_triggers');
    });

    it('refuses a subautomation nobody can be named for, or one that is gone, before the trigger is asked [CONN-R46]', async () => {
      for (const inner of ['system:migration', 'user_gone', 'user_dan', null]) {
        const { allowed, queries } = await through(
          'trigger:trg_1',
          ['user_lena', inner],
          [SHARED],
        );
        expect(allowed, String(inner)).toBe(false);
        expect(queries, String(inner)).toHaveLength(2);
      }
    });

    it('asks the document of a run a person started as well [CONN-R46]', async () => {
      const { allowed, queries } = await through(
        'user:user_mia',
        ['user_lena', 'user_noah'],
        [SHARED],
      );
      expect(allowed).toBe(false);
      expect(queries).toHaveLength(2);
    });
  });

  it('lends nothing to a run the project’s dispatch started, or one that names no starter [CONN-R46]', async () => {
    for (const startedBy of ['dispatch:proj_1', '', 'carrier:pigeon']) {
      const { allowed, queries } = await may(startedBy, 'user_lena');
      expect(allowed, startedBy).toBe(false);
      expect(queries, startedBy).toEqual([]);
    }
  });
});
