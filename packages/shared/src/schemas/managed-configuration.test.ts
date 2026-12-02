import { describe, expect, it } from 'vitest';

import { AGENT_TOOL_CATALOG } from '../agent-tool-grants';
import {
  managedAgentToolsSchema,
  managedAutomationScheduleSchema,
  managedAgentModelSchema,
  managedAgentModelObservationSchema,
  managedPlatformResourceSchema,
  managedProjectDispatchObservationSchema,
  managedProjectDispatchSchema,
} from './managed-configuration';
import { PROJECT_AGENT_BINDINGS_MAX } from './projects';

describe('explicit managed review-context creation', () => {
  const resource = {
    kind: 'task-review-context',
    config: {
      projectId: 'project-a',
      taskId: '2045dc63-4934-40fc-89f8-f66b82a30152',
      reviewerAgentId: 'reviewer-a',
      enabled: true,
    },
  };
  it('keeps creation separate from the stored config and preserves adoption-only IDs', () => {
    expect(
      managedPlatformResourceSchema.parse({
        ...resource,
        createIfMissing: true,
      }),
    ).toEqual({ ...resource, createIfMissing: true });
    const adoption = {
      ...resource,
      config: { ...resource.config, taskId: 'existing-context' },
    };
    expect(managedPlatformResourceSchema.parse(adoption)).toEqual(adoption);
    expect(
      managedPlatformResourceSchema.safeParse({
        ...adoption,
        createIfMissing: true,
      }).success,
    ).toBe(false);
  });
  it.each([false, null, 'true', 1])(
    'refuses implicit or malformed creation policy %j',
    (createIfMissing) => {
      expect(
        managedPlatformResourceSchema.safeParse({
          ...resource,
          createIfMissing,
        }).success,
      ).toBe(false);
    },
  );
  it('does not accept task titles, caller IDs, permissions or creation policy inside config', () => {
    for (const extra of [
      { createIfMissing: true },
      { title: 'Caller title' },
      { createdBy: 'another-user' },
      { tools: ['task_start_agent'] },
    ])
      expect(
        managedPlatformResourceSchema.safeParse({
          ...resource,
          config: { ...resource.config, ...extra },
        }).success,
      ).toBe(false);
  });
});

describe('managed agent tool declarations', () => {
  const identity = { projectId: 'project-a', agentId: 'agent-a' };

  it('canonicalizes duplicate grants in catalog order, including project-only tools', () => {
    const tools = AGENT_TOOL_CATALOG.map((tool) => tool.name);
    expect(
      managedPlatformResourceSchema.parse({
        kind: 'agent-tools',
        config: {
          ...identity,
          tools: [...tools].reverse().concat(tools.slice(0, 1)),
        },
      }),
    ).toEqual({ kind: 'agent-tools', config: { ...identity, tools } });
    expect(managedAgentToolsSchema.parse({ ...identity, tools: [] })).toEqual({
      ...identity,
      tools: [],
    });
  });

  it.each([
    { tools: ['task_review', 'unknown_tool'] },
    { tools: ['generate_image'] },
    { tools: [' task_review '] },
    { tools: Array(PROJECT_AGENT_BINDINGS_MAX + 1).fill('task_get') },
    { tools: null },
    { tools: [], secrets: ['PRIVATE_TOKEN'] },
    { tools: [], instructions: 'replace unrelated text' },
    { tools: [], model: 'replace-runtime' },
    { tools: [], expectedUpdatedAt: 1 },
  ])(
    'rejects unknown, excessive or unowned configuration fields: %j',
    (fields) => {
      expect(
        managedAgentToolsSchema.safeParse({ ...identity, ...fields }).success,
      ).toBe(false);
    },
  );

  it('requires both explicit identities and the complete desired grant set', () => {
    for (const config of [
      { tools: [] },
      { ...identity },
      { ...identity, agentId: '', tools: [] },
    ])
      expect(managedAgentToolsSchema.safeParse(config).success).toBe(false);
  });
});

describe('managed schedule slot-wake opt-in (#4540)', () => {
  const schedule = {
    projectId: 'project-a',
    name: 'fleet/dispatch',
    cron: '*/30 * * * *',
    timezone: 'Europe/Zurich',
    enabled: true,
  };

  it('declares the opt-in as true, and the opt-out by leaving it out', () => {
    expect(
      managedAutomationScheduleSchema.parse({
        ...schedule,
        wakeOnSlotFreed: true,
      }),
    ).toEqual({ ...schedule, wakeOnSlotFreed: true });
    expect(managedAutomationScheduleSchema.parse(schedule)).toEqual(schedule);
  });

  it.each([false, 'true', 1, null])(
    'refuses %j, so a readback and its declaration always hash alike',
    (wakeOnSlotFreed) => {
      expect(
        managedAutomationScheduleSchema.safeParse({
          ...schedule,
          wakeOnSlotFreed,
        }).success,
      ).toBe(false);
    },
  );
});

