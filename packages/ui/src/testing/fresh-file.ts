import { afterAll, vi } from 'vitest';

import { settleHeap } from './worker-heap';

/**
 * Gives a Vitest file a worker as good as new. Name it as a project's first
 * setup file and turn `isolate` off:
 *
 *     isolate: isolatesFiles(),
 *     pool: sharedWorkers('forks'),
 *     maxWorkers: workerCount(6),
 *     setupFiles: ['@tale/ui/testing/fresh-file', './tests/setup.ts'],
 *
 * With Vitest's isolation every file gets a process or a thread of its own,
 * which loads the same packages, the same modules and, for a component suite,
 * jsdom again: in the platform's suites that was most of a run. Here a worker
 * keeps the packages it loaded and runs one file after another. What a file
 * may leave behind is put back before the next one is imported:
 *
 * - our own modules are evaluated anew, so module state (a cache, a registry,
 *   a `let`) never outlives the file that filled it. Vitest itself keeps the
 *   mocks of one file from another and restores its spies;
 * - what the last file still had loading has loaded;
 * - timers, stubs, environment variables, the working directory and process
 *   listeners are what they were before the worker's first file, and so are
 *   the globals and the DOM classes a file may have patched;
 * - a jsdom page is empty, with empty storage, at the root address, and
 *   nothing of the last file listens on it. The styles a package put there when
 *   it loaded stay, since it loads once per worker.
 *
 * What stays is what a package keeps for the whole process: a metrics
 * registry, a default i18n instance. A package that hooks into the runner as
 * it loads does so for the worker's first file alone: testing-library no
 * longer cleans up by itself. The suite's own setup empties the one and calls
 * the other (`afterEach(cleanup)`), or a file fails only after another one. Nor
 * does it tell React that a test is running: a test that counts on React's
 * objection to an update outside `act` sets `IS_REACT_ACT_ENVIRONMENT` itself.
 * A package our modules set up as they load belongs in `reloadedPackages`, or a
 * module that forgets to passes after one that did.
 * Files run in a different order in every run; `--sequence.shuffle.files`
 * finds such a pair.
 */

type Descriptors = ReadonlyMap<PropertyKey, PropertyDescriptor>;

interface PageListener {
  readonly target: EventTarget;
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject | null;
  readonly options: boolean | AddEventListenerOptions | undefined;
}

interface Baseline {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly directory: string;
  readonly listeners: ReadonlyMap<string | symbol, readonly unknown[]>;
  readonly pageListeners: Set<PageListener>;
  readonly objects: ReadonlyMap<object, Descriptors>;
}

const BASELINE = Symbol.for('tale.testing.worker-baseline');

/** Vitest writes these itself, for every file. */
const RUNNER_ENV = /^VITEST/;

/**
 * Names a package or the runner keeps on an object it does not own: a symbol,
 * or `_name`. A package writes one once and reads it later: React marks the
 * document it listens on, and without the mark would listen twice. A symbol on
 * a DOM class is the opposite case: user-event marks the class whose `focus`
 * it replaced, so the mark goes with the replacement, and it does both again.
 */
function isOwnedByPackage(object: object, key: PropertyKey): boolean {
  return typeof key === 'string' ? key.startsWith('_') : !isDomClass(object);
}

/** Whether `object` is the prototype of a DOM class. */
function isDomClass(object: object): boolean {
  return object !== globalThis && Object.hasOwn(object, 'constructor');
}

function descriptorsOf(object: object): Map<PropertyKey, PropertyDescriptor> {
  const descriptors = new Map<PropertyKey, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(object)) {
    if (isOwnedByPackage(object, key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor) descriptors.set(key, descriptor);
  }
  return descriptors;
}

/** The objects a test patches: the globals and, in jsdom, the page's classes. */
function patchedObjects(): object[] {
  if (typeof document === 'undefined') return [globalThis];
  return [
    globalThis,
    navigator,
    document,
    Node.prototype,
    Element.prototype,
    HTMLElement.prototype,
    HTMLCanvasElement.prototype,
    HTMLImageElement.prototype,
    HTMLInputElement.prototype,
    HTMLMediaElement.prototype,
    HTMLTextAreaElement.prototype,
    SVGElement.prototype,
    Range.prototype,
    Storage.prototype,
  ];
}

/**
 * Packages that listen on the page once, when they are first used, and
 * remember it: they would not listen again for the next file, so their
 * listeners stay. Any other listener belongs to something a file made.
 */
const LISTENS_ONCE =
  /\/node_modules\/(?:@testing-library\/user-event|axe-core|motion-dom|react-dom)\//;

