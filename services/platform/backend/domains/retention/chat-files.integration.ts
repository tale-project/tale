/**
 * Real Postgres proof that a chat's files live as long as the chat, on an
 * organization of its own whose two temp-file cleanups run at 168 hours (the
 * ticket's setting) and whose chat history is kept for 30 days:
 *
 * - an upload and a file the assistant made, both far past their window,
 *   survive — row and bytes — while the chat they belong to still exists:
 *   an active one, one in the Trash, one the cleanup expired, and every
 *   version of a chat that was edited (a file registered against a hidden
 *   edit tail included);
 * - the same files with no chat behind them are deleted, bytes with them:
 *   an upload that never got a thread, an agent output no thread holds, a
 *   file whose chat is gone, and the files of a task run's transcript and of
 *   a task discussion, which are threads but not chats;
 * - a file younger than its window is left alone either way;
 * - a held member's files stay while the hold stands and age out once it is
 *   released;
 * - when the chat goes — expired past its grace and purged by the cleanup,
 *   or purged on its own as an erasure does — the files it held are loose
 *   from that moment: the same run deletes the ones past their window, and
 *   a younger one goes when it ages out.
 *
 * Every chat is written the way the app writes one (`kind` and `chat_type`
 * `direct`), except the one the chat-history sweep must reach, which is the
 * kind that sweep lists.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Sql } from 'postgres';

import { getConfigRoot } from '../../core/lib/file_io.ts';
import {
  AUDIT_WRITE_ORDER,
  itestObjectStore,
  recordSkip,
} from '../../integration-lane-helpers.ts';
import { clearOrgConfigCaches } from '../../lib/org-config.ts';
import { storeThreadArtifact } from '../agent_tools/artifacts.ts';
import { chatShimHandlers } from '../chat/shim.ts';
import {
  deleteOrgBlobRefs,
  putOrgBlobBytes,
  statOrgBlob,
} from '../files/service.ts';
import { ensureDefaultObjectStore } from '../object_storage/bootstrap.ts';
import { BOUNDS_FILE } from './audit-trail.integration.ts';
import {
  applyRetentionBounds,
  purgeThreadLineage,
  runRetentionCleanup,
} from './service.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The ticket's setting: both temp-file cleanups at one week. */
const WINDOW_HOURS = 168;
/** Past the window by three days. */
const OLD_HOURS = WINDOW_HOURS + 72;
/** Well inside it. */
const YOUNG_HOURS = 2;

const POLICY_FILE = [
  // A policy without a documents window is no policy to the sweep.
  'documentsEnabled: false',
  'documentsRetentionDays: 365',
  'chatHistoryEnabled: true',
  'chatHistoryRetentionDays: 30',
  'userTempEnabled: true',
  `userTempRetentionHours: ${WINDOW_HOURS}`,
  'agentTempEnabled: true',
  `agentTempRetentionHours: ${WINDOW_HOURS}`,
  'deletionGraceDays: 2',
].join('\n');

type Source = 'user' | 'agent';
type Fate = 'kept' | 'gone';

interface Seed {
  label: string;
  source: Source;
  /** The thread the row names, or null for a file no thread holds. */
  thread: string | null;
  /** Whose upload it is; the chat's owner unless a label says otherwise. */
  by: string;
  ageHours: number;
}

/** What a label's row and bytes look like after a run. */
type Standing = 'kept' | 'gone' | 'row only' | 'bytes only';

