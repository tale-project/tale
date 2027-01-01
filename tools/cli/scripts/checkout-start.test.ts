/**
 * What a job's checkout starts from. A runner's machine can hold the last
 * public release of this repository. A new repository that begins with it
 * fetches only what came after it: a few hundred kilobytes instead of the 41
 * to 337 MB of a checkout (CI.md, "What a checkout brings").
 *
 * The folder in the machine is a template for `git init`. It names the
 * release's objects, and it says that nothing before the release is there
 * (`shallow`). Without that line the forge would leave out of its answer what
 * the release's history holds, and a file put back to an old state, or a
 * branch older than the release, would lack contents.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const WORKFLOWS = fileURLToPath(
  new URL('../../../.forgejo/workflows', import.meta.url),
);
/** Where the machine holds it. */
const HELD = '/opt/tale-ci/checkout';

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      steps: z
        .array(
          z.object({
            name: z.string().optional(),
            uses: z.string().optional(),
            run: z.string().optional(),
            env: z.record(z.string(), z.unknown()).default({}),
            with: z.record(z.string(), z.unknown()).default({}),
          }),
        )
        .default([]),
    }),
  ),
});

const checkouts = [...new Bun.Glob('*.yml').scanSync({ cwd: WORKFLOWS })]
  .sort()
  .flatMap((file) =>
    Object.entries(
      workflowSchema.parse(parse(readFileSync(join(WORKFLOWS, file), 'utf8')))
        .jobs,
    ).flatMap(([job, { steps }]) =>
      steps.flatMap((step, index) =>
        step.uses?.startsWith('actions/checkout@')
          ? [{ id: `${file}#${job}`, step, before: steps[index - 1]?.run }]
          : [],
      ),
    ),
  );
const START =
  checkouts.find(({ id }) => id === 'checks-jobs.yml#lint')?.before ?? '';

describe('the checkouts of the workflows', () => {
  test('start from the release that the machine may hold', () => {
    expect(START).toContain(HELD);
    expect(checkouts.length).toBeGreaterThan(20);
    for (const { id, step, before } of checkouts) {
      if (step.with['fetch-depth'] === 0) {
        // It wants the history, and the release has none.
        expect(step.env.GIT_TEMPLATE_DIR, id).toBeUndefined();
        continue;
      }
      expect(before, `${id}: the step before its checkout`).toBe(START);
      expect(step.env.GIT_TEMPLATE_DIR, id).toBe('${{ runner.temp }}/checkout');
    }
  });
});

