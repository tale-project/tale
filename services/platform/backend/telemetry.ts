import type { Sql } from 'postgres';
import * as client from 'prom-client';

import { registerSlaTargetMetrics } from '../sla-targets.ts';
import {
  passwordHasher,
  type PasswordHasherStats,
} from './auth/password-hasher.ts';
import {
  AGENT_RUN_FAILURE_LABELS,
  AGENT_RUN_PARK_LABELS,
  AGENT_RUN_WAKE_SOURCES,
  type AgentRunCounterEvent,
  readAgentRunCounters,
} from './domains/tasks/agent-run-counters.ts';
import { probeStores } from './store-health.ts';

/**
 * Prometheus metrics for the 0.5 Postgres backend.
 *
 * The platform's `/metrics` covers a static-file server whose "real backend
 * was Convex" (telemetry.ts says so in as many words). Post-cutover the
 * interesting process IS this one, so it collects the same process-level
 * defaults plus what only the backend knows: how much work is queued and
 * in flight, how many hint streams are open, and how its HTTP surface is
 * behaving.
 *
 * The collectors are pull-time (`prom-client` `collect()` callbacks), so a
 * scrape costs a few cheap aggregate queries and nothing runs between
 * scrapes. Every query is bounded and read-only; a failing one leaves its
 * gauge unset for that scrape rather than failing the whole endpoint —
 * metrics must never be the reason a deploy probe goes red.
 *
 * `tale_backend_store_up` is the exception to "nothing runs between scrapes":
 * it reaches OUT of the process, to the databases and the blob store, so it
 * reads a cached probe rather than a fresh one (`store-health.ts`). It exists
 * because a deployment whose stores are external infrastructure has no other
 * signal that one of them stopped answering.
 *
 * The SLA target gauges are REUSED from the platform's `sla-targets.ts`
 * (one source of truth for the contractual budgets, as that module's own
 * doc-comment requires), so dashboards read the same numbers whichever
 * process they scrape.
 */

let initialized = false;
let openHintStreams = 0;

/** One hint stream opened — call on `/events` entry (paired with `closed`). */
export function hintStreamOpened(): void {
  openHintStreams += 1;
}

/** One hint stream closed — always paired, including on abort. */
export function hintStreamClosed(): void {
  openHintStreams = Math.max(0, openHintStreams - 1);
}

/** Test seam: the current open-stream count. */
export function openHintStreamCount(): number {
  return openHintStreams;
}

export const httpRequests = new client.Counter({
  name: 'tale_backend_http_requests_total',
  help: 'Backend HTTP responses by method, route class and status class.',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [],
});

export const httpDuration = new client.Histogram({
  name: 'tale_backend_http_request_duration_seconds',
  help: 'Backend HTTP request duration by route class.',
  labelNames: ['method', 'route'] as const,
  // Web-request shape: sub-100ms reads through multi-second turn doors.
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [],
});

/** Mounted app domains only. Unknown paths share one series; an arbitrary
 * first path segment is just as unbounded as a document id further down. */
const APP_ROUTE_DOMAINS: ReadonlySet<string> = new Set([
  'agent-connections',
  'agent-secrets',
  'api-keys',
  'approvals',
  'audit-logs',
  'automation-templates',
  'automations',
  'branding',
  'changelog',
  'chat',
  'cloud-import',
  'collab',
  'connector-credentials',
  'connector-oauth-apps',
  'contacts',
  'conversations',
  'deployment',
  'documents',
  'erasure',
  'feedback',
  'files',
  'folders',
  'google-drive',
  'governance',
  'identity',
  'knowledge',
  'knowledge-entries',
  'legal-holds',
  'mcp',
  'members',
  'notifications',
  'object-storage',
  'onedrive',
  'organizations',
  'products',
  'projects',
  'provider-credentials',
  'providers',
  'retention',
  'sandbox',
  'sandbox-devices',
  'scim',
  'skills',
  'sso',
  'tasks',
  'teams',
  'trusted-headers',
  'tts',
  'two-factor',
  'user-preferences',
  'users',
  'video-links',
  'webdav',
  'webdav-source',
  'websites',
]);

const HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'CONNECT',
  'TRACE',
  // WebDAV's finite extension vocabulary.
  'PROPFIND',
  'PROPPATCH',
  'MKCOL',
  'COPY',
  'MOVE',
  'LOCK',
  'UNLOCK',
]);

/** HTTP extension methods are caller-controlled too. */
export function methodClass(method: string): string {
  return HTTP_METHODS.has(method) ? method : 'OTHER';
}

/**
 * The route LABEL for a request path — a bounded vocabulary, never the raw
 * path. Ids in a path would make the label set unbounded (one series per
 * thread/org/document), which is the classic way to melt a Prometheus.
 */
