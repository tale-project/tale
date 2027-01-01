/**
 * The morning check over the scheduled runs
 * (`.forgejo/workflows/scheduled-runs.yml`). Nobody waits for a scheduled run,
 * so a workflow the check does not know can be red for weeks, or never start.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const CHECK = 'scheduled-runs.yml';

const workflowSchema = z.object({
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).optional(),
  }),
  jobs: z.record(
    z.string(),
    z.object({
      permissions: z.record(z.string(), z.string()).optional(),
      steps: z
        .array(
          z.object({
            env: z.record(z.string(), z.coerce.string()).optional(),
            run: z.string().optional(),
          }),
        )
        .default([]),
    }),
  ),
});

const workflows = new Map(
  [
    ...new Bun.Glob('.forgejo/workflows/*.yml').scanSync({
      cwd: root,
      dot: true,
    }),
  ].map((file) => [
    basename(file),
    workflowSchema.parse(parse(readFileSync(join(root, file), 'utf8'))),
  ]),
);

/** `[minutes since midnight, weekday or *]` of a cron line. */
function dueAt(cron: string): [number, string] {
  const at = /^(\d+) (\d+) \* \* (\*|[1-7])$/.exec(cron);
  if (!at) throw new Error(`the check knows no schedule like "${cron}"`);
  return [Number(at[2]) * 60 + Number(at[1]), at[3] ?? ''];
}

const report = workflows.get(CHECK)?.jobs.report;
const { env = {}, run: script = '' } = report?.steps[0] ?? {};
const due = (env.DUE ?? '')
  .trimEnd()
  .split('\n')
  .map((line) => {
    const [workflow = '', day = '', ...advice] = line.split(' ');
    return { workflow, day, advice: advice.join(' ') };
  });

const TUESDAY = '2026-12-29';
const WEDNESDAY = '2026-12-30';

/** A run as the forge lists it: a scheduled one is called a push. */
const runOf = (
  created: string,
  status = 'success',
  trigger_event = 'schedule',
) => ({
  commit_sha: 'c0ffee',
  created,
  event: 'push',
  html_url: `https://forge.test/tale/tale/actions/runs/${created.slice(8, 10)}`,
  status,
  trigger_event,
});

const folder = mkdtempSync(join(tmpdir(), 'tale-scheduled-runs-'));
afterAll(() => rmSync(folder, { recursive: true }));

/** A lock file as Bun writes it, as far as its packages go. */
const lockOf = (packages: number) =>
  [
    '{',
    '  "packages": {',
    ...Array.from(
      { length: packages },
      (_, n) => `    "p${n}": ["p${n}@1.0.0", "", {}, "sha512-${n}=="],`,
    ),
    '  }',
    '}',
  ].join('\n');

