/**
 * Every task's `inputs`, held to what its compiler or its runner reads.
 *
 * An import written anywhere can turn these cases, so they are a lane of their
 * own that hashes every source (`test:lists` in `turbo.json`). In a lane that
 * hashes less, the cache would hand back the verdict from before the import
 * that a list lacks.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { findTestFiles } from '../../../scripts/bun-test-files';
import {
  CHECK_TASKS,
  dependencyClosure,
  describeTasks,
  posixPath,
  REPO_ROOT,
  repoInputs,
  type Summary,
  type Task,
} from '../scripts/task-inputs';
import { CLI_LANE } from '../scripts/test';

/** The suites Bun runs, each with the paths its command limits it to. */
const BUN_SUITES = new Map<string, readonly string[]>([
  ['@tale/cli#test', CLI_LANE],
  ['@tale/cli#test:ci', ['scripts/']],
  ['@tale/cli#test:lists', ['lists/']],
  ['@tale/db#test', []],
  ['@tale/e2e#test', []],
  ['@tale/incus#test', []],
  ['@tale/lint-links#test', ['tests/']],
  ['@tale/lint-manual#test', ['tests/']],
  ['@tale/load#test', []],
  ['@tale/plop#test', ['tests/']],
  ['@tale/sandbox#test', []],
  ['@tale/sandbox-runtime-daemon#test', []],
  ['@tale/visual-aspect-analyzer#test', []],
]);

describe('the inputs Turbo hashes', () => {
  let summary: Summary;
  let tasks: Map<string, Task>;

  beforeAll(() => {
    ({ summary, tasks } = describeTasks(CHECK_TASKS));
  }, 60_000);

  test('type check and lint hash every file the compiler reads for them', () => {
    // The compiler names its program itself, whatever way a file came in: an
    // import past another package's exports, a helper of a helper, a type.
    // Type-aware lint rules read the same program.
    const compiler = join(REPO_ROOT, 'node_modules/.bin/tsc');
    const missing: string[] = [];
    let programs = 0;
    for (const typecheck of summary.tasks) {
      if (
        typecheck.task !== 'typecheck' ||
        typecheck.command === '<NONEXISTENT>'
      ) {
        continue;
      }
      const listing = spawnSync(compiler, ['--noEmit', '--listFilesOnly'], {
        cwd: join(REPO_ROOT, posixPath(typecheck.directory)),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(listing.status, `${typecheck.taskId}: ${listing.stderr}`).toBe(0);
      const program = listing.stdout
        .split('\n')
        .filter(Boolean)
        .map((file) => posixPath(relative(REPO_ROOT, file)))
        .filter((file) => !file.startsWith('../'))
        // Installed packages are in the lockfile, generated modules in the
        // inputs of the task that writes them.
        .filter((file) => !/(^|\/)(?:node_modules|generated)\//.test(file));
      expect(program.length, typecheck.taskId).toBeGreaterThan(0);
      programs += 1;
      for (const name of ['typecheck', 'lint']) {
        const task = tasks.get(typecheck.taskId.replace(/#.*/, `#${name}`));
        if (!task || task.command === '<NONEXISTENT>') continue;
        const hashed = new Set(
          Object.keys(summary.globalCacheInputs.files).map(posixPath),
        );
        for (const id of [task.taskId, ...dependencyClosure(task, tasks)]) {
          for (const file of repoInputs(tasks.get(id)!)) hashed.add(file);
        }
        missing.push(
          ...program
            .filter((file) => !hashed.has(file))
            .map((file) => `${task.taskId}: ${file}`),
        );
      }
    }
    expect(programs).toBeGreaterThan(15);
    expect(missing).toEqual([]);
  }, 120_000);

  test('a suite Bun runs hashes every module its tests load', async () => {
    expect(
      summary.tasks
        .filter(({ command }) =>
          /\bbun test\b|bun-test-files\.ts/.test(command),
        )
        .map(({ taskId }) => taskId)
        .filter((id) => !BUN_SUITES.has(id)),
      'suites this case does not know',
    ).toEqual([]);
    const missing: string[] = [];
    for (const [id, selectors] of BUN_SUITES) {
      const task = tasks.get(id);
      if (!task) throw new Error(`Turbo did not describe ${id}`);
      const directory = join(REPO_ROOT, posixPath(task.directory));
      // The bundler names the modules itself, dynamic imports included, once
      // the types are gone.
      const { success, logs, metafile } = await Bun.build({
        entrypoints: findTestFiles(directory, selectors).map((file) =>
          join(directory, file),
        ),
        target: 'bun',
        packages: 'external',
        metafile: true,
        throw: false,
      });
      expect(success, `${id}: ${logs.join('\n')}`).toBe(true);
      const modules = Object.keys(metafile?.inputs ?? {}).map((file) =>
        posixPath(relative(REPO_ROOT, resolve(file))),
      );
      // What `generate` writes is not in a fresh checkout: the suite waits for
      // it, and so does this one, which bundles the suite.
      if (modules.some((file) => file.startsWith('tools/cli/src/generated/'))) {
        for (const reader of [id, '@tale/cli#test:lists']) {
          expect([...dependencyClosure(tasks.get(reader)!, tasks)]).toContain(
            '@tale/cli#generate',
          );
        }
      }
      const loaded = modules.filter(
        (file) => !/(^|\/)(?:node_modules|generated)\//.test(file),
      );
      expect(loaded.length, id).toBeGreaterThan(0);
      const hashed = new Set(
        Object.keys(summary.globalCacheInputs.files).map(posixPath),
      );
      for (const known of [id, ...dependencyClosure(task, tasks)]) {
        for (const file of repoInputs(tasks.get(known)!)) hashed.add(file);
      }
      missing.push(
        ...loaded
          .filter((file) => !hashed.has(file))
          .map((file) => `${id}: ${file}`),
      );
    }
    expect(missing).toEqual([]);
  }, 60_000);

  test('every test file Bun runs belongs to exactly one task', () => {
    const run = new Map<string, string[]>();
    for (const [id, selectors] of BUN_SUITES) {
      const task = tasks.get(id)!;
      if (id !== '@tale/cli#test') {
        for (const selector of selectors) {
          expect(task.command, id).toContain(selector.slice(0, -1));
        }
        // One listed without a path runs every file: its command names none.
        if (selectors.length === 0)
          expect(task.command, id).toMatch(
            /^bun (test|\S+\/bun-test-files\.ts)( --timeout \d+)?$/,
          );
      }
      const files = findTestFiles(
        join(REPO_ROOT, posixPath(task.directory)),
        selectors,
      );
      run.set(task.directory, [...(run.get(task.directory) ?? []), ...files]);
    }
    for (const [directory, files] of run) {
      const all = findTestFiles(join(REPO_ROOT, posixPath(directory)), [])
        // What plop writes into a new package runs there.
        .filter((file) => !file.startsWith('templates/'));
      expect(files.sort(), directory).toEqual(all);
    }
  });

  test('the gate over the manual test trees runs again for every page of them', () => {
    const listing = spawnSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(listing.status, listing.stderr).toBe(0);
    const pages = listing.stdout
      .split('\0')
      .filter((file) => file.includes('/tests/manual/'))
      .filter((file) => existsSync(join(REPO_ROOT, file)));
    expect(pages.length).toBeGreaterThan(100);
    const hashed = repoInputs(tasks.get('@tale/lint-manual#test')!);
    expect(pages.filter((file) => !hashed.has(file))).toEqual([]);
  });
});