describe('a checkout that starts from a release', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tale-checkout-start-'));
  const origin = join(directory, 'origin');
  const machine = join(directory, 'machine');
  const LIST = '.forgejo/checkouts/text';
  const commits: Record<string, string> = {};
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  function git(cwd: string, args: string[], env: Record<string, string> = {}) {
    const { exitCode, stdout, stderr } = Bun.spawnSync(['git', ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
        ...env,
      },
    });
    if (exitCode !== 0)
      throw new Error(`git ${args.join(' ')}: ${stderr.toString()}`);
    // With --progress, what the other side says of its answer.
    return args.includes('--progress')
      ? stderr.toString()
      : stdout.toString().trim();
  }
  function commit(name: string, files: Record<string, string>) {
    for (const [file, content] of Object.entries(files))
      writeFileSync(join(origin, file), content);
    git(origin, ['add', '-A']);
    git(origin, ['commit', '-q', '-m', name]);
    commits[name] = git(origin, ['rev-parse', 'HEAD']);
  }

  beforeAll(() => {
    mkdirSync(join(origin, '.forgejo/checkouts'), { recursive: true });
    git(origin, ['init', '-q', '-b', 'main']);
    git(origin, ['config', 'uploadpack.allowFilter', 'true']);
    git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    commit('before', {
      [LIST]: '/*\n!*.webp\n',
      'kept.txt': 'kept\n',
      'changed.txt': 'first\n',
      'picture.webp': 'a picture\n',
    });
    git(origin, ['switch', '-q', '-c', 'side']);
    commit('side', { 'side.txt': 'side\n' });
    git(origin, ['switch', '-q', 'main']);
    commit('release', { 'changed.txt': 'second\n' });
    commit('after', { 'new.txt': 'new\n' });
    commit('back', { 'changed.txt': 'first\n' });

    // As the machine's image is made: the release alone, and the template.
    const held = join(machine, 'tale.git');
    mkdirSync(held, { recursive: true });
    git(held, ['init', '-q', '--bare']);
    git(held, [
      'fetch',
      '-q',
      '--depth=1',
      `file://${origin}`,
      `${commits.release}:refs/heads/release`,
    ]);
    mkdirSync(join(machine, 'checkout/objects/info'), { recursive: true });
    writeFileSync(
      join(machine, 'checkout/objects/info/alternates'),
      `${held}/objects\n`,
    );
    writeFileSync(join(machine, 'checkout/shallow'), `${commits.release}\n`);
    writeFileSync(
      join(machine, 'checkout/packed-refs'),
      `${commits.release} refs/tale/release\n`,
    );
  });

  /** Does what the two steps do, and says what the fetch brought. */
  function checkOut(name: string, holds: boolean) {
    const temp = mkdtempSync(join(directory, 'temp-'));
    const held = join(temp, 'held');
    if (holds) cpSync(join(machine, 'checkout'), held, { recursive: true });
    const start = Bun.spawnSync(
      ['bash', '-e', '-c', START.replaceAll(HELD, held)],
      { env: { PATH: process.env.PATH, RUNNER_TEMP: temp } },
    );
    expect(start.exitCode, start.stderr.toString()).toBe(0);
    const work = join(temp, 'work');
    mkdirSync(work);
    git(work, ['init', '-q'], { GIT_TEMPLATE_DIR: join(temp, 'checkout') });
    // What actions/checkout appends its patterns to, in a folder it expects.
    expect(existsSync(join(work, '.git/info'))).toBe(true);
    git(work, ['config', 'core.sparseCheckout', 'true']);
    writeFileSync(
      join(work, '.git/info/sparse-checkout'),
      readFileSync(join(origin, LIST)),
    );
    git(work, ['remote', 'add', 'origin', `file://${origin}`]);
    const wanted = commits[name] ?? '';
    const answer = git(work, [
      'fetch',
      '--progress',
      '--no-tags',
      '--depth=1',
      `--filter=sparse:oid=${wanted}:${LIST}`,
      'origin',
      `+${wanted}:refs/remotes/origin/job`,
    ]);
    const brought = Number(/remote: Total (\d+)/.exec(answer)?.[1]);
    git(work, ['checkout', '-q', '-B', 'job', 'refs/remotes/origin/job']);
    expect(git(work, ['status', '--short'])).toBe('');
    return {
      brought,
      files: Object.fromEntries(
        readdirSync(work)
          .filter((file) => file.endsWith('.txt') || file.endsWith('.webp'))
          .sort()
          .map((file) => [file, readFileSync(join(work, file), 'utf8')]),
      ),
    };
  }

  const kept = { 'kept.txt': 'kept\n' };
  const first = { 'changed.txt': 'first\n', ...kept };
  const second = { 'changed.txt': 'second\n', ...kept };
  /** The commit, its files, and how many objects it has that the release has
   * not: itself and its root folder, and the contents that are others. */
  const cases: [string, Record<string, string>, number][] = [
    ['after', { ...second, 'new.txt': 'new\n' }, 3],
    ['release', second, 0],
    ['before', first, 3],
    ['side', { ...first, 'side.txt': 'side\n' }, 4],
    ['back', { ...first, 'new.txt': 'new\n' }, 4],
  ];

  test.each(cases)(
    'brings what the commit "%s" has and the release has not, and no more',
    (name, files, objects) => {
      const { brought, files: there } = checkOut(name, true);
      expect(there).toEqual(files);
      expect(brought).toBe(objects);
    },
  );

  test.each(cases)(
    'brings the whole commit "%s" on a machine that holds no release',
    (name, files, objects) => {
      const { brought, files: there } = checkOut(name, false);
      expect(there).toEqual(files);
      expect(brought).toBeGreaterThan(Math.max(objects, 5));
    },
  );
});
