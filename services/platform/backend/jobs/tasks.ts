/**
 * Central registry mapping task identifiers to payload shapes and queue
 * options. Every enqueue site and every worker handler must go through this
 * map so the identifier/payload contract stays typechecked end to end; each
 * logical identifier selects the options below; `physicalTaskQueue` owns
 * the execution protocol's pg-boss queue name.
 *
 * Delivery is at-least-once: every handler must be idempotent, deriving its
 * idempotency key from durable ids (run id, node id, item index) — never
 * minting one per attempt.
 */
import { ENGINE_PROTOCOL } from '../../lib/engine/core/protocol.ts';

/** Keep legacy workers off work whose writer protocol they do not obey.
 * Only these effect-capable queues change physical identity. Callers,
 * handlers, budgets and policies continue to use their typed logical names.
 * Already physical names and unrelated queues pass through unchanged. */
export function physicalTaskQueue(name: string): string {
  switch (name) {
    case 'automation.step':
    case 'automation.poll':
    case 'automation.agent_turn':
    case 'automation.agent_drive':
    case 'automation.ask_resume':
      return `automation.v${ENGINE_PROTOCOL}.${name.slice('automation.'.length)}`;
    default:
      return name;
  }
}

export interface TaskPayloads {
  /** Health/latency probe; also used by the integration check. */
  noop: { seq?: number; sentAtMs?: number };
  /** Seed a new org's on-disk config tree from the builtin catalog. */
  'org.scaffold': {
    orgSlug: string;
    cleanFirst?: boolean;
    fillMissing?: boolean;
  };
  /** Tear down a deleted org's slug-keyed remains — corpus rows, blobs,
   *  config subtree — then clear its slug tombstone. */
  'org.cleanup_files': { orgSlug: string };
  /** Fail transcriptions whose runner died; cascade to their video jobs. */
  'watchdog.transcriptions': Record<string, never>;
  /** Reconcile stalled RAG rows against the knowledge corpus. */
  'watchdog.rag_indexing': Record<string, never>;
  /** Resume the knowledge work a usage limit parked, once it may run. */
  'knowledge.resume_usage_limited': Record<string, never>;
  /** Read OpenRouter's model prices again once the last reading is a day
   * old (`domains/providers/model-prices.ts`). */
  'providers.refresh_model_prices': Record<string, never>;
  /** Fail erasure runs whose processor never finished. */
  'watchdog.erasures': Record<string, never>;
  /** Revoke sessions idle past their org's policy window. */
  'governance.revoke_idle_sessions': Record<string, never>;
  /** Fleet-wide GC of expired TTS audio chunks. */
  'tts.gc_chunks': Record<string, never>;
  /** Task start/due/overdue notification ladder (hourly). */
  'tasks.enforce_dates': Record<string, never>;
  /** Continue repeating tasks whose due day began (every five minutes). */
  'tasks.repeat_on_due': Record<string, never>;
  /** Ask every switched-on project dispatch that is due for a pass, and drop
   * pass records older than a week (every minute). */
  'tasks.dispatch_scan': Record<string, never>;
  /** One pass of a project's dispatch: its standing roles that are due, then
   * its ready work on its idle agents, one start at a time. */
  'tasks.dispatch_project': {
    organizationId: string;
    projectId: string;
    trigger: string;
  };
  /** Recompute drifted project rollup counters from their source rows. */
  'projects.repair_rollups': Record<string, never>;
  /** Start a task's owning automation (the comment-@mention trigger). */
  'task.start_workflow': {
    organizationId: string;
    taskId: string;
    workflowSlug: string;
    startedByUserId: string;
    /** The API key the comment was written with: the run is the key's
     * spend too, started through the key's door. */
    apiKeyId?: string;
  };
  /** Re-attach the drive chain of an abandoned (but still live) turn. */
  'task.agent_drive': {
    organizationId: string;
    runId: string;
    taskId: string;
    agentId: string;
    execId: string;
    sessionId: string;
    harness: string;
    deadlineAt: number;
    sessionCreatedAt?: number;
    /** Since when the turn's spawner has been out of reach. */
    spawnerOutageSince?: number;
  };
  /** Steer a LIVE task-agent turn with a comment (stdin or exec restart). */
  'task.agent_steer': {
    organizationId: string;
    runId: string;
    taskId: string;
    agentId: string;
    execId: string;
    sessionId: string;
    harness: string;
    deadlineAt: number;
    model: string;
    modelProvider?: string;
    instructions?: string;
    skills: string[];
    connectors: string[];
    tools: string[];
    secrets: string[];
    /** The credential the agent acts as per connector; absent from a steer
     * queued before it was carried. */
    connectorCredentials?: Record<string, string>;
    /** The agent's own commit identity; absent likewise. */
    gitIdentity?: { name: string; email: string } | null;
    feedback: string;
    /** Which text `feedback` is; absent reads as a comment. */
    mentionSource?: 'comment' | 'description';
    author: string;
    authorId: string;
    /** The API key the text was written with: the turn it restarts, or the
     * run it kicks once the turn has ended, is the key's spend too. Absent
     * from a steer queued before it was carried. */
    authorApiKeyId?: string;
    attempt: number;
  };
  /** Daily sweep of idle rate-limit rows (cron). */
  'maintenance.rate_limit_gc': Record<string, never>;
  /** Daily loginAttempts 30-day TTL + block-counter 90-day TTL (cron). */
  'maintenance.login_attempts_ttl': Record<string, never>;
  /** Daily delete of MCP call counters past their 90 days (cron). */
  'maintenance.mcp_activity_ttl': Record<string, never>;
  'maintenance.agent_connections_gc': Record<string, never>;
  /** Daily delete of auth sessions a day past their expiry (cron). */
  'maintenance.expired_sessions': Record<string, never>;
  /** Sweep delivered realtime hints past the retention horizon (cron) — the
   * backstop for a deployment with no `/events` stream open to do it lazily. */
  'realtime.reclaim_outbox': Record<string, never>;
  /** Index one uploaded file into the org's RAG corpus. */
  'rag.index_file': { fileId: string };
  /** Read one uploaded document's text for the assistant, ahead of its
   * index: the indexer's extractors, the organization's secret scan and PII
   * policy, the checked text kept on the file's row
   * (`domains/knowledge/read-text.ts`). `thenIndex` queues the file's index
   * run once the read is decided — an upload's door hands its first index
   * run to the read, so the two never extract the same file at once. */
  'rag.read_file': {
    fileId: string;
    organizationId: string;
    thenIndex: boolean;
  };
  /** Index one inbound email's body into the org's RAG corpus (enqueued in
   * the transaction that stores the message). */
  'rag.index_message': { messageId: string };
  /** Release rotated-away blob refs: de-index dead corpus rows, delete
   * unreferenced bytes (enqueued transactionally by every ref rotation). */
  'knowledge.release_refs': { organizationId: string; refs: string[] };
  /** Daily corpus↔app reconcile: de-index refs nothing references (cron). */
  'knowledge.reconcile_corpus': Record<string, never>;
  /** Background `REINDEX INDEX CONCURRENTLY` of one corrupted BM25 index the
   * boot-time verification deferred (above the inline size limit). One job
   * per index (`orgSlug` null = the deployment-default database). */
  'knowledge.reindex_bm25': {
    orgSlug: string | null;
    schema: string;
    name: string;
  };
  /** One stepper turn of an automation run (claim-fenced, idempotent). */
  'automation.step': { organizationId: string; runId: string };
  /** One hop of a parked run's poll chain (chainSeq-fenced). */
  'automation.poll': {
    organizationId: string;
    runId: string;
    seq: number;
    pollMs: number;
  };
  /** Per-minute scan firing due schedule triggers (cron). */
  'automation.trigger_scan': Record<string, never>;
  /** Per-minute liveness sweep re-poking overdue runs (cron). */
  'automation.liveness': Record<string, never>;
  /** One project-agent turn against a task (driver lands with 25b). */
  'task.agent_turn': { organizationId: string; runId: string; execId: string };
  /** One project-agent run on the native engine: the whole turn, the model's
   * tool rounds included, runs inside this job — the same loop a chat reply
   * runs on, against a task. Its own queue, so a turn that lasts minutes
   * never holds one of the harness starts' slots. */
  'task.agent_native': {
    organizationId: string;
    runId: string;
    execId: string;
  };
  /** Wake ONE run parked because the sandbox host refused its start, when
   * the spawner said its place in line comes up: a no-op unless that run,
   * under that exec, is still parked. */
  'task.agent_park_wake': {
    organizationId: string;
    runId: string;
    execId: string;
  };
  /** Renew the place a run holds in its sandbox host's first-come line
   * while the run waits for that host, then queue the next renewal: a no-op
   * once the run no longer waits for the worker it was refused in. */
  'task.agent_keep_place': {
    organizationId: string;
    runId: string;
    sessionId: string;
  };
  /** One workflow-agent turn for an automation run's agent node. The payload
   * is the reused host's full start-args shape (validated by the handler). */
  'automation.agent_turn': Record<string, unknown>;
  /** One attach window of a live workflow-agent turn — the drive self-chain
   * `continueOrSettle` re-schedules after every `running` window. */
  'automation.agent_drive': {
    organizationId: string;
    runId: string;
    nodeId: string;
    execId: string;
    sessionId: string;
    harness: string;
    providerSlug: string;
    gatewayModel: string;
    deadlineAt: number;
    /** Since when the turn's spawner has been out of reach. */
    spawnerOutageSince?: number;
  };
  /** Renew the place a workflow agent's start holds in its sandbox host's
   * first-come line while the start waits to ask again, then queue the next
   * renewal: a no-op once the run no longer waits on that node's start. */
  'automation.agent_keep_place': {
    organizationId: string;
    runId: string;
    nodeId: string;
    sessionId: string;
  };
  /** Fire-and-forget AI naming of a thread from its first user message —
   * best-effort with a hard budget; the fallback title wins on any miss. */
  'chat.generate_title': {
    organizationId: string;
    threadId: string;
    userId: string;
    firstMessage: string;
    /** The API key that sent the message, when one did. */
    apiKeyId?: string;
    /** A guardrail refused the message: name the thread from its words,
     * never by a model call. */
    nameWithoutModel?: boolean;
  };
  /** One readiness-poll step of a parked send — self-chaining until the
   * media settle and the thread idles, then claims and runs the turn. */
  'chat.deferred_send_poll': { deferredSendId: string };
  /** Crash-recovery sweep: re-poke waiting sends whose poll chain severed and
   * clear claimed sends wedged by a crash mid-turn. */
  'watchdog.deferred_sends': Record<string, never>;
  /** One REST-accepted chat turn — re-gates the accepted URL scope and
   * drives the direct turn detached. */
  'chat.api_turn': {
    organizationId: string;
    userId: string;
    threadId: string;
    expectedProjectId: string | null;
    userText: string;
    modelId: string;
    providerSlug?: string;
    providerStrict?: boolean;
    /** The placeholder id the 202 named (absent on a job an older image
     * enqueued during a rolling deploy). */
    assistantMessageId?: string;
    reasoningEffort?: 'low' | 'medium' | 'high' | 'extra' | 'max';
    maxOutputTokens?: number;
    locale?: string;
  };
  /** One outbound conversation send — fired after the undo window; the
   * handler re-checks the row is still queued (an undo deletes it). */
  'conversation.send_message': {
    organizationId: string;
    messageId: string;
    connectorName: string;
    /** The credential that received the thread, so the reply leaves from the
     *  same mailbox. Absent for a thread whose messages predate 0113, which
     *  falls back to the connector's default credential. */
    credentialId?: string;
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    contentType?: string;
    inReplyTo?: string;
    references?: string[];
    from?: string;
    attachments?: Array<{
      storageRef: string;
      fileName: string;
      contentType: string;
      size: number;
    }>;
    /** The member who sent it — or retried it — whose connector call the
     * delivery is. Absent on a job queued before it was recorded. */
    sentBy?: { userId: string };
  };
  /** Crash-recovery sweep: fail outbound sends stranded 'queued' by a lost or
   * expired send job so the retry/discard surface appears. */
  'watchdog.conversation_sends': Record<string, never>;
  /** Stuck-pending TTS watchdog: identity-gated failed flip so a crashed
   * synthesis can't strand the player on a forever-pending chunk. */
  'tts.watchdog_chunk': { chunkId: string; attemptCreatedAt: number };
  /** Rate-gated lazy sweep of one thread's expired TTS chunks (+ blobs). */
  'tts.cleanup': { threadId: string };
  /** One actionable notification's email, debounce-delayed. The handler
   * re-reads the row and sends only when it is still unread AND the payload
   * epoch is current — a rewrite bumped the epoch (its own newer job carries
   * the final state) and an undo deleted the row. */
  'notification.email': { notificationId: string; epoch: number };
  /** Auto-retry arm for a retryably-failed task-agent run: the handler
   * re-derives every guard (task still in_progress and agent-assigned, the
   * failed run still newest, the consecutive-failure budget) and kicks —
   * the retry's start held until `startAfterMs` when the failed start met a
   * subscription broker whose every account was cooling down. */
  'task.agent_retry': AgentRetryPayload;
  /** A later check of an automatic retry that met its agent busy, as an
   * earlier image queued them: the same handler and the same guards,
   * re-derived — it now simply kicks the retry. Nothing queues one any
   * more; the queue stays so a check queued before the upgrade is
   * delivered. */
  'task.agent_retry_recheck': AgentRetryPayload;
  /** Finish a settled turn's gateway-key settlement (book its spend, revoke
   * the key) that the host's own settle could not complete — scheduled by
   * the settle, retried with backoff; the sandbox watchdog sweep is the
   * backstop past the ladder. */
  'sandbox.gateway_key_reconcile': {
    organizationId: string;
    sessionId: string;
    execId: string;
  };
  /** An answered human ask hands the turn back to the agent host, which
   * resumes the SAME harness conversation with the answer as its next
   * message. Enqueued in the answer's transaction. */
  'automation.ask_resume': { organizationId: string; askId: string };
  /** One GDPR erasure cascade (fires after the DSAR cooling-off window). */
  'governance.process_erasure': { requestId: string };
  /** Daily central retention cleanup — every org with applied bounds and a
   * valid clamped policy sweeps its expired rows. */
  'governance.retention_cleanup': Record<string, never>;
  /** Daily incremental audit-chain integrity walk (progress row per org). */
  'audit.chain_check': Record<string, never>;
  /** Copy an org's blobs default-store -> BYO bucket (admin-triggered). */
  'object_storage.backfill': { runId: string; organizationId: string };
  /** Crash-recovery sweep: fail backfill runs whose process died mid-copy, so
   * the one-running partial index stops rejecting every future backfill. */
  'watchdog.object_storage': Record<string, never>;
  /** Daily: approved legal-hold releases past their cooldown take effect. */
  'governance.effect_hold_releases': Record<string, never>;
  /** Every 5 minutes: staged DSAR-policy loosenings past their 24h grace
   * take effect server-side — whether or not anyone opens the policy page. */
  'governance.apply_dsar_policy_changes': Record<string, never>;
  /** 2-min backstops for the task-agent lane: deadline-fail overdue runs,
   * wake capacity-parked ones whose release edge was lost. */
  'watchdog.task_agents': Record<string, never>;
  /** 2-min backstop for the automation agent lane: re-attach the drive
   * chain of an abandoned (but still live) workflow-agent turn. */
  'watchdog.automation_agents': Record<string, never>;
  /** 5-min sandbox drift sweep: expire overdue sessions, heal phantom
   * rows against the spawner, reclaim ended automation runs' sessions. */
  'watchdog.sandbox': Record<string, never>;
  /** Release warm compute only after its allocation transaction commits. */
  'sandbox.release_idle': {
    organizationId: string;
    sessionId: string;
    generation: string;
  };
  /** End, on the sandbox host, every heavy-phase lease a project agent's
   * run still held when it ended — enqueued in the transaction that ended
   * it, with the leases that transaction read (a row may go with its run). */
  'sandbox.release_run_leases': {
    organizationId: string;
    runId: string;
    leases?: Array<{ leaseId: string; sessionId: string }>;
  };
  /** Recreate one pinned session the drift reconcile found gone
   * spawner-side, under its id, then re-pin it — queued by the sweep and the
   * Sandboxes page probe so neither waits for a create. */
  'sandbox.recreate_pinned': { organizationId: string; sessionId: string };
  /** Deliver the latest desired pin of this incarnation, including Unpin. */
  'sandbox.sync_pin': {
    organizationId: string;
    sessionId: string;
    rowId: string;
  };
  /** An administrator's Destroy from the Sandboxes page: delete the session's
   * sandbox and workspace and settle its rows. `rowId` is the incarnation it
   * was asked for; a newer one under the reused id is left alone. The page
   * answers at once and reads the job back as that row's destroy state. */
  'sandbox.destroy_session': {
    organizationId: string;
    sessionId: string;
    rowId: string;
  };
  /** Delete the workspaces of deleted project agents (standing and every
   * member's), or a departed member's workspaces with every agent —
   * enqueued in the deleting transaction. Throws while one is busy, offline
   * or unreachable, so the backoff retries; the hourly sweep is the
   * backstop past the last retry. */
  'sandbox.retire_workspaces':
    | { organizationId: string; reason: 'agent_deleted'; agentIds: string[] }
    | { organizationId: string; reason: 'member_removed'; userId: string };
  /** Tear down a deleted organization's sandboxes: its workspaces, the
   * gateway keys minted for them, its devices, and what the spawner still
   * holds for it. Read before the deletion's cascade removed the rows; one
   * job per slice of workspaces, the last one tearing the organization
   * down on the spawner. */
  'sandbox.retire_organization': {
    organizationId: string;
    sessionIds: string[];
    gatewayKeyIds: string[];
    deviceIds: string[];
    teardown: boolean;
  };
  /** Hourly workspace cleanup: delete the workspaces nothing owns any more
   * and the ones unused past their organization's window. */
  'sandbox.workspace_gc': Record<string, never>;
  /** 2-min direct-chat crash recovery: clear stale generation rows so a
   * hard-killed turn cannot wedge its thread's composer. */
  'watchdog.chat_generations': Record<string, never>;
  /** Reclaim due controlled-document replacement staging/orphan blobs. */
  'documents.replacement_cleanup': Record<string, never>;
  /** 15-min OneDrive sync scan: one `onedrive.sync_config` job per syncable
   * config (singletonKey per config dedupes a still-queued prior round). */
  'onedrive.sync_scan': Record<string, never>;
  /** Reconcile one OneDrive sync config (claim-fenced in the config row). */
  'onedrive.sync_config': { organizationId: string; configId: string };
  /** 15-min Google Drive sync scan (same engine as OneDrive's). */
  'google_drive.sync_scan': Record<string, never>;
  /** Reconcile one Google Drive sync config (claim-fenced). */
  'google_drive.sync_config': { organizationId: string; configId: string };
  /** 15-min WebDAV file-source sync scan (same engine as OneDrive's). */
  'webdav.sync_scan': Record<string, never>;
  /** Reconcile one WebDAV sync config (claim-fenced). */
  'webdav.sync_config': { organizationId: string; configId: string };
  /** 5-min website crawl scheduler tick (the 0.4 cron). */
  'websites.scan_due': Record<string, never>;
  /** One continuation link of a domain scan — the reused engine body
   * self-chains through this queue; the corpus-side claim is the fence.
   * `takeover` is set by the scheduler alone, on the first link of a scan
   * it resumes: the heartbeat of the claim whose scan stopped. */
  'websites.scan': {
    domain: string;
    orgSlug: string;
    organizationId: string;
    continuation?: number;
    scanStartedAt?: string;
    takeover?: string;
    /** Who asked for the scan: its embeddings are their spend. A scan the
     * scheduler started names nobody. */
    requestedBy?: { userId: string; apiKeyId?: string };
  };
  /** Register a website (or URL list) in the corpus + kick its first scan
   * (the 0.4 `registerAndSync`, fire-and-forget behind the create). */
  'websites.register': {
    websiteId: string;
    domain: string;
    scanInterval: string;
    organizationId: string;
    urls?: string[];
    /** Who added the site: its first scan is their spend. */
    requestedBy?: { userId: string; apiKeyId?: string };
  };
  /** Push the corpus-side truth onto one (orgSlug, domain) websites row. */
  'websites.row_sync': { orgSlug: string; domain: string };
  /** One transcription attempt for an uploaded audio/video file (the reused
   * pipeline self-retries through this queue with [30s,60s,120s] delays). */
  'files.transcribe': {
    storageId: string;
    fileName: string;
    contentType: string;
    organizationId: string;
    attempt?: number;
  };
  /** One video-link ingest attempt (the reused orchestrator; its
   * [30s,60s,120s] retry self-chain re-enters this queue). */
  'video.ingest': { jobId: string; userLocale?: string };
  /** Materialize a donor transcript for a clone job (no yt-dlp). */
  'video.clone': {
    jobId: string;
    donorFileMetadataId: string;
    organizationId: string;
  };
  /** 5-min stuck-row watchdog + lazy unbound GC for video-link jobs. */
  'video.watchdog': Record<string, never>;
  /** 10-min browser-session pool sweep (expire/recover/prune). */
  'browser.sweep': Record<string, never>;
}

