// @vitest-environment node

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Migration 0244 as the database will read it: the trigger keeps the digest of
 * the fixed input its member's namer vouched for, in one nullable column, so a
 * run can ask that the input it holds is that one; and nothing in it can fail
 * the previous image, which neither reads nor writes the column.
 *
 * What the digest is for, and who may be recorded with it, is the rules'
 * (`member-connection.ts`, tested there); the write and the read against real
 * Postgres are `domains/connectors/folder-projects.integration.ts`'s.
 */

const FILE = '0244_automation_trigger_member_named_input.sql';
const SQL = readFileSync(
  new URL(`./migrations/${FILE}`, import.meta.url),
  'utf8',
);

/** The statements, comments dropped, whitespace folded. */
const STATEMENTS = SQL.split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.replace(/\s+/g, ' ').trim())
  .filter((statement) => statement.length > 0);

describe('migration 0244, automation_trigger_member_named_input', () => {
  it('keeps what the namer vouched for in one nullable column of the trigger [AUTO-R81]', () => {
    expect(STATEMENTS).toEqual([
      'ALTER TABLE app.automation_triggers ADD COLUMN IF NOT EXISTS member_named_input text',
    ]);
  });

  it('is additive and safe to run twice, so the previous image keeps writing triggers [AUTO-R81]', () => {
    for (const statement of STATEMENTS) {
      // No column is forced onto the rows the previous image writes, and
      // nothing is dropped or renamed.
      expect(statement).not.toMatch(/\bNOT NULL\b/);
      expect(statement).not.toMatch(/\bDEFAULT\b/);
      expect(statement).not.toMatch(/DROP (COLUMN|TABLE|CONSTRAINT)/);
      expect(statement).not.toMatch(/\bRENAME\b/);
      expect(statement).toContain('IF NOT EXISTS');
    }
  });
});
