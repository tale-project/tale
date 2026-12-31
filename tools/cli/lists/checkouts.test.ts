/**
 * What a job's checkout brings from the forge.
 *
 * A pull request checks the tree out in nearly thirty jobs. Nine tenths of it
 * are pictures and films, which few of them open. So every checkout under
 * `.forgejo/workflows/` says what it leaves out: a job that says nothing
 * fetches everything again, and one that leaves out what its tasks read runs
 * them on half a tree, where a test that lists a folder passes over nothing.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

import {
  dependencyClosure,
  describeTasks,
  posixPath,
  REPO_ROOT,
  repoInputs,
  type Task,
} from '../scripts/task-inputs';

const WORKFLOWS = '.forgejo/workflows';
/** The same lists as files, which the forge reads to know what to send. */
const LISTS = '.forgejo/checkouts';
const DESIGN_PICTURES = '!/design/sources/**/*.png';
const DOCS_FILMS = '!/services/docs/public/videos/**/*.mp4';

/** Every text file, no picture and no film: enough for all but a few jobs. */
const TEXT = ['!*.avif', '!*.mp4', '!*.webm', '!*.webp', DESIGN_PICTURES];

/** What each list leaves out. */
const LEAVES_OUT = {
  text: TEXT,
  pictures: [DESIGN_PICTURES, DOCS_FILMS],
  films: [DESIGN_PICTURES],
} as const;

/** The jobs that open pictures or films, with the list they take. The comment
 * beside each list in the workflow says what the job opens. */
const OPEN_PICTURES = new Map<string, keyof typeof LEAVES_OUT>([
  ['checks.yml#build', 'films'],
  ['checks.yml#test-workspaces', 'films'],
  ['docs-screenshots.yml#capture', 'pictures'],
  ['e2e.yml#static-sites', 'pictures'],
  ['images.yml#images', 'films'],
  ['isolated-tests.yml#isolated-tests', 'pictures'],
]);

/** Jobs whose Turbo command is put together at run time, so no case can read
 * it here. The static sites' builds copy the docs' films; no test plays one. */
const COMMAND_AT_RUN_TIME = ['e2e.yml#static-sites'];

/** What a job without pictures starts outside Turbo. No list says what these
 * read, so this one says why they need no picture. Try a new one in such a
 * checkout before it gets a line (CI.md, "What a checkout brings"). */
const NEEDS_NO_PICTURE = new Map([
  [
    'bash scripts/build-images.sh',
    'copies pictures into stages it throws away',
  ],
  ['bash tools/opengrep/run.sh', 'scans source text'],
  ['bun run "$BUILD_SCRIPT"', 'compiles the CLI'],
  ['bun run backend:integration', 'makes the files it stores itself'],
  ['bun run format:check', 'formats text'],
  ['bun run knip:check', 'follows imports, and no module imports a picture'],
  ['bun run lint:conflicts', 'looks for markers in text'],
  ['bun run lint:links', 'asks Git for the names of the files left out'],
  ['bun run test:performance', 'times code on data it makes itself'],
  ['bun scripts/ci-task-cache.ts', 'asks Turbo what its cache holds'],
  ['bun test tools/opengrep/run.test.ts', 'scans files it writes itself'],
  [
    'bun tools/cli/scripts/check-deployment-acceptance.ts',
    'compares migrations with a database',
  ],
  ['bunx commitlint', 'reads commit messages'],
  ['bunx playwright', 'opens the platform, which ships none'],
  ['bunx tsc', 'prints its version'],
]);

/** A script, a suite or a tool of the repository, started without Turbo. */
const STARTED =
  /\bbun run (?:--filter[= ]\S+ )?\S+|\bbunx (?!turbo\b)[\w@/.-]+|\b(?:bun|bun test|node|python3?|bash|sh) [\w./*-]+\.\w+/g;

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      steps: z
        .array(
          z.object({
            uses: z.string().optional(),
            run: z.string().optional(),
            'working-directory': z.string().default('.'),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .default([]),
    }),
  ),
});

const rootSchema = z.object({ tasks: z.record(z.string(), z.unknown()) });

interface Started {
  directory: string;
  command: string;
}

interface Job {
  id: string;
  checkouts: Record<string, unknown>[];
  /** The arguments of every `turbo run` in the job. */
  turbo: string[];
  /** What else of the repository the job starts. */
  direct: Started[];
}

