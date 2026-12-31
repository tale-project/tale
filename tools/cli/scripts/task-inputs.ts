/**
 * What Turbo says each task hashes, for the tests that hold those lists.
 */

import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const CHECK_TASKS = [
  'lint',
  'typecheck',
  'test',
  'test:ui',
  'test:browser',
  'test:coverage',
  'storybook:build',
];
export const summarySchema = z.object({
  globalCacheInputs: z.object({ files: z.record(z.string(), z.string()) }),
  tasks: z.array(
    z.object({
      taskId: z.string(),
      task: z.string(),
      hash: z.string(),
      directory: z.string(),
      command: z.string(),
      inputs: z.record(z.string(), z.string()),
      dependencies: z.array(z.string()),
      with: z.array(z.string()),
      resolvedTaskDefinition: z.object({
        cache: z.boolean(),
        outputs: z.array(z.string()),
      }),
    }),
  ),
});
export type Summary = z.infer<typeof summarySchema>;
export type Task = Summary['tasks'][number];

export const posixPath = (file: string) => file.replaceAll('\\', '/');

export function repoInputs(task: Task): Set<string> {
  return new Set(
    Object.keys(task.inputs).map((file) =>
      posixPath(
        relative(
          REPO_ROOT,
          resolve(REPO_ROOT, posixPath(task.directory), posixPath(file)),
        ),
      ),
    ),
  );
}

/** Checks may reach package sources through their own transit task, which
 * also hashes outside-workspace CLI sources. Follow the actual dependency
 * graph instead of requiring only direct `^transit` edges. */
export function dependencyClosure(
  task: Task,
  tasks: Map<string, Task>,
): Set<string> {
  const dependencies = new Set<string>();
  const queue = [...task.dependencies];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || dependencies.has(id)) continue;
    dependencies.add(id);
    const dependency = tasks.get(id);
    if (!dependency) throw new Error(`Turbo did not describe ${id}`);
    queue.push(...dependency.dependencies);
  }
  return dependencies;
}

/** Asks Turbo about the tasks of these names in every workspace, and runs none. */
export function describeTasks(names: readonly string[]): {
  summary: Summary;
  tasks: Map<string, Task>;
} {
  const run = spawnSync(
    process.execPath,
    ['x', 'turbo', 'run', ...names, '--dry=json', '--cache=local:,remote:'],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.status !== 0) {
    throw new Error(`turbo dry run failed: ${run.error ?? run.stderr}`);
  }
  const summary = summarySchema.parse(
    JSON.parse(run.stdout.slice(run.stdout.indexOf('{'))),
  );
  return {
    summary,
    tasks: new Map(summary.tasks.map((task) => [task.taskId, task])),
  };
}