export type TaskIdentifier = keyof TaskPayloads;

/** The automatic retry of one failed task-agent run (`expectedRunId`). */
export interface AgentRetryPayload {
  organizationId: string;
  taskId: string;
  agentId: string;
  expectedRunId: string;
  startAfterMs?: number;
  /** The checks a retry took while its agent was busy, on a check an
   * earlier image queued; read by nothing. */
  agentBusyWaits?: number;
  /** The checks this retry already took while a gate of its agent's
   * dispatch held the task (TASK-R88): its next check waits longer, and
   * only the first tells the task's timeline. */
  gateHeldChecks?: number;
  /** When a gate first held this retry (epoch ms): past
   * `GATE_HELD_RETRY_LIMIT_MS` the retry gives up and the task goes back to
   * ready work. */
  gateHeldSince?: number;
}

export interface TaskQueueOptions {
  /** Retries after the first attempt (pg-boss `retryLimit`). */
  retryLimit?: number;
  /** Seconds between retries; exponential when `retryBackoff` is true. */
  retryDelay?: number;
  retryBackoff?: boolean;
  /** Seconds a job may stay active before it is retried as expired. */
  expireInSeconds?: number;
  /**
   * Seconds a running job may go without its worker refreshing it before
   * the supervisor fails it (`job heartbeat timeout`) — how a job whose
   * process was killed is told from one that is still running, well before
   * its expiry. The worker refreshes it every half of this while the
   * handler runs. Also set on every job at send time (`enqueue.ts`):
   * `createQueue` never changes a queue that already exists.
   */
  heartbeatSeconds?: number;
  /**
   * pg-boss queue policy. Under the default (`standard`) a `singletonKey`
   * dedups nothing without a time window — dedup by key needs `short` (at
   * most ONE QUEUED job per key). Set it where an upstream retries a delivery we have already
   * accepted, and give every job on that queue a key, or keyless jobs share
   * the default key and shut each other out. `exclusive` goes further: at
   * most one job per key queued OR active, so a send while one runs is
   * dropped too — for work that must never run twice at once per key.
   */
  policy?: 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive';
}

