// @vitest-environment node

import { createHash } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

/**
 * The entry write path around its two seams: the blob store it uploads to
 * BEFORE the transaction, and the document + file rows it materializes
 * inside it. What is pinned is state the rest of the platform reads —
 * the file row's indexing state (the document list and the indexing
 * watchdog both branch on it), the release of a rotated blob, and the
 * gate on a backing document that is no longer active.
 */

const { addJobInTx, markRagQueued, resolveOrgSlug, store } = vi.hoisted(() => ({
  addJobInTx: vi.fn(),
  markRagQueued: vi.fn(),
  resolveOrgSlug: vi.fn(),
  store: {
    resolveObjectStore: vi.fn(),
    buildObjectKey: vi.fn(),
    s3PresignPutUrl: vi.fn(),
  },
}));

vi.mock('../../jobs/enqueue.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/enqueue.ts')>()),
  addJobInTx,
}));
vi.mock('../knowledge/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/service.ts')>()),
  markRagQueued,
}));
vi.mock('../../lib/org-config.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/org-config.ts')>()),
  resolveOrgSlug,
}));
vi.mock('../../lib/object-store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/object-store.ts')>()),
  ...store,
}));

const {
  createKnowledgeEntry,
  updateKnowledgeEntry,
  markEntryChainDeletedForDocument,
  markEntryChainsDeletedForDocuments,
  KnowledgeEntryError,
} = await import('./service.ts');

interface Statement {
  text: string;
  values: unknown[];
}

interface ScriptedRow {
  id: string;
  topicKey: string;
  documentId: string | null;
  status?: string;
  supersededBy?: string | null;
  topic?: string;
  content?: string;
}

interface Script {
  /** The entry `updateKnowledgeEntry` loads (with its document); active
   * unless the script says otherwise. */
  current?: ScriptedRow;
  /** What the SECOND load — the one inside the transaction, after the blob
   * upload — answers, when it should differ from the first. */
  currentInTx?: ScriptedRow;
  /** The blob ref the file row carried before a rotation. */
  previousRef?: string;
  /** The topic's ACTIVE row, when the superseded refusal looks for it. */
  activeId?: string;
}

/** A transaction double answering the writes the entry path issues, in
 * the shape each `RETURNING` expects, and recording every statement. */
