// @vitest-environment node

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The usage ledger is an inheritance tree. `app.usage_ledger` is its root;
 * `app.usage_ledger_provider` inherits it, with the provider in its bucket key
 * (`0204_usage_ledger_provider.sql`), and `app.usage_ledger_scoped` takes what
 * the current image books, with who, where and how it was paid for in the key
 * as well (`0246_usage_ledger_breakdown.sql`). A plain read, update or delete
 * of the root covers all three, so the usage page, the budget gate, erasure
 * and retention fold one ledger. Two mistakes would split it again, and the
 * governance README (`backend/domains/governance/README.md`) forbids both:
 *
 * - `ONLY app.usage_ledger` names the root alone, so a reader sees part of the
 *   spend and a deleter leaves the rest behind;
 * - an index is not inherited, so a later migration that indexes the root
 *   and not its children leaves every row the current image books to a scan.
 *
 * A booking also writes `app.project_usage` and `app.sandbox_session_ops`, and
 * not always in one order: an agent's turn locks its op row first, an image
 * generation the ledger. The image before keeps booking while a new one
 * migrates, so a migration that alters two of the three in its one transaction
 * can deadlock with it.
 */

const PLATFORM_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SOURCE_ROOTS = ['backend', 'lib'];
const MIGRATIONS = path.join(PLATFORM_ROOT, 'backend/db/migrations');

/** Each child table, and the migration that gave the ledger that one. */
const CHILD_TABLES = [
  ['app.usage_ledger_provider', '0204'],
  ['app.usage_ledger_scoped', '0246'],
] as const;

/** What one booking writes; the ledger is one of them with its children. */
const BOOKING_TABLES = [
  'app\\.usage_ledger(?:_\\w+)?',
  'app\\.project_usage',
  'app\\.sandbox_session_ops',
];

const ONLY_THE_PARENT = /\bONLY\s+app\.usage_ledger\b(?!_)/i;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** The index statements of a migration that name this table as their target. */
function indexesOn(sql: string, table: string): string[] {
  const statement = new RegExp(
    `CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?\\S+\\s+ON\\s+${table.replace('.', '\\.')}\\s*\\(`,
    'gi',
  );
  return [...sql.matchAll(statement)].map((match) => match[0]);
}

describe('the usage ledger is read and indexed as one tree', () => {
  it('no source names the parent table alone', () => {
    const offenders: string[] = [];
    for (const root of SOURCE_ROOTS) {
      for (const file of sourceFiles(path.join(PLATFORM_ROOT, root))) {
        if (ONLY_THE_PARENT.test(readFileSync(file, 'utf8'))) {
          offenders.push(path.relative(PLATFORM_ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every ledger index a later migration adds lands on every table', () => {
    const migrations = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    const missing: string[] = [];
    for (const name of migrations) {
      const sql = readFileSync(path.join(MIGRATIONS, name), 'utf8');
      if (indexesOn(sql, 'app.usage_ledger').length === 0) continue;
      for (const [table, since] of CHILD_TABLES) {
        if (name.slice(0, 4) > since && indexesOn(sql, table).length === 0) {
          missing.push(`${name}: ${table}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('no migration holds two of the tables one booking writes', () => {
    const altered = (sql: string) =>
      BOOKING_TABLES.filter((table) =>
        new RegExp(
          `ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${table}\\b`,
          'i',
        ).test(sql),
      );
    const add = (table: string) => `ALTER TABLE ${table}\n  ADD x int;\n`;
    expect(
      altered(add('app.usage_ledger') + add('app.usage_ledger_scoped')),
    ).toHaveLength(1);
    expect(
      altered(add('app.project_usage') + add('app.usage_ledger_scoped')),
    ).toHaveLength(2);
    // The ones before 0246 have run everywhere.
    const offenders = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith('.sql') && name.slice(0, 4) >= '0246')
      .filter(
        (name) =>
          altered(readFileSync(path.join(MIGRATIONS, name), 'utf8')).length > 1,
      );
    expect(offenders).toEqual([]);
  });

  it('knows every table that inherits the ledger', () => {
    const inherits =
      /CREATE TABLE(?: IF NOT EXISTS)?\s+(\S+)\s*\((?:(?!CREATE TABLE)[\s\S])*?\)\s*INHERITS\s*\(\s*app\.usage_ledger\s*\)/gi;
    const children = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith('.sql'))
      .flatMap((name) =>
        [
          ...readFileSync(path.join(MIGRATIONS, name), 'utf8').matchAll(
            inherits,
          ),
        ].map((match) => `${match[1]} ${name.slice(0, 4)}`),
      );
    expect(new Set(children)).toEqual(
      new Set(CHILD_TABLES.map((child) => child.join(' '))),
    );
  });

  it('reads an index statement on any of them', () => {
    const sql = [
      'CREATE INDEX IF NOT EXISTS a ON app.usage_ledger (org_id);',
      'CREATE UNIQUE INDEX b ON app.usage_ledger_provider (org_id);',
      'CREATE INDEX c ON app.usage_ledger_scoped (org_id);',
    ].join('\n');
    expect(indexesOn(sql, 'app.usage_ledger')).toHaveLength(1);
    expect(indexesOn(sql, 'app.usage_ledger_provider')).toHaveLength(1);
    expect(indexesOn(sql, 'app.usage_ledger_scoped')).toHaveLength(1);
    expect(ONLY_THE_PARENT.test('SELECT 1 FROM ONLY app.usage_ledger')).toBe(
      true,
    );
    expect(
      ONLY_THE_PARENT.test('SELECT 1 FROM ONLY app.usage_ledger_provider'),
    ).toBe(false);
  });
});
