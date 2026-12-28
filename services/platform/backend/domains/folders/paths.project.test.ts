// @vitest-environment node

/**
 * The project twins of the sync engine's folder helpers: a sync that files
 * into a project resolves and creates its folders inside that project's tree
 * only — never a library folder, never another project's — and two writers of
 * the same folder end up with one, the way a person's create does.
 */

import { format } from 'node:util';

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ANY_LINE_BREAKER,
  LINE_BREAKERS,
} from '../../../tests/utils/log-line-breaks';
import {
  getOrCreateProjectFolderPath,
  reapEmptyAncestorFolders,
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

// A spy lasts one test: it is restored after it, never after its expectations,
// so a failing one cannot leave the console silenced for the next.
afterEach(() => {
  vi.restoreAllMocks();
});

const isFind = (s: Statement): boolean =>
  s.text.startsWith('SELECT id, name FROM app.folders') &&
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
    // The sibling index folds case, so the match does, and Postgres folds
    // both sides: the name goes to the query as it was given.
    expect(statements.find(isFind)?.text).toContain('lower(name) = lower($)');
    expect(statements.find(isFind)?.values).toContain('INVOICES');
    expect(statements.some(isInsert)).toBe(false);
  });

  it("never folds the name in JavaScript, whose lower case is not the index's [FOLDER-R7]", async () => {
    // `İstanbul` lower-cases to `i̇stanbul` in JavaScript and to `istanbul`
    // in Postgres, and `ΑΣ` to `ας` and `ασ`: a name folded here would not
    // find the folder the index holds under the other spelling, and the
    // insert that follows would meet that index and write nothing.
    const { sql, statements } = recordingSql((s) =>
      isFind(s) ? [{ id: 'existing' }] : undefined,
    );

    for (const name of ['\u0130stanbul', '\u0391\u03a3']) {
      statements.length = 0;
      await getOrCreateProjectFolderPath(sql, {
        organizationId: 'org-1',
        projectId: 'proj-1',
        pathSegments: [name],
      });
      const find = statements.find(isFind);
      expect(find?.text).toContain('lower(name) = lower($)');
      expect(find?.values).toContain(name);
      expect(find?.values).not.toContain(name.toLowerCase());
    }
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
  });

  it.each(LINE_BREAKERS)(
    'says on one line which segment it stopped at, when %s is in its name',
    async (_what, char, left) => {
      // A folder of a synced share is named by whoever may write to the
      // share: a name with a line break in it must not make lines of its own
      // in the log. The backslash makes the segment invalid whichever
      // character is under test, for a separator or a mark that redraws the
      // text is no reason to refuse a name by itself.
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const { sql } = recordingSql(() => undefined);

      await getOrCreateProjectFolderPath(sql, {
        organizationId: 'org-1',
        projectId: 'proj-1',
        pathSegments: [`Invoices${char}\\x`, 'Q1'],
      });

      expect(warn).toHaveBeenCalledOnce();
      // One string, and the segment it names is the one that stopped the walk.
      expect(warn.mock.calls[0]).toHaveLength(1);
      const line = format(...(warn.mock.calls[0] ?? []));
      expect(line).toContain(`invalid segment "Invoices${left}\\x"`);
      expect(line).not.toMatch(ANY_LINE_BREAKER);
    },
  );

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

describe('reapEmptyAncestorFolders in a project, which has no sync root to stop at', () => {
  /** A tree of folders: `a` is the top, `b` hangs from it, `c` from `b`. Each
   * answer says whether the folder holds a child folder or a document. */
  function tree(options: {
    children?: readonly string[];
    documents?: readonly string[];
    /** The project a folder belongs to, `null` for a library folder; every
     * folder is `proj-1`'s unless it says otherwise. */
    projects?: Readonly<Record<string, string | null>>;
  }) {
    const parents: Record<string, string | null> = { a: null, b: 'a', c: 'b' };
    const { sql, statements } = recordingSql((s) => {
      const id = String(s.values.at(-1));
      if (s.text.startsWith('SELECT org_id AS "organizationId"')) {
        return id in parents
          ? [
              {
                organizationId: 'org-1',
                parentId: parents[id],
                projectId:
                  options.projects !== undefined && id in options.projects
                    ? options.projects[id]
                    : 'proj-1',
              },
            ]
          : [];
      }
      if (
        s.text.includes('FROM app.folders') &&
        s.text.includes('parent_id =')
      ) {
        return options.children?.includes(id) === true
          ? [{ exists: true }]
          : [];
      }
      if (s.text.includes('FROM app.documents')) {
        return options.documents?.includes(id) === true
          ? [{ exists: true }]
          : [];
      }
      return undefined;
    });
    const deleted = () =>
      statements
        .filter((s) => s.text.startsWith('DELETE FROM app.folders'))
        .map((s) => String(s.values[0]));
    return { sql, deleted };
  }

  it('reaps the emptied chain up to and including the folder at the top [ODRIVE-R15]', async () => {
    const { sql, deleted } = tree({});

    await reapEmptyAncestorFolders(sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
    });

    expect(deleted()).toEqual(['c', 'b', 'a']);
  });

  it('stops at the first folder that still holds a document or a folder of a person [ODRIVE-R16]', async () => {
    const withFile = tree({ documents: ['b'] });
    await reapEmptyAncestorFolders(withFile.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
    });
    expect(withFile.deleted()).toEqual(['c']);

    const withFolder = tree({ children: ['a'] });
    await reapEmptyAncestorFolders(withFolder.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
    });
    expect(withFolder.deleted()).toEqual(['c', 'b']);
  });

  it('still never deletes the stop folder of a library sync, nor walks past the hub root [ODRIVE-R4]', async () => {
    const stopped = tree({});
    await reapEmptyAncestorFolders(stopped.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
      stopAtFolderId: 'b',
    });
    expect(stopped.deleted()).toEqual(['c']);

    // A library walk that never meets its stop folder aborts at the root
    // instead of deleting the top of the tree.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const missed = tree({});
    await reapEmptyAncestorFolders(missed.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
      stopAtFolderId: 'elsewhere',
    });
    expect(missed.deleted()).toEqual(['c', 'b']);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('never climbs out of the project into a folder of the library or of another project [ODRIVE-R16]', async () => {
    // The folder above the project's `b` is the library's: a project's sync
    // reaps what it emptied in its own tree and no folder beyond it.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const library = tree({ projects: { a: null } });
    await reapEmptyAncestorFolders(library.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
      projectId: 'proj-1',
    });
    expect(library.deleted()).toEqual(['c', 'b']);

    const other = tree({ projects: { b: 'proj-2', a: 'proj-2' } });
    await reapEmptyAncestorFolders(other.sql, {
      organizationId: 'org-1',
      startFolderId: 'c',
      projectId: 'proj-1',
    });
    expect(other.deleted()).toEqual(['c']);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