function fakeSql(script: Script): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  let loads = 0;
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    statements.push({ text, values });
    if (text.includes('INSERT INTO app.knowledge_entries')) {
      return Promise.resolve([{ id: 'entry-new' }]);
    }
    if (text.includes('INSERT INTO app.file_metadata')) {
      return Promise.resolve([{ id: 'file-1' }]);
    }
    if (text.includes('INSERT INTO app.documents')) {
      return Promise.resolve([{ id: 'doc-1' }]);
    }
    if (
      text.includes('UPDATE app.file_metadata') &&
      text.includes('RETURNING')
    ) {
      return Promise.resolve([{ id: 'file-1' }]);
    }
    if (text.includes('SELECT storage_ref')) {
      return Promise.resolve(
        script.previousRef !== undefined
          ? [{ storageRef: script.previousRef }]
          : [],
      );
    }
    if (
      text.includes("status = 'active'") &&
      text.includes('SELECT id FROM app.knowledge_entries')
    ) {
      return Promise.resolve(
        script.activeId === undefined ? [] : [{ id: script.activeId }],
      );
    }
    if (text.includes('LEFT JOIN app.documents')) {
      loads += 1;
      const row =
        loads > 1 && script.currentInTx !== undefined
          ? script.currentInTx
          : script.current;
      return Promise.resolve(
        row ? [{ status: 'active', supersededBy: null, ...row }] : [],
      );
    }
    if (text.includes('UPDATE app.knowledge_entries SET deleted_at_ms')) {
      return Promise.resolve(Object.assign([], { count: 3 }));
    }
    // `findActiveByTopicKey`: no clash.
    return Promise.resolve([]);
  };
  const sql = Object.assign(tx, {
    json: (value: unknown) => value,
    begin: (fn: (tx: TransactionSql) => Promise<unknown>) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the double is the transaction
      fn(tx as unknown as TransactionSql),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal Sql facade for the entry path
  return { sql: sql as unknown as Sql, statements };
}

const ORG = 'org-1';
const WRITER = { organizationId: ORG, userId: 'u-1', role: 'admin' };

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  vi.clearAllMocks();
  addJobInTx.mockResolvedValue(undefined);
  markRagQueued.mockResolvedValue(undefined);
  resolveOrgSlug.mockResolvedValue('acme');
  store.resolveObjectStore.mockResolvedValue({ bucket: 'b' });
  store.buildObjectKey.mockReturnValue('acme/entry-blob');
  store.s3PresignPutUrl.mockResolvedValue('https://store.test/put');
  fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 200 }));
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe('materializing an entry', () => {
  it('locks the tenant-scoped normalized topic before the transactional create lookup [KENTRY-R2]', async () => {
    const { sql, statements } = fakeSql({});
    await createKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      topic: '  REFUND   policy ',
      content: '30 days',
    });
    const lock = statements.findIndex((statement) =>
      statement.text.includes('pg_advisory_xact_lock'),
    );
    const lookups = statements.flatMap((statement, index) =>
      statement.text.includes('SELECT id, topic, document_id') ? [index] : [],
    );
    expect(lookups).toHaveLength(2);
    expect(lock).toBeGreaterThan(lookups[0] ?? -1);
    expect(lock).toBeLessThan(lookups[1] ?? -1);
    expect(statements[lock]?.values).toEqual([
      JSON.stringify(['knowledge-entry-topic', ORG, 'refund policy']),
    ]);
  });

  it('locks the rename destination before locking and re-reading the addressed revision', async () => {
    const { sql, statements } = fakeSql({
      current: {
        id: 'old',
        topicKey: 'old topic',
        topic: 'Old topic',
        content: 'Before',
        documentId: 'doc-1',
      },
    });
    await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'old',
      topic: 'New topic',
      content: 'After',
    });
    const lock = statements.findIndex((statement) =>
      statement.text.includes('pg_advisory_xact_lock'),
    );
    const reads = statements.flatMap((statement, index) =>
      statement.text.includes('SELECT ke.id, ke.status') ? [index] : [],
    );
    expect(reads).toHaveLength(2);
    expect(lock).toBeLessThan(reads[1] ?? -1);
    expect(statements[reads[1] ?? -1]?.text).toContain('FOR UPDATE OF ke');
    expect(statements[lock]?.values).toEqual([
      JSON.stringify(['knowledge-entry-topic', ORG, 'new topic']),
    ]);
  });

  it('marks the first version queued before its indexing job is enqueued [KENTRY-R3]', async () => {
    const { sql, statements } = fakeSql({});

    const written = await createKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      topic: 'Store hours',
      content: 'Open 9-5',
    });

    // The entry AND the document it lives in: the document is what a
    // caller polls for `indexing`, so it is answered on the create itself.
    expect(written).toEqual({ id: 'entry-new', documentId: 'doc-1' });
    // The digest goes in the `content_hash` COLUMN the platform reads, never
    // into the caller-owned `metadata` bag (where a metadata PATCH used to
    // drop it in silence).
    const insert = statements.find((s) =>
      s.text.includes('INSERT INTO app.documents'),
    );
    expect(insert?.text).toContain('content_hash');
    expect(insert?.text).not.toContain('metadata');
    expect(insert?.values).toContain(
      createHash('sha256').update('Open 9-5').digest('hex'),
    );

    // NULL until the worker's first write read as "Not indexed"; a job lost
    // after its retries left it there forever, outside the watchdog's view.
    expect(markRagQueued).toHaveBeenCalledWith(expect.anything(), 'file-1');
    expect(addJobInTx).toHaveBeenCalledWith(
      expect.anything(),
      'rag.index_file',
      { fileId: 'file-1' },
    );
    const queuedAt = markRagQueued.mock.invocationCallOrder[0] ?? Infinity;
    const enqueuedAt = addJobInTx.mock.invocationCallOrder[0] ?? 0;
    expect(queuedAt).toBeLessThan(enqueuedAt);
  });

  it('re-marks a rotated version queued and releases the outgoing ref [KENTRY-R3]', async () => {
    const { sql, statements } = fakeSql({
      current: {
        id: 'entry-old',
        topicKey: 'store hours',
        documentId: 'doc-1',
      },
      previousRef: 's3:acme/old-blob',
    });

    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: 'Store hours',
      content: 'Open 9-6',
    });

    expect(written).toEqual({ id: 'entry-new', documentId: 'doc-1' });
    // The rotation rewrites the column, and leaves `metadata` alone.
    const rewrite = statements.find(
      (s) =>
        s.text.includes('UPDATE app.documents SET') &&
        s.text.includes('file_ref'),
    );
    expect(rewrite?.text).toContain('content_hash = ?');
    expect(rewrite?.text).not.toContain('metadata');
    expect(rewrite?.values).toContain(
      createHash('sha256').update('Open 9-6').digest('hex'),
    );
    expect(markRagQueued).toHaveBeenCalledWith(expect.anything(), 'file-1');
    const rotate = statements.find(
      (s) =>
        s.text.includes('UPDATE app.file_metadata') &&
        s.text.includes('RETURNING'),
    );
    // The rotation used to null the status outright; now it clears the
    // previous version's failure and leaves the state to `markRagQueued`.
    expect(rotate?.text).not.toContain('rag_status = NULL');
    expect(rotate?.text).toContain('rag_error = NULL');
    expect(rotate?.text).toContain('rag_error_code = NULL');
    expect(addJobInTx).toHaveBeenCalledWith(
      expect.anything(),
      'knowledge.release_refs',
      { organizationId: ORG, refs: ['s3:acme/old-blob'] },
    );
  });
});

