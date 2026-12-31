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
  REPO_ROOT,
  repoInputs,
  type Task,
} from '../scripts/task-inputs';

const WORKFLOWS = '.forgejo/workflows';
const DESIGN_PICTURES = '!/design/sources/**/*.png';
const DOCS_FILMS = '!/services/docs/public/videos/**/*.mp4';

/** Every text file, no picture and no film: enough for all but a few jobs. */
const TEXT = ['!*.avif', '!*.mp4', '!*.webm', '!*.webp', DESIGN_PICTURES];

/** The jobs that open pictures or films, with what they still leave out. The
 * comment beside each list in the workflow says what the job opens. */
const OPEN_PICTURES = new Map<string, readonly string[]>([
  ['checks.yml#build', [DESIGN_PICTURES]],
  ['checks.yml#test-workspaces', [DESIGN_PICTURES]],
  ['docs-screenshots.yml#capture', [DESIGN_PICTURES, DOCS_FILMS]],
  ['e2e.yml#static-sites', [DESIGN_PICTURES, DOCS_FILMS]],
  ['isolated-tests.yml#isolated-tests', [DESIGN_PICTURES, DOCS_FILMS]],
]);

/** Jobs whose Turbo command is put together at run time, so no case can read
 * it here. The static sites' builds copy the docs' films; no test plays one. */
const COMMAND_AT_RUN_TIME = ['e2e.yml#static-sites'];

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      steps: z
        .array(
          z.object({
            uses: z.string().optional(),
            run: z.string().optional(),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .default([]),
    }),
  ),
});

interface Job {
  id: string;
  checkouts: Record<string, unknown>[];
  /** The arguments of every `turbo run` in the job. */
  turbo: string[];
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

describe("what a job's checkout brings", () => {
  let tasks: Map<string, Task>;

  beforeAll(() => {
    const names = jobs.flatMap(({ turbo }) =>
      turbo.flatMap((line) => line.match(/^(?:[a-z][\w:-]*\s+)+/)?.[0] ?? []),
    );
    ({ tasks } = describeTasks([
      ...new Set(names.flatMap((line) => line.trim().split(/\s+/))),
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
        // Without the filter everything comes, and only the files on disk are
        // fewer. The action sets it for a list unless a step names another.
        expect(checkout.filter ?? 'blob:none', id).toBe('blob:none');
        if (namesFiles(patterns)) continue;
        expect(patterns, id).toEqual([
          '/*',
          ...(OPEN_PICTURES.get(id) ?? TEXT),
        ]);
      }
    }
    const known = new Set(jobs.map(({ id }) => id));
    expect([...OPEN_PICTURES.keys()].filter((id) => !known.has(id))).toEqual(
      [],
    );
  });

  test('no job leaves out what its tasks read', () => {
    const missing: string[] = [];
    const unread: string[] = [];
    let seen = 0;
    for (const { id, checkouts, turbo } of jobs) {
      const absent = leavesOut(checkouts.flatMap(patternsOf));
      for (const line of turbo) {
        const named = tasksOf(line, tasks);
        if (named.length === 0) unread.push(id);
        const all = new Set<string>();
        for (const task of named) {
          all.add(task.taskId);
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
