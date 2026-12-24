import { format } from 'node:util';

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ANY_LINE_BREAKER,
  LINE_BREAKERS,
} from '../../../tests/utils/log-line-breaks';
import {
  documentFolderPathFrom,
  FolderNameError,
  getOrCreateHubFolderPath,
  hubPathsOverlap,
  normalizeFolderPath,
  validateFolderName,
} from './paths.ts';

/**
 * The canonical folder-path spelling every path-comparing surface agrees on
 * — the knowledge folder filter, the corpus stamp it matches against, and the
 * agent-facing listing that hands the path back as a filter. Two spellings
 * reach the database (WebDAV's 0.4 `'/A/B'`, the tree's `'A/B'`); neither may
 * decide whether a document is found.
 */
describe('normalizeFolderPath', () => {
  it('strips leading and trailing slashes and collapses runs', () => {
    expect(normalizeFolderPath('/Reports/2025/')).toBe('Reports/2025');
    expect(normalizeFolderPath('Reports//2025')).toBe('Reports/2025');
    expect(normalizeFolderPath('Reports')).toBe('Reports');
  });

  it('trims segment whitespace', () => {
    expect(normalizeFolderPath(' Reports / 2025 ')).toBe('Reports/2025');
  });

  it('reads the root and nothing as null', () => {
    expect(normalizeFolderPath('/')).toBeNull();
    expect(normalizeFolderPath('')).toBeNull();
    expect(normalizeFolderPath('   ')).toBeNull();
    expect(normalizeFolderPath(null)).toBeNull();
    expect(normalizeFolderPath(undefined)).toBeNull();
  });
});

describe('hubPathsOverlap', () => {
  it('holds for the same folder, one inside the other, either way round', () => {
    expect(hubPathsOverlap('Clients/Acme', 'Clients/Acme')).toBe(true);
    expect(hubPathsOverlap('Clients/Acme/Docs', 'Clients/Acme')).toBe(true);
    expect(hubPathsOverlap('Clients', 'Clients/Acme')).toBe(true);
  });

  it('does not hold for siblings or a shared name prefix', () => {
    expect(hubPathsOverlap('Clients/Acme', 'Clients/Beta')).toBe(false);
    expect(hubPathsOverlap('Clients/Acme', 'Clients/Acme Corp')).toBe(false);
    expect(hubPathsOverlap('Client', 'Clients')).toBe(false);
  });
});

describe('documentFolderPathFrom', () => {
  const tree = new Map([['f1', 'Reports/2025']]);

  it('prefers the folder tree — it stays fresh across renames and moves', () => {
    expect(
      documentFolderPathFrom({ folderId: 'f1', folderPath: '/Old/Name' }, tree),
    ).toBe('Reports/2025');
  });

  it('falls back to the stamped source path for a document without a hub folder', () => {
    expect(
      documentFolderPathFrom(
        { folderId: null, folderPath: '/Shared/Docs' },
        tree,
      ),
    ).toBe('Shared/Docs');
    // A folder id the tree does not know (foreign, or gone) falls back too.
    expect(
      documentFolderPathFrom({ folderId: 'missing', folderPath: 'X' }, tree),
    ).toBe('X');
  });

  it('is null for a root document', () => {
    expect(
      documentFolderPathFrom({ folderId: null, folderPath: null }, tree),
    ).toBe(null);
  });
});

/**
 * The folder name rule: canonical (NFC, trimmed — the rule the REST file
 * name and every caller-owned key follow, so two normalizations of `café`
 * are one folder), bounded, not a path, and refused with the reason a
 * person can act on — "Invalid folder name" named none (2026-09-13
 * evaluation, E2-04 / E2-07).
 */
describe('validateFolderName [FOLDER-R6]', () => {
  it('answers the name trimmed and NFC-normalized', () => {
    expect(validateFolderName('  cafe\u0301  ')).toBe('caf\u00e9');
    expect(validateFolderName('2026-Q1 invoices')).toBe('2026-Q1 invoices');
  });

  it.each([
    ['blank', '   ', 'must not be blank'],
    ['too long', 'x'.repeat(129), 'must be at most 128 characters'],
    ['a slash', 'a/b', 'must not contain a path separator ("/" or "\\")'],
    ['a backslash', 'a\\b', 'must not contain a path separator ("/" or "\\")'],
    ['a tab', 'a\tb', 'must not contain a control character'],
    ['DEL', 'a\u007fb', 'must not contain a control character'],
    ['a dot', '.', 'must not be "." or ".."'],
    ['two dots', ' .. ', 'must not be "." or ".."'],
  ])('refuses %s, naming the rule', (_what, name, rule) => {
    let thrown: unknown;
    try {
      validateFolderName(name);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(FolderNameError);
    if (!(thrown instanceof FolderNameError)) return;
    expect(thrown.rule).toBe(rule);
    expect(thrown.message).toBe(`Folder name ${rule}`);
  });

  it('judges the length after canonicalization', () => {
    // 128 decomposed pairs are 256 code units as sent and 128 once composed.
    expect(validateFolderName('e\u0301'.repeat(128))).toHaveLength(128);
  });
});

/**
 * A synced folder is named by whoever may write to the share it came from.
 * The walk that files a sync's documents stops at a name no folder can have
 * and says so in the log: that line is one line, whatever the name held.
 */
describe('getOrCreateHubFolderPath when a server names a folder with a line break', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(LINE_BREAKERS)(
    'says on one line which segment it stopped at, when %s is in its name',
    async (_what, char, left) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      // No statement is reached: the first segment is the invalid one. The
      // backslash makes it so whichever character is under test, for a
      // separator or a mark that redraws the text is no reason to refuse a
      // name by itself.
      const sql = vi.fn() as unknown as Sql;

      const id = await getOrCreateHubFolderPath(sql, {
        organizationId: 'org-1',
        pathSegments: [`Invoices${char}\\x`, 'Q1'],
      });

      expect(id).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      // One string, and the segment it names is the one that stopped the walk.
      expect(warn.mock.calls[0]).toHaveLength(1);
      const line = format(...(warn.mock.calls[0] ?? []));
      expect(line).toContain(`invalid segment "Invoices${left}\\x"`);
      expect(line).not.toMatch(ANY_LINE_BREAKER);
    },
  );
});