/** Per-queue delivery policy (inherited by that queue's jobs). */
export const TASK_QUEUE_OPTIONS: Record<TaskIdentifier, TaskQueueOptions> = {
  noop: { retryLimit: 0 },
  'org.scaffold': {
    // Filesystem seeding is idempotent per domain; give transient fs errors
    // room to heal without hammering (1s, 2s, 4s, … capped by pg-boss).
    retryLimit: 10,
    retryDelay: 1,
    retryBackoff: true,
    expireInSeconds: 300,
    // Dedup by key: both enqueue sites (org-create and the reprovision
    // sweep) pass `org-scaffold:<slug>`, and under the default `standard`
    // policy their keys deduped nothing — a burst of creates for one org
    // queued a scaffold each.
    policy: 'short',
  },
  'org.cleanup_files': {
    retryLimit: 10,
    retryDelay: 1,
    retryBackoff: true,
    expireInSeconds: 300,
  },
  // Recovery sweeps: a tick that fails is retried once, then waits for the
  // next schedule — piling up retries of a sweep just delays the sweep.
  'watchdog.transcriptions': { retryLimit: 1, expireInSeconds: 300 },
  'watchdog.rag_indexing': { retryLimit: 1, expireInSeconds: 600 },
  'knowledge.resume_usage_limited': { retryLimit: 1, expireInSeconds: 600 },
  // A reading that failed is kept as such and tried again an hour later.
  'providers.refresh_model_prices': { retryLimit: 0, expireInSeconds: 900 },
  'watchdog.erasures': { retryLimit: 1, expireInSeconds: 300 },
  'governance.revoke_idle_sessions': { retryLimit: 1, expireInSeconds: 300 },
  'tts.gc_chunks': { retryLimit: 1, expireInSeconds: 600 },
  'tasks.enforce_dates': { retryLimit: 1, expireInSeconds: 600 },
  // Every task is its own transaction and the writer re-decides under the
  // task's lock, so a retry that overlaps the attempt it replaces creates
  // nothing twice; the scan stops on the job's signal at its expiry.
  'tasks.repeat_on_due': { retryLimit: 1, expireInSeconds: 300 },
  'tasks.dispatch_scan': { retryLimit: 0, expireInSeconds: 120 },
  // One waiting pass per project (`singletonKey` dispatch:<project>): a
  // burst of ended runs asks once. A pass holds its project's lease, so a
  // retry that overlaps it stands down; the scan is the backstop.
  'tasks.dispatch_project': {
    policy: 'short',
    retryLimit: 1,
    expireInSeconds: 600,
  },
  'projects.repair_rollups': { retryLimit: 1, expireInSeconds: 600 },
  // The steer owns its OWN retry ladder (it re-enqueues itself with an
  // attempt counter, tight then coarse), so pg-boss must not add a second
  // one on top: a failed job is a lost steer, and the comment is still in
  // the discussion for the next run.
  'task.agent_steer': { retryLimit: 0, expireInSeconds: 300 },
  // The drive window is long (a turn can run for hours) and the recovery
  // sweep re-enqueues on its own cadence, so no pg-boss retry on top: a
  // second drive of the same exec would replay the ring buffer twice. The
  // heartbeat fails the job of a worker that was killed within a minute, so
  // the sweep stops reading it as a drive on its way and re-attaches the
  // turn (`driveJobPending`).
  'task.agent_drive': {
    retryLimit: 0,
    expireInSeconds: 43_200,
    heartbeatSeconds: 60,
  },
  // The start is idempotent per task — its own live-run guard refuses a
  // second run on a task that holds one — so a transient failure is safe
  // to retry.
  'task.start_workflow': { retryLimit: 3, retryDelay: 5, expireInSeconds: 300 },
  'maintenance.rate_limit_gc': { retryLimit: 2, expireInSeconds: 300 },
  'maintenance.login_attempts_ttl': { retryLimit: 2, expireInSeconds: 300 },
  'maintenance.mcp_activity_ttl': { retryLimit: 2, expireInSeconds: 300 },
  'maintenance.agent_connections_gc': { retryLimit: 2, expireInSeconds: 300 },
  // Bounded batches that stop on the job's signal; a backlog past the batch
  // budget waits for the next night rather than for a retry.
  'maintenance.expired_sessions': { retryLimit: 2, expireInSeconds: 600 },
  // A missed sweep is picked up by the next cron tick; nothing to retry.
  'realtime.reclaim_outbox': { retryLimit: 0, expireInSeconds: 300 },
  // Releases are idempotent (liveness re-checked at run time; corpus and
  // blob deletes are no-ops on missing targets) — retry generously. A job
  // that exhausts the ladder on the corpus stage leaves rows that still list
  // its ref, for the daily corpus reconcile's bounded walks to reach; one
  // that exhausts it on the blob stage leaves bytes nothing lists any more —
  // their corpus rows are gone and no sweep lists bucket objects — so those
  // stay behind.
  'knowledge.release_refs': {
    retryLimit: 8,
    retryDelay: 10,
    retryBackoff: true,
    expireInSeconds: 600,
  },
  'knowledge.reconcile_corpus': { retryLimit: 1, expireInSeconds: 3600 },
  // A rebuild is ONE deliberate attempt (a retry would loop on a corruption
  // REINDEX cannot fix), `short` so a concurrently booting api and worker
  // queue it once per index, and a day for a very large index to finish.
  'knowledge.reindex_bm25': {
    retryLimit: 0,
    expireInSeconds: 86_400,
    policy: 'short',
  },
  'rag.index_file': {
    retryLimit: 5,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 900,
  },
  // A read extracts and checks one file — seconds, a minute for the largest
  // it takes — and never waits on an embedding server. A failure it can
  // name is decided in the run (the read defers to the index), so a retry
  // is only for a run lost with its worker. The heartbeat tells a killed
  // worker's read apart within a minute and a half, not at the expiry: a
  // message waits on it. A read lost on every attempt is the read
  // watchdog's (`recoverStuckReads`).
  'rag.read_file': {
    retryLimit: 2,
    retryDelay: 5,
    expireInSeconds: 600,
    heartbeatSeconds: 30,
  },
  // Its own queue, so a mailbox backlog — one job per inbound email, a new
  // mailbox's first sync included — never stands in front of an upload in
  // `rag.index_file` (past the queues, both wait for the organization's
  // embedding limiter in arrival order: `PRIORITY_INTERACTIVE`). Nothing
  // re-queues a message the way a BM25 rebuild or an embedding fix
  // re-queues a file, so the ladder is long enough (~40 minutes) to outlast
  // a rebuild; the job ends quietly on the refusals no retry can change.
  'rag.index_message': {
    retryLimit: 8,
    retryDelay: 10,
    retryBackoff: true,
    expireInSeconds: 900,
  },
  // At-most-once walking: a lost or crashed walker is the per-minute
  // liveness sweep's to re-poke once its lease lapses, never pg-boss's —
  // a retry beside a walker still running would only meet its live lease.
  // The expiry only has to outlast the longest node body a single turn can
  // hold (a subautomation's inline walk under repeatUntil). The heartbeat
  // tells a killed worker's step apart within a minute and a half (30 s,
  // plus the supervisor's one-minute pass): an organization's walking steps
  // are counted from the active jobs of its group (`TASK_JOB_GROUP`), and a
  // dead worker's would otherwise hold its share until the expiry.
  'automation.step': {
    retryLimit: 0,
    expireInSeconds: 21_600,
    heartbeatSeconds: 30,
  },
  'automation.poll': { retryLimit: 3, retryDelay: 2, expireInSeconds: 120 },
  'automation.trigger_scan': { retryLimit: 1, expireInSeconds: 120 },
  'automation.liveness': { retryLimit: 1, expireInSeconds: 120 },
  // At-most-once LLM spend: the run ledger owns retries (auto-retry kicks a
  // NEW run); a lost job is the watchdog's to re-kick, never pg-boss's.
  'task.agent_turn': { retryLimit: 0, expireInSeconds: 43_200 },
  // At-most-once model spend, like `chat.api_turn`: a turn lost with its
  // worker settles through the native-run watchdog (a retryable failure the
  // auto-retry takes up), never through a silent second run of the same
  // exec. The hour covers the longest native turn — twelve tool rounds, each
  // with a light sandbox call of up to three minutes. The heartbeat tells a
  // killed worker's turn apart within about two minutes: an organization's
  // working turns are counted from the active jobs of its group
  // (`TASK_JOB_GROUP`), and a dead worker's would otherwise hold its share
  // until the expiry.
  'task.agent_native': {
    retryLimit: 0,
    expireInSeconds: 3_600,
    heartbeatSeconds: 60,
  },
  // A wake claims its run or finds it gone: delivered twice, the second
  // finds nothing parked. A lost one leaves the watchdog's wake.
  'task.agent_park_wake': { retryLimit: 1, expireInSeconds: 300 },
  // A renewal re-queues itself under its key (run and worker, or session and
  // node): 'short' keeps one queued hop per key, so a refusal that names the
  // place again joins the chain that runs instead of starting a second. A
  // renewal delivered twice renews twice, which is harmless.
  'task.agent_keep_place': {
    policy: 'short',
    retryLimit: 1,
    expireInSeconds: 60,
  },
  'automation.agent_keep_place': {
    policy: 'short',
    retryLimit: 1,
    expireInSeconds: 60,
  },
  'automation.agent_turn': { retryLimit: 0, expireInSeconds: 43_200 },
  // Same posture as task.agent_drive: the window is long and a second drive
  // of the same exec would replay the ring buffer twice, so no pg-boss retry;
  // the heartbeat lets a killed worker's drive be re-attached within a minute.
  'automation.agent_drive': {
    retryLimit: 0,
    expireInSeconds: 43_200,
    heartbeatSeconds: 60,
  },
  'chat.generate_title': { retryLimit: 0, expireInSeconds: 60 },
  // 'short' + the per-send singletonKey (see deferred-sends.ts) collapses the
  // poll self-chain to at most one queued hop, so the recovery sweep can
  // blindly re-enqueue a poll for a stalled row without doubling a live chain.
  'chat.deferred_send_poll': {
    policy: 'short',
    retryLimit: 0,
    expireInSeconds: 3_600,
  },
  'watchdog.deferred_sends': { retryLimit: 1, expireInSeconds: 120 },
  // At-most-once LLM spend, like the other turn lanes: a crash surfaces via
  // the generation watchdog + the appended error row, never a silent rerun.
  'chat.api_turn': { retryLimit: 0, expireInSeconds: 3_600 },
  // At-most-once outbound mail: a lost job settles via retrySendMessage by a
  // human, never a silent duplicate email from pg-boss.
  'conversation.send_message': { retryLimit: 0, expireInSeconds: 600 },
  'watchdog.conversation_sends': { retryLimit: 1, expireInSeconds: 300 },
  // Best-effort at-most-once: the bell row is the durable record; a lost or
  // failed email is never retried into a duplicate.
  'notification.email': { retryLimit: 0, expireInSeconds: 300 },
  'tts.watchdog_chunk': { retryLimit: 1, expireInSeconds: 120 },
  'tts.cleanup': { retryLimit: 0, expireInSeconds: 300 },
  'task.agent_retry': { retryLimit: 1, expireInSeconds: 600 },
  // A check an earlier image queued for a retry that waited for its busy
  // agent, keyed by its failed run (`short`: at most ONE queued per failed
  // run). No current code path queues one; the queue stays registered with
  // its policy so such a check is still delivered, and it kicks the retry.
  'task.agent_retry_recheck': {
    policy: 'short',
    retryLimit: 1,
    expireInSeconds: 600,
  },
  // A gateway still down when the settle ran: 30s, 60s, 2m, 4m, 8m, 16m —
  // then the sandbox watchdog sweep owns the leftover.
  'sandbox.gateway_key_reconcile': {
    retryLimit: 6,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 120,
  },
  'automation.ask_resume': { retryLimit: 0, expireInSeconds: 43_200 },
  'governance.process_erasure': { retryLimit: 1, expireInSeconds: 1_800 },
  'governance.retention_cleanup': { retryLimit: 1, expireInSeconds: 1_500 },
  'audit.chain_check': { retryLimit: 1, expireInSeconds: 1_500 },
  'object_storage.backfill': { retryLimit: 0, expireInSeconds: 3_600 },
  'watchdog.object_storage': { retryLimit: 1, expireInSeconds: 300 },
  'governance.effect_hold_releases': { retryLimit: 1, expireInSeconds: 300 },
  'governance.apply_dsar_policy_changes': {
    retryLimit: 1,
    expireInSeconds: 300,
  },
  'watchdog.task_agents': { retryLimit: 1, expireInSeconds: 120 },
  'watchdog.automation_agents': { retryLimit: 1, expireInSeconds: 120 },
  'watchdog.sandbox': { retryLimit: 1, expireInSeconds: 300 },
  // A spawner blip is retried with backoff, not three times in one second.
  'sandbox.sync_pin': {
    policy: 'short',
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 300,
  },
  'sandbox.release_idle': {
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 60,
  },
  // One queued release per run (`short`, keyed by run). Every step is
  // idempotent — a lease ended already is skipped, one the host no longer
  // holds counts as ended — so a retry is always safe. The ladder (15 s
  // doubling, six tries, about a quarter of an hour) waits out a spawner
  // restart; the sandbox sweep is the backstop past it.
  'sandbox.release_run_leases': {
    policy: 'short',
    retryLimit: 6,
    retryDelay: 15,
    retryBackoff: true,
    expireInSeconds: 120,
  },
  // One queued-or-running recreate per session (`exclusive`, keyed by
  // organization and session): a sweep tick or a page open that finds the
  // session still gone adds nothing. No pg-boss retry — the next sweep tick
  // queues another attempt when the session is still gone. The expiry covers
  // a create's 200 s budget plus its probe and pin.
  'sandbox.recreate_pinned': {
    policy: 'exclusive',
    retryLimit: 0,
    expireInSeconds: 300,
  },
  // One queued-or-running Destroy per incarnation (`exclusive`, keyed by
  // organization, session and row), so a second click while one is under way
  // adds nothing, and a Destroy of a newer incarnation is never absorbed by
  // an older one still retrying. Every step of the teardown is idempotent, so
  // a retry is safe; the ladder (30 s doubling with jitter, six tries over a
  // quarter to half an hour) waits out a spawner restart or a device
  // reconnecting, then the row reads that the Destroy failed and the
  // administrator can ask again. While the ladder lasts, the row admits no
  // new turn (`sessionDestroyPending`). The expiry covers a wait behind a
  // pinned recreate holding the session's lock, plus the unpin and the
  // delete.
  'sandbox.destroy_session': {
    policy: 'exclusive',
    retryLimit: 5,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 900,
  },
  // Every decision is re-read and every spawner call is idempotent, so a
  // retry is always safe. The ladder (1 min doubling, eleven tries) waits
  // out a turn still running in a deleted agent's workspace, a device that
  // is offline for a day, and a spawner restart.
  'sandbox.retire_workspaces': {
    retryLimit: 10,
    retryDelay: 60,
    retryBackoff: true,
    expireInSeconds: 900,
  },
  'sandbox.retire_organization': {
    retryLimit: 10,
    retryDelay: 60,
    retryBackoff: true,
    expireInSeconds: 900,
  },
  // A sweep that fails is picked up by the next hourly tick; it stops on the
  // job's signal and leaves the rest for that tick.
  'sandbox.workspace_gc': { retryLimit: 0, expireInSeconds: 1800 },
  'watchdog.chat_generations': { retryLimit: 1, expireInSeconds: 120 },
  'documents.replacement_cleanup': { retryLimit: 1, expireInSeconds: 300 },
  'onedrive.sync_scan': { retryLimit: 1, expireInSeconds: 300 },
  // At-most-once per scan round: a lost run is re-enqueued by the next scan,
  // and the config-row claim fence already blocks overlapping reconciles.
  'onedrive.sync_config': { retryLimit: 0, expireInSeconds: 1800 },
  'google_drive.sync_scan': { retryLimit: 1, expireInSeconds: 300 },
  'google_drive.sync_config': { retryLimit: 0, expireInSeconds: 1800 },
  'webdav.sync_scan': { retryLimit: 1, expireInSeconds: 300 },
  // At-most-once per scan round, like the drives' syncs, but a run is read
  // off a server somebody else runs: a first fill of a share of thousands of
  // files takes hours, so the expiry is the time limit of a run, which stops
  // starting files at it (`job.signal`) and goes on at the next scan. The
  // claim on the config row fences a second run of the same sync. The
  // heartbeat tells a killed worker's run apart within about two minutes: an
  // organization's running syncs are counted from the active jobs of its group
  // (`TASK_JOB_GROUP`), and a dead worker's would otherwise hold its share
  // until the expiry. One QUEUED job per sync (`short`): the scan offers every
  // sync a job every quarter of an hour, and a sync may wait for hours behind
  // its organization's slots, so under the default policy (a key alone dedups
  // nothing: pg-boss throttles by a key only with a time window) each scan
  // stacked one more job per sync, every one a whole walk of the server once
  // it came up.
  'webdav.sync_config': {
    retryLimit: 0,
    expireInSeconds: 21_600,
    heartbeatSeconds: 60,
    policy: 'short',
  },
  'websites.scan_due': { retryLimit: 1, expireInSeconds: 240 },
  // At-most-once per attempt: the pipeline classifies its own errors and
  // self-chains retries; the single-flight lease on the row fences dupes.
  'files.transcribe': { retryLimit: 0, expireInSeconds: 2100 },
  // At-most-once: the orchestrator persists attempts and self-chains its
  // retries; a lost job is the watchdog's to fail, never pg-boss's to redo.
  'video.ingest': { retryLimit: 0, expireInSeconds: 1500 },
  'video.clone': { retryLimit: 1, expireInSeconds: 300 },
  'video.watchdog': { retryLimit: 1, expireInSeconds: 240 },
  'browser.sweep': { retryLimit: 1, expireInSeconds: 120 },
  // At-most-once per link: the engine records its own failures on the row
  // and the 5-min scheduler is the retry — it also resumes a scan whose
  // link was cut off by a restart; the corpus claim fences overlap.
  // A link's budget is ~9 minutes (the 0.4 action hard wall); the expiry is
  // the claim lifetime the resume waits out (`LINK_LIFETIME_MS`), and the
  // heartbeat tells a killed worker's link apart within two minutes.
  'websites.scan': {
    retryLimit: 0,
    expireInSeconds: 900,
    heartbeatSeconds: 60,
  },
  'websites.register': { retryLimit: 1, expireInSeconds: 300 },
  'websites.row_sync': { retryLimit: 0, expireInSeconds: 120 },
};