/**
 * Notes who listens on the page itself, which no unmounted component takes
 * along. A board left in the middle of a keyboard drag listens on the document
 * for the key that ends it, and swallowed the first space or Escape some later
 * file typed.
 */
function notePageListeners(): Set<PageListener> {
  const noted = new Set<PageListener>();
  if (typeof document === 'undefined') return noted;
  for (const target of [
    window,
    document,
    document.documentElement,
    document.body,
  ]) {
    const listen = target.addEventListener.bind(target);
    const note = (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      listen(type, listener, options);
      // The line after the message and this function: who called it.
      const caller = new Error('who listens').stack?.split('\n')[2] ?? '';
      if (!LISTENS_ONCE.test(caller)) {
        noted.add({ target, type, listener, options });
      }
    };
    Object.defineProperty(target, 'addEventListener', {
      configurable: true,
      writable: true,
      value: note,
    });
  }
  return noted;
}

function takeBaseline(): Baseline {
  // First, so that the page's own `addEventListener` is part of the baseline.
  const pageListeners = notePageListeners();
  return {
    pageListeners,
    env: { ...process.env },
    directory: process.cwd(),
    listeners: new Map(
      process.eventNames().map((name) => [name, process.rawListeners(name)]),
    ),
    objects: new Map(
      patchedObjects().map((object) => [object, descriptorsOf(object)]),
    ),
  };
}

function restoreObject(object: object, baseline: Descriptors): void {
  const present = descriptorsOf(object);
  for (const [key, now] of present) {
    const before = baseline.get(key);
    if (!before) {
      if (now.configurable) Reflect.deleteProperty(object, key);
    } else if (
      !Object.is(now.value, before.value) ||
      now.get !== before.get ||
      now.set !== before.set
    ) {
      Object.defineProperty(object, key, before);
    }
  }
  for (const [key, before] of baseline) {
    if (!present.has(key)) Object.defineProperty(object, key, before);
  }
}

function restore({
  env,
  directory,
  listeners,
  pageListeners,
  objects,
}: Baseline): void {
  for (const { target, type, listener, options } of pageListeners) {
    target.removeEventListener(type, listener, options);
  }
  pageListeners.clear();
  for (const name of Object.keys(process.env)) {
    if (!(name in env) && !RUNNER_ENV.test(name)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(env)) {
    if (!RUNNER_ENV.test(name)) process.env[name] = value;
  }
  if (process.cwd() !== directory) process.chdir(directory);
  for (const [object, baseline] of objects) restoreObject(object, baseline);
  for (const name of process.eventNames()) {
    const before = listeners.get(name) ?? [];
    for (const listener of process.rawListeners(name)) {
      if (!before.includes(listener)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node types a raw listener as Function
        process.removeListener(name, listener as () => void);
      }
    }
  }
}

function emptyPage(): void {
  for (const element of [document.documentElement, document.body]) {
    for (const { name } of Array.from(element.attributes)) {
      element.removeAttribute(name);
    }
  }
  for (const node of Array.from(document.head.childNodes)) {
    // Vite marks the stylesheets our own modules bring; they come back with
    // the module. An unmarked one is a package's, and never would: without
    // it, a drawer that animates its exit is gone at once.
    const ofPackage =
      node instanceof HTMLStyleElement && !('viteDevId' in node.dataset);
    if (!ofPackage) node.remove();
  }
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
}

function isBaseline(value: unknown): value is Baseline {
  return typeof value === 'object' && value !== null && 'objects' in value;
}

vi.useRealTimers();
vi.unstubAllGlobals();
vi.unstubAllEnvs();

const baseline: unknown = Reflect.get(globalThis, BASELINE);
if (isBaseline(baseline)) {
  restore(baseline);
} else {
  Object.defineProperty(globalThis, BASELINE, { value: takeBaseline() });
}
if (typeof document !== 'undefined') emptyPage();
vi.resetModules();

/** How long a file's end waits for imports a test may hold back on purpose. */
const IMPORTS_LIMIT_MS = 10_000;

/**
 * Waits for the parts of a component that were still loading as its test
 * ended. An import under way while the next file starts registers that file's
 * mocks a second time, and the test and the code it tests then hold two
 * different functions.
 */
async function settleImports(): Promise<void> {
  const { setTimeout, clearTimeout } = globalThis;
  let limit: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    vi.dynamicImportSettled(),
    new Promise<void>((resolve) => {
      limit = setTimeout(resolve, IMPORTS_LIMIT_MS);
    }),
  ]);
  clearTimeout(limit);
}

// Registered before every hook of the suite, so it runs after them all.
afterAll(async () => {
  vi.useRealTimers();
  await settleImports();
  settleHeap();
}, IMPORTS_LIMIT_MS + 10_000);
