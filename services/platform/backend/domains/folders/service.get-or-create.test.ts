// @vitest-environment node

/**
 * The REST door's get-or-create folds case the way the sibling rule does,
 * answers the stored spelling, and survives the race two concurrent
 * creates can lose: the insert arbitrates on the sibling index
 * (`folders_project_sibling_name`, `ON CONFLICT … DO NOTHING`) and the
 * loser re-reads the winner's row. The regressions under test: a name that
 * differed only in case was neither branch — `FOLDER_NAME_TAKEN` forever,
 * with no rename or delete to converge through — and the refusal was a
 * 400 where every other state refusal is a 409. Every reader of the sibling
 * rule folds the way the index does, in Postgres: a name lower-cased in
 * JavaScript is a different name for a few letters (a capital sigma ending a
 * word, a dotted capital I), and a check that folds it there refuses a
 * folder its lookup, which folds in Postgres, cannot find.
 */

import type { TransactionSql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import {
  createFolder,
  FolderError,
  getOrCreateProjectFolder,
  renameFolder,
} from './service.ts';

vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));

const PROJECT = {
  id: 'p-1',
  organizationId: 'org-1',
  name: 'Ledger',
  teamId: null,
  sharedWithTeamIds: [] as string[],
  archivedAt: null,
};

const auth = {
  organizationId: 'org-1',
  userId: 'user-1',
  role: 'admin',
  teamIds: [] as string[],
};

interface Statement {
  text: string;
  values: unknown[];
}

function fakeTx(
  answer: (text: string, values: unknown[], nth: number) => unknown,
  options: { archived?: boolean } = {},
): { tx: TransactionSql; statements: Statement[] } {
  const statements: Statement[] = [];
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    if (text.includes('FROM app.projects WHERE id = ?')) {
      return Promise.resolve([
        options.archived
          ? { ...PROJECT, archivedAt: 1_700_000_000_000 }
          : PROJECT,
      ]);
    }
    const answered = answer(
      text,
      values,
      statements.filter((s) => s.text === text).length,
    );
    if (answered instanceof Error) return Promise.reject(answered);
    return Promise.resolve(answered ?? []);
  };
  const tx = Object.assign(run, { unsafe: (text: string) => text });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for the postgres.js transaction
  return { tx: tx as unknown as TransactionSql, statements };
}

const siblingLookup = (text: string) =>
  text.startsWith('SELECT id, name FROM app.folders') &&
  text.includes('lower(name) = lower(?)');

/**
 * Postgres's `lower()` on the shipped database (libc, UTF-8) folds every code
 * point on its own. JavaScript's `toLowerCase()` reads the word around a
 * letter: a capital sigma that ends a word becomes the final sigma, and a
 * dotted capital I becomes `i` and a combining dot. One name folds two ways,
 * and the sibling index holds the Postgres one.
 */
function postgresLower(name: string): string {
  return Array.from(name, (letter) =>
    letter === '\u0130' ? 'i' : letter.toLowerCase(),
  ).join('');
}

/**
 * The root folders of one project, answering the statements a get-or-create
 * runs the way Postgres would: `lower(name) = lower(?)` folds the name it is
 * given, `lower(name) = ?` compares the stored fold with the value as it was
 * bound, and the insert is arbitrated on the folded name, as the sibling
 * index does.
 */
function projectRoot(names: string[]) {
  const rows = names.map((name, index) => ({ id: `f-${index + 1}`, name }));
  return (text: string, values: unknown[]): unknown => {
    if (text.startsWith('INSERT INTO app.folders')) {
      const name = String(values[1]);
      if (rows.some((row) => postgresLower(row.name) === postgresLower(name))) {
        return [];
      }
      const row = { id: `f-${rows.length + 1}`, name };
      rows.push(row);
      return [{ id: row.id }];
    }
    const bound = values.at(-1);
    if (!text.includes('lower(name) =') || typeof bound !== 'string') return [];
    const asked = text.includes('lower(name) = lower(?)')
      ? postgresLower(bound)
      : bound;
    return rows.filter((row) => postgresLower(row.name) === asked);
  };
}

