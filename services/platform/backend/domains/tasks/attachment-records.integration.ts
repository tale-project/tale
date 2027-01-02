/**
 * Real Postgres, the object-store pin and the suite's own worker: a run is
 * handed a task's attachment only when a record says the organization's checks
 * have nothing against it [TASK-R113]. A record can be gone while the task
 * lists the file and its bytes are stored; the lane takes it away through the
 * door a person deletes a file with, then starts runs the way both engines
 * do (the brief, then the staging into a worker the lane stands in for):
 *
 * - a refused file stays out of the worker after its second check, and the
 *   prompt names it; a clean one is staged once its check cleared it;
 * - the record returns with one read queued, without an uploader, and two
 *   runs starting at once make one of each;
 * - a type no check reads is staged as before, and so are deliverables and
 *   attachments that kept their record, whose row no start touches;
 * - content that is gone brings no record, and the run fails by file name;
 * - a file whose record cannot be restored is withheld in words of its own;
 * - a person who can read the task opens the restored file and cannot delete
 *   it; it outlives the temp-file cleanup, and goes when the task drops it.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Sql } from 'postgres';
import { z } from 'zod';

import { getConfigRoot } from '../../core/lib/file_io.ts';
import {
  buildTaskPrompt,
  stageTaskInputs,
} from '../../core/tasks/agent_run_host.ts';
import { isTaskInputMissingError } from '../../core/tasks/task_input_missing_error.ts';
import { toJson } from '../../db/sql.ts';
import {
  awaitOrgScaffold,
  itestObjectStore,
  type RecordCheck,
  recordSkip,
  signUpOrgOwner,
  signUpUser,
  withCleanup,
} from '../../integration-lane-helpers.ts';
import { clearOrgConfigCaches } from '../../lib/org-config.ts';
import { deleteOrgBlobRefs, putOrgBlobBytes } from '../files/service.ts';
import { ensureDefaultObjectStore } from '../object_storage/bootstrap.ts';
import { BOUNDS_FILE } from '../retention/audit-trail.integration.ts';
import {
  applyRetentionBounds,
  runRetentionCleanup,
} from '../retention/service.ts';
import {
  restoreTaskAttachmentRecord,
  TASK_ATTACHMENT_SOURCE,
} from './attachment-records.ts';
import { readTaskBriefForRun } from './task-brief-read.ts';

const HOUR_MS = 3_600_000;
const SECRET = 'api_key = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"\n';
/** Ample for the suite's worker to read a few small files. */
const SETTLE_MS = 60_000;

const POLICY_FILE = [
  'documentsEnabled: false',
  'documentsRetentionDays: 365',
  'userTempEnabled: true',
  'userTempRetentionHours: 24',
  'agentTempEnabled: true',
  'agentTempRetentionHours: 24',
].join('\n');

interface FileRow {
  id: string;
  fileName: string;
  contentType: string;
  size: number;
  source: string | null;
  uploadedBy: string | null;
  textStatus: string | null;
  textErrorCode: string | null;
  lifecycleStatus: string | null;
}

const stageBody = z.object({
  files: z.array(z.object({ path: z.string(), url: z.string() })),
});

/** The worker's file door: it fetches what it is told to stage, as runnerd
 * does, and keeps the bytes by file name. */
