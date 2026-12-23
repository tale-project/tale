// @vitest-environment node

/**
 * The project twins of the sync engine's folder helpers: a sync that files
 * into a project resolves and creates its folders inside that project's tree
 * only — never a library folder, never another project's — and two writers of
 * the same folder end up with one, the way a person's create does.
 */

import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import {
  findProjectFolderByPath,
  getOrCreateProjectFolderPath,
} from './paths.ts';

interface Statement {
  text: string;
  values: unknown[];
}

/** A recording stand-in: each statement is answered by the handler (an empty
 * answer when it has none), and `sql.unsafe` fragments read as SQL. */
function recordingSql(
  answer: (statement: Statement) => unknown[] | undefined,
): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = {
      text: strings.join('$').replace(/\s+/g, ' ').trim(),
      values,
    };
    statements.push(statement);
    return Promise.resolve(answer(statement) ?? []);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: tag as unknown as Sql, statements };
}

const isFind = (s: Statement): boolean =>
  s.text.startsWith('SELECT id FROM app.folders') &&
  s.text.includes('lower(name)');
const isInsert = (s: Statement): boolean =>
  s.text.startsWith('INSERT INTO app.folders');

describe('getOrCreateProjectFolderPath', () => {
  it('creates each missing folder under its parent, with the project and no team [ODRIVE-R10]', async () => {
    let next = 0;
    const { sql, statements } = recordingSql((s) =>
      isInsert(s) ? [{ id: `f${(next += 1)}` }] : undefined,
    );

    const leaf = await getOrCreateProjectFolderPath(sql, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      pathSegments: ['Contracts', '2026'],
      createdBy: 'user-1',
    });

    expect(leaf).toBe('f2');
    const inserts = statements.filter(isInsert);
    expect(inserts).toHaveLength(2);
    // org, name, parent, project, creator, time
    expect(inserts[0]?.values.slice(0, 5)).toEqual([
      'org-1',
      'Contracts',
      null,
      'proj-1',
      'user-1',
    ]);
    expect(inserts[1]?.values.slice(0, 5)).toEqual([
      'org-1',
      '2026',
      'f1',
      'proj-1',
      'user-1',
    ]);
    // A project folder names no team: the columns keep their empty defaults.
    for (const insert of inserts) {
      expect(insert.text).not.toContain('team_id');
      expect(insert.text).not.toContain('team_tags');
    }
  });

  it('looks only inside the project, never at a library folder [ODRIVE-R10]', async () => {
    const { sql, statements } = recordingSql((s) =>
      isInsert(s) ? [{ id: 'f1' }] : undefined,
    );

    await getOrCreateProjectFolderPath(sql, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      pathSegments: ['Contracts'],
    });

    const find = statements.find(isFind);
    expect(find?.text).toContain('project_id = $');
    expect(find?.text).not.toContain('project_id IS NULL');
    expect(find?.values).toContain('proj-1');
  });

  it('answers the folder a spelling of the same name already is, and writes nothing [FOLDER-R7]', async () => {
    const { sql, statements } = recordingSql((s) =>
      isFind(s) ? [{ id: 'existing' }] : undefined,
    );

    const id = await getOrCreateProjectFolderPath(sql, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      pathSegments: ['INVOICES'],
    });

    expect(id).toBe('existing');
    // The sibling index folds case, so the match does: the name is compared
    // lower-cased on both sides.
    expect(statements.find(isFind)?.text).toContain('lower(name) = $');
    expect(statements.find(isFind)?.values).toContain('invoices');
    expect(statements.some(isInsert)).toBe(false);
  });

  it('hands back the folder the other writer made when it loses the insert [FOLDER-R8]', async () => {
    let finds = 0;
    const { sql, statements } = recordingSql((s) => {
      if (isFind(s)) {
        finds += 1;
        // Not there for the first look; there once the winner committed.
        return finds === 1 ? [] : [{ id: 'winner' }];
      }
      // `ON CONFLICT DO NOTHING` answers no row to the loser.
      return isInsert(s) ? [] : undefined;
    });

    const id = await getOrCreateProjectFolderPath(sql, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      pathSegments: ['Contracts'],
    });

    expect(id).toBe('winner');
    expect(statements.find(isInsert)?.text).toContain(
      "ON CONFLICT (org_id, project_id, (coalesce(parent_id, '')), (lower(name)))",
    );
  });

  it('refuses a chain past the depth cap and writes nothing [FOLDER-R6]', async () => {
    // The parent already sits 19 levels deep; two more segments pass 20.
    const { sql, statements } = recordingSql((s) =>
      s.text.includes('WITH RECURSIVE chain') ? [{ depth: 19 }] : undefined,
    );

    await expect(
      getOrCreateProjectFolderPath(sql, {
        organizationId: 'org-1',
        projectId: 'proj-1',
        pathSegments: ['a', 'b'],
        parentId: 'deep',
      }),
    ).rejects.toThrow(/depth cap/);
    expect(statements.some(isInsert)).toBe(false);
  });

  it('stops at a segment that is no folder name and keeps what it made [FOLDER-R6]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let next = 0;
    const { sql } = recordingSql((s) =>
      isInsert(s) ? [{ id: `f${(next += 1)}` }] : undefined,
    );

    const id = await getOrCreateProjectFolderPath(sql, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      pathSegments: ['Contracts', '..', 'never'],
    });

    expect(id).toBe('f1');
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('answers undefined for a path with no folder part', async () => {
    const { sql, statements } = recordingSql(() => undefined);
    expect(
      await getOrCreateProjectFolderPath(sql, {
        organizationId: 'org-1',
        projectId: 'proj-1',
        pathSegments: ['', '  '],
      }),
    ).toBeUndefined();
    expect(statements).toHaveLength(0);
  });
});

describe('findProjectFolderByPath', () => {
  it('walks the project tree by name and answers the leaf [ODRIVE-R10]', async () => {
    const answers = new Map([
      ['contracts', 'f1'],
      ['2026', 'f2'],
    ]);
    const { sql, statements } = recordingSql((s) => {
      const id = answers.get(String(s.values[3]));
      return id === undefined ? [] : [{ id }];
    });

    expect(
      await findProjectFolderByPath(sql, 'org-1', 'proj-1', [
        'Contracts',
        '2026',
      ]),
    ).toBe('f2');
    for (const statement of statements) {
      expect(statement.text).toContain('project_id = $');
      expect(statement.values).toContain('proj-1');
    }
  });

  it('answers null when a segment is missing, or the name is no folder name', async () => {
    const { sql } = recordingSql(() => []);
    expect(
      await findProjectFolderByPath(sql, 'org-1', 'proj-1', ['Nowhere']),
    ).toBeNull();
    expect(
      await findProjectFolderByPath(sql, 'org-1', 'proj-1', ['a/b']),
    ).toBeNull();
    expect(
      await findProjectFolderByPath(sql, 'org-1', 'proj-1', []),
    ).toBeNull();
  });
});
