// @vitest-environment node

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * No door for a session cookie without the password check. A person who must
 * change their password first is refused by `requireSession` and by the
 * `/api/auth` handler; a door that resolves the cookie itself has to ask
 * `pendingPasswordChange` too, once for every session it resolves.
 */

const BACKEND = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../backend',
);
const RESOLVES = /\b(?:api\s*\.\s*getSession|sessionOfRequest)\(/g;
const ASKS = /\.pendingPasswordChange\(/g;

/** Resolutions that are no cookie door of their own, and why. */
const NOT_A_DOOR: Record<string, { count: number; why: string }> = {
  'app.ts': {
    count: 1,
    why: 'the consent gate’s session lookup, inside the /api/auth handler that already asked',
  },
  'auth/session.ts': {
    count: 1,
    why: 'sessionOfRequest itself, whose callers ask',
  },
  'rest/v1.ts': {
    count: 1,
    why: 'an API key, never a cookie: madeWithPendingPassword judges it',
  },
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('integration')
      ? [full]
      : [];
  });
}

/** Comments name these functions too; only code counts. */
function codeOf(file: string): string {
  return readFileSync(file, 'utf8')
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/^\s*\/\/.*$/gm, '')
    .replaceAll(/function sessionOfRequest\(/g, '');
}

describe('the doors that read a session cookie', () => {
  const doors = sources(BACKEND)
    .map((file) => {
      const code = codeOf(file);
      return {
        file: path.relative(BACKEND, file),
        resolves: code.match(RESOLVES)?.length ?? 0,
        asks: code.match(ASKS)?.length ?? 0,
      };
    })
    .filter((door) => door.resolves > 0);

  it('each ask whether the password must be changed first', () => {
    const skipping = doors
      .filter(
        (door) =>
          door.asks < door.resolves - (NOT_A_DOOR[door.file]?.count ?? 0),
      )
      .map((door) => door.file);
    expect(skipping).toEqual([]);
  });

  it('are found by this guard, the exceptions among them', () => {
    const found = doors.map((door) => door.file);
    expect(found).toEqual(
      expect.arrayContaining([
        ...Object.keys(NOT_A_DOOR),
        'domains/cloud_import/routes.ts',
        'domains/connectors/oauth-routes.ts',
        'realtime/oracle-routes.ts',
      ]),
    );
  });
});
