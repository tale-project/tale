// @vitest-environment node

/**
 * The custodian filter of the document and chat sweeps lives in SQL, on
 * every pass. Skipping held rows in JS after `LIMIT` starved the sweep: once
 * an org held more than a batch of trashed rows, the same held rows were
 * re-selected every night and the unheld rows behind them were never
 * reached — retention quietly under-deleted forever. The double reads the
 * statements the sweep issues (fragments inlined) and checks that the
 * filter is part of the candidate query, that a creator-less row stays a
 * candidate, and that what the query answers is what gets purged.
 */

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { releaseRefs } from '../knowledge/release.ts';
import { sweepOrgPhase2 } from './service.ts';

vi.mock('../../lib/org-config.ts', () => ({
  readGovernancePolicyForOrg: vi.fn(() => Promise.resolve(null)),
  resolveOrgSlug: vi.fn(() => Promise.resolve('acme')),
}));
vi.mock('../knowledge/release.ts', () => ({
  releaseRefs: vi.fn(() => Promise.resolve({ failures: [] })),
}));
vi.mock('../legal_holds/service.ts', () => ({ loadActiveHolds: vi.fn() }));
vi.mock('../audit_logs/service.ts', () => ({ createAuditLog: vi.fn() }));
vi.mock('../tts/service.ts', () => ({ cascadeDeleteThreadTtsChunks: vi.fn() }));

interface Statement {
  text: string;
  values: unknown[];
}

const FRAGMENT = Symbol('fragment');

interface Fragment {
  [FRAGMENT]: true;
  text: string;
  values: unknown[];
}

function isFragment(value: unknown): value is Fragment {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { [FRAGMENT]?: true })[FRAGMENT] === true
  );
}

/**
 * A recorder that inlines nested `sql\`…\`` fragments the way postgres.js
 * does, so the recorded text is the statement Postgres would see. Answers
 * the documents pass-A flip and pass-B candidate query from the script;
 * everything else answers no rows.
 */
function fakeSweep(script: {
  /** The ids the documents pass-A expiry flip RETURNs (default: none). */
  documentsPassA?: { id: string }[];
  documentsPassB: {
    id: string;
    fileRef: string | null;
    historyFiles: string[];
  }[];
  auditCandidates?: {
    id: string;
    actorId: string | null;
    resourceType: string;
    resourceId: string | null;
    ts: number;
  }[];
  /** The chat threads the chat-history pass B purges (default: none). */
  chatPassB?: { threadId: string }[];
  /** The files the temp-file candidate query answers, for either source
   * (default: none). */
  tempFiles?: { id: string; storageRef: string }[];
}): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = '';
    const flat: unknown[] = [];
    strings.forEach((part, index) => {
      text += part;
      if (index >= values.length) return;
      const value = values[index];
      if (isFragment(value)) {
        text += value.text;
        flat.push(...value.values);
      } else {
        text += '?';
        flat.push(value);
      }
    });
    text = text.replace(/\s+/g, ' ').trim();
    statements.push({ text, values: flat });
    const rows =
      text.startsWith('SELECT id, file_ref') &&
      text.includes('FROM app.documents')
        ? script.documentsPassB
        : text.startsWith(
              "UPDATE app.documents SET lifecycle_status = 'expired'",
            )
          ? (script.documentsPassA ?? [])
          : text.startsWith('SELECT id, actor_id') &&
              text.includes('FROM app.audit_logs')
            ? (script.auditCandidates ?? [])
            : text.startsWith('SELECT tm.thread_id AS "threadId"') &&
                text.includes("tm.status IN ('trashed', 'expired')")
              ? (script.chatPassB ?? [])
              : text.startsWith(
                    'SELECT id, storage_ref AS "storageRef" FROM app.file_metadata',
                  )
                ? (script.tempFiles ?? [])
                : [];
    const fragment: Fragment = { [FRAGMENT]: true, text, values: flat };
    return Object.assign(Promise.resolve(rows), fragment);
  };
  tag.begin = (callback: (tx: typeof tag) => unknown): unknown => callback(tag);
  tag.unsafe = (text: string): Fragment => ({
    [FRAGMENT]: true,
    text,
    values: [],
  });
  tag.json = (value: unknown): unknown => value;
  return { sql: tag as unknown as Sql, statements };
}