describe('the morning check over the scheduled runs', () => {
  /** Runs the script against a stand-in for the forge. */
  async function morning({
    today,
    runs,
    open = [],
    status = 200,
    image = { made: today, lacks: 0 },
  }: {
    today: string;
    runs: Record<string, ReturnType<typeof runOf>[]>;
    open?: { number: number; title: string }[];
    status?: number;
    image?: { made?: string; lacks: number };
  }) {
    const record = join(folder, 'image');
    const imageLock = join(folder, 'bun.lock');
    const from = `jobs-from=tale c0ffee of ${image.made}T08:38:01+00:00, bun.lock f00d`;
    writeFileSync(record, `swap=8 GiB\n${image.made ? `${from}\n` : ''}`);
    writeFileSync(imageLock, lockOf(300 - image.lacks));
    const asked: string[] = [];
    const written: { to: string; body: unknown }[] = [];
    const tokens = new Set<string | null>();
    await using forge = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        const path = pathname.replace('/api/v1/repos/tale/tale/', '');
        tokens.add(request.headers.get('authorization'));
        if (status !== 200) return new Response('no', { status });
        if (request.method === 'POST') {
          written.push({ to: path, body: await request.json() });
          return Response.json({ number: 7 });
        }
        if (path === 'actions/runs') {
          const workflow = searchParams.get('workflow_id') ?? '';
          asked.push(workflow);
          return Response.json({ workflow_runs: runs[workflow] ?? [] });
        }
        if (path === 'raw/bun.lock') {
          expect(searchParams.get('ref')).toBe('main');
          return new Response(lockOf(300));
        }
        // Without the quotes the forge answers with whatever shares a word,
        // and an older issue is not among the first fifty.
        const phrase = /^"(.+)"$/.exec(searchParams.get('q') ?? '')?.[1];
        return Response.json(
          open.filter(({ title }) => phrase && title.includes(phrase)),
        );
      },
    });
    const child = Bun.spawn(['bash', '-c', script], {
      env: {
        ...env,
        PATH: process.env.PATH,
        TOKEN: 'the-job-token',
        TODAY: today,
        IMAGE: record,
        IMAGE_LOCK: imageLock,
        GITHUB_API_URL: new URL('/api/v1', forge.url).href,
        GITHUB_REPOSITORY: 'tale/tale',
        GITHUB_RUN_NUMBER: '31',
        GITHUB_SERVER_URL: 'https://forge.test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect([...tokens]).toEqual(['token the-job-token']);
    return { asked, exitCode, stderr, stdout, written };
  }

  const green = (day: string) =>
    Object.fromEntries(
      due.map(({ workflow }) => [workflow, [runOf(`${day}T03:00:12Z`)]]),
    );
  const titleOf = (workflow: string) =>
    `ci: the scheduled run of ${workflow} is not green`;

  test('knows every workflow with a schedule and its day, and comes after them', () => {
    const scheduled = [...workflows]
      .filter(([file]) => file !== CHECK)
      .flatMap(([file, { on }]) =>
        (on.schedule ?? []).map(({ cron }) => ({ file, due: dueAt(cron) })),
      );
    expect(due.map(({ workflow, day }) => [workflow, day]).sort()).toEqual(
      scheduled.map(({ file, due: [, day] }) => [file, day]).sort(),
    );
    expect(due.every(({ advice }) => advice.length > 20)).toBe(true);
    const [check] = (workflows.get(CHECK)?.on.schedule ?? []).map(({ cron }) =>
      dueAt(cron),
    );
    expect(check?.[1]).toBe('*');
    // Three hours: the longest of them may take half of that.
    const last = Math.max(...scheduled.map(({ due: [minute] }) => minute));
    expect(check?.[0]).toBeGreaterThanOrEqual(last + 180);
    expect(report?.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      issues: 'write',
    });
  });

  test('says nothing on a green morning, and asks only for what was due', async () => {
    const tuesday = await morning({ today: TUESDAY, runs: green(TUESDAY) });
    expect(tuesday).toMatchObject({ exitCode: 0, stderr: '', written: [] });
    expect(tuesday.asked).toEqual([
      'e2e.yml',
      'images.yml',
      'isolated-tests.yml',
      'sast.yml',
    ]);
    const wednesday = await morning({
      today: WEDNESDAY,
      runs: green(WEDNESDAY),
    });
    expect(wednesday).toMatchObject({ exitCode: 0, written: [] });
    expect(wednesday.asked).toEqual([
      'e2e.yml',
      'images.yml',
      'isolated-tests.yml',
    ]);
  });

  test.each(['failure', 'cancelled', 'running', 'waiting'])(
    'opens an issue that links the run when it ended or stands as %s',
    async (state) => {
      const runs = green(WEDNESDAY);
      // A pull request's green run since then is none of the night's.
      runs['e2e.yml'] = [
        runOf(`${WEDNESDAY}T05:00:00Z`, 'success', 'pull_request'),
        runOf(`${WEDNESDAY}T02:30:12Z`, state),
      ];
      const { exitCode, written } = await morning({ today: WEDNESDAY, runs });
      expect(exitCode).toBe(0);
      expect(written).toEqual([
        {
          to: 'issues',
          body: {
            title: titleOf('e2e.yml'),
            body: expect.stringContaining(
              `is not green. Its state is ${state}: https://forge.test/tale/tale/actions/runs/30 on c0ffee`,
            ),
          },
        },
      ]);
    },
  );

  test('opens one for a run that never started, whatever the days around it were', async () => {
    const runs = green(WEDNESDAY);
    runs['isolated-tests.yml'] = ['2026-12-31', TUESDAY].map((day) =>
      runOf(`${day}T03:30:12Z`),
    );
    const { written } = await morning({ today: WEDNESDAY, runs });
    expect(written).toEqual([
      {
        to: 'issues',
        body: {
          title: titleOf('isolated-tests.yml'),
          body: expect.stringMatching(
            new RegExp(
              `^The run of ${WEDNESDAY} never started\\.\\n\\nThe workflow's header says`,
            ),
          ),
        },
      },
    ]);
  });

  test('adds to the issue that is still open, each workflow to its own', async () => {
    const runs = green(TUESDAY);
    runs['e2e.yml'] = [runOf(`${TUESDAY}T02:30:12Z`, 'failure')];
    runs['sast.yml'] = [];
    const { stdout, written } = await morning({
      today: TUESDAY,
      runs,
      open: [
        { number: 4, title: `${titleOf('e2e.yml')}, says somebody` },
        { number: 5, title: titleOf('e2e.yml') },
      ],
    });
    expect(written).toEqual([
      {
        to: 'issues/5/comments',
        body: { body: expect.stringContaining('Its state is failure') },
      },
      {
        to: 'issues',
        body: {
          title: titleOf('sast.yml'),
          body: expect.stringContaining('never started'),
        },
      },
    ]);
    expect(stdout).toContain('added to issue #5');
    expect(stdout).toContain('opened issue #7');
  });

  test('leaves an image alone that is two weeks old and lacks 200 packages', async () => {
    const { stdout, written } = await morning({
      today: WEDNESDAY,
      runs: green(WEDNESDAY),
      image: { made: '2026-12-16', lacks: 200 },
    });
    expect(written).toEqual([]);
    expect(stdout).toContain('14 days ago. 200 packages of main are not in it');
  });

  test.each([
    [{ made: '2026-12-15', lacks: 0 }, '15 days ago. 0 packages of main'],
    [{ made: WEDNESDAY, lacks: 201 }, '0 days ago. 201 packages of main'],
    [{ lacks: 0 }, 'The image holds no packages.'],
  ])('opens an issue for the image %o', async (image, said) => {
    const { exitCode, written } = await morning({
      today: WEDNESDAY,
      runs: green(WEDNESDAY),
      image,
    });
    expect(exitCode).toBe(0);
    expect(written).toEqual([
      {
        to: 'issues',
        body: {
          title: "ci: the runners' image is out of date",
          body: expect.stringContaining(said),
        },
      },
    ]);
    expect(written[0]?.body).toMatchObject({
      body: expect.stringContaining(
        'https://forge.test/tale/tale/actions/runs/31',
      ),
    });
  });

  test('fails when the forge refuses, rather than calling the night green', async () => {
    const { exitCode, written } = await morning({
      today: WEDNESDAY,
      runs: {},
      status: 403,
    });
    expect(exitCode).not.toBe(0);
    expect(written).toEqual([]);
  });
});
