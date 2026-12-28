import { PgBoss } from 'pg-boss';
import type { Sql } from 'postgres';

import type { BootDatabaseWait } from '../db/boot-wait.ts';
import { appPoolMax } from '../db/sql.ts';
import { resolvePostgresConnection } from '../db/ssl.ts';
import {
  describeDatabaseError,
  isDatabaseUnavailable,
} from '../db/unavailable.ts';
import { physicalTaskQueue, TASK_QUEUE_OPTIONS } from './tasks.ts';

/**
 * pg-boss lifecycle — the 0.5 job engine (one queue per task identifier).
 *
 * `useListenNotify` + per-queue `notify: true` gives millisecond wake-ups on
 * job creation over a dedicated LISTEN connection, with polling kept as the
 * at-least-once recovery backstop — a lost notification delays a job, it
 * never loses one. `start()` installs/migrates the `pgboss` schema itself
 * (advisory-lock guarded), so concurrently booting containers are safe; the
 * api role starts with `supervise: false` so maintenance runs on workers.
 * Every role runs the cron clock unless it passes `schedule: false`, as the
 * integration harness does, whose lanes drive each recurring job's work
 * themselves: the schedules are still registered and read (`schedule`,
 * `getSchedules`), and none of them ticks.
 */
export function createBoss(
  databaseUrl: string,
  options: { supervise: boolean; schedule?: boolean },
): PgBoss {
  // pg-boss hands its whole config to `new pg.Pool`, and node-postgres lets a
  // connection string's `sslmode` override an `ssl` option — so it gets the
  // URL with the TLS parameters stripped plus the resolved options, exactly
  // like every other connection this process opens (see `db/ssl.ts`).
  const { url, ssl } = resolvePostgresConnection(databaseUrl);
  const boss = new PgBoss({
    connectionString: url,
    ssl,
    // A second pool of the same size as the app's — see `appPoolMax` for why
    // that arithmetic is the operator's to control against an external
    // database.
    max: appPoolMax(),
    application_name: 'tale-backend',
    useListenNotify: true,
    supervise: options.supervise,
    // A `schedule` key pg-boss is handed wins over its default even when it
    // is `undefined`, which stops the clock: so the default is spelled out.
    schedule: options.schedule ?? true,
  });
  logErrors(boss);
  boss.on('warning', (warning) => {
    console.warn('[backend] pg-boss warning:', warning);
  });
  return boss;
}

/**
 * Log pg-boss's `error` event. pg-boss emits every failure of its own
 * database work — each queue's worker polls every two seconds, beside the
 * queue cache, the cron clock and the LISTEN connection — so a database
 * restart fails them all, again and again: hundreds of full error dumps in a
 * 20 s restart, burying every other line. An unavailable database
 * (`db/unavailable.ts`) is therefore one warn line per outage: the first
 * failure logs it, the rest stay quiet until a poll succeeds again, and that
 * re-arms the line for the next outage. Any other error is logged in full.
 */
function logErrors(boss: PgBoss): void {
  /** When the running outage was logged; `null` before the first one. */
  let loggedAt: number | null = null;
  boss.on('error', (error) => {
    const failure = withoutWorkerSuffix(error);
    // Everything pg-boss emits comes from its own node-postgres pool, so a
    // bare socket error is the database's.
    if (!isDatabaseUnavailable(failure, { fromDatabase: true })) {
      console.error('[backend] pg-boss error:', error);
      return;
    }
    if (loggedAt !== null && !polledSince(boss, loggedAt)) return;
    loggedAt = Date.now();
    console.warn(
      `[backend] pg-boss: database unavailable, polls fail quietly until one succeeds: ${describeDatabaseError(failure)}`,
    );
  });
}

/**
 * Whether a pg-boss worker has fetched from the database since `since`.
 * Every role in a deployment has one: the cron clock's own worker counts,
 * and every role starts pg-boss with its clock on.
 */
function polledSince(boss: PgBoss, since: number): boolean {
  return boss
    .getWipData({ includeInternal: true })
    .some(
      (worker) => worker.lastFetchedOn !== null && worker.lastFetchedOn > since,
    );
}

/**
 * The failure behind a pg-boss worker's error. The worker appends
 * ` (Queue: <name>, Worker: <id>)` to the message and re-emits a plain copy
 * of the error's fields with `queue` and `worker` beside them — which hides
 * node-postgres's code-less `Connection terminated unexpectedly`, known by
 * its exact message, from the classifier.
 */