const org = {
  organizationId: 'org_1',
  config: {
    documentsEnabled: true,
    documentsRetentionDays: 30,
    chatHistoryEnabled: true,
    chatHistoryRetentionDays: 30,
    deletionGraceDays: 7,
  },
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('sweepOrgPhase2 — custodian holds', () => {
  it('filters held creators and owners in SQL on every pass, keeping creator-less rows as candidates [RETAIN-R1]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(fake.sql, org, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    const documentsPassA = fake.statements.find(
      (s) =>
        s.text.startsWith(
          "UPDATE app.documents SET lifecycle_status = 'expired'",
        ) && s.text.includes('lifecycle_status IS NULL'),
    );
    const documentsPassB = fake.statements.find(
      (s) =>
        s.text.startsWith('SELECT id, file_ref') &&
        s.text.includes("lifecycle_status IN ('trashed', 'expired')"),
    );
    expect(documentsPassA?.text).toContain(
      'created_by IS NULL OR created_by <> ALL(?)',
    );
    expect(documentsPassB?.text).toContain(
      'created_by IS NULL OR created_by <> ALL(?)',
    );
    expect(documentsPassB?.values).toContainEqual(['held-user']);

    const chatPasses = fake.statements.filter(
      (s) =>
        s.text.includes('FROM app.thread_metadata tm') &&
        s.text.includes("tm.chat_type = 'chat'"),
    );
    expect(chatPasses).toHaveLength(2);
    for (const pass of chatPasses) {
      expect(pass.text).toContain('tm.user_id <> ALL(?)');
      expect(pass.values).toContainEqual(['held-user']);
    }
  });

  it('retires the knowledge-entry chains of the documents the expiry flip hides, in the same transaction [RETAIN-R9]', async () => {
    // Pass A has no source filter: a knowledge entry's backing document
    // (lifecycle NULL, created by the entry author) is a candidate like any
    // other. Hiding it must retire its chain at once, or the entry stays
    // listed, counted and served to the agent leg for the whole grace
    // window while the retrievability filter keeps its corpus rows dark.
    const fake = fakeSweep({
      documentsPassA: [{ id: 'doc-expired-1' }, { id: 'doc-expired-2' }],
      documentsPassB: [],
    });

    const stats = await sweepOrgPhase2(fake.sql, org, {
      orgHeld: false,
      userMembershipIds: new Set(),
    });

    expect(stats.documents).toBe(2);
    const flipAt = fake.statements.findIndex((s) =>
      s.text.startsWith(
        "UPDATE app.documents SET lifecycle_status = 'expired'",
      ),
    );
    const retireAt = fake.statements.findIndex((s) =>
      s.text.startsWith('UPDATE app.knowledge_entries SET deleted_at_ms = ?'),
    );
    expect(flipAt).toBeGreaterThanOrEqual(0);
    expect(retireAt).toBe(flipAt + 1);
    expect(fake.statements[retireAt]?.text).toContain(
      'document_id = ANY(?) AND deleted_at_ms IS NULL',
    );
    expect(fake.statements[retireAt]?.values).toEqual([
      expect.any(Number),
      'org_1',
      ['doc-expired-1', 'doc-expired-2'],
    ]);
  });

  it('issues no chain retire when the expiry flip hides nothing', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(fake.sql, org, {
      orgHeld: false,
      userMembershipIds: new Set(),
    });

    expect(
      fake.statements.some((s) =>
        s.text.startsWith('UPDATE app.knowledge_entries SET deleted_at_ms'),
      ),
    ).toBe(false);
  });

  it('purges every candidate the query answers — the query is the filter', async () => {
    const fake = fakeSweep({
      documentsPassB: [
        { id: 'doc-unheld', fileRef: 's3:acme/unheld', historyFiles: [] },
      ],
    });

    const stats = await sweepOrgPhase2(fake.sql, org, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    expect(stats.documents).toBe(1);
    expect(releaseRefs).toHaveBeenCalledTimes(1);
    const purge = fake.statements.find(
      (s) => s.text === 'DELETE FROM app.documents WHERE id = ?',
    );
    expect(purge?.values).toEqual(['doc-unheld']);
  });
});