/**
 * Queues one worker process runs fewer jobs of at once than its
 * `WORKER_CONCURRENCY`. A pinned-session recreate holds its session's
 * lifecycle lock — an app-pool connection idle in a transaction, plus one
 * dedicated data connection — through a create of up to ~200 s, so a burst
 * after a host restart is worked through one session at a time per worker
 * instead of parking an app-pool connection per concurrent job.
 */
export const TASK_WORKER_BATCH_LIMITS: ReadonlyMap<string, number> = new Map<
  TaskIdentifier,
  number
>([['sandbox.recreate_pinned', 1]]);

/**
 * Queues one worker process works through independent slots instead of
 * batches. A batch is fetched whole and awaited whole before the next fetch,
 * so one long job holds every job queued after it: a website scan link runs
 * five to nine minutes, and a site added while another site's link ran
 * waited that long for its first page. With a slot per job, up to
 * `WORKER_CONCURRENCY` of them still run at once, and each slot fetches its
 * next job the moment its own ends (`startWorker` wakes it: pg-boss alone
 * would let it sleep until its next poll).
 */
export const TASK_WORKER_SLOT_QUEUES: ReadonlySet<string> =
  new Set<TaskIdentifier>([
    'websites.scan',
    // One slow answer must not hold the next chat after its batch-mates finish.
    'chat.api_turn',
    // An agent turn's start (a session create can take minutes) and each of
    // its 90 s drive windows: batched, one slow start held every start
    // behind it, and live turns past a batch were drained only in turns.
    'task.agent_turn',
    'task.agent_drive',
    // A native run's whole turn: minutes of waiting on a model and a
    // sandbox, one slot each.
    'task.agent_native',
    'automation.agent_turn',
    'automation.agent_drive',
    // A step walks for up to its minute-long budget, or longer inside one
    // slow node: batched, one long step held the steps of every other run
    // fetched with it until it handed its run on.
    'automation.step',
    // A document embeds for as long as the organization's embedding server
    // takes, up to the job's fifteen minutes: batched, one long document
    // kept every file uploaded after it queued — an attachment a person was
    // about to send included — and when it ran out, its whole batch failed
    // and waited out a retry. A slot takes the next file, the highest
    // priority first, the moment its own file is done.
    'rag.index_file',
    // The read a message waits for: one file per slot, so a long document
    // never holds the next person's.
    'rag.read_file',
    // A sync reads a server somebody else runs: a first fill takes hours and
    // a server that is away makes each run wait out its dial. Batched, one
    // slow sync held its batch-mates' slots and every sync queued after it.
    'webdav.sync_config',
  ]);