describe('managed schedule declarations read as the platform stores them', () => {
  const rule = {
    projectId: 'project-a',
    name: 'reports/weekly',
    repeat: {
      frequency: 'weekly',
      interval: 1,
      weekdays: [5, 1, 5],
      times: ['17:00', '09:00'],
    },
    startDate: '2026-10-01',
    timezone: 'utc',
    enabled: true,
  };

  it('reads a repeat rule in its normal form, whatever order the file uses', () => {
    expect(managedAutomationScheduleSchema.parse(rule)).toEqual({
      ...rule,
      repeat: {
        frequency: 'weekly',
        interval: 1,
        weekdays: [1, 5],
        times: ['09:00', '17:00'],
      },
    });
  });

  it('keeps the zone the way the declaration spells it', () => {
    expect(managedAutomationScheduleSchema.parse(rule).timezone).toBe('utc');
  });

  it.each([' UTC', 'UTC ', '\tEurope/Zurich'])(
    'refuses the zone %j, which no stored zone would ever equal',
    (timezone) => {
      expect(
        managedAutomationScheduleSchema.safeParse({ ...rule, timezone })
          .success,
      ).toBe(false);
    },
  );
});

describe('managed agent model declarations', () => {
  const config = {
    projectId: 'project-a',
    agentId: 'agent-a',
    harness: 'codex',
    model: 'model-a',
    modelProvider: 'provider-a',
  };
  it('requires an explicit provider and preserves nullable legacy observations', () => {
    expect(
      managedPlatformResourceSchema.parse({ kind: 'agent-model', config }),
    ).toEqual({ kind: 'agent-model', config });
    expect(
      managedAgentModelSchema.parse({
        ...config,
        model: ' model-a ',
        modelProvider: ' provider-a ',
      }),
    ).toEqual(config);
    expect(
      managedAgentModelObservationSchema.parse({
        ...config,
        modelProvider: null,
      }).modelProvider,
    ).toBeNull();
    expect(
      managedAgentModelObservationSchema.parse({
        ...config,
        model: ' legacy ',
        modelProvider: ' legacy-provider ',
      }).model,
    ).toBe(' legacy ');
  });
  it.each([
    { modelProvider: undefined },
    { modelProvider: null },
    { modelProvider: '' },
    { modelProvider: ' ' },
    { model: ' ' },
    { harness: '' },
    { agentId: '' },
    { secrets: [] },
    { tools: [] },
    { instructions: 'overwrite' },
    { name: 'overwrite' },
  ])('rejects incomplete or unrelated fields %j', (fields) => {
    expect(
      managedAgentModelSchema.safeParse({ ...config, ...fields }).success,
    ).toBe(false);
  });
});

describe('managed project dispatch declarations read as the platform stores them', () => {
  const config = {
    projectId: 'project-a',
    enabled: false,
    agents: ['agent-a'],
    maxConcurrentRuns: 2,
    statuses: ['todo', 'backlog'],
    assignment: 'assigned',
  };
  const role = {
    key: 'manager',
    taskId: 'task-a',
    agentId: 'agent-a',
    cron: '0,30 * * * *',
    timezone: 'Europe/Zurich',
  };

  it('adds nothing a declaration leaves out, so it hashes as written', () => {
    expect(
      managedPlatformResourceSchema.parse({ kind: 'project-dispatch', config }),
    ).toEqual({ kind: 'project-dispatch', config });
  });

  it.each(['Etc/UTC', 'Europe/Kyiv', 'Asia/Kolkata', 'US/Eastern', 'utc'])(
    'keeps the standing role zone %j as spelled, which no engine rewrites',
    (timezone) => {
      expect(
        managedProjectDispatchSchema.parse({
          ...config,
          standingRoles: [{ ...role, timezone }],
        }).standingRoles?.[0]?.timezone,
      ).toBe(timezone);
    },
  );

  it('trims a standing role zone and refuses one no engine reads', () => {
    expect(
      managedProjectDispatchSchema.parse({
        ...config,
        standingRoles: [{ ...role, timezone: ' Europe/Zurich ' }],
      }).standingRoles?.[0]?.timezone,
    ).toBe('Europe/Zurich');
    for (const [timezone, code] of [
      ['Mars/Olympus', 'timezone.unknown'],
      ['  ', 'timezone.blank'],
    ]) {
      const parsed = managedProjectDispatchSchema.safeParse({
        ...config,
        standingRoles: [{ ...role, timezone }],
      });
      expect(parsed.error?.issues).toMatchObject([
        { path: ['standingRoles', 0, 'timezone'], params: { code } },
      ]);
    }
  });

  it.each([
    { projectId: undefined },
    { projectId: '' },
    { pool: ['agent-a'] },
    { enabled: 'false' },
  ])('refuses a missing identity or a field it does not know %j', (fields) => {
    expect(
      managedProjectDispatchSchema.safeParse({ ...config, ...fields }).success,
    ).toBe(false);
  });

  it('declares one agent on up to 500 runs, never more runs than the pool', () => {
    const fleet = {
      ...config,
      maxConcurrentRuns: 256,
      perAgentConcurrency: 256,
    };
    expect(
      managedPlatformResourceSchema.parse({
        kind: 'project-dispatch',
        config: fleet,
      }),
    ).toEqual({ kind: 'project-dispatch', config: fleet });
    expect(
      managedProjectDispatchSchema.safeParse({
        ...fleet,
        maxConcurrentRuns: 501,
        perAgentConcurrency: 1,
      }).success,
    ).toBe(false);
    expect(
      managedProjectDispatchSchema.safeParse({
        ...fleet,
        maxConcurrentRuns: 200,
      }).error?.issues,
    ).toMatchObject([{ path: ['perAgentConcurrency'] }]);
  });

  it('observes a stored dispatch whose agent holds more runs than the pool, as stored', () => {
    const stored = { ...config, maxConcurrentRuns: 2, perAgentConcurrency: 5 };
    expect(managedProjectDispatchSchema.safeParse(stored).success).toBe(false);
    expect(managedProjectDispatchObservationSchema.parse(stored)).toEqual(
      stored,
    );
    expect(
      managedProjectDispatchObservationSchema.safeParse({
        ...stored,
        quorum: 2,
      }).success,
    ).toBe(false);
  });
});