/**
 * The documents PATCH's rule on the entry door: a write that repeats the
 * active row is a retry or a replay, not a version. What is pinned: nothing
 * is uploaded or written for an identical write; whitespace around the
 * fields is no difference (the validator trims both sides); a case-only
 * topic change and a content change are versions; and a row that reads
 * identical only inside the transaction releases the blob uploaded for it.
 */
describe('a write that repeats the active row', () => {
  const active = {
    id: 'entry-old',
    topicKey: 'store hours',
    documentId: 'doc-1',
    topic: 'Store hours',
    content: 'Open 9-6',
  };

  it('answers the active row and writes nothing — no blob, no row, no re-index [KENTRY-R4]', async () => {
    const { sql, statements } = fakeSql({ current: active });
    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: 'Store hours',
      content: 'Open 9-6',
    });
    expect(written).toEqual({ id: 'entry-old', documentId: 'doc-1' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      statements.filter((s) => /^\s*(INSERT|UPDATE)/.test(s.text)),
    ).toEqual([]);
    expect(markRagQueued).not.toHaveBeenCalled();
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('treats surrounding whitespace as no difference [KENTRY-R4]', async () => {
    const { sql, statements } = fakeSql({ current: active });
    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: '  Store hours ',
      content: '\nOpen 9-6\n\n',
    });
    expect(written).toEqual({ id: 'entry-old', documentId: 'doc-1' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(statements.some((s) => s.text.includes('INSERT INTO'))).toBe(false);
  });

  it('writes a version for a case-only topic change [KENTRY-R3]', async () => {
    const { sql, statements } = fakeSql({ current: active });
    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: 'STORE HOURS',
      content: 'Open 9-6',
    });
    expect(written).toEqual({ id: 'entry-new', documentId: 'doc-1' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      statements.some((s) =>
        s.text.includes('INSERT INTO app.knowledge_entries'),
      ),
    ).toBe(true);
  });

  it('writes a version for a content change [KENTRY-R3]', async () => {
    const { sql, statements } = fakeSql({ current: active });
    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: 'Store hours',
      content: 'Open 9-7',
    });
    expect(written).toEqual({ id: 'entry-new', documentId: 'doc-1' });
    expect(
      statements.some((s) =>
        s.text.includes('INSERT INTO app.knowledge_entries'),
      ),
    ).toBe(true);
    expect(markRagQueued).toHaveBeenCalledWith(expect.anything(), 'file-1');
  });

  // The direct successor may itself be superseded, so naming it sent a
  // client down the chain one 409 at a time (2026-09-19 evaluation, K5-2):
  // the refusal names the topic's ACTIVE row and carries it as data.
  it('names the topic’s active row on a superseded write, beside the direct successor [KENTRY-R5]', async () => {
    const { sql } = fakeSql({
      current: { ...active, status: 'superseded', supersededBy: 'entry-mid' },
      activeId: 'entry-head',
    });
    await expect(
      updateKnowledgeEntry(sql, {
        teamIds: [],
        ...WRITER,
        entryId: 'entry-old',
        topic: 'Store hours',
        content: 'Open 9-7',
      }),
    ).rejects.toMatchObject({
      code: 'KNOWLEDGE_ENTRY_SUPERSEDED',
      status: 409,
      message: expect.stringContaining('entry-head'),
      data: { activeId: 'entry-head', supersededBy: 'entry-mid' },
    });
  });

  it('still refuses an identical write onto a superseded row with the documented 409 [KENTRY-R5]', async () => {
    const { sql } = fakeSql({
      current: { ...active, status: 'superseded', supersededBy: 'entry-new' },
    });
    await expect(
      updateKnowledgeEntry(sql, {
        teamIds: [],
        ...WRITER,
        entryId: 'entry-old',
        topic: 'Store hours',
        content: 'Open 9-6',
      }),
    ).rejects.toMatchObject({
      code: 'KNOWLEDGE_ENTRY_SUPERSEDED',
      status: 409,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('releases the blob it uploaded when the row reads identical inside the transaction', async () => {
    const { sql, statements } = fakeSql({
      current: { ...active, content: 'Open 9-5' },
      currentInTx: active,
    });
    const written = await updateKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      entryId: 'entry-old',
      topic: 'Store hours',
      content: 'Open 9-6',
    });
    expect(written).toEqual({ id: 'entry-old', documentId: 'doc-1' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      statements.some((s) =>
        s.text.includes('INSERT INTO app.knowledge_entries'),
      ),
    ).toBe(false);
    expect(markRagQueued).not.toHaveBeenCalled();
    expect(addJobInTx).toHaveBeenCalledTimes(1);
    expect(addJobInTx).toHaveBeenCalledWith(
      expect.anything(),
      'knowledge.release_refs',
      { organizationId: ORG, refs: ['s3:acme/entry-blob'] },
    );
  });
});

describe('storing the entry blob', () => {
  it('gives up on a hung object store with a coded 503, not a hung request [KENTRY-R6]', async () => {
    // The budget is a real `AbortSignal.timeout`, which fake timers do not
    // drive; the test owns the signal and fires it the way the runtime does
    // (a `TimeoutError` reason), and checks the budget the path asked for.
    const controller = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);
    // A PUT that never answers — but honours its abort signal, the way
    // undici does when the timeout signal fires.
    fetchSpy.mockImplementation(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason),
          );
        }),
    );
    const { sql, statements } = fakeSql({});

    const outcome = createKnowledgeEntry(sql, {
      teamIds: [],
      ...WRITER,
      topic: 'Store hours',
      content: 'Open 9-5',
    }).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    controller.abort(
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      ),
    );

    const error = await outcome;
    expect(error).toBeInstanceOf(KnowledgeEntryError);
    expect(error).toMatchObject({
      code: 'KNOWLEDGE_ENTRY_STORE_TIMEOUT',
      status: 503,
    });
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    // The upload runs BEFORE the transaction: nothing was written.
    expect(statements.some((s) => s.text.includes('INSERT'))).toBe(false);
    timeoutSpy.mockRestore();
  });

  it('passes any other store failure through unchanged', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
    const { sql } = fakeSql({});

    await expect(
      createKnowledgeEntry(sql, {
        teamIds: [],
        ...WRITER,
        topic: 'Store hours',
        content: 'Open 9-5',
      }),
    ).rejects.toThrow('fetch failed');
  });
});

