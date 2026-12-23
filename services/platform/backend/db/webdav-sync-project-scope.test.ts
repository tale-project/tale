// @vitest-environment node

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Migration 0242 as the database will read it: a project's sync is the
 * project's, so deleting the project deletes it; it never carries a team
 * beside the project; a project has one; and nothing in it can fail the
 * previous image, which keeps writing rows that name no project.
 *
 * The behaviour of the cascade itself is proven against real Postgres by
 * `domains/webdav_source/project-sync.integration.ts`; this holds the shape
 * that proof depends on.
 */

const SQL = readFileSync(
  new URL('./migrations/0242_webdav_sync_project_scope.sql', import.meta.url),
  'utf8',
);

/** The statements, comments dropped, whitespace folded. */
const STATEMENTS = SQL.split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.replace(/\s+/g, ' ').trim())
  .filter((statement) => statement.length > 0);

describe('migration 0242, webdav_sync_project_scope', () => {
  it('takes a project’s sync with the project when the project is deleted [PROJ-R30]', () => {
    expect(STATEMENTS).toContain(
      'ALTER TABLE app.webdav_sync_configs ADD COLUMN IF NOT EXISTS project_id text REFERENCES app.projects (id) ON DELETE CASCADE',
    );
  });

  it('lets a sync file into a project or carry a team, never both [ODRIVE-R10]', () => {
    expect(STATEMENTS).toContain(
      'ALTER TABLE app.webdav_sync_configs ADD CONSTRAINT webdav_sync_configs_scope_check CHECK (project_id IS NULL OR team_id IS NULL)',
    );
  });

  it('gives a project one sync, and only a project that is named [WDSRC-R22]', () => {
    expect(STATEMENTS).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS webdav_sync_configs_project_unique ON app.webdav_sync_configs (org_id, project_id) WHERE project_id IS NOT NULL',
    );
  });

  it('keeps the server’s id of the root and its parent folder, nullable and unread [WDSRC-R24]', () => {
    expect(STATEMENTS).toContain(
      'ALTER TABLE app.webdav_sync_configs ADD COLUMN IF NOT EXISTS remote_id text',
    );
    expect(STATEMENTS).toContain(
      'ALTER TABLE app.webdav_sync_configs ADD COLUMN IF NOT EXISTS parent_path text',
    );
  });

  it('is additive and safe to run twice, so the previous image keeps working [PROJ-R30]', () => {
    for (const statement of STATEMENTS) {
      // Nothing is dropped except the one constraint it re-adds, and no
      // column is ever forced onto the rows the previous image writes.
      expect(statement).not.toMatch(/(?<!\bIS )\bNOT NULL\b/);
      expect(statement).not.toMatch(/DROP (COLUMN|TABLE)/);
      expect(statement).not.toMatch(/\bRENAME\b/);
      if (statement.includes('ADD COLUMN')) {
        expect(statement).toContain('IF NOT EXISTS');
      }
      if (statement.startsWith('CREATE')) {
        expect(statement).toContain('IF NOT EXISTS');
      }
    }
    const drop = STATEMENTS.findIndex((s) =>
      s.includes('DROP CONSTRAINT IF EXISTS webdav_sync_configs_scope_check'),
    );
    const add = STATEMENTS.findIndex((s) =>
      s.includes('ADD CONSTRAINT webdav_sync_configs_scope_check'),
    );
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(drop).toBeLessThan(add);
  });
});
