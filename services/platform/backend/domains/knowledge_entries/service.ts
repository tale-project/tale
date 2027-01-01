import { createHash } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import { authorizeRls } from '../../auth/access.ts';
import { KNOWLEDGE_SOURCE_PROVIDER } from '../../core/knowledge_entries/constants.ts';
import { validateTopicAndContent } from '../../core/knowledge_entries/helpers.ts';
import {
  audienceClause,
  grantOf,
  type AudienceGrant,
  type AudienceViewer,
} from '../../core/lib/audience.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import {
  buildObjectKey,
  resolveObjectStore,
  s3PresignPutUrl,
} from '../../lib/object-store.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import { limitRate } from '../../lib/rate-limit.ts';
import { wordStartPatterns } from '../../lib/word-match.ts';
import { createAuditLog } from '../audit_logs/service.ts';
import { emitDocumentChangeHints } from '../documents/hints.ts';
import { releaseCorpusRefs } from '../knowledge/release.ts';
import { markRagQueued, syncRagRefHolderScopes } from '../knowledge/service.ts';

/**
 * User-contributed knowledge entries — the 0.5 twin of
 * `convex/knowledge_entries/*` (validators REUSED): topic-keyed markdown
 * facts with a supersede version chain, each ACTIVE row backed by a
 * documents row (`source_provider: 'knowledge'`) so indexing/citations/
 * scoping/deletion ride the document pipeline.
 *
 * One deliberate 0.5 simplification: versions RE-MATERIALIZE under the SAME
 * file row and document — but the corpus is keyed by the BLOB REF that row
 * carries (`indexUploadedFile` passes `storage_ref` as the corpus
 * `file_id`), so rotating the ref moves the entry to a NEW corpus key. The
 * rotate branch therefore enqueues `knowledge.release_refs` for the
 * previous ref in the same transaction: the shared release seam de-indexes
 * its corpus rows and deletes its blob (nothing else references an entry's
 * blobs — no `historyFiles`; the version chain keeps every version's full
 * content on its entry row instead, same audit/undo surface). Deletion
 * soft-deletes the chain and trashes the backing document — the
 * retrievability filter excludes trashed documents, so the corpus rows go
 * dark immediately, and the retention purge releases them physically (lazy
 * cleanup posture). The reverse holds too: a backing document hidden or
 * removed through ANY other door — the Documents tab's purge, a WebDAV
 * DELETE, the retention sweep's expiry flip into the Trash and its later
 * purge — soft-deletes its entry chain via
 * `markEntryChainDeletedForDocument` / `markEntryChainsDeletedForDocuments`,
 * so a trashed or expired document never leaves an entry listed, counted
 * and served to the agent leg while its corpus rows are dark — the 0.4
 * `deleteDocument → markEntryChainDeleted` contract.
 *
 * Mutations are role-gated at this seam (`authorizeRls(role, 'knowledge',
 * 'write')`): entries materialize `app.documents` rows and feed the org's
 * RAG corpus, so a read-only member must not be able to plant or edit them
 * through the app or REST lanes.
 *
 * Who may READ an entry is its document's audience, judged by
 * {@link entryReadableClause} in every statement that serves or targets one.
 */

/** The lanes a fact arrives through — the column's CHECK (`0027`, widened
 * by `0111` and `0164`): the assistant's capture, the form, the REST door,
 * and an agent granted `knowledge_entry_write`. */
export const KNOWLEDGE_ENTRY_SOURCES = [
  'chat',
  'manual',
  'api',
  'agent',
] as const;
export type KnowledgeEntrySource = (typeof KNOWLEDGE_ENTRY_SOURCES)[number];

export class KnowledgeEntryError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 503;
  /** Structured detail the door forwards as `data` (the active row a
   * superseded one points at). */
  readonly data?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    status: 400 | 403 | 404 | 409 | 503 = 400,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'KnowledgeEntryError';
    this.code = code;
    this.status = status;
    if (data !== undefined) this.data = data;
  }
}

/** Who asks: a member (role and teams) or an already resolved reach. Required
 * on every read and write of an entry, so no lane can forget it. */
export type KnowledgeEntryReader = AudienceViewer | AudienceGrant;

/**
 * The rows of `app.knowledge_entries ke` the reader may see: the audience of
 * the document behind the entry, read from its CURRENT `team_tags` — the
 * documents' own rule (`hasKnowledgeHubDocumentAccess`), as SQL. Every version
 * of a chain shares the document, so superseded rows follow it too. A row
 * that never had a document is organization-wide. One whose document is
 * missing, or sits in a project, is left to owners and admins: nothing says
 * who else may read it.
 */
export function entryReadableClause(
  sql: Sql | TransactionSql,
  reader: KnowledgeEntryReader,
) {
  const grant = grantOf(reader);
  return sql`(ke.document_id IS NULL OR ${grant.isAdmin} OR EXISTS (
    SELECT 1 FROM app.documents d
    WHERE d.id = ke.document_id AND d.org_id = ke.org_id
      AND d.project_id IS NULL
      AND ${audienceClause(sql, 'd.team_tags', grant)}
  ))`;
}

/** A topic that already has an entry. Names the topic as the CALLER wrote it
 * and nothing of the entry: the caller may not be allowed to read it, and
 * the answer must not tell whether they are. */
function topicTaken(topic: string): KnowledgeEntryError {
  return new KnowledgeEntryError(
    'KNOWLEDGE_ENTRY_DUPLICATE',
    `An entry for "${topic}" already exists`,
    409,
  );
}

/** The write gate every mutation lane (app routes, REST) funnels through:
 * entries materialize documents rows and feed the RAG corpus, so the
 * `knowledge` write grant (editor and up) is required. */
function assertCanWriteEntries(role: string | undefined): void {
  if (!authorizeRls(role, 'knowledge', 'write')) {
    throw new KnowledgeEntryError(
      'KNOWLEDGE_ENTRY_FORBIDDEN',
      'Your role cannot modify knowledge entries',
      403,
    );
  }
}

function validate(
  topic: string,
  content: string,
): { topic: string; topicKey: string; content: string } {
  try {
    return validateTopicAndContent(topic, content);
  } catch (error) {
    // The reused validator throws AppError with {code}; re-shape it.
    const code =
      error !== null &&
      typeof error === 'object' &&
      'data' in error &&
      error.data !== null &&
      typeof error.data === 'object' &&
      'code' in error.data &&
      typeof error.data.code === 'string'
        ? error.data.code
        : 'KNOWLEDGE_ENTRY_INVALID';
    throw new KnowledgeEntryError(code, 'Invalid topic or content');
  }
}