/**
 * A superseded row is manifestly there — it reads, it lists under
 * `?status=superseded` — so a new version written onto it is refused by
 * its STATE (the documented 409, naming the row that replaced it), not by
 * the 404 a missing row answers. The lookup used to fold `status =
 * 'active'` into its predicate, so the two were indistinguishable.
 */
describe('a superseded entry [KENTRY-R5]', () => {
  it('refuses a new version with 409 naming its successor, and writes nothing', async () => {
    const { sql, statements } = fakeSql({
      current: {
        id: 'entry-old',
        topicKey: 'refunds',
        documentId: 'doc-1',
        status: 'superseded',
        supersededBy: 'entry-new',
      },
    });
    let caught: unknown;
    try {
      await updateKnowledgeEntry(sql, {
        teamIds: [],
        ...WRITER,
        entryId: 'entry-old',
        topic: 'Refunds',
        content: 'v3',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KnowledgeEntryError);
    expect(caught).toMatchObject({
      code: 'KNOWLEDGE_ENTRY_SUPERSEDED',
      status: 409,
      data: { supersededBy: 'entry-new' },
    });
    expect(
      statements.some((s) =>
        s.text.includes('INSERT INTO app.knowledge_entries'),
      ),
    ).toBe(false);
  });
});

describe('an entry whose backing document is gone [KENTRY-R9]', () => {
  it('refuses a new version as not found once the document is not active', async () => {
    // The read joins the document's lifecycle; a trashed document yields no
    // row. Without the gate the edit rotated the blob and enqueued indexing
    // onto a document nobody can retrieve.
    const { sql, statements } = fakeSql({});

    await expect(
      updateKnowledgeEntry(sql, {
        teamIds: [],
        ...WRITER,
        entryId: 'entry-old',
        topic: 'Store hours',
        content: 'Open 9-6',
      }),
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_ENTRY_NOT_FOUND', status: 404 });
    const read = statements.find((s) =>
      s.text.includes('LEFT JOIN app.documents'),
    );
    expect(read?.text).toContain("lifecycle_status = 'active'");
    expect(statements.some((s) => s.text.includes('INSERT'))).toBe(false);
    expect(addJobInTx).not.toHaveBeenCalled();
  });

  it('soft-deletes the chain the document backs, keyed by document inside the organization', async () => {
    const { sql, statements } = fakeSql({});

    const marked = await markEntryChainDeletedForDocument(sql, ORG, 'doc-1');

    expect(marked).toBe(3);
    // One statement, addressed by (org, document) and nothing else: a
    // deleted chain's topic key is free for a NEW entry backed by a NEW
    // document, so a hop through the topic key would let a late purge of
    // the old document retire the live chain that reused the key. Every
    // version of a chain shares its document, so the document is the chain.
    expect(statements).toHaveLength(1);
    expect(statements[0]?.values).toEqual([expect.any(Number), ORG, ['doc-1']]);
  });

  it('retires the chains of a whole batch of documents in one statement, and none for an empty batch', async () => {
    const { sql, statements } = fakeSql({});

    const none = await markEntryChainsDeletedForDocuments(sql, ORG, []);
    expect(none).toBe(0);
    expect(statements).toHaveLength(0);

    const marked = await markEntryChainsDeletedForDocuments(sql, ORG, [
      'doc-1',
      'doc-2',
    ]);

    expect(marked).toBe(3);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.values).toEqual([
      expect.any(Number),
      ORG,
      ['doc-1', 'doc-2'],
    ]);
  });
});
