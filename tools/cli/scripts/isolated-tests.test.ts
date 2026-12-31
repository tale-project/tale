/**
 * The nightly run that gives every test file a worker of its own again
 * (`.forgejo/workflows/isolated-tests.yml`) is the net under the suites whose
 * workers run many files. A suite it leaves out has no net, and a green night
 * would not say so.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');

const workflow = z
  .object({
    on: z.object({ schedule: z.array(z.object({ cron: z.string() })) }),
    jobs: z.record(
      z.string(),
      z.object({
        env: z.record(z.string(), z.string()).optional(),
        if: z.string().optional(),
        needs: z.array(z.string()).optional(),
        permissions: z.record(z.string(), z.string()).optional(),
        steps: z.array(
          z.object({
            env: z.record(z.string(), z.string()).optional(),
            run: z.string().optional(),
          }),
        ),
      }),
    ),
  })
  .parse(parse(read('.forgejo/workflows/isolated-tests.yml')));
/** The job that speaks up after a red night, and the ones that run suites. */
const { report, ...suites } = workflow.jobs;

const configs = [
  ...new Bun.Glob('{packages,services,tools}/*/vitest*.config.ts').scanSync({
    cwd: root,
  }),
].sort();

/** `@tale/x#task`, the Turbo task that runs a Vitest configuration. */
function taskOf(config: string): string {
  const { name, scripts } = z
    .object({ name: z.string(), scripts: z.record(z.string(), z.string()) })
    .parse(JSON.parse(read(join(dirname(config), 'package.json'))));
  // Vitest finds `vitest.config.ts` itself; any other one a script names.
  const task = Object.entries(scripts).find(
    ([, command]) =>
      command.includes('--run') && command.includes(basename(config)),
  );
  return `${name}#${task?.[0] ?? 'test'}`;
}

describe('the nightly run with a worker for every test file', () => {
  test('runs every suite that shares its workers, isolated', () => {
    const shared = configs.filter((config) =>
      read(config).includes('isolate: isolatesFiles()'),
    );
    expect(shared.length).toBeGreaterThan(1);

    const nightly = Object.values(suites).flatMap(({ env, steps }) => {
      expect(env?.TALE_TEST_ISOLATE).toBe('true');
      return steps.flatMap(({ run = '' }) => {
        const words = run.split(/\s+/);
        if (words.slice(0, 3).join(' ') !== 'bunx turbo run') return [];
        const flags = words.findIndex((word) => word.startsWith('-'));
        return words
          .filter((word) => word.startsWith('--filter='))
          .flatMap((filter) =>
            words
              .slice(3, flags)
              .map((task) => `${filter.slice('--filter='.length)}#${task}`),
          );
      });
    });
    expect(nightly.sort()).toEqual(shared.map(taskOf).sort());
    expect(workflow.on.schedule).toHaveLength(1);
  });

  test('no suite turns isolation off for good', () => {
    const forGood = configs.filter((config) =>
      /\bisolate:\s*false\b/.test(read(config)),
    );
    expect(forGood).toEqual([]);
  });

  test('the switch reaches the tasks, and no result of a shared run stands in for them', () => {
    const { globalEnv } = z
      .object({ globalEnv: z.array(z.string()) })
      .parse(JSON.parse(read('turbo.json')));
    expect(globalEnv).toContain('TALE_TEST_ISOLATE');
  });
});

describe('a red night', () => {
  const TITLE = report?.steps[0]?.env?.TITLE ?? '';

  /** Runs the job's own script against a stand-in for the forge. */
  async function night(
    open: { number: number; title: string }[],
    status = 200,
  ) {
    const asked: { request: string; token: string | null; body: unknown }[] =
      [];
    await using forge = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        const reads = request.method === 'GET';
        asked.push({
          request: `${request.method} ${pathname}`,
          token: request.headers.get('authorization'),
          body: reads ? Object.fromEntries(searchParams) : await request.json(),
        });
        if (status !== 200) return new Response('no', { status });
        return Response.json(reads ? open : { number: 7 });
      },
    });
    const { env = {}, run = '' } = report?.steps[0] ?? {};
    const script = Bun.spawn(['bash', '-c', run], {
      env: {
        ...env,
        PATH: process.env.PATH,
        TOKEN: 'the-job-token',
        GITHUB_API_URL: new URL('/api/v1', forge.url).href,
        GITHUB_REPOSITORY: 'tale/tale',
        GITHUB_RUN_NUMBER: '42',
        GITHUB_SERVER_URL: 'https://forge.test',
        GITHUB_SHA: 'c0ffee',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, exitCode] = await Promise.all([
      script.stdout.text(),
      script.exited,
    ]);
    return { asked, exitCode, stdout };
  }

  const RUN = 'https://forge.test/tale/tale/actions/runs/42 on c0ffee';
  const search = {
    request: 'GET /api/v1/repos/tale/tale/issues',
    token: 'token the-job-token',
    // The quotes ask for the phrase. Without them an older issue is not among
    // the results, and every red night would open another.
    body: { state: 'open', type: 'issues', limit: '50', q: `"${TITLE}"` },
  };

  test('is reported whatever job of the run was not green, unless a person started it', () => {
    expect(report?.needs).toEqual(Object.keys(suites));
    // Without a status function the job waits for the others to succeed.
    expect(report?.if).toBe(
      `always() && github.event_name == 'schedule' && ${Object.keys(suites)
        .map((job) => `needs.${job}.result != 'success'`)
        .join(' && ')}`,
    );
    expect(report?.permissions).toEqual({ issues: 'write' });
  });

  test('opens an issue that links the run', async () => {
    const { asked, exitCode, stdout } = await night([
      { number: 4, title: `${TITLE}, again` },
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe('Opened issue #7\n');
    expect(asked).toEqual([
      search,
      {
        request: 'POST /api/v1/repos/tale/tale/issues',
        token: search.token,
        body: { title: TITLE, body: expect.stringContaining(RUN) },
      },
    ]);
  });

  test('adds to the issue that is open already', async () => {
    const { asked, exitCode, stdout } = await night([
      { number: 4, title: 'ci: something else' },
      { number: 5, title: TITLE },
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe('Added to issue #5\n');
    expect(asked).toEqual([
      search,
      {
        request: 'POST /api/v1/repos/tale/tale/issues/5/comments',
        token: search.token,
        body: { body: `Red again: ${RUN}` },
      },
    ]);
  });

  test('fails when the forge refuses, rather than reporting to nobody', async () => {
    const { asked, exitCode } = await night([], 403);
    expect(exitCode).not.toBe(0);
    expect(asked).toEqual([search]);
  });
});
