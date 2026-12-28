// @vitest-environment node

/**
 * The project cascade delete asks the documents domain's pre-walk before it
 * writes anything. Before this test the cascade UPDATE expired every
 * document in the project with no record or hold check — the one delete
 * door that skipped the guard trash, hard delete and the folder cascade all
 * apply — and the retention sweep then purged the retained approved
 * snapshots. This pins: a protected record refuses the whole cascade before
 * any write, names the records, and a detach (which destroys nothing) is
 * untouched by the guard.
 */

import type { TransactionSql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAuditLog } from '../audit_logs/service.ts';
import { scheduleAgentWorkspaceRetirement } from '../sandbox/retirement-schedule.ts';
import {
  cancelAgentRunsElsewhereInTx,
  retireTasksInTx,
} from '../tasks/retire.ts';
import { clearAgentAssignmentsInTx } from '../tasks/unassign.ts';
import { deleteProject, ProjectError } from './service.ts';

vi.mock('../audit_logs/service.ts', () => ({ createAuditLog: vi.fn() }));
// The task retirement walk is the tasks domain's own (pinned by
// retire.test.ts); here it is a seam, so this file proves the project door
// hands it EVERY task of the project before the row goes.
vi.mock('../tasks/retire.ts', () => ({
  retireTasksInTx: vi
    .fn()
    .mockResolvedValue({ cancelledRunCount: 0, releasedRefs: [] }),
  cancelAgentRunsElsewhereInTx: vi.fn().mockResolvedValue(0),
}));
vi.mock('../tasks/unassign.ts', () => ({
  clearAgentAssignmentsInTx: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../sandbox/retirement-schedule.ts', () => ({
  scheduleAgentWorkspaceRetirement: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../events/emit.ts', () => ({ emitEvent: vi.fn() }));
// The documents domain imports this one back; a factory without
// `importOriginal` keeps the cycle out of the test. The predicate below is a
// LOCAL re-implementation, so this file proves the cascade's wiring (pre-walk
// before any write, the refusal codes, the detach exemption) — NOT the real
// `recordTrashRefusalFromJson`; that one is pinned by its own unit tests and
// exercised end-to-end by the integration check's approved-record probe.
vi.mock('../documents/service.ts', () => ({
  recordTrashRefusalFromJson: (record: Record<string, unknown> | null) => {
    if (record === null) return null;
    if (record.state === 'in_review') return 'in_review';
    if (record.state === 'approved') return 'approved';
    return Array.isArray(record.approvedVersions) &&
      record.approvedVersions.length > 0
      ? 'retained_history'
      : null;
  },
}));

interface Statement {
  text: string;
  values: unknown[];
}

const PROJECT = {
  id: 'project-1',
  organizationId: 'org_1',
  name: 'Q2 Sales',
  teamId: null,
  sharedWithTeamIds: [] as string[],
  createdBy: 'user-1',
};

interface DocRow {
  id: string;
  title: string | null;
  record: Record<string, unknown> | null;
  createdBy: string | null;
}

function fakeTx(
  docs: DocRow[],
  taskIds: string[] = [],
  boundAutomations: string[] = [],
  agentIds: string[] = [],
): {
  tx: TransactionSql;
  statements: Statement[];
} {
  const statements: Statement[] = [];
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    if (text.includes('FROM app.projects WHERE id = ?')) {
      return Promise.resolve([PROJECT]);
    }
    if (text.includes('FROM app.automation_project_bindings')) {
      return Promise.resolve(
        boundAutomations.map((automationName) => ({ automationName })),
      );
    }
    if (text.startsWith('SELECT id FROM app.tasks')) {
      return Promise.resolve(taskIds.map((id) => ({ id })));
    }
    if (text.startsWith('SELECT id FROM app.project_agents')) {
      return Promise.resolve(agentIds.map((id) => ({ id })));
    }
    if (text.includes('FROM app.documents')) {
      return Promise.resolve(docs);
    }
    if (text.startsWith('UPDATE app.documents')) {
      return Promise.resolve(docs.map((doc) => ({ id: doc.id })));
    }
    return Promise.resolve([]);
  };
  const tx = Object.assign(run, {
    unsafe: (text: string) => text,
  }) as unknown as TransactionSql;
  return { tx, statements };
}

const auth = {
  organizationId: 'org_1',
  userId: 'user-1',
  email: 'user@example.com',
  role: 'admin',
  teamIds: [] as string[],
};

const writes = (statements: Statement[]): Statement[] =>
  statements.filter((s) => /^(UPDATE|DELETE|INSERT)/.test(s.text));

afterEach(() => {
  vi.clearAllMocks();
});

describe('deleteProject (cascade)', () => {
  it('refuses a project an automation is installed in as a 409 naming the automations, before any write [PROJ-R14]', async () => {
    const { tx, statements } = fakeTx([], [], ['ops/door', 'vat/return']);
    await expect(
      deleteProject(tx, auth, {
        projectId: 'project-1',
        mode: 'cascade',
        confirmPhrase: 'Q2 Sales',
      }),
    ).rejects.toMatchObject({
      code: 'PROJECT_HAS_BOUND_AUTOMATIONS',
      status: 409,
      data: { automations: ['ops/door', 'vat/return'] },
    });
    expect(writes(statements)).toEqual([]);
  });

  it('refuses the whole cascade before any write when a record is protected [PROJ-R15]', async () => {
    const { tx, statements } = fakeTx([
      { id: 'doc-a', title: 'plain.txt', record: null, createdBy: 'user-1' },
      {
        id: 'doc-b',
        title: 'SOP-7.pdf',
        record: { state: 'approved', version: 2, approvedVersions: [{}] },
        createdBy: 'user-2',
      },
      {
        id: 'doc-c',
        title: null,
        record: { state: 'draft', version: 2, approvedVersions: [{}] },
        createdBy: 'user-2',
      },
    ]);
    const attempt = deleteProject(tx, auth, {
      projectId: 'project-1',
      mode: 'cascade',
      confirmPhrase: 'q2 sales',
    });
    await expect(attempt).rejects.toMatchObject({
      code: 'PROJECT_HAS_PROTECTED_RECORDS',
      status: 409,
      data: { documents: ['SOP-7.pdf', 'doc-c'] },
    });
    await expect(attempt).rejects.toBeInstanceOf(ProjectError);
    expect(writes(statements)).toEqual([]);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('expires the documents once every record passes the guard', async () => {
    const { tx, statements } = fakeTx([
      { id: 'doc-a', title: 'plain.txt', record: null, createdBy: 'user-1' },
      {
        id: 'doc-d',
        title: 'first-draft.md',
        record: { state: 'draft', version: 1, approvedVersions: [] },
        createdBy: 'user-1',
      },
    ]);
    const result = await deleteProject(tx, auth, {
      projectId: 'project-1',
      mode: 'cascade',
      confirmPhrase: 'Q2 Sales',
    });
    expect(result.cascadedDocCount).toBe(2);
    const cascade = statements.find((s) =>
      s.text.startsWith(
        "UPDATE app.documents SET project_id = NULL, lifecycle_status = 'expired'",
      ),
    );
    expect(cascade).toBeDefined();
    // The pre-walk ran BEFORE the cascade write.
    const walkAt = statements.findIndex((s) =>
      s.text.startsWith('SELECT id, title, record, created_by'),
    );
    expect(walkAt).toBeGreaterThanOrEqual(0);
    expect(walkAt).toBeLessThan(statements.indexOf(cascade as Statement));
    expect(createAuditLog).toHaveBeenCalledTimes(1);
  });

  // A project filled from a server folder: its sync row names the project and
  // goes with the project's row (a foreign key, migration 0242), and its files
  // are the project's documents like any other. The delete hands them to its
  // mode with the rest, writes nothing to the sync, and has no server to ask.
  it.each(['detach', 'cascade'] as const)(
    'treats a synced project’s files as any other and writes nothing of its own to the sync (%s) [PROJ-R30]',
    async (mode) => {
      const { tx, statements } = fakeTx([
        { id: 'doc-up', title: 'notes.md', record: null, createdBy: 'user-1' },
        {
          id: 'doc-sync',
          title: 'offer.pdf',
          record: null,
          createdBy: 'user-2',
        },
      ]);
      const result = await deleteProject(tx, auth, {
        projectId: 'project-1',
        mode,
        confirmPhrase: 'Q2 Sales',
      });

      expect(result.detachedDocCount + result.cascadedDocCount).toBe(2);
      // One statement moves every document of the project, whoever or
      // whatever made it: no source or sync predicate sets a mirror apart.
      const moves = statements.filter((s) =>
        s.text.startsWith('UPDATE app.documents'),
      );
      expect(moves).toHaveLength(1);
      expect(moves[0]?.text).not.toMatch(/source_provider|sync/i);
      // The sync goes with the project's row, which is deleted once.
      expect(
        statements.filter((s) =>
          /webdav_sync_configs|sync_config/.test(s.text),
        ),
      ).toEqual([]);
      expect(
        statements.filter((s) => s.text.startsWith('DELETE FROM app.projects')),
      ).toHaveLength(1);
    },
  );

  it.each(['detach', 'cascade'] as const)(
    'retires every task of the project through the tasks walk before the row goes (%s) [PROJ-R16]',
    async (mode) => {
      const { tx, statements } = fakeTx([], ['task-1', 'task-2']);
      await deleteProject(tx, auth, {
        projectId: 'project-1',
        mode,
        confirmPhrase: 'Q2 Sales',
      });
      expect(retireTasksInTx).toHaveBeenCalledTimes(1);
      expect(retireTasksInTx).toHaveBeenCalledWith(tx, {
        organizationId: 'org_1',
        projectId: 'project-1',
        taskIds: ['task-1', 'task-2'],
        closedReason: 'project_deleted',
      });
      // The task ids are read, and the walk runs, BEFORE the project row is
      // deleted — after it the FK cascade would already have taken them.
      const taskRead = statements.findIndex((s) =>
        s.text.startsWith('SELECT id FROM app.tasks'),
      );
      const projectDelete = statements.findIndex((s) =>
        s.text.startsWith('DELETE FROM app.projects'),
      );
      expect(taskRead).toBeGreaterThanOrEqual(0);
      expect(taskRead).toBeLessThan(projectDelete);
      expect(createAuditLog).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createAuditLog).mock.calls[0]?.[1]).toMatchObject({
        metadata: { deletedTaskCount: 2, cancelledRunCount: 0 },
      });
    },
  );

  it.each(['detach', 'cascade'] as const)(
    "queues its agents' workspaces for deletion before the row takes the agents with it (%s)",
    async (mode) => {
      const { tx, statements } = fakeTx([], [], [], ['agent-1', 'agent-2']);
      await deleteProject(tx, auth, {
        projectId: 'project-1',
        mode,
        confirmPhrase: 'Q2 Sales',
      });
      expect(scheduleAgentWorkspaceRetirement).toHaveBeenCalledWith(tx, {
        organizationId: 'org_1',
        agentIds: ['agent-1', 'agent-2'],
      });
      const agentRead = statements.findIndex((s) =>
        s.text.startsWith('SELECT id FROM app.project_agents'),
      );
      expect(agentRead).toBeGreaterThanOrEqual(0);
      expect(agentRead).toBeLessThan(
        statements.findIndex((s) =>
          s.text.startsWith('DELETE FROM app.projects'),
        ),
      );
    },
  );

  it.each(['detach', 'cascade'] as const)(
    'stops its agents’ runs on the boards its dispatch served, and takes them off those cards (%s) [PROJ-R16]',
    async (mode) => {
      vi.mocked(cancelAgentRunsElsewhereInTx).mockResolvedValueOnce(1);
      const { tx } = fakeTx([], [], [], ['agent-1', 'agent-2']);
      await deleteProject(tx, auth, {
        projectId: 'project-1',
        mode,
        confirmPhrase: 'Q2 Sales',
      });
      expect(cancelAgentRunsElsewhereInTx).toHaveBeenCalledWith(tx, {
        organizationId: 'org_1',
        projectId: 'project-1',
        agentIds: ['agent-1', 'agent-2'],
      });
      for (const agentId of ['agent-1', 'agent-2']) {
        expect(clearAgentAssignmentsInTx).toHaveBeenCalledWith(tx, {
          organizationId: 'org_1',
          agentId,
          actorId: 'user-1',
          exceptProjectId: 'project-1',
        });
      }
      expect(vi.mocked(createAuditLog).mock.calls[0]?.[1]).toMatchObject({
        metadata: { cancelledRunCount: 1 },
      });
    },
  );

  it('leaves a detach alone — nothing is destroyed, so nothing is guarded [PROJ-R15]', async () => {
    const { tx, statements } = fakeTx([
      {
        id: 'doc-b',
        title: 'SOP-7.pdf',
        record: { state: 'approved', version: 2, approvedVersions: [{}] },
        createdBy: 'user-2',
      },
    ]);
    const result = await deleteProject(tx, auth, {
      projectId: 'project-1',
      mode: 'detach',
    });
    expect(result.detachedDocCount).toBe(1);
    // The released document ids ride back so the door can re-stamp their
    // corpus scope off the dead project id (`syncRagDocumentScopes`); a
    // scope-only move never re-embeds, so nothing else heals it.
    expect(result.detachedDocIds).toEqual(['doc-b']);
    expect(
      statements.some((s) => s.text.startsWith('SELECT id, title, record')),
    ).toBe(false);
    expect(
      statements.some((s) =>
        s.text.startsWith('UPDATE app.documents SET project_id = NULL WHERE'),
      ),
    ).toBe(true);
  });
});
