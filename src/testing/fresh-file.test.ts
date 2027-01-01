import { describe, expect, it } from 'vitest';

import { runNestedVitest } from '@/tests/utils/nested-vitest';

/** Module state, as a cache or a registry of ours keeps it. */
const STORE = `export const store = { entries: [] as string[] };\n`;

/** Leaves behind everything the reset promises to take away. */
const LEAVES = `
import { tmpdir } from 'node:os';
import userEvent from '@testing-library/user-event';
import { it, vi } from 'vitest';
import { store } from './store';

it('leaves its traces', () => {
  store.entries.push('left');
  process.env.LEFT_BEHIND = 'left';
  delete process.env.KEPT;
  process.chdir(tmpdir());
  process.on('SIGUSR2', () => {});
  Object.assign(globalThis, { leftBehind: true });
  globalThis.fetch = () => Promise.reject(new Error('left'));
  vi.stubGlobal('structuredClone', () => 'left');
  vi.stubEnv('STUBBED', 'left');
  vi.useFakeTimers();

  Element.prototype.scrollTo = () => {};
  HTMLElement.prototype.focus = () => {};
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: 'left' });
  document.documentElement.setAttribute('lang', 'de');
  document.body.className = 'left';
  document.body.append('left');
  document.title = 'left';
  const ofModule = document.createElement('style');
  ofModule.dataset.viteDevId = '/app/left.css';
  const ofPackage = document.createElement('style');
  ofPackage.id = 'of-package';
  document.head.append(ofModule, ofPackage);
  localStorage.setItem('left', '1');
  sessionStorage.setItem('left', '1');
  window.history.pushState(null, '', '/left?behind=1');
  for (const target of [window, document, document.documentElement, document.body]) {
    target.addEventListener('keydown', (event) => event.preventDefault(), { capture: true });
  }
});

it('uses a package that listens on the page once', async () => {
  vi.useRealTimers();
  document.body.innerHTML = '<input>';
  await userEvent.setup().type(document.querySelector('input'), 'a');
});
`;

/** Runs after it, in the same worker, and reports what it finds. */
const FINDS = `
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import userEvent from '@testing-library/user-event';
import { it, vi } from 'vitest';
import { store } from './store';

it('reports what it finds', async () => {
  const found = {
    store: store.entries,
    env: [process.env.LEFT_BEHIND, process.env.KEPT, process.env.STUBBED],
    directory: process.cwd() === import.meta.dirname,
    listeners: process.listenerCount('SIGUSR2'),
    globals: [
      'leftBehind' in globalThis,
      String(globalThis.fetch).includes('left'),
      String(structuredClone).includes('left'),
      vi.isFakeTimers(),
    ],
    dom: [
      'scrollTo' in Element.prototype,
      String(HTMLElement.prototype.focus) === '() => {\\n\\t}',
      'clipboard' in navigator,
    ],
    page: [document.documentElement.outerHTML, document.title],
    storage: [localStorage.length, sessionStorage.length],
    address: window.location.pathname + window.location.search,
    keys: [],
  };
  // A key press nobody swallows types; user-event reports the change of a
  // field it typed into from its own listener on the document.
  document.body.innerHTML = '<input><button>next</button>';
  const input = document.querySelector('input');
  input.addEventListener('change', () => found.keys.push('change'));
  const user = userEvent.setup();
  await user.type(input, 'a b');
  await user.click(document.querySelector('button'));
  found.keys.push(input.value);
  writeFileSync(path.join(import.meta.dirname, 'reports/found.json'), JSON.stringify(found));
});
`;

function whatIsFound(setupFiles: string): Record<string, unknown> {
  // One worker, so that the second file follows the first in it.
  const { status, output, reports } = runNestedVitest(
    `environment: 'jsdom', isolate: false, maxWorkers: 1, env: { KEPT: 'kept' }, setupFiles: ${setupFiles}`,
    { 'store.ts': STORE, 'a.test.ts': LEAVES, 'b.test.ts': FINDS },
  );
  expect(status, output).toBe(0);
  return JSON.parse(reports['found.json'] ?? '{}');
}

describe('fresh-file', () => {
  it('gives a file the worker the first one had', { timeout: 60_000 }, () => {
    expect(whatIsFound('[FRESH_FILE]')).toEqual({
      store: [],
      env: [null, 'kept', null],
      directory: true,
      listeners: 0,
      globals: [false, false, false, false],
      dom: [false, false, false],
      // The styles a package injected as it loaded stay: it loads once.
      page: [
        '<html><head><style id="of-package"></style></head><body></body></html>',
        '',
      ],
      storage: [0, 0],
      address: '/',
      keys: ['change', 'a b'],
    });
  });

  it(
    'is what takes the traces away: without it they are there',
    { timeout: 60_000 },
    () => {
      const found = whatIsFound('[]');
      expect(found).toMatchObject({
        env: ['left', null, expect.anything()],
        directory: false,
        listeners: 1,
        storage: [1, 1],
        address: '/left?behind=1',
        keys: [''],
      });
    },
  );
});