export function routeClass(path: string): string {
  if (path.startsWith('/api/app/')) {
    const end = path.indexOf('/', '/api/app/'.length);
    const segment = path.slice(
      '/api/app/'.length,
      end === -1 ? undefined : end,
    );
    return APP_ROUTE_DOMAINS.has(segment) ? `/api/app/${segment}` : '/api/app';
  }
  if (path.startsWith('/api/auth/')) return '/api/auth';
  if (path.startsWith('/api/tools')) return '/api/tools';
  if (path.startsWith('/api/v1')) return '/api/v1';
  if (path.startsWith('/api/control')) return '/api/control';
  if (path.startsWith('/api/sso') || path.startsWith('/http_api/api/sso')) {
    return '/api/sso';
  }
  if (path.startsWith('/scim/v2') || path.startsWith('/http_api/scim/v2')) {
    return '/scim/v2';
  }
  if (
    path.startsWith('/api/automations/webhook') ||
    /^\/api\/projects\/[^/]+\/automations\/webhook(?:\/|$)/.test(path)
  ) {
    return '/api/automations/webhook';
  }
  if (path.startsWith('/dav')) return '/dav';
  if (path === '/events') return '/events';
  if (path === '/api/image-proxy') return '/api/image-proxy';
  if (
    path === '/ping' ||
    path === '/ready' ||
    path === '/metrics' ||
    path === '/health/stores'
  ) {
    return path;
  }
  return 'other';
}

/**
 * Register the pull-time gauges. Split out so tests can drive the collectors
 * against a throwaway registry without booting a server.
 */
export function registerBackendCollectors(sql: Sql): client.Gauge[] {
  const hintStreams = new client.Gauge({
    name: 'tale_backend_hint_streams_open',
    help: 'Currently open /events (invalidation hint) streams on this pod.',
    collect() {
      this.set(openHintStreams);
    },
  });

  const generations = new client.Gauge({
    name: 'tale_backend_generations_inflight',
    help: 'Chat generations with a live heartbeat (in-flight turns).',
    async collect() {
      try {
        const rows = await sql<{ count: string }[]>`
          SELECT count(*)::text AS count FROM app.generations
          WHERE heartbeat_at_ms > ${Date.now() - 10 * 60_000}
        `;
        this.set(Number(rows[0]?.count ?? '0'));
      } catch (error) {
        console.warn('[metrics] generations gauge failed:', error);
      }
    },
  });

  const jobs = new client.Gauge({
    name: 'tale_backend_jobs',
    help: 'pg-boss jobs by state (queue depth and failure backlog).',
    labelNames: ['state'] as const,
    async collect() {
      try {
        const rows = await sql<{ state: string; count: string }[]>`
          SELECT state::text AS state, count(*)::text AS count
          FROM pgboss.job GROUP BY state
        `;
        // The row set is the whole truth: a state with no rows has no GROUP
        // BY row, and a labelled child once set is retained by prom-client —
        // without the reset a drained 'active'/'failed' series would keep
        // exporting its last non-zero count (and keep depth alerts firing).
        // Reset only AFTER a successful read so a failed scrape keeps the
        // previous values rather than reporting an empty queue.
        this.reset();
        for (const row of rows) {
          this.set({ state: row.state }, Number(row.count));
        }
      } catch (error) {
        console.warn('[metrics] job-state gauge failed:', error);
      }
    },
  });

  const drain = new client.Gauge({
    name: 'tale_backend_drain_active',
    help: 'Whether this deployment is refusing new chat turns (deploy drain).',
    async collect() {
      try {
        const rows = await sql<{ draining: boolean }[]>`
          SELECT (draining AND drain_expires_at_ms > ${Date.now()}) AS draining
          FROM app.backend_control WHERE key = 'singleton' LIMIT 1
        `;
        this.set((rows[0]?.draining ?? false) ? 1 : 0);
      } catch (error) {
        console.warn('[metrics] drain gauge failed:', error);
      }
    },
  });

  const triggerScan = new client.Gauge({
    name: 'tale_backend_automation_trigger_scan_last_success_timestamp_seconds',
    help: 'Database completion time of the last executed automation schedule scan; zero when missing or unreadable. Does not prove individual trigger or agent success.',
    async collect() {
      // Failure must invalidate an earlier healthy sample. Process uptime,
      // queued jobs and drain handovers are not successful scan executions.
      this.set(0);
      try {
        this.set(
          await readSuccessfulScanCompletion(sql, 'automation.trigger_scan'),
        );
      } catch (error) {
        console.warn('[metrics] trigger-scan gauge failed:', error);
      }
    },
  });

  // The projects the last good read knew: a failing read zeroes them rather
  // than leaving their last healthy sample to say the dispatch still runs.
  let dispatchProjects: string[] = [];
  const dispatchPass = new client.Gauge({
    name: 'tale_backend_dispatch_last_pass_timestamp_seconds',
    help: 'Completion time of the last pass of each switched-on project dispatch, by project id; zero before its first pass and when unreadable. An alert on its age catches a dispatch that stopped, which the platform cannot report about itself during an outage.',
    labelNames: ['project'] as const,
    async collect() {
      try {
        const rows = await sql<{ projectId: string; at: number | null }[]>`
          SELECT d.project_id AS "projectId",
                 s.last_pass_at_ms::float8 AS at
          FROM app.project_dispatch d
          LEFT JOIN app.project_dispatch_state s ON s.project_id = d.project_id
          WHERE d.enabled = true
          ORDER BY d.project_id
          LIMIT 1000
        `;
        // A dispatch switched off since the last scrape drops out.
        this.reset();
        dispatchProjects = rows.map((row) => row.projectId);
        for (const row of rows) {
          const at = Number(row.at);
          this.set(
            { project: row.projectId },
            Number.isFinite(at) && at > 0 ? Math.floor(at / 1000) : 0,
          );
        }
      } catch (error) {
        console.warn('[metrics] dispatch-pass gauge failed:', error);
        for (const project of dispatchProjects) this.set({ project }, 0);
      }
    },
  });

  const stores = new client.Gauge({
    name: 'tale_backend_store_up',
    help: 'Whether each of the deployment’s three stores is reachable.',
    labelNames: ['store'] as const,
    async collect() {
      try {
        // Cached behind its own TTL, so a tight scrape interval does not turn
        // into a round-trip to every store (see store-health.ts).
        for (const status of await probeStores(sql)) {
          this.set({ store: status.name }, status.up ? 1 : 0);
        }
      } catch (error) {
        console.warn('[metrics] store-health gauge failed:', error);
      }
    },
  });

  // Returned so a test can drive the collectors against a throwaway
  // registry; the constructors already self-register on the default one.
  return [
    hintStreams,
    generations,
    jobs,
    drain,
    triggerScan,
    dispatchPass,
    stores,
  ];
}