/**
 * The organization a job counts against, for the queues whose jobs are
 * limited per organization across every worker ({@link queueGroupConcurrency}).
 * `addJobInTx` stamps it on every job of the queue, so no enqueue site can
 * leave one out; a job without one (sent by an image before this one) is
 * not limited.
 */
export const TASK_JOB_GROUP: {
  readonly [K in TaskIdentifier]?: (
    payload: TaskPayloads[K],
  ) => string | undefined;
} = {
  'automation.step': (payload) => payload.organizationId,
  'task.agent_native': (payload) => payload.organizationId,
  'rag.read_file': (payload) => payload.organizationId,
  'webdav.sync_config': (payload) => payload.organizationId,
};

/**
 * How many native task runs one organization works at once across every
 * worker. A turn holds a slot for as long as it waits on the model — up to
 * fifty minutes — and the slots are shared by every organization, so without
 * a share per organization one person's burst of starts would hold every
 * other organization's runs back. The run past the limit waits its turn in
 * the queue, queued, and starts when one of the organization's runs ends.
 */
export const NATIVE_RUNS_PER_ORG = 4;

/**
 * How many documents one organization's uploads have read at once across
 * every worker. A read is short, but it holds a file's bytes and text and
 * runs the PII scan; one person dropping a folder of files into a chat must
 * not take every read slot while another organization's attachment waits.
 */