describe('sweepOrgPhase2 — sandbox provenance ledgers', () => {
  // Both tables are append-only per agent turn (tool calls carry the acting
  // user) and had no sweep at all; they ride the audit-log window because
  // that is what the writers call them and where the settle copies their
  // substance.
  const auditOrg = {
    organizationId: 'org_1',
    config: {
      auditLogEnabled: true,
      auditLogRetentionDays: 365,
      deletionGraceDays: 7,
    },
  };
  const DAY_MS = 24 * 60 * 60 * 1000;

  it('deletes aged rows of both ledgers under the audit window, skipping held actors in SQL [RETAIN-R1]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });
    const before = Date.now();

    await sweepOrgPhase2(fake.sql, auditOrg, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    const toolCalls = fake.statements.find((s) =>
      s.text.startsWith('DELETE FROM app.sandbox_tool_calls'),
    );
    expect(toolCalls?.text).toContain('WHERE org_id = ? AND created_at_ms < ?');
    expect(toolCalls?.text).toContain('user_id IS NULL OR user_id <> ALL(?)');
    expect(toolCalls?.values).toContainEqual(['held-user']);
    // The audit window carries no deletion grace: exactly days × DAY_MS.
    const cutoff = toolCalls?.values[1];
    expect(typeof cutoff).toBe('number');
    expect(cutoff as number).toBeGreaterThanOrEqual(before - 365 * DAY_MS);
    expect(cutoff as number).toBeLessThanOrEqual(Date.now() - 365 * DAY_MS);

    const credentials = fake.statements.find((s) =>
      s.text.startsWith('DELETE FROM app.sandbox_credential_access'),
    );
    expect(credentials?.text).toContain(
      'WHERE org_id = ? AND fetched_at_ms < ?',
    );
    expect(credentials?.values.slice(0, 2)).toEqual(['org_1', cutoff]);
  });

  it('leaves both ledgers alone when the audit-log category is off [RETAIN-R3]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(
      fake.sql,
      { organizationId: 'org_1', config: { auditLogEnabled: false } },
      { orgHeld: false, userMembershipIds: new Set() },
    );

    expect(fake.statements.some((s) => s.text.includes('app.sandbox_'))).toBe(
      false,
    );
  });
});