/**
 * The pull-time view of the bounded password hasher (`auth/password-hasher.ts`):
 * how many hashes run and wait right now, and how many checks it refused as
 * busy. A sign-in wave shows here before anyone reports it. Split from
 * {@link registerBackendCollectors} because it reads the process, not the
 * database.
 */
export function registerPasswordHashCollectors(
  stats: () => PasswordHasherStats,
): client.Metric[] {
  const active = new client.Gauge({
    name: 'tale_backend_password_checks_active',
    help: 'Password hashes running right now on this process.',
    collect() {
      this.set(stats().active);
    },
  });
  const waiting = new client.Gauge({
    name: 'tale_backend_password_checks_waiting',
    help: 'Password checks waiting for a hashing slot on this process.',
    collect() {
      this.set(stats().waiting);
    },
  });
  const refused = new client.Counter({
    name: 'tale_backend_password_checks_refused_total',
    help: 'Password checks refused with a retryable 503 because every hashing slot was busy: the queue was full, or the wait ran out.',
    labelNames: ['reason'] as const,
    collect() {
      // The hasher keeps the running totals; a scrape restates them.
      const { refusedQueueFull, refusedWaitExpired } = stats();
      this.reset();
      this.inc({ reason: 'queue_full' }, refusedQueueFull);
      this.inc({ reason: 'wait_expired' }, refusedWaitExpired);
    },
  });
  return [active, waiting, refused];
}

/**
 * How project agents' runs wait for room: how often a run parked, how many
 * parked runs a wake restarted and how many wakes failed, how many runs
 * failed, and how many wait right now. The parks, wakes and failures happen
 * in worker jobs, which serve no `/metrics`, so their running totals live in
 * the database (`domains/tasks/agent-run-counters.ts`) and a scrape restates
 * them. Every API replica reports the same deployment-wide numbers: a query
 * across replicas takes their `max`, never their `sum`. Each label comes
 * from a closed set, so no organization, task or run id becomes a series.
 */