describe('getOrCreateProjectFolder', () => {
  it('refuses a folder write on an archived project before any lookup [FOLDER-R5]', async () => {
    // Archived = read-only for the whole project, folders included — the
    // code the project's own writes answer, so the UI says "restore first".
    const archived = fakeTx(() => [], { archived: true });
    await expect(
      getOrCreateProjectFolder(archived.tx, auth, {
        projectId: 'p-1',
        name: 'Inbox',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 403 });
    expect(archived.statements.some((s) => siblingLookup(s.text))).toBe(false);
    expect(archived.statements.some((s) => s.text.startsWith('INSERT'))).toBe(
      false,
    );
  });

  it('answers a sibling that differs only in case, with its stored spelling [FOLDER-R7]', async () => {
    const { tx, statements } = fakeTx((text) =>
      siblingLookup(text) ? [{ id: 'f-1', name: 'inbox' }] : [],
    );
    const result = await getOrCreateProjectFolder(tx, auth, {
      projectId: 'p-1',
      name: '  INBOX ',
    });
    expect(result).toEqual({ folderId: 'f-1', name: 'inbox', created: false });
    const lookup = statements.find((s) => siblingLookup(s.text));
    // Postgres folds both sides, as the sibling index does: the name goes to
    // the query as it was given.
    expect(lookup?.values).toContain('INBOX');
    expect(statements.some((s) => s.text.startsWith('INSERT'))).toBe(false);
  });

  it('creates through the sibling-index-arbitrated insert', async () => {
    const { tx, statements } = fakeTx((text) =>
      text.startsWith('INSERT INTO app.folders') ? [{ id: 'f-3' }] : [],
    );
    const result = await getOrCreateProjectFolder(tx, auth, {
      projectId: 'p-1',
      name: 'Inbox',
    });
    expect(result).toEqual({ folderId: 'f-3', name: 'Inbox', created: true });
    const insert = statements.find((s) => s.text.startsWith('INSERT'));
    expect(insert?.text).toContain(
      "ON CONFLICT (org_id, project_id, (coalesce(parent_id, '')), (lower(name))) WHERE project_id IS NOT NULL DO NOTHING",
    );
  });

  it('re-reads the winner when the insert loses the race, as found [FOLDER-R8]', async () => {
    const { tx } = fakeTx((text, _values, nth) => {
      // The first lookup sees nothing; the insert answers no row (the
      // index refused it); the re-read finds the concurrent winner.
      if (siblingLookup(text))
        return nth === 1 ? [] : [{ id: 'f-2', name: 'Inbox' }];
      if (text.startsWith('INSERT INTO app.folders')) return [];
      return [];
    });
    const result = await getOrCreateProjectFolder(tx, auth, {
      projectId: 'p-1',
      name: 'inbox',
    });
    expect(result).toEqual({ folderId: 'f-2', name: 'Inbox', created: false });
  });

  // The create's own sibling check and the lookup before it must fold the
  // name the way the index does, or one of them finds a folder the other
  // cannot: the lookup says "none", the check says "taken", and the call
  // answers 409 on every retry.
  it.each([
    // `Κωστας` is stored and `ΚΩΣΤΑΣ` asked for: JavaScript folds the capitals
    // to the stored spelling, with its final sigma, and Postgres to a plain one.
    [
      'a final sigma written small, asked for in capitals',
      '\u039A\u03C9\u03C3\u03C4\u03B1\u03C2',
      '\u039A\u03A9\u03A3\u03A4\u0391\u03A3',
    ],
    // `i` and a combining dot are stored, a dotted capital I is asked for.
    [
      'a dotted i written as two letters, asked for as a dotted capital',
      'i\u0307stanbul',
      '\u0130stanbul',
    ],
    ['the same capitals again', '\u0391\u03A3', '\u0391\u03A3'],
  ])(
    'answers the same folder on every call when JavaScript and Postgres fold the name apart: %s [FOLDER-R7]',
    async (_what, stored, asked) => {
      const { tx } = fakeTx(projectRoot([stored]));
      const ask = () =>
        getOrCreateProjectFolder(tx, auth, { projectId: 'p-1', name: asked });

      // Whether the first call finds a folder or makes one is the index's to
      // say. Neither is a refusal, and the second call finds what it answered.
      const first = await ask();
      const second = await ask();
      expect(second).toMatchObject({
        folderId: first.folderId,
        created: false,
      });
    },
  );

  // The name rule is the shared character class (`plain-name.ts`): a
  // backslash and the control characters used to pass here while the file
  // name beside the folder refused them.
  it.each([
    ['a path', 'a/b'],
    ['a backslash', 'a\\b'],
    ['a NUL', 'a\u0000b'],
    ['a tab', 'a\tb'],
  ])(
    'refuses a name carrying %s with FOLDER_NAME_INVALID, before any query',
    async (_what, name) => {
      const { tx, statements } = fakeTx(() => []);
      await expect(
        getOrCreateProjectFolder(tx, auth, { projectId: 'p-1', name }),
      ).rejects.toMatchObject({ code: 'FOLDER_NAME_INVALID', status: 400 });
      expect(statements).toEqual([]);
    },
  );
});

describe('renameFolder', () => {
  const folder = {
    id: 'f-1',
    organizationId: 'org-1',
    name: 'Inbox',
    parentId: null,
    teamId: null,
    teamTags: [] as string[],
    projectId: 'p-1',
    createdBy: 'user-1',
    createdAt: 1,
  };

  it('answers a taken sibling name as a 409, the seen one and the raced one alike [FOLDER-R7]', async () => {
    const seen = fakeTx((text) => {
      if (text.includes('FROM app.folders WHERE id = ?')) return [folder];
      if (text.startsWith('SELECT id FROM app.folders')) return [{ id: 'f-9' }];
      return [];
    });
    await expect(
      renameFolder(seen.tx, auth, 'f-1', 'ARCHIVE'),
    ).rejects.toMatchObject({ code: 'FOLDER_NAME_TAKEN', status: 409 });
    const raced = fakeTx((text) => {
      if (text.includes('FROM app.folders WHERE id = ?')) return [folder];
      if (text.startsWith('UPDATE app.folders SET name'))
        return Object.assign(new Error('duplicate key value'), {
          code: '23505',
          constraint_name: 'folders_project_sibling_name',
        });
      return [];
    });
    let caught: unknown;
    try {
      await renameFolder(raced.tx, auth, 'f-1', 'Archive');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FolderError);
    expect(caught).toMatchObject({ code: 'FOLDER_NAME_TAKEN', status: 409 });
  });

  it('has Postgres fold the name its sibling check compares, and binds it as it was given [FOLDER-R7]', async () => {
    // A dotted capital I lower-cases to two code points in JavaScript and to
    // one in Postgres: a name folded in JavaScript before it is bound is
    // another name in the index.
    const { tx, statements } = fakeTx((text) =>
      text.includes('FROM app.folders WHERE id = ?') ? [folder] : [],
    );
    await renameFolder(tx, auth, 'f-1', ' \u0130NBOX ');
    const check = statements.find((s) => s.text.includes('AND id <> ?'));
    expect(check?.text).toContain('lower(name) = lower(?)');
    expect(check?.values).toContain('\u0130NBOX');
    expect(check?.values).not.toContain('\u0130NBOX'.toLowerCase());
  });
});

describe('createFolder', () => {
  it.each([
    ['a project folder', { projectId: 'p-1' }],
    ['a library folder', {}],
  ])(
    'has Postgres fold the name its sibling check compares, and binds it as it was given, for %s [FOLDER-R7]',
    async (_what, scope) => {
      const { tx, statements } = fakeTx((text) =>
        text.startsWith('INSERT INTO app.folders') ? [{ id: 'f-9' }] : [],
      );
      await createFolder(tx, auth, { name: ' \u0130NBOX ', ...scope });
      const check = statements.find((s) =>
        s.text.startsWith('SELECT id FROM app.folders WHERE org_id'),
      );
      expect(check?.text).toContain('lower(name) = lower(?)');
      expect(check?.values).toContain('\u0130NBOX');
      expect(check?.values).not.toContain('\u0130NBOX'.toLowerCase());
    },
  );
});