describe('managed project dispatch sources and reviewers', () => {
  const config = {
    projectId: 'development',
    enabled: true,
    agents: ['coder'],
    maxConcurrentRuns: 256,
    perAgentConcurrency: 256,
    statuses: ['todo'],
    assignment: 'pool',
  };

  it('reads a declaration without sources or reviewers exactly as written', () => {
    const parsed = managedProjectDispatchSchema.parse(config);
    expect(parsed).toEqual(config);
    expect('sources' in parsed).toBe(false);
    expect('reviewers' in parsed).toBe(false);
  });

  it('keeps the other boards and reviewers a declaration names, as written', () => {
    const served = {
      ...config,
      sources: [
        { projectId: 'tale' },
        {
          projectId: 'billing',
          statuses: ['backlog', 'todo'],
          labels: { include: ['ready'], exclude: ['blocked'] },
        },
      ],
      reviewers: ['reviewer'],
    };
    expect(
      managedPlatformResourceSchema.parse({
        kind: 'project-dispatch',
        config: served,
      }),
    ).toEqual({ kind: 'project-dispatch', config: served });
  });

  it('refuses its own project, a project named twice and more than 20 sources', () => {
    expect(
      managedProjectDispatchSchema.safeParse({
        ...config,
        sources: [{ projectId: 'development' }],
      }).error?.issues,
    ).toMatchObject([{ path: ['sources', 0, 'projectId'] }]);
    expect(
      managedProjectDispatchSchema.safeParse({
        ...config,
        sources: [{ projectId: 'tale' }, { projectId: 'tale' }],
      }).success,
    ).toBe(false);
    expect(
      managedProjectDispatchSchema.safeParse({
        ...config,
        sources: Array.from({ length: 21 }, (_, index) => ({
          projectId: `board-${index}`,
        })),
      }).success,
    ).toBe(false);
  });

  it('refuses a reviewer named twice, an unknown field and an empty column list', () => {
    for (const fields of [
      { reviewers: ['reviewer', 'reviewer'] },
      { sources: [{ projectId: 'tale', pool: ['coder'] }] },
      { sources: [{ projectId: 'tale', statuses: [] }] },
      { sources: [{ projectId: 'tale', statuses: ['done'] }] },
    ]) {
      expect(
        managedProjectDispatchSchema.safeParse({ ...config, ...fields })
          .success,
      ).toBe(false);
    }
  });
  it('keeps a board’s run limit, weight and credentials as written, the limit within the pool’s [TASK-R88] [TASK-R89] [TASK-R90]', () => {
    const shared = {
      ...config,
      maxConcurrentRuns: 6,
      perAgentConcurrency: 6,
      sources: [
        {
          projectId: 'billing',
          maxConcurrentRuns: 2,
          weight: 3,
          connectorCredentials: { forgejo: 'billing-coder' },
        },
        { projectId: 'tale' },
      ],
    };
    expect(managedProjectDispatchSchema.parse(shared)).toEqual(shared);
    expect(
      managedProjectDispatchSchema.safeParse({
        ...shared,
        sources: [{ projectId: 'billing', maxConcurrentRuns: 7 }],
      }).error?.issues,
    ).toMatchObject([{ path: ['sources', 0, 'maxConcurrentRuns'] }]);
    for (const source of [
      { projectId: 'billing', maxConcurrentRuns: 0 },
      { projectId: 'billing', weight: 0 },
      { projectId: 'billing', weight: 101 },
      { projectId: 'billing', weight: 1.5 },
      { projectId: 'billing', connectorCredentials: { forgejo: '' } },
    ]) {
      expect(
        managedProjectDispatchSchema.safeParse({ ...shared, sources: [source] })
          .success,
      ).toBe(false);
    }
  });
});
