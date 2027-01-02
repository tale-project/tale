import { setTimeout as sleep } from 'node:timers/promises';

import { transactSerializable } from '@tale/shared/db/serializable';
import type { Sql } from 'postgres';

import { isAudioOrVideo } from '../../../lib/shared/file-types.ts';
import {
  parseBlobRef,
  s3KeyBelongsToOrg,
} from '../../core/lib/storage/blob_ref.ts';
import { locateOrgObject } from '../../lib/object-store.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import { withheldFile, type WithheldFile } from '../agent_tools/artifacts.ts';
import { MAX_UPLOAD_BYTES } from '../files/service.ts';
import { queueTranscription } from '../files/transcription.ts';
import { queueUploadChecks } from '../files/upload-checks.ts';
import { parseTaskAttachments } from './service.ts';

/**
 * The file records of a task's attachments. A task lists an attachment by its
 * blob ref, and the verdict of the organization's checks stands on the file's
 * row (`app.file_metadata`). A row can be gone while the task still lists the
 * file and its content is still stored. Such a file has no verdict, so no
 * run may be handed it; a run's start records it again and has it checked as
 * a new upload is [TASK-R113].
 */

/** The `source` of a row restored for a task's attachment. Its own value, as
 * a deliverable has `task-output`: the temp-file cleanup takes `user` and
 * `agent` rows alone, and this row goes when its task lets go of the file
 * (`releaseUnlistedTaskBlobRefs`), not after a day. */
export const TASK_ATTACHMENT_SOURCE = 'task-attachment';

/** How long a run's start waits for the checks it queued. A read takes
 * seconds; a file still being checked after this is left out of the turn. */
const CHECK_WAIT_MS = 20_000;
const CHECK_POLL_MS = 500;

/** How long a run's start goes on restoring records: an object store that
 * does not answer must not hold the start for each attachment in turn. */
const RESTORE_BUDGET_MS = 30_000;

export type AttachmentRecordOutcome =
  /** The file had no row and has one again, its check queued. */
  | 'restored'
  /** The file has a row already. */
  | 'present'
  /** No store of the organization holds the content; no row was written. */
  | 'content_missing'
  /** The task does not list the file (any more); no row was written. */
  | 'not_listed';

/**
 * Record ONE attachment of a task again when its row is gone: name and type
 * as the task lists them, the size the store reports, and the checks a new
 * upload gets, in the transaction that writes the row. Throws when the record
 * cannot be restored or its check cannot be queued — the caller must then
 * treat the file as unchecked.
 *
 * The uploader stays empty: the task does not record who attached the file,
 * and a guess would give that person rights over it. The file reads through
 * the task that lists it (`files/access.ts`).
 *
 * Serializable, as the register door is: two callers that both find no row,
 * or one that meets a registration or an edit that drops the file, cannot
 * both commit — the loser runs again and sees what the other wrote.
 */
