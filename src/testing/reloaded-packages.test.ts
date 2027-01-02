import { describe, expect, it } from 'vitest';

import { runNestedVitest } from '@/tests/utils/nested-vitest';

/** Sets the package up as our modules do, a locale loaded on demand included. */
const SETS_UP = `
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { expect, it } from 'vitest';
dayjs.extend(utc);
it('has the plugin and the locale it loads', async () => {
  await import('dayjs/locale/de');
  expect(dayjs.utc('2026-03-01').locale('de').format('MMMM')).toBe('März');
});
`;

/** Runs after it in the same worker, and forgot to. */
const FORGETS = `
import dayjs from 'dayjs';
import { expect, it } from 'vitest';
it('has only what it loaded itself', () => expect(dayjs.utc).toBeUndefined());
`;

describe('reloadedPackages', () => {
  it.each([
    [
      'takes the plugin one file loaded away before the next',
      'reloadedPackages()',
      0,
    ],
    ['is what does: without it the plugin is there', '', 1],
  ])('%s', { timeout: 60_000 }, (_, plugins, exit) => {
    const { status, output } = runNestedVitest(
      'isolate: false, maxWorkers: 1, setupFiles: [FRESH_FILE]',
      { 'a.test.ts': SETS_UP, 'b.test.ts': FORGETS },
      plugins,
    );
    expect(status, output).toBe(exit);
  });
});
