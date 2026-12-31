import postgres, { type Sql } from 'postgres';

import { resolvePostgresConnection } from './ssl.ts';
import { isDatabaseUnavailable } from './unavailable.ts';

/**
 * Indexes built while their table is written to.
 *
 * A migration runs in one transaction, so its `CREATE INDEX` holds off every
 * write to the table until all of the file is done, while the previous image
 * still serves. On a table that is small, or new, nobody notices; on one that
 * holds years of chats, nobody can send a message. Such an index is built
 * CONCURRENTLY instead, outside of any transaction and of the migrations.
 */
export interface ConcurrentIndex {
  /** The index, with its schema unless the search path finds it. */
  name: string;
  /** What is being indexed, for the log. */
  label: string;
  create: (sql: Sql) => Promise<unknown>;
}

/**
 * Build the ones that are missing, on a session of the caller's.
 *
 * One process builds, under a lock nobody waits for; the others skip, so none
 * mistakes the build in progress (an INVALID index until it completes) for an
 * interrupted one. A build that died — a crash, a restart mid-roll — leaves an
 * INVALID index that `IF NOT EXISTS` would keep for ever; the next one drops
 * it and builds again. A failed build is reported and never fatal: without its
 * index, a read is only slower.
 *
 * A concurrent build waits for every transaction that holds a snapshot, so it
 * must not run under a lock another process waits for inside a statement: the
 * two would wait for each other.
 */
export async function buildConcurrentIndexes(
  sql: Sql,
  lockKey: number,
  indexes: readonly ConcurrentIndex[],
  log: (message: string) => void,
): Promise<void> {
  const [claim] = await sql<{ claimed: boolean }[]>`
    SELECT pg_try_advisory_lock(${lockKey}) AS claimed
  `;
  if (!claim?.claimed) return;
  try {
    for (const { name, label, create } of indexes) {
      try {
        const [existing] = await sql<{ valid: boolean }[]>`
          SELECT i.indisvalid AS valid FROM pg_index i
          WHERE i.indexrelid = to_regclass(${name})
        `;
        if (existing?.valid) continue;
        if (existing !== undefined) {
          log(`[backend] an interrupted build left ${name}: building it again`);
          await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql(name)}`;
        }
        log(`[backend] indexing ${label}`);
        await create(sql);
      } catch (error) {
        if (isDatabaseUnavailable(error, { fromDatabase: true })) throw error;
        console.warn(
          `[backend] ${name} was not built; the next boot tries again:`,
          error,
        );
      }
    }
  } finally {
    await sql`SELECT pg_advisory_unlock(${lockKey})`.catch((error: unknown) => {
      console.warn('[backend] index build unlock failed (ignored):', error);
    });
  }
}

/** Held by the one process building the indexes of large tables. */
const LARGE_TABLE_INDEX_LOCK_KEY = 72_085_004;

/**
 * The indexes of tables that can be large by the time a release brings them.
 *
 * The metrics pages add up a range of days, a year at most, and find its rows
 * by organization and time:
 *
 *  - a chat reply is an assistant's row, and nothing else is counted, so the
 *    index on `app.messages` holds those alone. The table had only
 *    `(org_id)`: every message of the organization was read;
 *  - `app.automation_runs` had the time behind the automation's name or its
 *    project, which a read across all of them cannot use.
 *
 * The other sources have theirs from the migrations.
 */
const LARGE_TABLE_INDEXES: readonly ConcurrentIndex[] = [
  {
    name: 'app.messages_org_replies_created',
    label: 'chat replies by organization and time',
    create: (sql) => sql`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_org_replies_created
      ON app.messages (org_id, created_at_ms) WHERE role = 'assistant'
    `,
  },
  {
    name: 'app.automation_runs_org_started',
    label: 'automation runs by organization and time',
    create: (sql) => sql`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_org_started
      ON app.automation_runs (org_id, started_at_ms)
    `,
  },
];

/**
 * Build the indexes of large tables, on a connection of its own. For a worker
 * that has booted: it takes minutes on a large table, and a boot that waited
 * for it would be taken for one that failed. Never rejects.
 */
export async function buildLargeTableIndexes(
  databaseUrl: string,
  log: (message: string) => void = (message) => console.log(message),
): Promise<void> {
  const { url, ssl } = resolvePostgresConnection(databaseUrl);
  const sql = postgres(url, {
    max: 1,
    ssl,
    connect_timeout: 10,
    onnotice: () => undefined,
  });
  try {
    await buildConcurrentIndexes(
      sql,
      LARGE_TABLE_INDEX_LOCK_KEY,
      LARGE_TABLE_INDEXES,
      log,
    );
  } catch (error) {
    console.warn(
      '[backend] the indexes of large tables were not built; the next boot tries again:',
      error,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
