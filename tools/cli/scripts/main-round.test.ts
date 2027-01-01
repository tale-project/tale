/**
 * What a landing costs (`.forgejo/workflows/main.yml`), and the round that runs
 * at night in its place (`nightly-round.yml`).
 *
 * A pull request lands by fast-forward, so `main` then holds the commit that
 * its checks have proven. One small job asks the forge for the verdicts, and
 * the jobs run again only when one of them is missing. A wrong "proven" would
 * leave `main` without any check and nobody would notice. So the cases here are
 * mostly the ones where the answer has to be no.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const WORKFLOWS = fileURLToPath(
  new URL('../../../.forgejo/workflows', import.meta.url),
);

const workflowSchema = z.object({
  on: z.record(z.string(), z.unknown()),
  jobs: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const workflow = (file: string) =>
  workflowSchema.parse(parse(readFileSync(join(WORKFLOWS, file), 'utf8')));

const files = [...new Bun.Glob('*.yml').scanSync({ cwd: WORKFLOWS })].sort();
/** What a pull request starts, by the stem of its file. */
const owed = files
  .filter((file) => 'pull_request' in workflow(file).on)
  .map((file) => file.slice(0, -'.yml'.length));

const main = workflow('main.yml');
const look = z
  .object({
    outputs: z.record(z.string(), z.string()),
    steps: z.array(z.object({ id: z.string(), run: z.string() })).length(1),
  })
  .parse(main.jobs.verdicts);

/** The workflows a job of this file calls, by the name of the job. */
const calls = (file: string) =>
  Object.fromEntries(
    Object.entries(workflow(file).jobs).flatMap(([id, job]) =>
      typeof job.uses === 'string' ? [[id, job.uses]] : [],
    ),
  );
const jobsOf = (stem: string) => `./.forgejo/workflows/${stem}-jobs.yml`;

describe('a landing', () => {
  test('starts main.yml and nothing else', () => {
    expect(files.filter((file) => 'push' in workflow(file).on)).toEqual([
      'main.yml',
    ]);
    expect(main.on).toEqual({ push: { branches: ['main'] } });
  });

  test('runs what its pull request owed, or nothing at all', () => {
    // The end-to-end tests run every night instead.
    const again = owed.filter((stem) => stem !== 'e2e');
    expect(again.length).toBeGreaterThan(3);
    expect(calls('main.yml')).toEqual(
      Object.fromEntries(again.map((stem) => [stem, jobsOf(stem)])),
    );
    expect(look.outputs.rounds).toBe('${{ steps.look.outputs.rounds }}');
    for (const stem of again) {
      const { needs, strategy, ...rest } = main.jobs[stem] ?? {};
      expect(needs, stem).toEqual(['verdicts']);
      // An empty list makes no job. A condition would send each of them to a
      // machine, which then finds out that it has nothing to do.
      expect(strategy, stem).toEqual({
        matrix: { round: '${{ fromJSON(needs.verdicts.outputs.rounds) }}' },
      });
      expect(Object.keys(rest).sort(), stem).toEqual(['name', 'uses']);
    }
  });
});

describe('the nightly round', () => {
  test('repeats every night what no other night or day repeats', () => {
    const night = workflow('nightly-round.yml');
    expect(Object.keys(night.on).sort()).toEqual([
      'schedule',
      'workflow_dispatch',
    ]);
    const called = Object.keys(calls('nightly-round.yml'));
    expect(calls('nightly-round.yml')).toEqual(
      Object.fromEntries(called.map((stem) => [stem, jobsOf(stem)])),
    );
    expect(
      owed.filter(
        (stem) =>
          !called.includes(stem) && !('schedule' in workflow(`${stem}.yml`).on),
      ),
      'a commit message does not change over night',
    ).toEqual(['commitlint']);
  });
});