/** A topic's current entry. The text and when it was written travel back
 * in a refused agent write, so the agent can merge without a second read. */
interface ActiveEntry {
  id: string;
  topic: string;
  documentId: string | null;
  content: string;
  /** When this version was written (epoch ms). */
  createdAt: number;
  /** Whether the backing document is still active (or the row has none). */
  documentActive: boolean;
  /** Whether the reader the lookup was given may read the entry. */
  readable: boolean;
}

async function lockEntryTopic(
  tx: TransactionSql,
  organizationId: string,
  topicKey: string,
): Promise<void> {
  const key = JSON.stringify([
    'knowledge-entry-topic',
    organizationId,
    topicKey,
  ]);
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

async function findActiveByTopicKey(
  tx: TransactionSql | Sql,
  organizationId: string,
  topicKey: string,
  reader: KnowledgeEntryReader,
): Promise<ActiveEntry | null> {
  const rows = await tx<ActiveEntry[]>`
    SELECT id, topic, document_id AS "documentId", content,
           created_at_ms::float8 AS "createdAt",
           NOT EXISTS (
             SELECT 1 FROM app.documents d
             WHERE d.id = ke.document_id
               AND d.lifecycle_status IS NOT NULL
               AND d.lifecycle_status <> 'active'
           ) AS "documentActive",
           ${entryReadableClause(tx, reader)} AS "readable"
    FROM app.knowledge_entries ke
    WHERE ke.org_id = ${organizationId} AND ke.topic_key = ${topicKey}
      AND ke.status = 'active' AND ke.deleted_at_ms IS NULL
    LIMIT 1
  `;
  return rows[0] ?? null;
}

interface StoredEntryBlob {
  storageRef: string;
  size: number;
  contentHash: string;
}

/** The row an update targets and what it says. Read once BEFORE the blob
 * upload — a write that repeats the row skips the upload entirely — and
 * once more inside the transaction, which is where the rule holds. */
interface UpdateTarget {
  id: string;
  status: string;
  supersededBy: string | null;
  topic: string;
  topicKey: string;
  content: string;
  documentId: string | null;
}

/**
 * The active row an update lands on, or the refusal the caller documents.
 * The backing document must still be ACTIVE: a version written onto a
 * trashed document would rotate its blob and index content nobody can
 * retrieve (the filter excludes trashed documents). Such an entry is gone
 * from the caller's point of view, so it answers as not found — and so does
 * one the caller may not read. A superseded
 * row is manifestly there (it reads, it lists under `?status=superseded`)
 * — it is its STATE that refuses a new version, which is the documented
 * 409, not the 404 a missing row answers.
 */
async function loadUpdateTarget(
  db: Sql | TransactionSql,
  organizationId: string,
  entryId: string,
  reader: KnowledgeEntryReader,
): Promise<UpdateTarget> {
  const currents = await db<UpdateTarget[]>`
    SELECT ke.id, ke.status, ke.superseded_by AS "supersededBy",
           ke.topic, ke.topic_key AS "topicKey", ke.content,
           ke.document_id AS "documentId"
    FROM app.knowledge_entries ke
    LEFT JOIN app.documents d ON d.id = ke.document_id
    WHERE ke.id = ${entryId} AND ke.org_id = ${organizationId}
      AND ke.deleted_at_ms IS NULL
      AND (d.id IS NULL OR d.lifecycle_status IS NULL
           OR d.lifecycle_status = 'active')
      AND ${entryReadableClause(db, reader)}
    LIMIT 1
    FOR UPDATE OF ke
  `;
  const current = currents[0];
  if (!current) {
    throw new KnowledgeEntryError(
      'KNOWLEDGE_ENTRY_NOT_FOUND',
      'Entry not found',
      404,
    );
  }
  if (current.status !== 'active') {
    // The direct successor may itself be superseded, so naming it sent a
    // client down the chain one 409 at a time (2026-09-19 evaluation,
    // K5-2): the ACTIVE row of the topic is named instead — the chain is
    // the document (the versions read), the topic key its legacy fallback.
    const active = await db<{ id: string }[]>`
      SELECT id FROM app.knowledge_entries
      WHERE org_id = ${organizationId} AND status = 'active'
        AND deleted_at_ms IS NULL
        AND (
          (${current.documentId}::text IS NOT NULL
            AND document_id = ${current.documentId})
          OR (${current.documentId}::text IS NULL
            AND document_id IS NULL AND topic_key = ${current.topicKey})
        )
      LIMIT 1
    `;
    const activeId = active[0]?.id ?? null;
    throw new KnowledgeEntryError(
      'KNOWLEDGE_ENTRY_SUPERSEDED',
      activeId === null
        ? 'Entry is not active, and this topic has no active version left; create the topic again'
        : `Entry was superseded; the active version of this topic is ${activeId} — update that row instead`,
      409,
      {
        ...(activeId !== null ? { activeId } : {}),
        ...(current.supersededBy !== null
          ? { supersededBy: current.supersededBy }
          : {}),
      },
    );
  }
  return current;
}

/**
 * Whether a write repeats the active row character for character: the
 * trimmed `topic` and `content` the validator answered, against what the
 * row stores (written trimmed by the same validator). Surrounding
 * whitespace is therefore no difference; a case-only change of the topic
 * is one — the row's spelling is what readers see, whatever the key says.
 * Only a row that already has its document can stand in for a write (the
 * write would otherwise be what materializes it).
 */
function repeatsActiveRow<
  T extends { documentId: string | null; topic: string; content: string },
>(
  current: T,
  topic: string,
  content: string,
): current is T & {
  documentId: string;
} {
  return (
    current.documentId !== null &&
    current.topic === topic &&
    current.content === content
  );
}

/** How long the object store gets to accept an entry's markdown. Node's
 * `fetch` has no timeout of its own: a stalled connection held the request
 * (and the caller's spinner) indefinitely, with its rate-limit token spent. */
const ENTRY_BLOB_STORE_TIMEOUT_MS = 30_000;

/** Upload the entry's markdown BEFORE the transaction — the write path never
 * holds a tx open over network I/O; an orphaned blob from a failed tx is
 * inert (never referenced). */
async function storeEntryBlob(
  sql: Sql,
  organizationId: string,
  content: string,
): Promise<StoredEntryBlob> {
  const orgSlug = await resolveOrgSlug(sql, organizationId);
  if (orgSlug === null) {
    throw new KnowledgeEntryError('ORG_NOT_FOUND', 'Unknown organization', 404);
  }
  const store = await resolveObjectStore(orgSlug);
  const key = buildObjectKey(store, orgSlug);
  const bytes = new TextEncoder().encode(content);
  const putUrl = await s3PresignPutUrl(store, key, {
    contentType: 'text/markdown',
  });
  let putRes: Response;
  try {
    putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/markdown' },
      body: bytes,
      signal: AbortSignal.timeout(ENTRY_BLOB_STORE_TIMEOUT_MS),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      throw new KnowledgeEntryError(
        'KNOWLEDGE_ENTRY_STORE_TIMEOUT',
        `The object store did not accept the entry within ${ENTRY_BLOB_STORE_TIMEOUT_MS / 1000} seconds. Try again; if it keeps happening, check the object store.`,
        503,
      );
    }
    throw error;
  }
  if (!putRes.ok) {
    throw new Error(`knowledge entry blob store failed: ${putRes.status}`);
  }
  return {
    storageRef: `s3:${key}`,
    size: bytes.byteLength,
    contentHash: createHash('sha256').update(content).digest('hex'),
  };
}

