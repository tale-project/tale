import { serve } from '@hono/node-server';
import { sessionIdleWindowSeconds } from '@tale/shared/utils/session-idle';
import { parseAdditionalSiteUrls } from '@tale/shared/utils/site-urls';

import { PatternRegistry } from '../lib/pii';
import { createApp } from './app.ts';
import {
  configuredMcpResources,
  seedMcpResources,
} from './auth/agent-oauth.ts';
import { createAuth, type Auth } from './auth/auth.ts';
import {
  startAuthRequestCache,
  stopAuthRequestCache,
} from './auth/request-cache.ts';
import { settleLiveTurns } from './core/automations/stepper.ts';
import {
  closeKnowledgePools,
  knowledgePoolMax,
  setKnowledgeOutageReporter,
} from './core/knowledge/pool.ts';
import { createBootDatabaseWait } from './db/boot-wait.ts';
import { buildLargeTableIndexes } from './db/concurrent-index.ts';
import { runBootMigrations } from './db/migrate.ts';
import { createSql } from './db/sql.ts';
import {
  startAuditSealer,
  type AuditSealer,
} from './domains/audit_logs/sealer.ts';
import { releaseOwnedRunLeases } from './domains/automations/store.ts';
import { settleLiveChatTurns } from './domains/chat/live-turns.ts';
import { isBackendDraining } from './domains/control/service.ts';
import { bootDefaultKnowledge } from './domains/knowledge/boot.ts';
import { installCorpusHealthHook } from './domains/knowledge/index-health.ts';
import { ensureDefaultObjectStore } from './domains/object_storage/bootstrap.ts';
import { startModelPriceSync } from './domains/providers/model-prices.ts';
import { seedDevUser } from './domains/provisioning/dev-seed.ts';
import { installReviewHandoverHook } from './domains/tasks/reviews.ts';
import { loadEnv } from './env.ts';
import {
  flushErrorReporting,
  initErrorReporting,
  reportError,
  reportKnowledgeDatabaseOutage,
} from './error-reporting.ts';
import { closeServerGracefully } from './http-shutdown.ts';
import { alignQueuePolicies, startBoss } from './jobs/boss.ts';
import { setEnqueueBoss } from './jobs/enqueue.ts';
import { startWorker } from './jobs/runner.ts';
import { registerSchedules, sweepRunsAtBoot } from './jobs/schedules.ts';
import { createTaskList } from './jobs/task-list.ts';
import { configureCodeRunner } from './lib/code-runner.ts';
import {
  BACKEND_SERVER_OPTIONS,
  installClientErrorEnvelope,
} from './lib/http-hygiene.ts';
import { processShutdown } from './lib/shutdown.ts';
import {
  runShutdownSequence,
  shouldDeferJobs,
  shutdownDrainMs,
} from './shutdown-sequence.ts';
import { initBackendTelemetry } from './telemetry.ts';

