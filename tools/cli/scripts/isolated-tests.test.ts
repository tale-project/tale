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

    const nightly = Object.values(workflow.jobs).flatMap(({ env, steps }) => {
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

  test('YouTube itself is asked here, and by no pull request', () => {
    const asking = [
      ...new Bun.Glob('.forgejo/workflows/*.yml').scanSync({
        cwd: root,
        dot: true,
      }),
    ].filter((file) => read(file).includes('YOUTUBE_LIVE_TEST'));
    expect(asking).toEqual(['.forgejo/workflows/isolated-tests.yml']);

    const live = Object.values(workflow.jobs)
      .flatMap(({ steps }) => steps)
      .find(({ env }) => env?.YOUTUBE_LIVE_TEST === '1');
    const file = /vitest --run --project server (\S+)/.exec(live?.run ?? '');
    expect(read(join('services/platform', file?.[1] ?? ''))).toContain(
      "process.env.YOUTUBE_LIVE_TEST === '1'",
    );
    // The provider a deployment runs beside the platform, not another version.
    const image = /image: (\S*bgutil-ytdlp-pot-provider\S*)/.exec(
      read('compose.yml'),
    );
    expect(live?.run).toContain(` docker.io/${image?.[1]}\n`);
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