export async function restoreTaskAttachmentRecord(
  sql: Sql,
  args: {
    readonly organizationId: string;
    readonly taskId: string;
    readonly storageRef: string;
  },
): Promise<AttachmentRecordOutcome> {
  const orgSlug = await resolveOrgSlug(sql, args.organizationId);
  if (orgSlug === null) throw new Error('The organization has no slug');
  const parsed = parseBlobRef(args.storageRef);
  if (parsed.backend !== 's3' || !s3KeyBelongsToOrg(parsed.key, orgSlug)) {
    throw new Error('The file is not stored under its organization');
  }
  // Every store that may hold it: a file added before the organization
  // connected its own bucket is still in the deployment's.
  const located = await locateOrgObject(orgSlug, parsed.key);
  if (located === null) return 'content_missing';
  const { size } = located.head;
  if (size > MAX_UPLOAD_BYTES) {
    throw new Error('The stored file is over the upload limit');
  }

  return await transactSerializable(sql, async (tx) => {
    const tasks = await tx<{ attachments: unknown }[]>`
      SELECT attachments FROM app.tasks
      WHERE id = ${args.taskId} AND org_id = ${args.organizationId}
      LIMIT 1
    `;
    const entry = parseTaskAttachments(tasks[0]?.attachments).find(
      (file) => file.fileId === args.storageRef,
    );
    if (entry === undefined) return 'not_listed';
    const existing = await tx<{ id: string }[]>`
      SELECT id FROM app.file_metadata
      WHERE org_id = ${args.organizationId}
        AND storage_ref = ${args.storageRef}
      LIMIT 1
    `;
    if (existing.length > 0) return 'present';
    const contentType =
      entry.fileType === '' ? 'application/octet-stream' : entry.fileType;
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO app.file_metadata (
        org_id, storage_ref, file_name, content_type, size, source,
        created_at_ms
      ) VALUES (
        ${args.organizationId}, ${args.storageRef}, ${entry.fileName},
        ${contentType}, ${size}, ${TASK_ATTACHMENT_SOURCE}, ${Date.now()}
      )
      RETURNING id
    `;
    const fileId = inserted[0]?.id;
    if (fileId === undefined) {
      throw new Error('FILE_REGISTER_FAILED: the insert answered no row');
    }
    await queueUploadChecks(tx, {
      fileId,
      organizationId: args.organizationId,
      fileName: entry.fileName,
      contentType,
    });
    if (isAudioOrVideo(contentType)) {
      await queueTranscription(tx, {
        organizationId: args.organizationId,
        storageRef: args.storageRef,
        fileName: entry.fileName,
        contentType,
      });
    }
    return 'restored';
  });
}

/** What the files' rows say of each ref: why no tool may take it, or
 * `undefined` when nothing is against it — read as every tool that takes
 * files reads it, the earliest row of a ref first. A ref with no row is
 * absent: nothing vouches for it. */
export async function readAttachmentVerdicts(
  sql: Sql,
  organizationId: string,
  refs: readonly string[],
): Promise<Map<string, WithheldFile | undefined>> {
  const verdicts = new Map<string, WithheldFile | undefined>();
  if (refs.length === 0) return verdicts;
  const rows = await sql<
    ({ ref: string } & Parameters<typeof withheldFile>[0])[]
  >`
    SELECT storage_ref AS ref,
           text_status AS "textStatus", text_error_code AS "textErrorCode",
           rag_status AS "ragStatus", rag_error_code AS "ragErrorCode"
    FROM app.file_metadata
    WHERE org_id = ${organizationId}
      AND storage_ref = ANY(${[...refs]})
    ORDER BY created_at_ms ASC
  `;
  for (const row of rows) {
    if (!verdicts.has(row.ref)) verdicts.set(row.ref, withheldFile(row));
  }
  return verdicts;
}

/**
 * Before a run is told of its task's files: record again each attachment
 * whose row is gone, and wait a moment for the checks that queued, so a run
 * on an older task rarely has to go without its files. Attachments that have
 * a row are neither touched nor waited for. Never throws for one file — it
 * stays without a record, and the brief withholds it. Answers the refs whose
 * content no store holds.
 */
export async function ensureTaskAttachmentRecords(
  sql: Sql,
  taskId: string,
  options: { readonly checkWaitMs?: number } = {},
): Promise<ReadonlySet<string>> {
  const missing = new Set<string>();
  const tasks = await sql<{ organizationId: string; attachments: unknown }[]>`
    SELECT org_id AS "organizationId", attachments
    FROM app.tasks WHERE id = ${taskId} LIMIT 1
  `;
  const task = tasks[0];
  if (task === undefined) return missing;
  const { organizationId } = task;
  const refs = parseTaskAttachments(task.attachments).map(
    (file) => file.fileId,
  );
  const recorded = await readAttachmentVerdicts(sql, organizationId, refs);
  const queued: string[] = [];
  const restoreUntil = Date.now() + RESTORE_BUDGET_MS;
  for (const storageRef of new Set(refs)) {
    if (recorded.has(storageRef)) continue;
    if (Date.now() >= restoreUntil) {
      console.warn(
        `[task-agent] restoring file records of task ${taskId} took too long; the rest wait for its next run`,
      );
      break;
    }
    try {
      const outcome = await restoreTaskAttachmentRecord(sql, {
        organizationId,
        taskId,
        storageRef,
      });
      if (outcome === 'content_missing') missing.add(storageRef);
      else if (outcome !== 'not_listed') queued.push(storageRef);
    } catch (error) {
      console.warn(
        `[task-agent] the file record of an attachment of task ${taskId} could not be restored; the run goes without the file:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const waitUntil = Date.now() + (options.checkWaitMs ?? CHECK_WAIT_MS);
  while (queued.length > 0) {
    const verdicts = await readAttachmentVerdicts(sql, organizationId, queued);
    if (![...verdicts.values()].includes('checking')) break;
    const left = waitUntil - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(CHECK_POLL_MS, left));
  }
  return missing;
}