/**
 * Keep the entry's backing document + file row in step with a stored blob:
 * the first version mints the file row + documents row; a re-materialize
 * rotates the blob REF on the same file row and re-enqueues indexing (the
 * corpus replaces by file id). Returns the document id.
 */
async function attachEntryDocument(
  tx: TransactionSql,
  args: {
    organizationId: string;
    entryId: string;
    topic: string;
    blob: StoredEntryBlob;
    createdBy: string;
    existingDocumentId: string | null;
  },
): Promise<string> {
  const { storageRef, size, contentHash } = args.blob;
  const fileName = `${args.topic}.md`;
  const now = Date.now();

  if (args.existingDocumentId !== null) {
    // Same document, same FILE row — but the corpus is keyed by the blob
    // REF, so this rotation re-materializes the entry under a new corpus
    // key. Capture the outgoing ref first: the release job below de-indexes
    // its corpus rows and deletes its blob (nothing else references it),
    // instead of stranding one unpurgeable corpus document per edit.
    const previous = await tx<{ storageRef: string }[]>`
      SELECT storage_ref AS "storageRef" FROM app.file_metadata
      WHERE document_id = ${args.existingDocumentId}
      LIMIT 1
    `;
    const previousRef = previous[0]?.storageRef ?? null;
    // The hash goes in the `content_hash` COLUMN the rest of the platform
    // reads (the WebDAV ETag, change detection) — never into the caller-
    // owned `metadata` bag, where it was write-only bookkeeping that a
    // metadata PATCH could silently drop.
    await tx`
      UPDATE app.documents SET
        title = ${fileName}, file_ref = ${storageRef},
        mime_type = 'text/markdown', extension = 'md',
        content_hash = ${contentHash},
        updated_at_ms = ${now}
      WHERE id = ${args.existingDocumentId}
    `;
    // The rotated blob is new content: whatever the previous version's
    // indexing left behind (a failure and its code) no longer describes it.
    const files = await tx<{ id: string }[]>`
      UPDATE app.file_metadata SET
        storage_ref = ${storageRef}, file_name = ${fileName},
        size = ${size}, rag_error = NULL, rag_error_code = NULL
      WHERE document_id = ${args.existingDocumentId}
      RETURNING id
    `;
    const fileId = files[0]?.id;
    if (fileId !== undefined) {
      // The producer idiom: `queued` from the enqueue on, not NULL until the
      // worker's first write. NULL read as "Not indexed" in the UI, and a job
      // lost after its retries left the row there forever — the indexing
      // watchdog only reconciles `queued`/`running` rows.
      await markRagQueued(tx, fileId);
      await addJobInTx(tx, 'rag.index_file', { fileId });
    }
    if (previousRef !== null && previousRef !== storageRef) {
      await addJobInTx(tx, 'knowledge.release_refs', {
        organizationId: args.organizationId,
        refs: [previousRef],
      });
    }
    await tx`
      UPDATE app.knowledge_entries SET
        document_id = ${args.existingDocumentId}
      WHERE id = ${args.entryId}
    `;
    return args.existingDocumentId;
  }

  const files = await tx<{ id: string }[]>`
    INSERT INTO app.file_metadata (
      org_id, storage_ref, file_name, content_type, size, source,
      uploaded_by, created_at_ms
    ) VALUES (
      ${args.organizationId}, ${storageRef}, ${fileName}, 'text/markdown',
      ${size}, 'knowledge', ${args.createdBy}, ${now}
    ) RETURNING id
  `;
  const fileId = files[0]?.id;
  if (!fileId) throw new Error('knowledge entry file insert failed');
  const docs = await tx<{ id: string }[]>`
    INSERT INTO app.documents (
      org_id, title, file_ref, mime_type, extension, source_provider,
      team_tags, created_by, content_hash, created_at_ms, updated_at_ms
    ) VALUES (
      ${args.organizationId}, ${fileName}, ${storageRef}, 'text/markdown',
      'md', ${KNOWLEDGE_SOURCE_PROVIDER}, ${[]}::text[], ${args.createdBy},
      ${contentHash}, ${now}, ${now}
    ) RETURNING id
  `;
  const documentId = docs[0]?.id;
  if (!documentId) throw new Error('knowledge entry document insert failed');
  await tx`
    UPDATE app.file_metadata SET document_id = ${documentId}
    WHERE id = ${fileId}
  `;
  await tx`
    UPDATE app.knowledge_entries SET document_id = ${documentId}
    WHERE id = ${args.entryId}
  `;
  await markRagQueued(tx, fileId);
  await addJobInTx(tx, 'rag.index_file', { fileId });
  return documentId;
}

/** What a write answers: the entry row and the Hub document it lives in —
 * the id a caller polls for `indexing` (`GET /api/v1/documents/{id}`), so a
 * create-then-poll takes two calls, not a read of the entry in between. */
export interface KnowledgeEntryWritten {
  id: string;
  documentId: string;
}