function withoutWorkerSuffix(error: unknown): unknown {
  if (error === null || typeof error !== 'object') return error;
  const message: unknown = Reflect.get(error, 'message');
  const queue: unknown = Reflect.get(error, 'queue');
  const worker: unknown = Reflect.get(error, 'worker');
  if (
    typeof message !== 'string' ||
    typeof queue !== 'string' ||
    typeof worker !== 'string'
  ) {
    return error;
  }
  const suffix = ` (Queue: ${queue}, Worker: ${worker})`;
  return message.endsWith(suffix)
    ? { ...error, message: message.slice(0, -suffix.length) }
    : error;
}

/**
 * Start this process's pg-boss and make sure its queues exist — the boot's
 * next use of the database after the migrations. A database that goes away
 * meanwhile is waited out through the boot's wait (`db/boot-wait.ts`), as at
 * the migrations: a restart that catches pg-boss's start or a queue's
 * creation mid-statement (57P01 `terminating connection due to administrator
 * command`), or refuses it (57P03, a refused connection), no longer fails the
 * boot, which reported the driver's error and exited. A failed start leaves
 * a half-started instance — its pool, its timers, perhaps its LISTEN
 * connection — so it is stopped, and the next attempt starts a fresh one.
 * Creating the queues again is what a concurrent boot does anyway
 * (`ensureQueues`).
 */
export async function startBoss(
  databaseUrl: string,
  options: { supervise: boolean; schedule?: boolean; wait: BootDatabaseWait },
): Promise<PgBoss> {
  const boss = await options.wait(async () => {
    const attempt = createBoss(databaseUrl, {
      supervise: options.supervise,
      schedule: options.schedule,
    });
    try {
      await attempt.start();
    } catch (error) {
      await attempt.stop({ graceful: false }).catch((stopError: unknown) => {
        console.warn(
          '[backend] pg-boss: could not stop a failed start (ignored):',
          stopError,
        );
      });
      throw error;
    }
    return attempt;
  });
  await options.wait(() => ensureQueues(boss));
  return boss;
}

/**
 * Ensure every task queue exists with its declared options. Runs on every
 * boot (api sends, workers consume — both need the queues); racing creators
 * are tolerated: createQueue inserts a missing queue and leaves one that exists
 * as it is, and a lost unique race is checked and absorbed. A declared option
 * that must reach a row that exists is aligned by {@link alignQueuePolicies}.
 */
export async function ensureQueues(boss: PgBoss): Promise<void> {
  for (const [name, queueOptions] of Object.entries(TASK_QUEUE_OPTIONS)) {
    const queue = physicalTaskQueue(name);
    try {
      await boss.createQueue(queue, { notify: true, ...queueOptions });
    } catch (error) {
      // A concurrent boot may have won the create; verify before surfacing.
      const existing = await boss.getQueue(queue);
      if (!existing) {
        throw error;
      }
    }
  }
}

/**
 * `createQueue` inserts a missing queue; it does not change `policy` on
 * one that already exists, and `updateQueue` refuses a policy change.
 * Existing deployments therefore keep `standard` on `org.scaffold` even
 * though `TASK_QUEUE_OPTIONS` says `short`, and so would an instance that
 * ran a build which made the WebDAV sync queue before it had a policy. That
 * build also gave the queue a half-hour expiry and no heartbeat: a job takes
 * its expiry from its queue's row when it is queued, so the row's values are
 * aligned with what the code declares too (the jobs already queued keep
 * theirs). Align the rows pg-boss owns — do not add an app migration for its
 * schema.
 */
export async function alignQueuePolicies(sql: Sql): Promise<void> {
  try {
    await sql`
      UPDATE pgboss.queue
      SET policy = 'short'
      WHERE name IN ('org.scaffold', 'webdav.sync_config')
        AND policy IS DISTINCT FROM 'short'
    `;
  } catch (error) {
    console.warn('[backend] could not align the queue policies:', error);
  }
  try {
    const webdav = TASK_QUEUE_OPTIONS['webdav.sync_config'];
    const expireInSeconds = webdav.expireInSeconds ?? null;
    const heartbeatSeconds = webdav.heartbeatSeconds ?? null;
    await sql`
      UPDATE pgboss.queue
      SET expire_seconds = ${expireInSeconds},
          heartbeat_seconds = ${heartbeatSeconds}
      WHERE name = ${physicalTaskQueue('webdav.sync_config')}
        AND (expire_seconds IS DISTINCT FROM ${expireInSeconds}
             OR heartbeat_seconds IS DISTINCT FROM ${heartbeatSeconds})
    `;
  } catch (error) {
    console.warn(
      '[backend] could not align the WebDAV sync queue’s time limit:',
      error,
    );
  }
}