export const READS_PER_ORG = 2;

/**
 * How many WebDAV syncs one organization runs at once across every worker.
 * A sync can hold its slot for hours, reading a server the organization's
 * members point it at, and the slots are shared by every organization: a
 * first fill of forty projects, or a server that is away for each of five
 * hundred, must not take every slot while another organization's syncs wait.
 * The sync past the limit waits its turn in the queue.
 */
export const WEBDAV_SYNCS_PER_ORG = 4;

/**
 * How many jobs of one group a queue runs at once across all workers, or
 * `undefined` for no limit. Automation steps take the operator's
 * AUTOMATION_ORG_CONCURRENCY, so one organization's burst of runs cannot
 * take every worker's step slots while another organization's runs wait
 * behind it; 0 turns the limit off. Native task runs take the fixed
 * {@link NATIVE_RUNS_PER_ORG}, document reads the fixed {@link READS_PER_ORG},
 * WebDAV syncs the fixed {@link WEBDAV_SYNCS_PER_ORG}.
 */
export function queueGroupConcurrency(
  name: string,
  options: { automationOrgConcurrency?: number | undefined },
): number | undefined {
  if (name === 'task.agent_native') return NATIVE_RUNS_PER_ORG;
  if (name === 'rag.read_file') return READS_PER_ORG;
  if (name === 'webdav.sync_config') return WEBDAV_SYNCS_PER_ORG;
  if (name !== 'automation.step') return undefined;
  const limit = options.automationOrgConcurrency;
  return limit !== undefined && limit > 0 ? limit : undefined;
}