export async function createKnowledgeEntry(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    role: string;
    /** The writer's teams. */
    teamIds: readonly string[];
    topic: string;
    content: string;
    /** Where the fact came from — the assistant's capture (`chat`), the
     * form (`manual`, the default) or the REST door (`api`). An agent's
     * write has its own door, {@link upsertKnowledgeEntryByTopic}. */
    source?: Exclude<KnowledgeEntrySource, 'agent'>;
    sourceThreadId?: string;
    sourceMessageId?: string;
  },
): Promise<KnowledgeEntryWritten> {
  assertCanWriteEntries(args.role);
  const { topic, topicKey, content } = validate(args.topic, args.content);
  const reader = { role: args.role, teamIds: args.teamIds };
  const precheck = await findActiveByTopicKey(
    sql,
    args.organizationId,
    topicKey,
    reader,
  );
  if (precheck) {
    throw topicTaken(topic);
  }
  const blob = await storeEntryBlob(sql, args.organizationId, content);
  return sql.begin(async (tx) => {
    await lockEntryTopic(tx, args.organizationId, topicKey);
    const existing = await findActiveByTopicKey(
      tx,
      args.organizationId,
      topicKey,
      reader,
    );
    if (existing) {
      throw topicTaken(topic);
    }
    const rows = await tx<{ id: string }[]>`
      INSERT INTO app.knowledge_entries (
        org_id, topic, topic_key, content, status, source,
        source_thread_id, source_message_id, created_by, created_at_ms
      ) VALUES (
        ${args.organizationId}, ${topic}, ${topicKey}, ${content}, 'active',
        ${args.source ?? 'manual'}, ${args.sourceThreadId ?? null},
        ${args.sourceMessageId ?? null}, ${args.userId}, ${Date.now()}
      ) RETURNING id
    `;
    const entryId = rows[0]?.id;
    if (!entryId) throw new Error('knowledge entry insert failed');
    const documentId = await attachEntryDocument(tx, {
      organizationId: args.organizationId,
      entryId,
      topic,
      blob,
      createdBy: args.userId,
      existingDocumentId: null,
    });
    return { id: entryId, documentId };
  });
}

/** Write a NEW active version onto the topic chain (supersede the old). */
export async function updateKnowledgeEntry(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    role: string;
    /** The writer's teams: an entry they may not read is not there. */
    teamIds: readonly string[];
    entryId: string;
    topic: string;
    content: string;
    /** The lane the new version comes through — `manual` (the form, the
     * default) or `api` (the REST door). */
    source?: Exclude<KnowledgeEntrySource, 'chat' | 'agent'>;
  },
): Promise<KnowledgeEntryWritten> {
  assertCanWriteEntries(args.role);
  const { topic, topicKey, content } = validate(args.topic, args.content);
  // The documents PATCH's rule, on the entry door: a write that repeats the
  // active row — the same trimmed topic and content — is a retry after a
  // timeout or a sync job replaying its state, not a new version. It
  // answers the active row and writes nothing: no blob, no row, no
  // re-index, so the version chain records what changed rather than how
  // often a client wrote. The refusals (404 / 409) are judged here too, so
  // an identical write onto a superseded or vanished row still answers
  // them rather than a hollow 200.
  const reader = { role: args.role, teamIds: args.teamIds };
  const before = await loadUpdateTarget(
    sql,
    args.organizationId,
    args.entryId,
    reader,
  );
  if (repeatsActiveRow(before, topic, content)) {
    return { id: before.id, documentId: before.documentId };
  }
  const blob = await storeEntryBlob(sql, args.organizationId, content);
  return sql.begin(async (tx) => {
    await lockEntryTopic(tx, args.organizationId, topicKey);
    const current = await loadUpdateTarget(
      tx,
      args.organizationId,
      args.entryId,
      reader,
    );
    // The pre-check above saved the upload; the transaction is where the
    // rule holds. Should the row read identical here, the blob stored a
    // moment ago references nothing — release it through the same durable
    // seam a rotation uses for its outgoing ref — and answer the row.
    if (repeatsActiveRow(current, topic, content)) {
      await addJobInTx(tx, 'knowledge.release_refs', {
        organizationId: args.organizationId,
        refs: [blob.storageRef],
      });
      return { id: current.id, documentId: current.documentId };
    }
    if (topicKey !== current.topicKey) {
      // A topic rename lands on ANOTHER chain — refuse a silent collision.
      const clash = await findActiveByTopicKey(
        tx,
        args.organizationId,
        topicKey,
        reader,
      );
      if (clash && clash.id !== current.id) {
        throw topicTaken(topic);
      }
    }
    const now = Date.now();
    const rows = await tx<{ id: string }[]>`
      INSERT INTO app.knowledge_entries (
        org_id, topic, topic_key, content, status, document_id, source,
        created_by, created_at_ms
      ) VALUES (
        ${args.organizationId}, ${topic}, ${topicKey}, ${content}, 'active',
        ${current.documentId}, ${args.source ?? 'manual'}, ${args.userId}, ${now}
      ) RETURNING id
    `;
    const entryId = rows[0]?.id;
    if (!entryId) throw new Error('knowledge entry insert failed');
    await tx`
      UPDATE app.knowledge_entries SET
        status = 'superseded', superseded_by = ${entryId},
        superseded_at_ms = ${now}
      WHERE id = ${current.id}
    `;
    const documentId = await attachEntryDocument(tx, {
      organizationId: args.organizationId,
      entryId,
      topic,
      blob,
      createdBy: args.userId,
      existingDocumentId: current.documentId,
    });
    return { id: entryId, documentId };
  });
}

/** The current version a refused agent write hands back. */
export interface AgentEntryCurrent {
  versionId: string;
  topic: string;
  content: string;
  /** When this version was written (epoch ms). */
  updatedAt: number;
}

/** Why an agent's write wrote nothing:
 * - `version_required`: the topic has an entry with other text, and the
 *   write named no version — a blind overwrite of a curated fact;
 * - `version_conflict`: the version the write named is no longer current;
 * - `entry_gone`: the write named a version, but the topic has no entry any
 *   more (someone deleted it since);
 * - `topic_taken`: the topic has an entry outside the writer's reach. The
 *   answer carries nothing of it. */
export type AgentEntryRefusal =
  | 'version_required'
  | 'version_conflict'
  | 'entry_gone'
  | 'topic_taken';

/** What an agent's write by topic answers. A refusal is an answer, not a
 * throw: it carries the current text the agent merges onto, when the agent's
 * reach includes the entry. */
