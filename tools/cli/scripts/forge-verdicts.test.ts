/**
 * The verdicts a pull request waits for on the forge: `CI ready (…)`.
 *
 * Each is a job that calls the workflow with the jobs themselves
 * (`.forgejo/workflows/checks.yml` calls `checks-jobs.yml`). No machine runs for
 * it: the forge calls it green when every called job has ended and none is red.
 * A skipped job is not red to it, so a job with a condition could be missing
 * under a green verdict. And a called job knows its event as `workflow_call`,
 * never as `pull_request`, so a step that asks for the name takes the wrong
 * turn without a word.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

import { CI_CONTEXTS } from './ci-ready';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const WORKFLOWS = '.forgejo/workflows';
const read = (file: string) => readFileSync(join(root, file), 'utf8');

const workflowSchema = z.object({
  name: z.string(),
  on: z.record(z.string(), z.unknown()),
  jobs: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const workflow = (file: string) =>
  workflowSchema.parse(parse(read(`${WORKFLOWS}/${file}`)));

const files = [
  ...new Bun.Glob('*.yml').scanSync({ cwd: join(root, WORKFLOWS) }),
].sort();
/** What a pull request starts, by the stem of its file. */
const started = files
  .filter((file) => 'pull_request' in workflow(file).on)
  .map((file) => file.slice(0, -'.yml'.length));

/** The name of a workflow's verdict, which the release lane shares. */
const contextOf = (stem: string) =>
  new Map<string, string>(Object.entries(CI_CONTEXTS)).get(stem) ?? '';

/** The one wait inside a workflow: these take what that one built. A red one
 * leaves them skipped, and the verdict is red because of it. */
const WAITS = new Map([['e2e-jobs.yml#e2e', ['build']]]);

describe('the verdicts of a pull request', () => {
  test('are the six that `main` asks for, by these names', () => {
    const declared = z
      .array(z.string())
      .parse(parse(read('tools/cli/scripts/forgejo-port/declared-checks.yml')));
    expect(declared).toHaveLength(6);
    expect(
      started
        .map((stem) => `${workflow(`${stem}.yml`).name} / ${contextOf(stem)}`)
        .sort(),
    ).toEqual(declared.sort());
  });

  test.each(started)(
    '%s.yml calls its jobs and nothing else, so its verdict takes no machine',
    (stem) => {
      expect(workflow(`${stem}.yml`).jobs).toEqual({
        'ci-ready': {
          name: contextOf(stem),
          uses: `./${WORKFLOWS}/${stem}-jobs.yml`,
        },
      });
      expect(Object.keys(workflow(`${stem}-jobs.yml`).on)).toEqual([
        'workflow_call',
      ]);
    },
  );

  test('no job can be missing under one: none has a condition, and one alone waits', () => {
    const conditions: string[] = [];
    const waits = new Map<string, unknown>();
    for (const stem of started) {
      const file = `${stem}-jobs.yml`;
      const jobs = Object.entries(workflow(file).jobs);
      expect(jobs.length, file).toBeGreaterThan(0);
      for (const [id, job] of jobs) {
        if ('if' in job) conditions.push(`${file}#${id}: ${job.if}`);
        if ('needs' in job) waits.set(`${file}#${id}`, job.needs);
      }
    }
    expect(conditions, 'a skipped job counts as a green one').toEqual([]);
    expect(waits, 'a job that waits goes to the end of the queue').toEqual(
      WAITS,
    );
  });

  test('no called job asks for the name of its event', () => {
    const asking = [
      ...started.map((stem) => `${WORKFLOWS}/${stem}-jobs.yml`),
      ...new Bun.Glob('.forgejo/actions/*/action.yml').scanSync({
        cwd: root,
        dot: true,
      }),
    ].flatMap((file) =>
      read(file)
        .split('\n')
        .filter((line) => /\bevent_name\b|\bGITHUB_EVENT_NAME\b/.test(line))
        .map((line) => `${file}: ${line.trim()}`),
    );
    expect(
      asking,
      'it is `workflow_call` there: look at github.event.pull_request',
    ).toEqual([]);
  });
});