const jobs: Job[] = [
  ...new Bun.Glob('*.yml').scanSync({ cwd: join(REPO_ROOT, WORKFLOWS) }),
]
  .sort()
  .flatMap((file) =>
    Object.entries(
      workflowSchema.parse(
        parse(readFileSync(join(REPO_ROOT, WORKFLOWS, file), 'utf8')),
      ).jobs,
    ).map(([name, { steps }]) => ({
      id: `${file}#${name}`,
      checkouts: steps
        .filter(({ uses }) => uses?.startsWith('actions/checkout@'))
        .map((step) => step.with ?? {}),
      turbo: steps.flatMap(({ run = '' }) =>
        [...run.matchAll(/\bturbo run ([^\n]+)/g)].map(([, line = '']) => line),
      ),
      direct: steps.flatMap(({ run = '', 'working-directory': directory }) =>
        [...run.replaceAll(/^\s*#.*$/gm, '').matchAll(STARTED)].map(
          ([command]) => ({ directory, command }),
        ),
      ),
    })),
  );

const patternsOf = (checkout: Record<string, unknown>): string[] =>
  String(checkout['sparse-checkout'] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** A list of single files, such as a readiness job's two scripts. */
const namesFiles = (patterns: string[]): boolean =>
  patterns.length > 0 &&
  patterns.every((pattern) => /^\/[\w./-]+\.\w+$/.test(pattern));

/** `!*.webp` leaves the type out everywhere, `!/x/**\/*.png` below `x`. */
function leavesOut(patterns: string[]): (file: string) => boolean {
  const globs = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map(
      (pattern) =>
        new Bun.Glob(
          pattern.startsWith('!/')
            ? pattern.slice(2)
            : `**/${pattern.slice(1)}`,
        ),
    );
  return (file) => globs.some((glob) => glob.match(file));
}

/** The tasks a `turbo run` line names, in the workspaces its filters leave. */
function tasksOf(line: string, tasks: Map<string, Task>): Task[] {
  const [own = ''] = line.split(' -- ');
  const words = own.split(/\s+/).map((word) => word.replaceAll(/['"]/g, ''));
  const firstFlag = words.findIndex((word) => word.startsWith('-'));
  const names = new Set(
    words.slice(0, firstFlag === -1 ? undefined : firstFlag),
  );
  const filters = words
    .filter((word) => word.startsWith('--filter='))
    .map((word) => word.slice('--filter='.length));
  const only = filters.filter((filter) => !filter.startsWith('!'));
  return [...tasks.values()].filter(({ taskId, task }) => {
    const workspace = taskId.slice(0, taskId.lastIndexOf('#'));
    return (
      names.has(task) &&
      (only.length === 0 || only.includes(workspace)) &&
      !filters.includes(`!${workspace}`)
    );
  });
}

/** The task of the package script a job starts with `bun run`. */
function scriptTask(
  { directory, command }: Started,
  tasks: Map<string, Task>,
): Task | undefined {
  const [, workspace, script] =
    /^bun run (?:--filter[= ](\S+) )?(\S+)$/.exec(command) ?? [];
  return [...tasks.values()].find(
    (task) =>
      task.task === script &&
      (workspace
        ? task.taskId === `${workspace}#${script}`
        : posixPath(task.directory) === directory),
  );
}

/** A task with the lanes that start beside it (`with` in its `turbo.json`). */
function withLanes(task: Task, tasks: Map<string, Task>): Task[] {
  const workspace = task.taskId.slice(0, task.taskId.lastIndexOf('#'));
  return [
    task,
    ...task.with.map((lane) => {
      const beside = tasks.get(`${workspace}#${lane}`);
      if (!beside) throw new Error(`Turbo did not describe ${lane}`);
      return beside;
    }),
  ];
}

describe("what a job's checkout brings", () => {
  let tasks: Map<string, Task>;

  beforeAll(() => {
    const names = jobs.flatMap(({ turbo }) =>
      turbo.flatMap((line) => line.match(/^(?:[a-z][\w:-]*\s+)+/)?.[0] ?? []),
    );
    const known = new Set(
      Object.keys(
        rootSchema.parse(
          JSON.parse(readFileSync(join(REPO_ROOT, 'turbo.json'), 'utf8')),
        ).tasks,
      ).map((name) => name.replace(/^.*#/, '')),
    );
    const scripts = jobs
      .flatMap(({ direct }) => direct.map(({ command }) => command))
      .map((command) => command.replace(/^.* /, ''))
      .filter((script) => known.has(script));
    ({ tasks } = describeTasks([
      ...new Set([
        ...names.flatMap((line) => line.trim().split(/\s+/)),
        ...scripts,
      ]),
    ]));
  }, 60_000);

  test('no job fetches pictures and films that it does not open', () => {
    expect(jobs.flatMap(({ checkouts }) => checkouts).length).toBeGreaterThan(
      20,
    );
    for (const { id, checkouts } of jobs) {
      for (const checkout of checkouts) {
        const patterns = patternsOf(checkout);
        expect(
          checkout['sparse-checkout-cone-mode'],
          `${id}: a checkout lists what it leaves out, in patterns`,
        ).toBe(false);
        // The action's own filter for a list: names first, and the few files
        // with a second request.
        if (namesFiles(patterns)) {
          expect(checkout.filter, id).toBeUndefined();
          continue;
        }
        const list = OPEN_PICTURES.get(id) ?? 'text';
        expect(patterns, id).toEqual(['/*', ...LEAVES_OUT[list]]);
        // The action repeats its fetch when the line breaks, and not the
        // `git checkout` after it. So the files come with the fetch: the forge
        // reads the list from this commit. Of a whole history it would send
        // every version of every file, so that one stays without contents.
        expect(checkout.filter, id).toBe(
          checkout['fetch-depth'] === 0
            ? 'blob:none'
            : `sparse:oid=\${{ github.sha }}:${LISTS}/${list}`,
        );
      }
    }
    const known = new Set(jobs.map(({ id }) => id));
    expect([...OPEN_PICTURES.keys()].filter((id) => !known.has(id))).toEqual(
      [],
    );
  });

  test('the forge reads the lists the jobs have', () => {
    const files = [
      ...new Bun.Glob('*').scanSync({ cwd: join(REPO_ROOT, LISTS) }),
    ];
    expect(files.sort()).toEqual(Object.keys(LEAVES_OUT).sort());
    for (const [list, patterns] of Object.entries(LEAVES_OUT)) {
      const lines = readFileSync(join(REPO_ROOT, LISTS, list), 'utf8')
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#'));
      expect(lines, list).toEqual(['/*', ...patterns]);
    }
  });

  test('a job without pictures starts nothing outside Turbo that needs one', () => {
    const unknown: string[] = [];
    const started = new Set<string>();
    for (const { id, checkouts, direct } of jobs) {
      if (OPEN_PICTURES.has(id)) continue;
      // It has no checkout, or a few files by name, which are all it starts.
      if (checkouts.every((checkout) => namesFiles(patternsOf(checkout))))
        continue;
      for (const start of direct) {
        started.add(start.command);
        if (!scriptTask(start, tasks) && !NEEDS_NO_PICTURE.has(start.command))
          unknown.push(`${id}: ${start.command}`);
      }
    }
    expect(unknown, 'NEEDS_NO_PICTURE says why it needs none').toEqual([]);
    expect(
      [...NEEDS_NO_PICTURE.keys()].filter((command) => !started.has(command)),
      'no job starts these any more',
    ).toEqual([]);
  });

  test('no job leaves out what its tasks read', () => {
    const missing: string[] = [];
    const unread: string[] = [];
    let seen = 0;
    for (const { id, checkouts, turbo, direct } of jobs) {
      const absent = leavesOut(checkouts.flatMap(patternsOf));
      const underTurbo = turbo.map((line) => tasksOf(line, tasks));
      if (underTurbo.some((named) => named.length === 0)) unread.push(id);
      const run = [
        ...underTurbo.flat().flatMap((task) => withLanes(task, tasks)),
        ...direct
          .flatMap((start) => scriptTask(start, tasks) ?? [])
          .flatMap((task) => withLanes(task, tasks))
          // The CLI's suite, started without Turbo, runs this file as well,
          // which then judges no picture (below).
          .filter(({ taskId }) => taskId !== '@tale/cli#test:lists'),
      ];
      const all = new Set(run.map(({ taskId }) => taskId));
      for (const task of run) {
        for (const wanted of dependencyClosure(task, tasks)) all.add(wanted);
      }
      for (const taskId of all) {
        const task = tasks.get(taskId)!;
        if (task.command === '<NONEXISTENT>') continue;
        for (const file of repoInputs(task)) {
          if (leavesOut(TEXT)(file)) seen += 1;
          if (absent(file)) missing.push(`${id}: ${taskId} reads ${file}`);
        }
      }
    }
    expect(missing).toEqual([]);
    expect([...new Set(unread)]).toEqual(COMMAND_AT_RUN_TIME);
    // Turbo lists what is on disk. The CLI workflow runs this file as well, in
    // a checkout without pictures; the lane `test:lists` has them, and judges.
    if (process.env.TURBO_HASH === undefined) return;
    expect(
      seen,
      'a checkout without pictures cannot judge this',
    ).toBeGreaterThan(0);
  });
});