describe('sweepOrgPhase2 — audit-log prefix walk under a custodian hold [RETAIN-R1]', () => {
  // The chain is prefix-only: the walk deletes oldest-first and stops at the
  // first row a held custodian owns. A custodian owns a row when they acted
  // (actor_id) AND when they were acted upon (resource_type 'user',
  // resource_id) — the same two-sided definition the erasure scrub uses —
  // so the rows recording what was done TO the custodian (a role change,
  // an erasure denial, the hold itself) survive the window too.
  const auditOrg = {
    organizationId: 'org_1',
    config: {
      auditLogEnabled: true,
      auditLogRetentionDays: 365,
      deletionGraceDays: 0,
    },
  };

  it('stops at a row ABOUT the held user, not only at one BY them', async () => {
    const fake = fakeSweep({
      documentsPassB: [],
      auditCandidates: [
        {
          id: 'a1',
          actorId: 'other',
          resourceType: 'document',
          resourceId: 'd1',
          ts: 1,
        },
        {
          id: 'a2',
          actorId: 'admin',
          resourceType: 'user',
          resourceId: 'held-user',
          ts: 2,
        },
        {
          id: 'a3',
          actorId: 'other',
          resourceType: 'document',
          resourceId: 'd2',
          ts: 3,
        },
      ],
    });

    const stats = await sweepOrgPhase2(fake.sql, auditOrg, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    const purge = fake.statements.find((s) =>
      s.text.startsWith('DELETE FROM app.audit_logs'),
    );
    // `sql(prefix)` is a fragment, so the ids land inline in the text.
    expect(purge?.text).toBe(
      'DELETE FROM app.audit_logs WHERE id IN a1 RETURNING id',
    );
    expect(stats.auditLogs).toBe(0); // the fake answers no rows to the DELETE
  });

  it('still stops at a row BY the held user', async () => {
    const fake = fakeSweep({
      documentsPassB: [],
      auditCandidates: [
        {
          id: 'a1',
          actorId: 'other',
          resourceType: 'document',
          resourceId: null,
          ts: 1,
        },
        {
          id: 'a2',
          actorId: 'held-user',
          resourceType: 'document',
          resourceId: null,
          ts: 2,
        },
      ],
    });

    await sweepOrgPhase2(fake.sql, auditOrg, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    const purge = fake.statements.find((s) =>
      s.text.startsWith('DELETE FROM app.audit_logs'),
    );
    expect(purge?.text).toBe(
      'DELETE FROM app.audit_logs WHERE id IN a1 RETURNING id',
    );
  });
});

describe('sweepOrgPhase2 — temp files and the chats that hold them', () => {
  // The ticket's setting: both temp-file cleanups at one week, chat history
  // kept for a month. Whether a file is a chat's is decided in the candidate
  // query itself, so what the double records is the whole of the rule's SQL;
  // the rows it keeps and deletes are proven on a real database
  // (`chat-files.integration.ts`).
  const tempOrg = {
    organizationId: 'org_1',
    config: {
      userTempEnabled: true,
      userTempRetentionHours: 168,
      agentTempEnabled: true,
      agentTempRetentionHours: 168,
      chatHistoryEnabled: true,
      chatHistoryRetentionDays: 30,
      deletionGraceDays: 7,
    },
  };
  const NOTHING_HELD = { orgHeld: false, userMembershipIds: new Set<string>() };
  /** Whitespace, and where it falls around a parenthesis, is not the SQL's meaning. */
  const compact = (text: string): string => text.replace(/\s+/g, '');
  const candidateQueries = (statements: Statement[]) =>
    statements.filter((s) =>
      s.text.startsWith(
        'SELECT id, storage_ref AS "storageRef" FROM app.file_metadata',
      ),
    );

  it('leaves a file in a chat that still exists out of the candidates of both sources, whatever its age [RETAIN-R10]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(fake.sql, tempOrg, NOTHING_HELD);

    const queries = candidateQueries(fake.statements);
    expect(
      queries.map((query) =>
        query.values.find((value) => value === 'user' || value === 'agent'),
      ),
    ).toEqual(['user', 'agent']);
    for (const query of queries) {
      // The exemption is part of the candidate query, ahead of its LIMIT: a
      // batch of files a chat holds can never fill the batch and starve the
      // loose files behind it, as a filter in JS after the read would.
      const text = compact(query.text);
      const exemption = compact(
        'AND NOT EXISTS (SELECT 1 FROM app.thread_metadata chat WHERE chat.thread_id = fm.thread_id AND chat.org_id = fm.org_id)',
      );
      expect(text).toContain(exemption);
      expect(text.indexOf(exemption)).toBeLessThan(text.indexOf('LIMIT'));
    }
  });

  it('asks whether the chat exists, never what kind it is: the app writes its chats as direct, the chat-history sweep lists chat [RETAIN-R10]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(fake.sql, tempOrg, NOTHING_HELD);

    for (const query of candidateQueries(fake.statements)) {
      // A task run's transcript and a task's discussion are threads with no
      // chat row, so they are not exempt; a chat is exempt whatever it was
      // created as.
      expect(query.text).not.toMatch(/\bkind\b|chat_type|app\.threads\b/);
      expect(query.text).toContain('app.thread_metadata');
    }
  });

  it('keeps the custodian filter on both candidate queries beside the chat exemption [RETAIN-R1]', async () => {
    const fake = fakeSweep({ documentsPassB: [] });

    await sweepOrgPhase2(fake.sql, tempOrg, {
      orgHeld: false,
      userMembershipIds: new Set(['held-user']),
    });

    const queries = candidateQueries(fake.statements);
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.text).toContain(
        'uploaded_by IS NULL OR uploaded_by <> ALL(?)',
      );
      expect(query.values).toContainEqual(['held-user']);
    }
  });

  it('looks for loose files only after the chat-history purge of the same run, so a purged chat’s files go with the next cleanup [RETAIN-R10]', async () => {
    const fake = fakeSweep({
      documentsPassB: [],
      chatPassB: [{ threadId: 'chat-1' }],
    });

    await sweepOrgPhase2(fake.sql, tempOrg, NOTHING_HELD);

    const purged = fake.statements.findIndex((s) =>
      s.text.startsWith('DELETE FROM app.threads WHERE id IN'),
    );
    const firstCandidateQuery = fake.statements.findIndex((s) =>
      s.text.startsWith(
        'SELECT id, storage_ref AS "storageRef" FROM app.file_metadata',
      ),
    );
    expect(purged).toBeGreaterThanOrEqual(0);
    expect(firstCandidateQuery).toBeGreaterThan(purged);
  });

  it('deletes every loose file its candidate query answers, one by one, and counts both sources [RETAIN-R10]', async () => {
    const fake = fakeSweep({
      documentsPassB: [],
      tempFiles: [{ id: 'loose-1', storageRef: 's3:acme/loose-1' }],
    });

    const stats = await sweepOrgPhase2(fake.sql, tempOrg, NOTHING_HELD);

    // One loose file per source: the query is the filter, the sweep adds none.
    expect(stats.tempFiles).toBe(2);
    expect(releaseRefs).toHaveBeenCalledTimes(2);
    const removed = fake.statements.filter(
      (s) => s.text === 'DELETE FROM app.file_metadata WHERE id = ?',
    );
    expect(removed.map((s) => s.values)).toEqual([['loose-1'], ['loose-1']]);
  });
});