export function registerAgentRunCollectors(sql: Sql): client.Metric[] {
  const restated = (
    config: { name: string; help: string; label: string },
    event: AgentRunCounterEvent,
    labels: readonly string[],
  ) =>
    new client.Counter({
      name: config.name,
      help: config.help,
      labelNames: [config.label],
      async collect() {
        try {
          const totals = await readAgentRunCounters(sql, event);
          // Every known label, from zero, so an alert has a series before
          // the first event.
          this.reset();
          for (const label of labels) {
            this.inc({ [config.label]: label }, totals.get(label) ?? 0);
          }
        } catch (error) {
          console.warn(`[metrics] ${config.name} failed:`, error);
          // No sample rather than this replica's last totals: one scrape
          // target can reach several replicas, and an older, lower total
          // after a fresher one reads as a counter reset, which increase()
          // and rate() count as a whole lifetime of events. A gap is not a
          // decrease; the next good read on any replica restates the total.
          this.reset();
        }
      },
    });

  const parks = restated(
    {
      name: 'tale_backend_agent_run_parks_total',
      help: 'Project agent runs parked to wait for room, by why they wait.',
      label: 'reason',
    },
    'park',
    AGENT_RUN_PARK_LABELS,
  );
  const wakes = restated(
    {
      name: 'tale_backend_agent_run_wakes_total',
      help: 'Parked project agent runs a wake restarted, by what woke them: a worker or slot given back (release), the run’s own timed wake (scheduled), or the watchdog’s sweep.',
      label: 'source',
    },
    'wake',
    AGENT_RUN_WAKE_SOURCES,
  );
  const wakeFailures = restated(
    {
      name: 'tale_backend_agent_run_wake_failures_total',
      help: 'Wakes of parked project agent runs that failed, by what started them; the runs stay parked until the next wake.',
      label: 'source',
    },
    'wake_failure',
    AGENT_RUN_WAKE_SOURCES,
  );
  const failures = restated(
    {
      name: 'tale_backend_agent_run_failures_total',
      help: 'Project agent runs that failed, by failure code (resource_exhausted: the workspace ran out of memory).',
      label: 'code',
    },
    'failure',
    AGENT_RUN_FAILURE_LABELS,
  );

  const waiting = new client.Gauge({
    name: 'tale_backend_agent_runs_waiting',
    help: 'Project agent runs parked right now to wait for room, by why they wait.',
    labelNames: ['reason'] as const,
    async collect() {
      try {
        // Loaded on first use: the sandbox sessions import this module
        // through the sandbox client's tracing, so a static import here
        // would close a cycle.
        const { countWaitingAgentRunsAcrossOrganizations } =
          await import('./domains/sandbox/sessions.ts');
        const { byReason } =
          await countWaitingAgentRunsAcrossOrganizations(sql);
        for (const [reason, count] of Object.entries(byReason)) {
          this.set({ reason }, count);
        }
      } catch (error) {
        // Keeps its last values, as the job-state gauge does: a gauge has
        // no reset to misread, and a vanished series would end an alert.
        console.warn('[metrics] waiting agent runs gauge failed:', error);
      }
    },
  });

  return [parks, wakes, wakeFailures, failures, waiting];
}

/** Native completion read shared with the isolated real-Postgres proof. The
 * collector names exactly one queue, so no user/organization labels or IDs
 * enter metrics. The existing (name,id) index scopes this to that queue's
 * retained jobs (normally seven days, about 10,080 minutely scans). */
export async function readSuccessfulScanCompletion(
  sql: Sql,
  queue: string,
): Promise<number> {
  const rows = await sql<{ completed: number | null }[]>`
    SELECT extract(epoch FROM max(completed_on))::float8 AS completed
    FROM pgboss.job
    WHERE name = ${queue} AND state = 'completed'
      AND output -> 'triggerScanCompleted' = 'true'::jsonb
      AND completed_on > now() - interval '10 minutes'
  `;
  const completed = rows[0]?.completed;
  return typeof completed === 'number' &&
    Number.isFinite(completed) &&
    completed > 0
    ? completed
    : 0;
}

export function initBackendTelemetry(sql: Sql): void {
  if (initialized) return;
  client.collectDefaultMetrics();
  client.register.registerMetric(httpRequests);
  client.register.registerMetric(httpDuration);
  registerSlaTargetMetrics();
  registerBackendCollectors(sql);
  registerAgentRunCollectors(sql);
  registerPasswordHashCollectors(() => passwordHasher.stats());
  initialized = true;
}

// Concurrent scrapes share the aggregate reads and rendering, but not the
// Response body (each reader must be able to consume its own stream).
let metricsInFlight: Promise<string> | undefined;

export async function backendMetricsResponse(): Promise<Response> {
  try {
    metricsInFlight ??= client.register.metrics().finally(() => {
      metricsInFlight = undefined;
    });
    return new Response(await metricsInFlight, {
      headers: { 'Content-Type': client.register.contentType },
    });
  } catch (error) {
    console.error('[metrics] render failed:', error);
    return new Response('Metrics unavailable', { status: 500 });
  }
}
