/**
 * The indexes of large tables on a real Postgres: a worker builds them while
 * the tables are written to, replaces one an interrupted build left, and a
 * second worker leaves the first one to it.
 */
import { setTimeout as pause } from 'node:timers/promises';

import type { Sql } from 'postgres';

import { buildLargeTableIndexes } from './concurrent-index.ts';

const NAMES = [
  'app.messages_org_replies_created',
  'app.automation_runs_org_started',
];

export async function checkLargeTableIndexes(
  sql: Sql,
  databaseUrl: string,
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const quiet = () => undefined;
  const built = async () =>
    sql<{ name: string; valid: boolean; oid: number }[]>`
      SELECT i.indexrelid::regclass::text AS name, i.indisvalid AS valid,
             i.indexrelid::int AS oid
      FROM pg_index i
      WHERE i.indexrelid = ANY(
        ARRAY(SELECT to_regclass(n) FROM unnest(${NAMES}::text[]) n))
      ORDER BY 1
    `;
  /** Whether a message can be written now: the lock an insert takes. */
  const writable = () =>
    sql
      .begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '2s'`;
        await tx`LOCK TABLE app.messages IN ROW EXCLUSIVE MODE`;
        return true;
      })
      .catch((error: unknown) => {
        console.warn('[itest] a message could not be written:', error);
        return false;
      });

  await sql`DROP INDEX IF EXISTS app.messages_org_replies_created`;
  await sql`DROP INDEX IF EXISTS app.automation_runs_org_started`;
  // A chat turn still being written: the build has to wait for it, and must
  // not make the next one wait.
  let finish: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const writing = sql.begin(async (tx) => {
    await tx`LOCK TABLE app.messages IN ROW EXCLUSIVE MODE`;
    await held;
  });
  const building = buildLargeTableIndexes(databaseUrl, quiet);
  let waiting = false;
  for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
    await pause(50);
    const [row] = await sql<{ waiting: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
        WHERE p.relid = 'app.messages'::regclass) AS waiting
    `;
    waiting = row?.waiting ?? false;
  }
  const whileBuilding = await writable();
  // A second worker boots meanwhile.
  await buildLargeTableIndexes(databaseUrl, quiet);
  const unfinished = await built();
  finish();
  await writing;
  await building;
  const finished = await built();
  record(
    'large tables: a worker indexes them while they are written to, and a second worker leaves it to the first',
    waiting &&
      whileBuilding &&
      !unfinished.some((index) => index.valid) &&
      finished.length === 2 &&
      finished.every((index) => index.valid),
    `building seen=${waiting}, a message could be written meanwhile=${whileBuilding} (want true), before the open turn ended=${JSON.stringify(unfinished)} (want none valid), after=${JSON.stringify(finished)} (want both valid)`,
  );

  const before = finished.find((index) => index.name.includes('messages'));
  await sql`
    UPDATE pg_index SET indisvalid = false
    WHERE indexrelid = 'app.messages_org_replies_created'::regclass
  `;
  await buildLargeTableIndexes(databaseUrl, quiet);
  const again = await built();
  const after = again.find((index) => index.name.includes('messages'));
  record(
    'large tables: an index an interrupted build left is built again, a finished one stays',
    before !== undefined &&
      after?.valid === true &&
      after.oid !== before.oid &&
      again.filter((index) => finished.some((old) => old.oid === index.oid))
        .length === 1,
    `before=${JSON.stringify(finished)} after=${JSON.stringify(again)} (want a new messages index, the other untouched)`,
  );
}