async function startWorkerStandIn(base: string): Promise<{
  url: string;
  held: Map<string, string>;
  close: () => Promise<void>;
}> {
  const held = new Map<string, string>();
  const stage = async (raw: string) => {
    const staged: { path: string; bytes: number }[] = [];
    const skipped: { path: string; reason: string }[] = [];
    for (const file of stageBody.parse(JSON.parse(raw)).files) {
      const { pathname, search } = new URL(file.url);
      const res = await fetch(`${base}${pathname}${search}`);
      if (!res.ok) {
        skipped.push({ path: file.path, reason: `http_${res.status}` });
        continue;
      }
      const text = await res.text();
      held.set(path.basename(file.path), text);
      staged.push({ path: file.path, bytes: text.length });
    }
    return { staged, skipped, reconciled: true };
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        res.end(JSON.stringify({ entries: [] }));
        return;
      }
      stage(raw).then(
        (answer) => res.end(JSON.stringify(answer)),
        (error: unknown) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(error) }));
        },
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address !== 'object') {
    throw new Error('the worker stand-in has no port');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    held,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export async function checkTaskAttachmentRecords(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const store = itestObjectStore();
  if (!store) {
    recordSkip(
      record,
      'task files: a run is handed only attachments the checks have nothing against',
      'no ITEST_S3_ENDPOINT — the lane stores real bytes and stages them',
    );
    return;
  }
  // Idempotent; lets the lane run alone under ITEST_LANES.
  await ensureDefaultObjectStore(sql, {
    OBJECT_STORE_ENDPOINT: store.endpoint,
    OBJECT_STORE_BUCKET: 'itest-blobs',
    OBJECT_STORE_ACCESS_KEY: store.accessKeyId,
    OBJECT_STORE_SECRET_KEY: store.secretAccessKey,
  });
  const { ensureDefaultCorpusSchema } = await import('../knowledge/service.ts');
  await ensureDefaultCorpusSchema();

  const owner = await signUpOrgOwner(base, 'attachment-records');
  const { orgId } = owner;
  const reader = await signUpUser(base, 'attachment-records-reader');
  await sql`
    INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
    VALUES (gen_random_uuid(), ${orgId}, ${reader.userId}, 'member',
            ${new Date()})
  `;
  if (!(await awaitOrgScaffold(sql, owner.orgSlug))) {
    throw new Error('the organization scaffold did not settle');
  }
  const governanceDir = path.join(
    getConfigRoot('retention'),
    owner.orgSlug,
    'governance',
  );
  await mkdir(governanceDir, { recursive: true });
  await writeFile(path.join(governanceDir, 'retention.yml'), BOUNDS_FILE);
  await writeFile(
    path.join(governanceDir, 'retention-policy.yml'),
    POLICY_FILE,
  );
  clearOrgConfigCaches();
  await applyRetentionBounds(sql, {
    organizationId: orgId,
    actorId: owner.userId,
  });

  const projectId = randomUUID();
  const now = Date.now();
  await sql`
    INSERT INTO app.projects (id, org_id, name, created_by, created_at_ms,
                              updated_at_ms)
    VALUES (${projectId}, ${orgId}, 'Attachment records', ${owner.userId},
            ${now}, ${now})
  `;

  const send = (
    cookie: string,
    method: string,
    route: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${base}/api/app/${route}?orgId=${orgId}`, {
      method,
      headers: { 'content-type': 'application/json', cookie, origin: base },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asOwner = async (
    method: string,
    route: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await send(owner.cookie, method, route, body);
    if (!res.ok) {
      throw new Error(
        `${method} ${route}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`,
      );
    }
    return res.json();
  };

  interface Upload {
    fileId: string;
    fileName: string;
    fileType: string;
    fileSize: number;
  }
  const refs: string[] = [];
  /** What the task dialog's upload does: mint, PUT, register. */
  const upload = async (
    fileName: string,
    fileType: string,
    text: string,
  ): Promise<Upload> => {
    const handoff = z
      .object({ s3Ref: z.string(), url: z.string() })
      .parse(
        await asOwner('POST', 'files/blob-upload', { contentType: fileType }),
      );
    const put = await fetch(handoff.url, {
      method: 'PUT',
      headers: { 'content-type': fileType },
      body: text,
    });
    if (!put.ok) throw new Error(`upload ${fileName}: HTTP ${put.status}`);
    await asOwner('POST', 'files/register', {
      storageRef: handoff.s3Ref,
      fileName,
      contentType: fileType,
      source: 'user',
    });
    refs.push(handoff.s3Ref);
    return {
      fileId: handoff.s3Ref,
      fileName,
      fileType,
      fileSize: text.length,
    };
  };
  const createTask = async (
    title: string,
    attachments: readonly Upload[],
  ): Promise<string> =>
    z
      .object({ taskId: z.string() })
      .parse(await asOwner('POST', 'tasks', { projectId, title, attachments }))
      .taskId;
  const rowsOf = (ref: string) => sql<FileRow[]>`
    SELECT id, file_name AS "fileName", content_type AS "contentType",
           size::float8 AS size, source, uploaded_by AS "uploadedBy",
           text_status AS "textStatus", text_error_code AS "textErrorCode",
           lifecycle_status AS "lifecycleStatus"
    FROM app.file_metadata
    WHERE org_id = ${orgId} AND storage_ref = ${ref}
  `;
  const readJobsOf = async (fileId: string | undefined): Promise<number> => {
    const rows = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM pgboss.job
      WHERE name = 'rag.read_file' AND data ->> 'fileId' = ${fileId ?? ''}
    `;
    return rows[0]?.count ?? 0;
  };
  /** The record taken away as a person's delete does: the task still lists
   * the file, so its bytes stay. */
  const loseRecord = async (file: Upload): Promise<void> => {
    await asOwner('DELETE', `files/${encodeURIComponent(file.fileId)}`);
    if ((await rowsOf(file.fileId)).length > 0) {
      throw new Error(`${file.fileName} kept its record`);
    }
  };

  const worker = await startWorkerStandIn(base);
  const sandboxUrl = process.env.SANDBOX_URL;
  const sandboxToken = process.env.SANDBOX_TOKEN;
  /** A run's start up to its prompt, and what its worker then holds. */
  const startRun = async (taskId: string, checkWaitMs = SETTLE_MS) => {
    worker.held.clear();
    const brief = await readTaskBriefForRun(sql, taskId, { checkWaitMs });
    if (brief === null) throw new Error('the task is gone');
    const inputs = await stageTaskInputs(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the staging makes no call on it
      {} as Parameters<typeof stageTaskInputs>[0],
      {
        organizationId: orgId,
        sessionId: 'pa-attachment-records',
        taskId,
        attachments: brief.attachments,
        outputs: brief.outputs,
      },
    );
    return {
      held: Object.fromEntries(worker.held),
      withheld: Object.fromEntries(
        (inputs.withheld ?? []).map(({ name, why }) => [name, why]),
      ),
      prompt: buildTaskPrompt(
        { title: brief.title },
        undefined,
        '/agent/output',
        inputs,
      ),
    };
  };

  await withCleanup(
    [
      ['stops the worker stand-in', () => worker.close()],
      [
        'restores the sandbox address',
        async () => {
          if (sandboxUrl === undefined) delete process.env.SANDBOX_URL;
          else process.env.SANDBOX_URL = sandboxUrl;
          if (sandboxToken === undefined) delete process.env.SANDBOX_TOKEN;
          else process.env.SANDBOX_TOKEN = sandboxToken;
        },
      ],
      ['deletes the blobs', () => deleteOrgBlobRefs(sql, orgId, refs)],
      [
        'deletes the project with its tasks',
        () => sql`DELETE FROM app.projects WHERE id = ${projectId}`,
      ],
      [
        'deletes the file rows',
        () => sql`DELETE FROM app.file_metadata WHERE org_id = ${orgId}`,
      ],
      [
        'takes the organization out of later sweeps',
        async () => {
          await sql`
            DELETE FROM app.retention_applied_bounds WHERE org_id = ${orgId}
          `;
          await rm(governanceDir, { recursive: true, force: true });
          clearOrgConfigCaches();
        },
      ],
    ],
    async () => {
      process.env.SANDBOX_URL = worker.url;
      process.env.SANDBOX_TOKEN = 'itest-attachment-records';

      // ---- the record returns, and the second check decides -------------
      const refused = await upload('keys.txt', 'text/plain', SECRET);
      const clean = await upload('notes.txt', 'text/plain', 'plain notes');
      const unread = await upload('old.doc', 'application/msword', 'a doc');
      const kept = await upload('kept.txt', 'text/plain', 'kept record');
      const taskId = await createTask('Read the files', [
        refused,
        clean,
        unread,
        kept,
      ]);
      const deliverable = await putOrgBlobBytes(sql, orgId, {
        bytes: new TextEncoder().encode('a deliverable'),
        contentType: 'text/plain',
      });
      refs.push(deliverable);
      await sql`
        UPDATE app.tasks SET outputs = ${sql.json(
          toJson([{ fileId: deliverable, fileName: 'report.txt' }]),
        )}
        WHERE id = ${taskId}
      `;
      const first = await startRun(taskId);
      // The registered files settle before their records go.
      for (let waited = 0; waited < SETTLE_MS; waited += 200) {
        const states = await Promise.all(
          [refused, clean, kept].map(
            async (file) => (await rowsOf(file.fileId))[0]?.textStatus,
          ),
        );
        if (!states.some((s) => s === 'queued' || s === 'running')) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const keptBefore = (await rowsOf(kept.fileId))[0];
      for (const file of [refused, clean, unread]) await loseRecord(file);

      const eager = await startRun(taskId, 0);
      const cleanAfterEager = (await rowsOf(clean.fileId))[0];
      record(
        'task files: a run that does not wait is not handed a file whose check is still to decide [TASK-R113]',
        !('keys.txt' in eager.held) &&
          'keys.txt' in eager.withheld &&
          ('notes.txt' in eager.held
            ? cleanAfterEager?.textStatus === 'ready'
            : eager.withheld['notes.txt'] === 'checking'),
        `held=${JSON.stringify(eager.held)} withheld=${JSON.stringify(eager.withheld)} first start: ${JSON.stringify(first.withheld)}`,
      );

      for (let waited = 0; waited < SETTLE_MS; waited += 200) {
        const states = await Promise.all(
          [refused, clean].map(
            async (file) => (await rowsOf(file.fileId))[0]?.textStatus,
          ),
        );
        if (!states.some((s) => s === 'queued' || s === 'running')) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const next = await startRun(taskId);
      record(
        'task files: a refused attachment whose record was gone stays out of the worker after its second check, and the prompt names it [TASK-R113]',
        !('keys.txt' in next.held) &&
          isDeepStrictEqual(next.withheld, { 'keys.txt': 'secret-detected' }) &&
          next.prompt.includes('"keys.txt"'),
        `held=${Object.keys(next.held).join(',')} withheld=${JSON.stringify(next.withheld)}`,
      );
      record(
        'task files: the next turn stages the clean file, a type no check reads, the attachment that kept its record and the deliverable [TASK-R113]',
        isDeepStrictEqual(next.held, {
          'notes.txt': 'plain notes',
          'old.doc': 'a doc',
          'kept.txt': 'kept record',
          'report.txt': 'a deliverable',
        }),
        `held=${JSON.stringify(next.held)}`,
      );

      const restored = await Promise.all(
        [refused, clean, unread].map((file) => rowsOf(file.fileId)),
      );
      const reads = await Promise.all(
        restored.map((rows) => readJobsOf(rows[0]?.id)),
      );
      const [refusedRow] = restored[0] ?? [];
      record(
        'task files: the record returns once, as the task lists the file and the store measures it, with one read queued and no uploader [TASK-R113]',
        restored.every(
          (rows) =>
            rows.length === 1 &&
            rows[0]?.source === TASK_ATTACHMENT_SOURCE &&
            rows[0].uploadedBy === null,
        ) &&
          refusedRow?.fileName === 'keys.txt' &&
          refusedRow.contentType === 'text/plain' &&
          refusedRow.size === SECRET.length &&
          refusedRow.textStatus === 'refused' &&
          isDeepStrictEqual(reads, [1, 1, 0]),
        `rows=${JSON.stringify(restored)} reads=${reads.join(',')}`,
      );
      const keptAfter = await rowsOf(kept.fileId);
      record(
        'task files: a start leaves the record of an attachment that has one alone',
        keptAfter.length === 1 &&
          isDeepStrictEqual(keptAfter[0], keptBefore) &&
          (await rowsOf(deliverable)).length === 0,
        `before=${JSON.stringify(keptBefore)} after=${JSON.stringify(keptAfter)}`,
      );

      // ---- who reads the restored file ----------------------------------
      const opened = z
        .object({ urls: z.array(z.object({ url: z.string().nullable() })) })
        .parse(
          await (
            await send(reader.cookie, 'POST', 'files/urls', {
              fileIds: [clean.fileId],
            })
          ).json(),
        ).urls[0]?.url;
      const text =
        typeof opened === 'string' ? await (await fetch(opened)).text() : null;
      const readerDelete = await send(
        reader.cookie,
        'DELETE',
        `files/${encodeURIComponent(clean.fileId)}`,
      );
      record(
        'task files: a person who can read the task opens the restored file, and may not delete it [TASK-R113]',
        text === 'plain notes' && readerDelete.status === 403,
        `text=${JSON.stringify(text)} delete=${readerDelete.status} (want 403)`,
      );

      // ---- how long the restored record lives ---------------------------
      await sql`
        UPDATE app.file_metadata SET created_at_ms = ${Date.now() - 48 * HOUR_MS}
        WHERE org_id = ${orgId} AND storage_ref = ${clean.fileId}
      `;
      await runRetentionCleanup(sql);
      const afterCleanup = await rowsOf(clean.fileId);
      await asOwner('POST', `tasks/${taskId}`, { attachments: [] });
      const afterDrop = await rowsOf(clean.fileId);
      record(
        'task files: the restored record outlives the temp-file cleanup and goes when the task lets go of the file [TASK-R113]',
        afterCleanup.length === 1 &&
          afterDrop.every((row) => row.lifecycleStatus === 'trashed'),
        `after cleanup=${afterCleanup.length} (want 1), after the edit=${JSON.stringify(afterDrop.map((row) => row.lifecycleStatus))} (want trashed or none)`,
      );

      // ---- two runs at once ---------------------------------------------
      const shared = await upload('shared.txt', 'text/plain', 'shared text');
      const sharedTask = await createTask('Two at once', [shared]);
      await loseRecord(shared);
      const briefs = await Promise.all(
        Array.from({ length: 4 }, () =>
          readTaskBriefForRun(sql, sharedTask, { checkWaitMs: SETTLE_MS }),
        ),
      );
      const sharedRows = await rowsOf(shared.fileId);
      const sharedReads = await readJobsOf(sharedRows[0]?.id);
      record(
        'task files: runs starting at once make one record and one check [TASK-R113]',
        sharedRows.length === 1 &&
          sharedReads === 1 &&
          briefs.every(
            (brief) =>
              brief?.attachments.length === 1 &&
              brief.attachments[0]?.withheld === undefined,
          ),
        `rows=${sharedRows.length} reads=${sharedReads} (want 1, 1) briefs=${JSON.stringify(briefs.map((brief) => brief?.attachments))}`,
      );

      // ---- a recording -----------------------------------------------------
      const memo = await upload('memo.wav', 'audio/wav', 'not really a wav');
      const memoTask = await createTask('A recording', [memo]);
      await loseRecord(memo);
      const outcome = await restoreTaskAttachmentRecord(sql, {
        organizationId: orgId,
        taskId: memoTask,
        storageRef: memo.fileId,
      });
      const memoRows = await sql<{ transcription: string | null }[]>`
        SELECT transcription_status AS transcription FROM app.file_metadata
        WHERE org_id = ${orgId} AND storage_ref = ${memo.fileId}
      `;
      record(
        'task files: a recording whose record was gone is queued for its transcript, as at upload [TASK-R113]',
        outcome === 'restored' &&
          memoRows.length === 1 &&
          memoRows[0]?.transcription !== null,
        `outcome=${outcome} rows=${JSON.stringify(memoRows)}`,
      );

      // ---- content gone, and a record that cannot return ----------------
      const gone = await upload('gone.txt', 'text/plain', 'soon gone');
      const goneTask = await createTask('Content gone', [gone]);
      await loseRecord(gone);
      await deleteOrgBlobRefs(sql, orgId, [gone.fileId]);
      const failure: unknown = await startRun(goneTask).then(
        () => null,
        (error: unknown) => error,
      );
      record(
        'task files: an attachment whose content is gone gets no record, and the run fails by its name [TASK-R113]',
        isTaskInputMissingError(failure) &&
          isDeepStrictEqual(failure.fileNames, ['gone.txt']) &&
          (await rowsOf(gone.fileId)).length === 0,
        `failure=${String(failure)}`,
      );

      const foreign = {
        fileId: `s3:${owner.orgSlug}-elsewhere/${randomUUID()}`,
        fileName: 'foreign.txt',
        fileType: 'text/plain',
        fileSize: 1,
      };
      await sql`
        UPDATE app.tasks SET attachments = ${sql.json(toJson([foreign]))}
        WHERE id = ${sharedTask}
      `;
      const unrestorable = await startRun(sharedTask);
      const unlisted = await restoreTaskAttachmentRecord(sql, {
        organizationId: orgId,
        taskId: sharedTask,
        storageRef: shared.fileId,
      }).catch((error: unknown) => String(error));
      record(
        'task files: a file whose record cannot be restored is withheld in words of its own, and one the task does not list gets none [TASK-R113]',
        isDeepStrictEqual(unrestorable.held, {}) &&
          isDeepStrictEqual(unrestorable.withheld, {
            'foreign.txt': 'unchecked',
          }) &&
          unrestorable.prompt.includes('could not be started on it') &&
          (await rowsOf(foreign.fileId)).length === 0 &&
          unlisted === 'not_listed',
        `withheld=${JSON.stringify(unrestorable.withheld)} unlisted=${unlisted}`,
      );
    },
  );
}