describe('the look at the verdicts', () => {
  const SHA = '35cdf1a95f4b70f7e2d795aaa75ce972bf8ab8e8';
  const NAMES = ['Checks', 'CLI', 'E2E'].map(
    (name) => `${name} / CI ready (${name}) (pull_request)`,
  );
  const folder = mkdtempSync(join(tmpdir(), 'tale-main-round-'));
  afterAll(() => rmSync(folder, { recursive: true }));

  /** What the forge says in the place of an answer. */
  class Refusal {
    constructor(
      readonly status: number,
      readonly text = 'no',
    ) {}
  }

  interface Verdict {
    id: number;
    context: string;
    status: string;
    description: string;
    created_at: string;
  }
  let count = 0;
  const verdict = (context: string, rest: Partial<Verdict> = {}): Verdict => ({
    id: (count += 1),
    context,
    status: 'success',
    description: 'Successful in 16s',
    created_at: '2027-01-01T15:06:06Z',
    ...rest,
  });
  const rule = {
    enable_status_check: true,
    status_check_contexts: NAMES,
  };
  const pull = {
    number: 5966,
    merged: true,
    created_at: '2027-01-01T14:16:30Z',
    base: { ref: 'main' },
    head: { sha: SHA },
  };

  /** Runs the script against a stand-in for the forge. */
  async function land({
    verdicts = NAMES.map((name) => verdict(name)),
    answers = {},
  }: {
    verdicts?: Verdict[];
    /** What the forge says in the place of its usual answer. */
    answers?: Partial<Record<'rule' | 'pull' | 'status', unknown>>;
  } = {}) {
    const output = join(folder, `output-${(count += 1)}`);
    writeFileSync(output, '');
    const tokens = new Set<string | null>();
    await using forge = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        tokens.add(request.headers.get('authorization'));
        const say = (answer: unknown) =>
          answer instanceof Refusal
            ? new Response(answer.text, { status: answer.status })
            : Response.json(answer);
        switch (pathname.replace('/api/v1/repos/tale/tale/', '')) {
          case 'branches/main':
            return say(answers.rule ?? rule);
          case `commits/${SHA}/pull`:
            return say(answers.pull ?? pull);
          case `commits/${SHA}/status`: {
            if (answers.status !== undefined) return say(answers.status);
            const [size, page] = ['limit', 'page'].map((name) =>
              Number(searchParams.get(name)),
            );
            expect(size).toBe(50);
            const from = ((page ?? 1) - 1) * 50;
            const statuses = verdicts.slice(from, from + 50);
            // The page after the last has `null` where the list would be.
            return say({ statuses: statuses.length > 0 ? statuses : null });
          }
          default:
            return new Response('not here', { status: 404 });
        }
      },
    });
    const child = Bun.spawn(['bash', '-c', look.steps[0]?.run ?? ''], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: folder,
        TOKEN: 'the-job-token',
        GITHUB_API_URL: new URL('/api/v1', forge.url).href,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'tale/tale',
        GITHUB_SHA: SHA,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [said, , exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    // It never breaks: a broken job would leave `main` without its round.
    expect(exitCode).toBe(0);
    expect([...tokens]).toEqual(['token the-job-token']);
    expect(said).not.toContain('the-job-token');
    return { said, output: readFileSync(output, 'utf8') };
  }
  const NOTHING = 'rounds=[]\n';
  const WHOLE = 'rounds=["the whole round"]\n';

  test('runs nothing for a commit with every verdict that the rule asks for', async () => {
    const { said, output } = await land();
    expect(output).toBe(NOTHING);
    expect(said).toContain('is proven by pull request #5966. Nothing else');
  });

  test('takes the newest verdict of a check, on whatever page it stands', async () => {
    const [first = '', ...others] = NAMES;
    const jobs = Array.from({ length: 70 }, (_, n) => verdict(`Checks / ${n}`));
    const old = verdict(first, { status: 'failure', description: 'Failing' });
    const repaired = [old, ...jobs, ...NAMES.map((name) => verdict(name))];
    expect((await land({ verdicts: repaired })).output).toBe(NOTHING);

    const green = NAMES.map((name) => verdict(name));
    const broken = verdict(others[0] ?? '', {
      status: 'failure',
      description: 'Failing after 51s',
    });
    const { said, output } = await land({
      verdicts: [...green, ...jobs, broken],
    });
    expect(output).toBe(WHOLE);
    expect(said).toContain(`${others[0]}: Failing after 51s`);
  });

  const withLast = (rest: Partial<Verdict>) =>
    NAMES.map((name, at) => verdict(name, at === 2 ? rest : {}));
  test.each<[string, Parameters<typeof land>[0], string]>([
    [
      'is missing',
      { verdicts: NAMES.slice(0, 2).map((name) => verdict(name)) },
      `${NAMES[2]}: missing`,
    ],
    [
      'has not come yet',
      {
        verdicts: withLast({
          status: 'pending',
          description: 'Blocked by required conditions',
        }),
      },
      'Blocked by required conditions',
    ],
    [
      'is red',
      { verdicts: withLast({ status: 'failure', description: 'Failing' }) },
      `${NAMES[2]}: Failing`,
    ],
    [
      'was left out, which the forge calls a success',
      { verdicts: withLast({ description: 'Has been skipped' }) },
      'Has been skipped',
    ],
    [
      'is older than the pull request',
      { verdicts: withLast({ created_at: '2027-01-01T14:16:29Z' }) },
      `${NAMES[2]}: Successful`,
    ],
    [
      'of a new name in the rule is missing',
      {
        answers: {
          rule: { ...rule, status_check_contexts: [...NAMES, 'Licences'] },
        },
      },
      'Licences: missing',
    ],
  ])('runs everything when a verdict %s', async (_, forge, why) => {
    const { said, output } = await land(forge);
    expect(output).toBe(WHOLE);
    expect(said).toContain(why);
    expect(said).toContain('The whole round runs.');
  });

  test.each([
    ['none', new Refusal(404)],
    ['one that is open', { ...pull, merged: false }],
    ['one that became another commit', { ...pull, head: { sha: 'c0ffee' } }],
    ['one into another branch', { ...pull, base: { ref: 'release/0.6' } }],
  ])('runs everything when the pull request is %s', async (_, answer) => {
    const { said, output } = await land({ answers: { pull: answer } });
    expect(output).toBe(WHOLE);
    expect(said).toContain('no pull request has brought this commit');
  });

  test.each([
    ['refuses the rule', { rule: new Refusal(403) }],
    ['refuses the verdicts', { status: new Refusal(500) }],
    ['hides the rule from the job', { rule: { name: 'main' } }],
    [
      'says that the rule asks for nothing',
      {
        rule: { enable_status_check: false, status_check_contexts: [] },
      },
    ],
    [
      'answers with a page for people',
      {
        rule: new Refusal(200, '<html>Back in a minute</html>'),
      },
    ],
    [
      'answers for the verdicts with such a page',
      {
        status: new Refusal(200, '<html>Back in a minute</html>'),
      },
    ],
    [
      'never comes to the last page',
      {
        status: { statuses: [verdict('Checks / Format')] },
      },
    ],
  ])('runs everything when the forge %s', async (_, answers) => {
    const { said, output } = await land({ answers });
    expect(output).toBe(WHOLE);
    expect(said).toContain('The whole round runs.');
  });
});