/**
 * The fewest slots a slot queue runs, whatever `WORKER_CONCURRENCY` says. A
 * drive window spends its 90 s waiting on the sandbox's output stream, and a
 * live turn whose window waits for a free slot is not drained meanwhile: its
 * output waits in the daemon's bounded replay journal and its heartbeat
 * goes stale, so the default of five slots throttled a worker to five live
 * agent turns at once.
 *
 * A REST chat turn (`chat.api_turn`) holds its slot for the whole reply and
 * spends nearly all of it waiting on the model's stream, so five slots capped
 * a worker at about one turn a second however idle it was. Under a load run
 * the first token of an API client's reply took 1.3 s with 14 users, 6.2 s
 * with 1,000 and 49 s with 4,000, while the same chat in the app (which runs
 * in the API process, unbounded) stayed under a second.
 */
const TASK_WORKER_MIN_SLOTS: ReadonlyMap<string, number> = new Map<
  TaskIdentifier,
  number
>([
  ['task.agent_turn', 8],
  ['automation.agent_turn', 8],
  ['task.agent_drive', 16],
  ['automation.agent_drive', 16],
  // A native run waits on the model for nearly all of its minutes: many can
  // share a worker.
  ['task.agent_native', 16],
  ['chat.api_turn', 16],
]);