export type AgentKnowledgeEntryWrite =
  | {
      outcome: 'created' | 'updated' | 'unchanged';
      /** The entry's current version — the id a next write names. */
      versionId: string;
      documentId: string;
      topic: string;
      /** The version this write replaced (`updated` only). */
      previousVersionId?: string;
    }
  | {
      outcome: 'refused';
      reason: AgentEntryRefusal;
      current: AgentEntryCurrent | null;
    }
  | { outcome: 'rate_limited'; retryAfterMs: number };

type AgentWriteVerdict =
  | { kind: 'create' }
  | { kind: 'update'; current: ActiveEntry }
  | { kind: 'unchanged'; current: ActiveEntry & { documentId: string } }
  | { kind: 'refused'; reason: AgentEntryRefusal; current: ActiveEntry | null };

/**
 * What an agent's write does to the topic's current entry. The topic is the
 * entry's key, so its spelling is not part of the comparison: the stored
 * spelling stays, and only the content decides whether anything changed.
 * Changing a fact that exists needs the version the agent read — the
 * guard a person's edit keeps against a replaced version — so a fact the
 * agent never read is not overwritten.
 */
function judgeAgentWrite(
  current: ActiveEntry | null,
  content: string,
  expectedVersionId: string | undefined,
): AgentWriteVerdict {
  if (current === null) {
    return expectedVersionId === undefined
      ? { kind: 'create' }
      : { kind: 'refused', reason: 'entry_gone', current: null };
  }
  if (!current.readable) {
    // Before every other verdict: "unchanged", a version conflict or a
    // missing document would each tell something about the entry.
    return { kind: 'refused', reason: 'topic_taken', current: null };
  }
  if (!current.documentActive) {
    // The document behind the entry is gone: the entry is gone from every
    // reader's point of view, so the write answers as not found, as a
    // person's edit does.
    throw new KnowledgeEntryError(
      'KNOWLEDGE_ENTRY_NOT_FOUND',
      'Entry not found',
      404,
    );
  }
  // The topic is the key, not part of what changed: the write keeps the
  // stored spelling, so it repeats the row when its content does.
  if (repeatsActiveRow(current, current.topic, content)) {
    return { kind: 'unchanged', current };
  }
  if (expectedVersionId === undefined) {
    return { kind: 'refused', reason: 'version_required', current };
  }
  if (expectedVersionId !== current.id) {
    return { kind: 'refused', reason: 'version_conflict', current };
  }
  return { kind: 'update', current };
}

/** The answer a verdict that writes nothing gives. */
function agentWriteAnswer(
  verdict: Extract<AgentWriteVerdict, { kind: 'unchanged' | 'refused' }>,
): AgentKnowledgeEntryWrite {
  if (verdict.kind === 'unchanged') {
    return {
      outcome: 'unchanged',
      versionId: verdict.current.id,
      documentId: verdict.current.documentId,
      topic: verdict.current.topic,
    };
  }
  return {
    outcome: 'refused',
    reason: verdict.reason,
    current:
      verdict.current === null
        ? null
        : {
            versionId: verdict.current.id,
            topic: verdict.current.topic,
            content: verdict.current.content,
            updatedAt: verdict.current.createdAt,
          },
  };
}

/**
 * An agent's write of one fact, keyed by its topic — the lower half of the
 * `knowledge_entry_write` workspace tool. Absent topic: a new entry. Same
 * content: nothing is written. Other content: a new version, but only onto
 * the version the agent names in `expectedVersionId`; anything else is
 * refused with the current text, so the agent merges instead of
 * overwriting. An entry outside the agent's reach is refused as a taken
 * topic, without its text.
 *
 * Authority is already resolved by the dispatch — a project agent's run or
 * an automation's agent step granted the tool — so there is no role matrix
 * here (the `documents/agent-write.ts` posture). The row carries
 * `source: 'agent'` and the acting agent as `created_by`, and every write
 * leaves an audit row, since no person stands behind it.
 *
 * Agent writes draw on their own per-organization budget
 * (`knowledge:agent-write`), never the one people's edits share, so an agent
 * that loops cannot lock editors out. Only a call that would write is
 * charged: a repeat and a refusal store nothing.
 *
 * The lookup that decides and the write run in ONE transaction under the
 * topic's advisory lock — the same lock every entry write takes — so two
 * agents, or an agent and a person, writing one topic at once cannot both
 * win. The read before the upload only saves the upload when nothing would
 * be written; the transaction is where the rule holds.
 */