async function main(): Promise<void> {
  const env = loadEnv();
  // First thing after the env parse, so even a failing boot (migrations, DB
  // connectivity) reports before the process dies. No-op without SENTRY_DSN.
  initErrorReporting({
    dsn: env.SENTRY_DSN,
    role: env.ROLE,
    tracesSampleRate: env.BACKEND_SENTRY_TRACES_SAMPLE_RATE,
  });
  // A knowledge database that stays unavailable past a routine restart is
  // reported once per outage; the pool router cannot import the reporter
  // itself (`core/knowledge/pool.ts`).
  setKnowledgeOutageReporter(reportKnowledgeDatabaseOutage);
  configureCodeRunner({
    role: env.ROLE,
    processes: env.AUTOMATION_RUNNER_PROCESSES,
  });
  const needsApi = env.ROLE !== 'worker';
  const sql = createSql(env.DATABASE_URL);

  let auth: Auth | null = null;
  if (needsApi) {
    if (!env.BETTER_AUTH_SECRET) {
      throw new Error(
        `BETTER_AUTH_SECRET is required for role '${env.ROLE}' (only a pure worker boots without it)`,
      );
    }
    auth = createAuth({
      databaseUrl: env.DATABASE_URL,
      secret: env.BETTER_AUTH_SECRET,
      baseUrl: env.SITE_URL,
      totpClientName: env.TOTP_CLIENT_NAME,
      totpEnvironment: env.TOTP_ENVIRONMENT,
      additionalOrigins: parseAdditionalSiteUrls(env.ADDITIONAL_SITE_URLS),
      sql,
    });
  }

  // A database that is restarting as this process boots is waited out for
  // up to a minute from its first refusal, not reported, by the steps the
  // boot cannot do without: the migrations, the MCP resources, pg-boss's
  // start and the schedules, on one clock for the whole boot
  // (db/boot-wait.ts). Only an outage past that fails the boot below. The
  // other steps that touch the database do not wait: the best-effort ones
  // (aligning the queue policies, the boot's liveness sweep, the dev seed)
  // log a warning and carry on, and the object-store bootstrap reports what
  // it meets. The knowledge steps wait out the knowledge database on a clock
  // of their own, below.
  const databaseWait = createBootDatabaseWait();

  // App migrations (numbered .sql files and .ts data migrations) run in every
  // role (workers write app tables too); auth-table migrations run wherever
  // auth is configured. The migrator's advisory lock serializes concurrently
  // booting containers.
  await runBootMigrations({
    databaseUrl: env.DATABASE_URL,
    ...(auth ? { authOptions: auth.options } : {}),
    wait: databaseWait,
  });
  if (auth !== null) {
    // The MCP endpoint as the sign-in server's resource, on every address
    // the deployment answers on — once the provider's tables exist, and
    // through the boot's wait, like the migrations before it.
    await databaseWait(() => seedMcpResources(sql, configuredMcpResources()));
  }
  // The additive custody schema exists before this can inventory legacy
  // factors. Refuse an altered/removed active fence before serving requests.
  if (auth !== null)
    await databaseWait(() => auth.initializeSessionAuthority());

  // The model prices the deployment read since its image was built price
  // this process's bookings from the first one on; until it has any, the
  // shipped ones do (domains/providers/model-prices.ts).
  const modelPrices = await startModelPriceSync(sql);

  // Metrics collectors need the pool and read app tables, so they register
  // once per process AFTER the schema is known to exist.
  initBackendTelemetry(sql);

  // pg-boss migrates its own `pgboss` schema on start (advisory-locked).
  // Every role sends jobs, so every role starts an instance; queue
  // maintenance (supervise) runs on workers only.
  const boss = await startBoss(env.DATABASE_URL, {
    supervise: env.ROLE !== 'api',
    wait: databaseWait,
  });
  await alignQueuePolicies(sql);
  setEnqueueBoss(boss);
  // A member's removal hands the reviews that wait on them on, in the same
  // transaction (`auth/membership.ts` cannot import the tasks domain itself).
  installReviewHandoverHook();

  // Per-org BYO corpora bootstrap on first use inside the pool router; the
  // hook verifies (and repairs) their BM25 indexes in that same single flight.
  installCorpusHealthHook(sql);
  // The deployment-default knowledge corpus bootstraps itself on the roles
  // that index, and every role verifies its BM25 indexes BEFORE a job or a
  // request can write to them: a block zeroed by a crash-mode stop makes every
  // chunk insert PANIC the database, and the rebuild is lossless. An advisory
  // lock on the knowledge database leaves the repair to one process; the
  // others skip. Both wait out a knowledge database that is restarting, on a
  // clock of their own (domains/knowledge/boot.ts). Never fails boot — the
  // report is logged, audited, and belled, and an outage past the wait is
  // reported once.
  await bootDefaultKnowledge(sql, { bootstrapSchema: env.ROLE !== 'api' });
  // The PII data tree is a packaging fact, not a tenant one: every role
  // that can enforce a `pii_config` policy (indexing on workers, chat turns
  // on the api) needs it, and a missing tree would otherwise surface only
  // at the first policy hit. Probe it once here so an image built without
  // it says so at boot. Never fails boot — until the tree is back, the
  // indexing gate refuses every document under an enabled policy
  // (`pii_scan_failed`), and a save of the policy queues them again.
  try {
    PatternRegistry.fromDefaults();
  } catch (error: unknown) {
    console.error(
      '[backend] PII data tree unavailable — pii_config policies cannot be enforced:',
      error,
    );
    reportError(error, { tags: { 'tale.lane': 'boot' } });
  }
  let auditSealer: AuditSealer | null = null;
  if (env.ROLE !== 'api') {
    // The corpus pool caps how many indexing jobs commit a slice at once; a
    // worker allowed more concurrent jobs than that queues on it. Said here,
    // where both knobs are set, not as a slow backlog weeks later.
    const corpusPoolMax = knowledgePoolMax();
    if (env.WORKER_CONCURRENCY > corpusPoolMax) {
      console.warn(
        `[backend] WORKER_CONCURRENCY (${env.WORKER_CONCURRENCY}) exceeds KNOWLEDGE_DB_POOL_MAX (${corpusPoolMax}): indexing jobs will queue on the knowledge pool — raise KNOWLEDGE_DB_POOL_MAX alongside it`,
      );
    }
    await startWorker({
      boss,
      taskList: createTaskList({ sql }),
      concurrency: env.WORKER_CONCURRENCY,
      agentStartSlots: env.AGENT_START_SLOTS,
      agentDriveSlots: env.AGENT_DRIVE_SLOTS,
      automationOrgConcurrency: env.AUTOMATION_ORG_CONCURRENCY,
      shouldDefer: shouldDeferJobs(processShutdown, () =>
        isBackendDraining(sql),
      ),
      sql,
    });
    await databaseWait(() => registerSchedules(boss));
    await sweepRunsAtBoot(sql);
    auditSealer = startAuditSealer(sql);
    // Beside the worker's own work: it may take minutes, and nothing waits
    // for it.
    void buildLargeTableIndexes(env.DATABASE_URL);
  }

  // The deployment-default BLOB store. S3 is the only blob backend, so an
  // unconfigured deployment refuses every upload; this brings the default
  // config tree in line with `OBJECT_STORE_*` — the bundled store, or a
  // bucket the operator brings. Never fails boot — a store still starting up
  // must not take the API down with it.
  try {
    const store = await ensureDefaultObjectStore(sql);
    // `present` is the steady state and says nothing new on a healthy
    // restart; every other outcome changed something or explains why it
    // could not, so it belongs in the log.
    if (store.status !== 'present') {
      console.log(`[backend] object store (${store.status}): ${store.detail}`);
    }
  } catch (error: unknown) {
    console.warn('[backend] default object store bootstrap failed:', error);
    reportError(error, { tags: { 'tale.lane': 'boot' } });
  }

  // Loopback-only dev convenience: seed the owner account + workspace so a
  // fresh stack is testable without a manual /setup pass. Gated inside on
  // TALE_DEV_SEED_USER + a loopback SITE_URL; never fails boot.
  if (auth !== null) {
    try {
      const seeded = await seedDevUser({ sql, auth });
      if (seeded.status === 'seeded') {
        console.log(`[backend] dev seed: ${seeded.detail}`);
      }
    } catch (error: unknown) {
      console.warn('[backend] dev seed failed:', error);
    }
  }

  // A process that answers requests keeps the sessions and memberships it
  // resolved for a moment, dropping each the moment the database says it
  // changed (`auth/request-cache.ts`); `AUTH_REQUEST_CACHE=off` turns it off.
  if (env.ROLE !== 'worker' && auth !== null) {
    const cache = startAuthRequestCache(sql, {
      sessionConfig: sessionIdleWindowSeconds(),
    });
    if (cache === null) {
      console.log('[backend] auth request cache off (AUTH_REQUEST_CACHE=off)');
    }
  }

  const server =
    env.ROLE === 'worker' || auth === null
      ? null
      : serve(
          {
            fetch: createApp({ sql, auth }).fetch,
            port: env.PORT,
            ...(env.BACKEND_LISTEN_HOST === undefined
              ? {}
              : { hostname: env.BACKEND_LISTEN_HOST }),
            // The header budget and the response class that keeps a
            // bodiless answer free of content headers — shared with the
            // integration harness (lib/http-hygiene.ts).
            serverOptions: BACKEND_SERVER_OPTIONS,
          },
          (info) => {
            console.log(
              `[backend] api listening on :${info.port} (role=${env.ROLE})`,
            );
          },
        );
  // What the listener answers below the app — a body that stops arriving
  // (408), a header block past the budget (431), bytes that are not HTTP
  // (400) — in the JSON envelope the doors speak (lib/http-hygiene.ts).
  if (server !== null) installClientErrorEnvelope(server);

  if (env.ROLE === 'worker') {
    console.log(
      `[backend] worker running (concurrency=${env.WORKER_CONCURRENCY})`,
    );
  }

  const drainMs = shutdownDrainMs(env);
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(
      `[backend] ${signal} received — shutting down (drain ${drainMs} ms)`,
    );
    // The round in flight finishes; what it leaves the next worker seals.
    await auditSealer?.stop();
    await stopAuthRequestCache();
    modelPrices.stop();
    await runShutdownSequence(signal, {
      role: env.ROLE,
      drainMs,
      shutdown: processShutdown,
      // Ends the never-ending SSE streams first and force-closes
      // stragglers on a deadline — a bare server.close() waits for every
      // open connection, so one connected browser used to park shutdown
      // there until the orchestrator's SIGKILL, never reaching the graceful
      // job stop and killing in-flight jobs mid-write.
      closeServer: server ? () => closeServerGracefully(server) : null,
      stopBoss: (options) => boss.stop(options),
      settleLiveTurns,
      releaseOwnedRunLeases: () => releaseOwnedRunLeases(sql),
      // A chat reply streams inside the process that took it; one still
      // going when the drain budget ends is settled as interrupted now,
      // not by the sweep ten minutes on (`domains/chat/live-turns.ts`).
      settleChatTurns: (timeoutMs) => settleLiveChatTurns(sql, timeoutMs),
      // The knowledge pools outlive the jobs and requests that used them —
      // drain them here rather than leaving their sockets to process.exit.
      closeStores: async () => {
        await closeKnowledgePools();
        await sql.end({ timeout: 5 });
      },
    });
    await flushErrorReporting();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(async (error: unknown) => {
  console.error('[backend] fatal startup error:', error);
  reportError(error, { tags: { 'tale.lane': 'boot' } });
  await flushErrorReporting();
  process.exit(1);
});