/**
 * The most slots a slot queue runs on one worker, whatever
 * `WORKER_CONCURRENCY` says. A document read holds a whole file and its text
 * — a large PDF or spreadsheet takes hundreds of megabytes while it is
 * extracted — beside the index runs that do the same with other files, so a
 * worker reads a few documents at once, never as many as it indexes.
 */
const TASK_WORKER_MAX_SLOTS: ReadonlyMap<string, number> = new Map<
  TaskIdentifier,
  number
>([['rag.read_file', 3]]);

/** The agent queues whose slots the operator sets: a turn's start (a
 * session create and its first 90 s window) and its later drive windows. */
const AGENT_START_QUEUES: ReadonlySet<string> = new Set<TaskIdentifier>([
  'task.agent_turn',
  'automation.agent_turn',
]);
const AGENT_DRIVE_QUEUES: ReadonlySet<string> = new Set<TaskIdentifier>([
  'task.agent_drive',
  'automation.agent_drive',
]);

/**
 * How many one-job slots a slot queue runs on this worker: the operator's
 * AGENT_START_SLOTS / AGENT_DRIVE_SLOTS for the agent queues, else
 * `concurrency`, at least the queue's {@link TASK_WORKER_MIN_SLOTS} and at
 * most its {@link TASK_WORKER_MAX_SLOTS}.
 */
export function slotQueueSlots(
  name: string,
  options: {
    concurrency: number;
    agentStartSlots?: number | undefined;
    agentDriveSlots?: number | undefined;
  },
): number {
  if (AGENT_START_QUEUES.has(name) && options.agentStartSlots !== undefined) {
    return options.agentStartSlots;
  }
  if (AGENT_DRIVE_QUEUES.has(name) && options.agentDriveSlots !== undefined) {
    return options.agentDriveSlots;
  }
  const slots = Math.max(
    options.concurrency,
    TASK_WORKER_MIN_SLOTS.get(name) ?? 0,
  );
  return Math.min(slots, TASK_WORKER_MAX_SLOTS.get(name) ?? slots);
}

/**
 * How often an IDLE slot of these queues polls, in seconds, where the
 * default is two. Each slot of a slot queue polls on its own, so sixteen
 * drive slots polling every two seconds would cost a worker eight empty
 * fetches a second; a drive window is always enqueued with no delay, so the
 * insert notification wakes the slots at once and the poll is only the
 * recovery backstop.
 */
export const TASK_WORKER_IDLE_POLL_SECONDS: ReadonlyMap<string, number> =
  new Map<TaskIdentifier, number>([
    ['task.agent_drive', 10],
    ['automation.agent_drive', 10],
    // Enqueued with no delay, like a drive window: the insert wakes a slot.
    ['task.agent_native', 10],
    // A REST turn is enqueued with no delay, so its insert wakes the slots at
    // once; the poll surfaces only the one the deploy drain hands on five
    // seconds later.
    ['chat.api_turn', 5],
  ]);