export async function checkChatFilesLiveWithTheirChat(
  sql: Sql,
  ctx: { userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const subject = 'retention: a chat’s files live as long as the chat';
  const store = itestObjectStore();
  if (!store) {
    recordSkip(
      record,
      subject,
      'no ITEST_S3_ENDPOINT — the lane stores real bytes and reads them back',
    );
    return;
  }
  const { userId } = ctx;
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const orgSlug = `itest-chat-files-${tag}`;
  const heldUser = `itest-cf-held-${tag}`;
  const now = Date.now();

  // Idempotent; lets the lane run alone under ITEST_LANES. The release the
  // sweep makes de-indexes the corpus and deletes the bytes, so both exist.
  await ensureDefaultObjectStore(sql, {
    OBJECT_STORE_ENDPOINT: store.endpoint,
    OBJECT_STORE_BUCKET: 'itest-blobs',
    OBJECT_STORE_ACCESS_KEY: store.accessKeyId,
    OBJECT_STORE_SECRET_KEY: store.secretAccessKey,
  });
  const { ensureDefaultCorpusSchema } = await import('../knowledge/service.ts');
  await ensureDefaultCorpusSchema();

  await sql`
    INSERT INTO "organization" ("id", "name", "slug", "createdAt")
    VALUES (${orgId}, 'Chat files retention', ${orgSlug}, now())
  `;
  const orgConfigDir = path.join(getConfigRoot('retention'), orgSlug);
  await mkdir(path.join(orgConfigDir, 'governance'), { recursive: true });
  await writeFile(
    path.join(orgConfigDir, 'governance', 'retention.yml'),
    BOUNDS_FILE,
  );
  await writeFile(
    path.join(orgConfigDir, 'governance', 'retention-policy.yml'),
    POLICY_FILE,
  );
  clearOrgConfigCaches();
  await applyRetentionBounds(sql, { organizationId: orgId, actorId: userId });

  // --- The chats. A chat has both rows, thread and metadata. --------------
  const chat = async (spec: {
    title: string;
    kind: string;
    status: 'active' | 'trashed' | 'expired';
    statusChangedAt: number | null;
    updatedAt: number;
    version?: { rootId: string };
  }): Promise<string> => {
    const thread = await sql<{ id: string }[]>`
      INSERT INTO app.threads (org_id, user_id, title, kind, created_at_ms,
                               updated_at_ms)
      VALUES (${orgId}, ${userId}, ${spec.title}, ${spec.kind},
              ${spec.updatedAt}, ${spec.updatedAt})
      RETURNING id
    `;
    const threadId = thread[0]?.id ?? '';
    await sql`
      INSERT INTO app.thread_metadata (
        thread_id, org_id, user_id, chat_type, status, status_changed_at_ms,
        hidden, branch_root_id, branch_parent_id, branch_fork_sequence,
        created_at_ms
      ) VALUES (
        ${threadId}, ${orgId}, ${userId}, ${spec.kind}, ${spec.status},
        ${spec.statusChangedAt}, ${spec.version ? true : null},
        ${spec.version?.rootId ?? null}, ${spec.version?.rootId ?? null},
        ${spec.version ? 1 : null}, ${spec.updatedAt}
      )
    `;
    await sql`
      INSERT INTO app.messages (
        thread_id, org_id, "order", step_order, role, text, status,
        created_at_ms
      ) VALUES (${threadId}, ${orgId}, 0, 0, 'user', ${`words of ${spec.title}`},
                'complete', ${spec.updatedAt})
    `;
    return threadId;
  };
  /** A thread that is not a chat: bare, no metadata row, as a task run's
   * transcript and a task's discussion are written. */
  const bareThread = async (kind: string): Promise<string> => {
    const thread = await sql<{ id: string }[]>`
      INSERT INTO app.threads (org_id, user_id, title, kind, created_at_ms,
                               updated_at_ms)
      VALUES (${orgId}, ${userId}, ${kind}, ${kind}, ${now}, ${now})
      RETURNING id
    `;
    return thread[0]?.id ?? '';
  };

  const live = await chat({
    title: 'cf live',
    kind: 'direct',
    status: 'active',
    statusChangedAt: null,
    updatedAt: now,
  });
  const trashed = await chat({
    title: 'cf trashed',
    kind: 'direct',
    status: 'trashed',
    statusChangedAt: now - DAY_MS,
    updatedAt: now - 5 * DAY_MS,
  });
  const expired = await chat({
    title: 'cf expired',
    kind: 'direct',
    status: 'expired',
    statusChangedAt: now - DAY_MS,
    updatedAt: now - 40 * DAY_MS,
  });
  // A chat that was edited: the root, and the hidden version the edit made.
  const versioned = await chat({
    title: 'cf versioned',
    kind: 'direct',
    status: 'active',
    statusChangedAt: null,
    updatedAt: now,
  });
  const version = await chat({
    title: 'cf versioned tail',
    kind: 'direct',
    status: 'active',
    statusChangedAt: null,
    updatedAt: now,
    version: { rootId: versioned },
  });
  // The chat the cleanup itself purges: the kind its chat-history sweep
  // lists, expired a day into a two-day grace for now.
  const doomed = await chat({
    title: 'cf doomed',
    kind: 'chat',
    status: 'expired',
    statusChangedAt: now - DAY_MS,
    updatedAt: now - 40 * DAY_MS,
  });
  const transcript = await bareThread('task_run');
  const discussion = await bareThread('task_discussion');
  const goneChat = randomUUID();

  // --- The files. ---------------------------------------------------------
  const seeds: Seed[] = [];
  const seed = (
    label: string,
    source: Source,
    thread: string | null,
    ageHours: number,
    by = userId,
  ): void => {
    seeds.push({ label, source, thread, by, ageHours });
  };
  for (const [name, thread] of [
    ['live', live],
    ['trashed', trashed],
    ['expired', expired],
    ['versioned', versioned],
    ['doomed', doomed],
  ] as const) {
    seed(`${name} upload`, 'user', thread, OLD_HOURS);
    seed(`${name} agent`, 'agent', thread, OLD_HOURS);
  }
  // Registered against the hidden version the URL showed, not the root.
  seed('version upload', 'user', version, OLD_HOURS);
  seed('doomed young upload', 'user', doomed, YOUNG_HOURS);
  seed('loose upload', 'user', null, OLD_HOURS);
  seed('loose agent', 'agent', null, OLD_HOURS);
  seed('gone upload', 'user', goneChat, OLD_HOURS);
  seed('gone agent', 'agent', goneChat, OLD_HOURS);
  seed('transcript agent', 'agent', transcript, OLD_HOURS);
  seed('discussion upload', 'user', discussion, OLD_HOURS);
  seed('young loose upload', 'user', null, YOUNG_HOURS);
  seed('young loose agent', 'agent', null, YOUNG_HOURS);
  seed('held loose upload', 'user', null, OLD_HOURS, heldUser);
  seed('held loose agent', 'agent', null, OLD_HOURS, heldUser);

  const bind =
    chatShimHandlers(sql)[
      'file_metadata/internal_mutations:bindStorageIdsToThread'
    ];
  const refs = new Map<string, string>();
  for (const file of seeds) {
    const ageMs = file.ageHours * HOUR_MS;
    const bytes = new TextEncoder().encode(`chat files lane: ${file.label}`);
    const chatHeld = file.thread !== null && file.thread !== goneChat;
    if (file.source === 'agent' && file.thread !== null && chatHeld) {
      // The writer a chat turn uses: it binds the file to the thread.
      const made = await storeThreadArtifact(
        sql,
        { organizationId: orgId, userId: file.by, threadId: file.thread },
        {
          name: `${file.label}.txt`,
          mediaType: 'text/plain',
          bytes,
        },
      );
      refs.set(file.label, made.ref);
    } else {
      const ref = await putOrgBlobBytes(sql, orgId, {
        bytes,
        contentType: 'text/plain',
      });
      // An upload names its thread when the page knows it (the version the
      // URL shows); one sent from a new chat is bound by the send itself.
      const atRegister = file.label === 'version upload' || !chatHeld;
      await sql`
        INSERT INTO app.file_metadata (
          org_id, storage_ref, file_name, content_type, size, source,
          uploaded_by, thread_id, skip_rag_indexing, created_at_ms
        ) VALUES (
          ${orgId}, ${ref}, ${`${file.label}.txt`}, 'text/plain',
          ${bytes.byteLength}, ${file.source}, ${file.by},
          ${atRegister ? file.thread : null}, true, ${now}
        )
      `;
      if (!atRegister && file.thread !== null) {
        await bind?.({
          organizationId: orgId,
          userId: file.by,
          threadId: file.thread,
          storageIds: [ref],
        });
      }
      refs.set(file.label, ref);
    }
    await sql`
      UPDATE app.file_metadata SET created_at_ms = ${now - ageMs}
      WHERE org_id = ${orgId} AND storage_ref = ${refs.get(file.label) ?? ''}
    `;
  }

  const standing = async (label: string): Promise<Standing> => {
    const ref = refs.get(label) ?? '';
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM app.file_metadata
      WHERE org_id = ${orgId} AND storage_ref = ${ref}
    `;
    const bytes = (await statOrgBlob(sql, orgId, ref)) !== null;
    if (rows.length > 0 && bytes) return 'kept';
    if (rows.length === 0 && !bytes) return 'gone';
    return rows.length > 0 ? 'row only' : 'bytes only';
  };
  /** The labels that are not as `fate` says, each with how it stands. */
  const offenders = async (
    labels: readonly string[],
    fate: Fate,
  ): Promise<string> => {
    const wrong: string[] = [];
    for (const label of labels) {
      const state = await standing(label);
      if (state !== fate) wrong.push(`${label} → ${state}`);
    }
    return wrong.length === 0 ? 'none' : wrong.join('; ');
  };
  const checkGroup = async (
    name: string,
    labels: readonly string[],
    fate: Fate,
    after: string,
  ): Promise<void> => {
    const wrong = await offenders(labels, fate);
    record(
      name,
      wrong === 'none',
      `${after}: ${labels.length} file(s) want ${fate}; not so: ${wrong}`,
    );
  };

  const chatHeldFiles = [
    'live upload',
    'live agent',
    'trashed upload',
    'trashed agent',
    'expired upload',
    'expired agent',
    'versioned upload',
    'versioned agent',
    'version upload',
  ];
  const looseFiles = [
    'loose upload',
    'loose agent',
    'gone upload',
    'gone agent',
    'transcript agent',
    'discussion upload',
  ];
  const youngFiles = ['young loose upload', 'young loose agent'];
  const heldFiles = ['held loose upload', 'held loose agent'];
  const doomedFiles = ['doomed upload', 'doomed agent'];

  // --- Run 1: a custodian hold on one member; every chat still stands. ----
  const hold = await sql<{ id: string }[]>`
    INSERT INTO app.legal_holds (
      org_id, target_type, target_id, target_label, reason, placed_by,
      placed_at_ms
    ) VALUES (
      ${orgId}, 'userMembership', ${heldUser}, 'itest held custodian',
      'chat files retention probe', ${userId}, ${now}
    ) RETURNING id
  `;
  await runRetentionCleanup(sql);
  const first = 'after the first run, every chat still standing';
  await checkGroup(
    'retention: the files of a chat that is kept — active, in the Trash, expired within its grace, or a version of an edited chat — outlive the temp-file windows, bytes with them',
    [...chatHeldFiles, ...doomedFiles, 'doomed young upload'],
    'kept',
    first,
  );
  await checkGroup(
    'retention: loose files past their windows are deleted with their bytes — no thread, a chat that is gone, a task run’s transcript, a task’s discussion',
    looseFiles,
    'gone',
    first,
  );
  await checkGroup(
    'retention: a file younger than its window is untouched, the chat’s or loose',
    [...youngFiles, 'doomed young upload'],
    'kept',
    first,
  );
  await checkGroup(
    'retention: a held member’s loose files stay while the hold stands',
    heldFiles,
    'kept',
    first,
  );

  // --- Run 2: the hold is released and the doomed chat passes its grace. --
  await sql`
    UPDATE app.legal_holds SET released_at_ms = ${Date.now()}
    WHERE id = ${hold[0]?.id ?? ''}
  `;
  await sql`
    UPDATE app.thread_metadata SET status_changed_at_ms = ${now - 3 * DAY_MS}
    WHERE thread_id = ${doomed}
  `;
  await runRetentionCleanup(sql);
  const second = 'after the run that purged the doomed chat';
  const doomedLeft = await sql<{ id: string }[]>`
    SELECT thread_id AS id FROM app.thread_metadata WHERE thread_id = ${doomed}
  `;
  await checkGroup(
    'retention: once the cleanup purges a chat, the files of it past their windows go in the same run',
    doomedFiles,
    'gone',
    `${second} (chat rows left: ${doomedLeft.length}, want 0)`,
  );
  await checkGroup(
    'retention: a purged chat’s file younger than its window stays until it ages out',
    ['doomed young upload'],
    'kept',
    second,
  );
  await checkGroup(
    'retention: a released member’s loose files age out with the rest',
    heldFiles,
    'gone',
    second,
  );
  await checkGroup(
    'retention: the files of the chats still kept are still there after a second run',
    chatHeldFiles,
    'kept',
    second,
  );

  // --- Run 3: the young file of the purged chat ages; an erasure purges
  // the edited chat, root and version together. ---------------------------
  await sql`
    UPDATE app.file_metadata SET created_at_ms = ${Date.now() - OLD_HOURS * HOUR_MS}
    WHERE org_id = ${orgId}
      AND storage_ref = ${refs.get('doomed young upload') ?? ''}
  `;
  const purgedThreads = await purgeThreadLineage(sql, orgId, versioned);
  await runRetentionCleanup(sql);
  const third = `after the run that followed a purge of the edited chat (${purgedThreads} thread rows)`;
  await checkGroup(
    'retention: a purged chat’s young file goes once it ages out, and an erased chat’s files go with the next cleanup, every version’s included',
    [
      'doomed young upload',
      'versioned upload',
      'versioned agent',
      'version upload',
    ],
    'gone',
    third,
  );
  await checkGroup(
    'retention: the files of the chats that remain are untouched by it',
    [
      'live upload',
      'live agent',
      'trashed upload',
      'trashed agent',
      'expired upload',
      'expired agent',
    ],
    'kept',
    third,
  );

  // The cleanup's record of each run counts what it deleted: the loose files
  // of its sources, never a file a chat kept.
  const recorded = await sql<{ counts: Record<string, number> | null }[]>`
    SELECT metadata->'counts' AS counts
    FROM app.audit_logs
    WHERE org_id = ${orgId} AND action = 'file_metadata.retention_deleted'
    ORDER BY ${sql.unsafe(AUDIT_WRITE_ORDER)}
  `;
  const counts = recorded.map((row) => row.counts);
  const wantCounts = [
    { userTemp: 3, agentTemp: 3 },
    { userTemp: 2, agentTemp: 2 },
    { userTemp: 3, agentTemp: 1 },
  ];
  record(
    'retention: the record of each run counts the loose files it deleted, per source, and none a chat kept',
    isDeepStrictEqual(counts, wantCounts),
    `destruction rows=${JSON.stringify(counts)} (want ${JSON.stringify(wantCounts)})`,
  );

  // Later lanes sweep the fleet; this organization leaves it, and the bytes
  // of the files that are still kept go with it.
  await deleteOrgBlobRefs(sql, orgId, [...refs.values()]);
  await sql`DELETE FROM app.retention_applied_bounds WHERE org_id = ${orgId}`;
  await sql`DELETE FROM app.legal_holds WHERE org_id = ${orgId}`;
  await sql`DELETE FROM app.file_metadata WHERE org_id = ${orgId}`;
  await sql`DELETE FROM app.threads WHERE org_id = ${orgId}`;
  await rm(orgConfigDir, { recursive: true, force: true });
}