export async function upsertKnowledgeEntryByTopic(
  sql: Sql,
  args: {
    organizationId: string;
    /** The acting agent: a project agent's id, or `automation:<name>`. */
    actorId: string;
    /** What the agent may read: its reach over Hub documents. */
    reader: KnowledgeEntryReader;
    topic: string;
    content: string;
    /** The version the agent read — required to change an existing fact. */
    expectedVersionId?: string;
  },
): Promise<AgentKnowledgeEntryWrite> {
  const { topic, topicKey, content } = validate(args.topic, args.content);
  const before = judgeAgentWrite(
    await findActiveByTopicKey(sql, args.organizationId, topicKey, args.reader),
    content,
    args.expectedVersionId,
  );
  if (before.kind === 'unchanged' || before.kind === 'refused') {
    return agentWriteAnswer(before);
  }
  const charge = await limitRate(sql, 'knowledge:agent-write', {
    key: `org:${args.organizationId}`,
  });
  if (!charge.ok) {
    return { outcome: 'rate_limited', retryAfterMs: charge.retryAfter };
  }
  const blob = await storeEntryBlob(sql, args.organizationId, content);
  return sql.begin(async (tx): Promise<AgentKnowledgeEntryWrite> => {
    await lockEntryTopic(tx, args.organizationId, topicKey);
    const verdict = judgeAgentWrite(
      await findActiveByTopicKey(
        tx,
        args.organizationId,
        topicKey,
        args.reader,
      ),
      content,
      args.expectedVersionId,
    );
    if (verdict.kind === 'unchanged' || verdict.kind === 'refused') {
      // Another writer got there first. The blob stored a moment ago
      // references nothing: release it through the seam a rotation uses.
      await addJobInTx(tx, 'knowledge.release_refs', {
        organizationId: args.organizationId,
        refs: [blob.storageRef],
      });
      return agentWriteAnswer(verdict);
    }
    const current = verdict.kind === 'update' ? verdict.current : null;
    // An existing entry keeps its own spelling of the topic.
    const writtenTopic = current?.topic ?? topic;
    const now = Date.now();
    const rows = await tx<{ id: string }[]>`
      INSERT INTO app.knowledge_entries (
        org_id, topic, topic_key, content, status, document_id, source,
        created_by, created_at_ms
      ) VALUES (
        ${args.organizationId}, ${writtenTopic}, ${topicKey}, ${content},
        'active', ${current?.documentId ?? null}, 'agent', ${args.actorId},
        ${now}
      ) RETURNING id
    `;
    const versionId = rows[0]?.id;
    if (!versionId) throw new Error('knowledge entry insert failed');
    if (current !== null) {
      await tx`
        UPDATE app.knowledge_entries SET
          status = 'superseded', superseded_by = ${versionId},
          superseded_at_ms = ${now}
        WHERE id = ${current.id}
      `;
    }
    const documentId = await attachEntryDocument(tx, {
      organizationId: args.organizationId,
      entryId: versionId,
      topic: writtenTopic,
      blob,
      createdBy: args.actorId,
      existingDocumentId: current?.documentId ?? null,
    });
    const outcome = current === null ? 'created' : 'updated';
    await createAuditLog(tx, {
      organizationId: args.organizationId,
      actorId: args.actorId,
      actorType: 'api',
      action: `knowledge_entry.${outcome}`,
      category: 'data',
      resourceType: 'knowledge_entry',
      resourceId: versionId,
      resourceName: writtenTopic,
      metadata: {
        viaAgent: true,
        documentId,
        ...(current !== null ? { previousVersionId: current.id } : {}),
      },
      status: 'success',
    });
    // The Knowledge entries table lists from the document's indexing state:
    // an open table refreshes now, not when the indexer first reports.
    await emitDocumentChangeHints(tx, {
      orgId: args.organizationId,
      entityId: documentId,
      projectId: null,
    });
    return {
      outcome,
      versionId,
      documentId,
      topic: writtenTopic,
      ...(current !== null ? { previousVersionId: current.id } : {}),
    };
  });
}

/**
 * Soft-delete every version of the entry chain a document backs — the hook
 * every path that trashes or purges a document calls, so a knowledge entry
 * can never outlive its backing document. Org-scoped and keyed by the
 * DOCUMENT alone: every version of a chain re-materializes onto the same
 * document (`attachEntryDocument` rotates the existing one), so the document
 * IS the chain. Never hop through the topic key — a deleted chain's key is
 * free for a new entry (`findActiveByTopicKey` ignores deleted rows), and a
 * late purge of the OLD document must not retire the NEW chain that reused
 * it. Returns how many rows were marked; zero when the document backs no
 * entry.
 */
export async function markEntryChainDeletedForDocument(
  tx: TransactionSql | Sql,
  organizationId: string,
  documentId: string,
): Promise<number> {
  return markEntryChainsDeletedForDocuments(tx, organizationId, [documentId]);
}

/**
 * The batch form of {@link markEntryChainDeletedForDocument} for a door that
 * hides many documents at once (the retention sweep's expiry flip): one
 * statement for the whole batch, the same predicate. Zero documents is a
 * no-op.
 */
export async function markEntryChainsDeletedForDocuments(
  tx: TransactionSql | Sql,
  organizationId: string,
  documentIds: readonly string[],
): Promise<number> {
  if (documentIds.length === 0) return 0;
  const result = await tx`
    UPDATE app.knowledge_entries SET deleted_at_ms = ${Date.now()}
    WHERE org_id = ${organizationId} AND document_id = ANY(${[...documentIds]})
      AND deleted_at_ms IS NULL
  `;
  return result.count;
}

/**
 * The ACTIVE entry a document backs, or null — what a document door asks
 * before it deletes or rewrites a `knowledge`-sourced document: the entry
 * is the fact and its own delete is the sanctioned path, so a document
 * delete that would silently retire the chain is refused instead.
 */
