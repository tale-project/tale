// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildConcurrentIndexes,
  type ConcurrentIndex,
} from './concurrent-index.ts';

/** A session that answers the claim and what the catalog says of an index,
 * and writes down what it was asked to do. */
function session(answers: {
  claimed?: boolean;
  valid?: Record<string, boolean>;
}) {
  const done: string[] = [];
  const run = (
    first: TemplateStringsArray | string,
    ...values: (string | number)[]
  ) => {
    // `sql(name)`: an identifier.
    if (typeof first === 'string') return first;
    const text = first
      .map((part, i) => `${part}${values[i] ?? ''}`)
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.includes('pg_try_advisory_lock')) {
      return Promise.resolve([{ claimed: answers.claimed ?? true }]);
    }
    if (text.startsWith('SELECT i.indisvalid')) {
      const valid = answers.valid?.[`${values[0]}`];
      return Promise.resolve(valid === undefined ? [] : [{ valid }]);
    }
    done.push(text);
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the module uses the tag alone
  return { sql: run as unknown as Sql, done };
}

const index = (
  name: string,
  create: ConcurrentIndex['create'] = (sql) => sql`CREATE ${name}`,
): ConcurrentIndex => ({ name, label: name, create });

const UNLOCK = 'SELECT pg_advisory_unlock(7)';

describe('buildConcurrentIndexes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds what is missing and leaves what is there', async () => {
    const { sql, done } = session({ valid: { 'app.there': true } });
    const log = vi.fn();
    await buildConcurrentIndexes(
      sql,
      7,
      [index('app.there'), index('app.missing')],
      log,
    );
    expect(done).toEqual(['CREATE app.missing', UNLOCK]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('drops what an interrupted build left, and builds it again', async () => {
    const { sql, done } = session({ valid: { 'app.half': false } });
    await buildConcurrentIndexes(sql, 7, [index('app.half')], vi.fn());
    expect(done).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS app.half',
      'CREATE app.half',
      UNLOCK,
    ]);
  });

  it('leaves the work to the process that is already at it', async () => {
    const { sql, done } = session({ claimed: false });
    await buildConcurrentIndexes(sql, 7, [index('app.missing')], vi.fn());
    expect(done).toEqual([]);
  });

  it('goes on past one that fails, and frees the lock', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sql, done } = session({});
    const failing = index('app.broken', () =>
      Promise.reject(new Error('disk full')),
    );
    await buildConcurrentIndexes(sql, 7, [failing, index('app.next')], vi.fn());
    expect(done).toEqual(['CREATE app.next', UNLOCK]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('stops when the database is away', async () => {
    const { sql, done } = session({});
    const away = Object.assign(new Error('connection terminated'), {
      code: '57P01',
    });
    const cut = index('app.cut', () => Promise.reject(away));
    await expect(
      buildConcurrentIndexes(sql, 7, [cut, index('app.next')], vi.fn()),
    ).rejects.toBe(away);
    expect(done).toEqual([UNLOCK]);
  });
});