export async function findActiveEntryForDocument(
  sql: Sql | TransactionSql,
  organizationId: string,
  documentId: string,
): Promise<{ id: string; topic: string } | null> {
  const rows = await sql<{ id: string; topic: string }[]>`
    SELECT id, topic FROM app.knowledge_entries
    WHERE org_id = ${organizationId} AND document_id = ${documentId}
      AND status = 'active' AND deleted_at_ms IS NULL
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Delete one addressed row — with what that means for its chain:
 *
 * - the ACTIVE row is the fact itself: deleting it retires the whole chain
 *   (every version, soft-deleted) and trashes the backing document, so the
 *   retrievability filter takes it out of RAG now;
 * - a SUPERSEDED row is history: deleting it prunes that version alone —
 *   the active fact and its document stay exactly as they were.
 *
 * The chain is keyed by the DOCUMENT, never the topic key: every version
 * re-materializes onto the same document (`attachEntryDocument` rotates it),
 * while a topic rename leaves the older rows' `topic_key` behind and frees
 * the old key for an unrelated entry — a delete that hopped through the key
 * retired that stranger's chain. The key is the fallback only for a legacy
 * row that never got a document.
 *
 * Both doors share this: the app's delete dialog only ever addresses the
 * active row, and the REST door (with its `?status=superseded` listing)
 * is where a retention job prunes history one version at a time.
 */
export async function deleteKnowledgeEntry(
  sql: Sql,
  args: {
    organizationId: string;
    entryId: string;
    role: string;
    /** The caller's teams: an entry they may not read is not there. */
    teamIds: readonly string[];
  },
): Promise<void> {
  assertCanWriteEntries(args.role);
  const retired = await sql.begin(async (tx) => {
    // A row already soft-deleted is not there to delete: a second DELETE
    // answers the documented 404, not a 204 that re-stamps nothing.
    const rows = await tx<
      {
        status: string;
        topicKey: string;
        documentId: string | null;
        fileRef: string | null;
      }[]
    >`
      SELECT ke.status, ke.topic_key AS "topicKey",
             ke.document_id AS "documentId", d.file_ref AS "fileRef"
      FROM app.knowledge_entries ke
      LEFT JOIN app.documents d ON d.id = ke.document_id
      WHERE ke.id = ${args.entryId} AND ke.org_id = ${args.organizationId}
        AND ke.deleted_at_ms IS NULL
        AND ${entryReadableClause(tx, { role: args.role, teamIds: args.teamIds })}
      LIMIT 1
    `;
    const entry = rows[0];
    if (!entry) {
      throw new KnowledgeEntryError(
        'KNOWLEDGE_ENTRY_NOT_FOUND',
        'Entry not found',
        404,
      );
    }
    const now = Date.now();
    if (entry.status !== 'active') {
      await tx`
        UPDATE app.knowledge_entries SET deleted_at_ms = ${now}
        WHERE id = ${args.entryId} AND org_id = ${args.organizationId}
          AND deleted_at_ms IS NULL
      `;
      return null;
    }
    if (entry.documentId === null) {
      await tx`
        UPDATE app.knowledge_entries SET deleted_at_ms = ${now}
        WHERE org_id = ${args.organizationId}
          AND topic_key = ${entry.topicKey} AND document_id IS NULL
          AND deleted_at_ms IS NULL
      `;
      return null;
    }
    await tx`
      UPDATE app.knowledge_entries SET deleted_at_ms = ${now}
      WHERE org_id = ${args.organizationId}
        AND document_id = ${entry.documentId} AND deleted_at_ms IS NULL
    `;
    await tx`
      UPDATE app.documents SET
        lifecycle_status = 'trashed', status_changed_at_ms = ${now},
        updated_at_ms = ${now}
      WHERE id = ${entry.documentId}
        AND org_id = ${args.organizationId}
    `;
    return { documentId: entry.documentId, fileRef: entry.fileRef };
  });
  // De-index NOW, after the commit (the corpus is network I/O — never
  // inside the transaction): a trashed document's chunks are dark to the
  // admission re-check but used to keep winning candidate slots until the
  // retention purge, so a small page could come back empty while a live
  // passage sat just below the cut. Corpus rows only — the bytes stay for
  // the Trash and the purge. A failure is logged, never surfaced: the
  // delete the caller asked for has happened, and the purge is the backstop.
  if (retired !== null && typeof retired.fileRef === 'string') {
    const orgSlug = await resolveOrgSlug(sql, args.organizationId);
    if (orgSlug !== null) {
      const outcome = await releaseCorpusRefs(sql, {
        organizationId: args.organizationId,
        orgSlug,
        refs: [retired.fileRef],
        excludeDocumentId: retired.documentId,
      });
      for (const failure of outcome.failures) {
        console.warn(
          `[knowledge-entries] de-indexing ${retired.documentId} after its entry was deleted failed (the retention purge retries): ${failure.message}`,
        );
      }
      // A ref another active document holds (a WebDAV copy of the entry's
      // file) keeps its row, and that document may be its holder now.
      await syncRagRefHolderScopes(sql, args.organizationId, [retired.fileRef]);
    }
  }
}

export interface KnowledgeEntryRow {
  id: string;
  topic: string;
  content: string;
  source: string;
  documentId: string | null;
  createdBy: string;
  createdAt: number;
  ragStatus?: 'queued' | 'running' | 'completed' | 'failed' | 'unsupported';
  ragIndexedAt?: number;
  ragError?: string;
  ragErrorCode?: string;
}

type StoredKnowledgeEntryRow = Omit<
  KnowledgeEntryRow,
  'ragStatus' | 'ragIndexedAt' | 'ragError' | 'ragErrorCode'
> & {
  seq: number;
  ragStatus: KnowledgeEntryRow['ragStatus'] | null;
  ragIndexedAt: number | null;
  ragError: string | null;
  ragErrorCode: string | null;
};

export async function listKnowledgeEntries(
  sql: Sql,
  organizationId: string,
  reader: KnowledgeEntryReader,
  options: {
    cursor?: number;
    limit?: number;
    topic?: string;
    /** Also match a topic on any meaningful WORD of `topic`, not only on the
     *  whole string. Opt-in, because only the chat leg passes a question
     *  here — the entries page passes what the reader typed. */
    matchWords?: boolean;
    /** Also match `topic` against the CONTENT: the whole string, or — with
     *  `matchWords` — every meaningful word of it. Opt-in, for the agents'
     *  `knowledge_entry_find`, which looks for a fact by what it says. */
    matchContent?: boolean;
  } = {},
): Promise<{ rows: KnowledgeEntryRow[]; nextCursor: number | null }> {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const topicLower = options.topic?.trim().toLowerCase() || null;
  const words =
    options.matchWords === true && topicLower !== null
      ? wordStartPatterns(topicLower)
      : [];
  const matchContent = options.matchContent === true;
  const page = await sql<StoredKnowledgeEntryRow[]>`
    SELECT ke.id, ke.topic, ke.content, ke.source, ke.document_id AS "documentId",
           ke.created_by AS "createdBy", ke.created_at_ms::float8 AS "createdAt",
           ke.seq::float8 AS seq, fm.rag_status AS "ragStatus",
           fm.rag_indexed_at_ms::float8 AS "ragIndexedAt",
           fm.rag_error AS "ragError", fm.rag_error_code AS "ragErrorCode"
    FROM app.knowledge_entries ke
    LEFT JOIN app.documents d ON d.id = ke.document_id AND d.org_id = ke.org_id
    LEFT JOIN LATERAL (
      SELECT rag_status, rag_indexed_at_ms, rag_error, rag_error_code
      FROM app.file_metadata
      WHERE org_id = ke.org_id AND storage_ref = d.file_ref
      ORDER BY created_at_ms DESC, id DESC
      LIMIT 1
    ) fm ON true
    WHERE ke.org_id = ${organizationId} AND ke.status = 'active'
      AND ke.deleted_at_ms IS NULL
      AND ${entryReadableClause(sql, reader)}
      AND (${topicLower}::text IS NULL
           OR lower(ke.topic) LIKE '%' || ${topicLower} || '%'
           OR (${words.length > 0} AND ke.topic ~* ANY(${words}))
           OR (${matchContent}
               AND (lower(ke.content) LIKE '%' || ${topicLower} || '%'
                    OR (${words.length > 0}
                        AND ke.content ~* ALL(${words})))))
      AND (${options.cursor ?? null}::bigint IS NULL
           OR ke.seq < ${options.cursor ?? null})
    ORDER BY ke.seq DESC
    LIMIT ${limit + 1}
  `;
  const rows = page.slice(0, limit);
  return {
    rows: rows.map(
      ({
        seq: _seq,
        ragStatus,
        ragIndexedAt,
        ragError,
        ragErrorCode,
        ...row
      }) => ({
        ...row,
        ...(ragStatus !== null ? { ragStatus } : {}),
        ...(ragIndexedAt !== null ? { ragIndexedAt } : {}),
        ...(ragError !== null ? { ragError } : {}),
        ...(ragErrorCode !== null ? { ragErrorCode } : {}),
      }),
    ),
    nextCursor: page.length > limit ? (rows.at(-1)?.seq ?? null) : null,
  };
}

export async function countKnowledgeEntries(
  sql: Sql,
  organizationId: string,
  reader: KnowledgeEntryReader,
): Promise<number> {
  const rows = await sql<{ count: string }[]>`
    SELECT count(*)::text AS count FROM app.knowledge_entries ke
    WHERE ke.org_id = ${organizationId} AND ke.status = 'active'
      AND ke.deleted_at_ms IS NULL
      AND ${entryReadableClause(sql, reader)}
  `;
  return Number(rows[0]?.count ?? '0');
}

/** One version of a topic's chain, as both the app's history panel and the
 * REST `…/versions` route read it: the entry view, `supersededAt` included
 * (when the row was replaced — the moment the docs promise the history
 * shows), so a consumer walks a fact's corrections without paging every
 * superseded row of the organization. */
export interface KnowledgeEntryVersionRow {
  id: string;
  topic: string;
  content: string;
  status: string;
  source: string;
  documentId: string | null;
  supersededBy: string | null;
  supersededAt: number | null;
  createdBy: string;
  createdAt: number;
}

/** The version chain of one entry's topic, newest first. Empty for an entry
 * the reader may not read, exactly as for one that does not exist. */
export async function getKnowledgeEntryVersions(
  sql: Sql,
  organizationId: string,
  entryId: string,
  reader: KnowledgeEntryReader,
): Promise<KnowledgeEntryVersionRow[]> {
  // The chain is the DOCUMENT (see deleteKnowledgeEntry); the topic key is
  // the fallback for a legacy row that never got one. Pruned versions
  // (soft-deleted history) are not listed.
  const keys = await sql<{ topicKey: string; documentId: string | null }[]>`
    SELECT topic_key AS "topicKey", document_id AS "documentId"
    FROM app.knowledge_entries ke
    WHERE ke.id = ${entryId} AND ke.org_id = ${organizationId}
      AND ${entryReadableClause(sql, reader)}
    LIMIT 1
  `;
  const head = keys[0];
  if (head === undefined) return [];
  return sql<KnowledgeEntryVersionRow[]>`
    SELECT id, topic, content, status, source,
           document_id AS "documentId", superseded_by AS "supersededBy",
           superseded_at_ms::float8 AS "supersededAt",
           created_by AS "createdBy", created_at_ms::float8 AS "createdAt"
    FROM app.knowledge_entries
    WHERE org_id = ${organizationId}
      AND deleted_at_ms IS NULL
      AND (
        (${head.documentId}::text IS NOT NULL
          AND document_id = ${head.documentId})
        OR (${head.documentId}::text IS NULL
          AND document_id IS NULL AND topic_key = ${head.topicKey})
      )
    ORDER BY seq DESC
  `;
}

/** One entry as the agent-facing listing answers it. */
export interface AgentEntryListing {
  /** The current version's id — what `knowledge_entry_write` names as
   * `expectedVersionId` to change this fact. */
  id: string;
  topic: string;
  content: string;
  source: string;
  /** When the fact was first recorded: its oldest version still kept. */
  createdAt: number;
  /** When the current version was written. */
  updatedAt: number;
}

/** The agent-facing listing (the chat shim's leg and the agents'
 * `knowledge_entry_find`): active entries only, optional case-insensitive
 * topic filter — also over the content with `matchContent` — seq-keyed
 * pages. */
export async function listEntriesForAgent(
  sql: Sql,
  args: {
    organizationId: string;
    /** Whose reach the listing follows. */
    reader: KnowledgeEntryReader;
    topic?: string;
    numItems: number;
    cursor: string | null;
    matchWords?: boolean;
    matchContent?: boolean;
  },
): Promise<{
  page: AgentEntryListing[];
  isDone: boolean;
  continueCursor: string;
}> {
  const cursor =
    args.cursor !== null && args.cursor !== '' ? Number(args.cursor) : null;
  // A cursor is a page key THIS listing issued (the last row's seq). Anything
  // else is refused at the door — `Number('abc')` is NaN, which postgres.js
  // would serialize into the query and the ::bigint cast would fail as a 500.
  if (cursor !== null && (!Number.isInteger(cursor) || cursor <= 0)) {
    throw new KnowledgeEntryError(
      'KNOWLEDGE_ENTRY_CURSOR_INVALID',
      `"${args.cursor}" is not a page cursor this listing issued — pass the continueCursor of the previous page, or none for the first page.`,
      400,
    );
  }
  const { rows, nextCursor } = await listKnowledgeEntries(
    sql,
    args.organizationId,
    args.reader,
    {
      ...(cursor !== null ? { cursor } : {}),
      limit: args.numItems,
      ...(args.topic !== undefined ? { topic: args.topic } : {}),
      ...(args.matchWords === true ? { matchWords: true } : {}),
      ...(args.matchContent === true ? { matchContent: true } : {}),
    },
  );
  // Each listed row is the CURRENT version; when the fact was first recorded
  // is its chain's oldest kept version. The chain is the document (see
  // deleteKnowledgeEntry); a legacy row without one is its own origin.
  const documentIds = rows.flatMap((row) =>
    row.documentId !== null ? [row.documentId] : [],
  );
  const origins =
    documentIds.length === 0
      ? []
      : await sql<{ documentId: string; createdAt: number }[]>`
          SELECT document_id AS "documentId",
                 min(created_at_ms)::float8 AS "createdAt"
          FROM app.knowledge_entries
          WHERE org_id = ${args.organizationId}
            AND document_id = ANY(${documentIds})
            AND deleted_at_ms IS NULL
          GROUP BY document_id
        `;
  const originOf = new Map(
    origins.map((origin) => [origin.documentId, origin.createdAt]),
  );
  return {
    page: rows.map((row) => ({
      id: row.id,
      topic: row.topic,
      content: row.content,
      source: row.source,
      createdAt:
        (row.documentId !== null ? originOf.get(row.documentId) : undefined) ??
        row.createdAt,
      updatedAt: row.createdAt,
    })),
    isDone: nextCursor === null,
    continueCursor: nextCursor === null ? '' : String(nextCursor),
  };
}
