/**
 * What is built of the images before a release builds them.
 *
 * An image holds a part of the tree: what its Dockerfile copies and its own
 * ignore list lets through. A file missing from that part shows when the image
 * is built, and nowhere else. A pull request builds what runs our own code
 * (the job `images` in `.forgejo/workflows/checks-jobs.yml`), the night builds
 * every image (`.forgejo/workflows/images.yml`), both with
 * `scripts/build-images.sh`.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');

/** What a pull request does not build, and why it can wait for the night. */
const LEFT_TO_THE_NIGHT = new Map([
  ['db', 'Backend integration builds it from the same commit, and starts it'],
  ...[
    'claude',
    'document-node',
    'document-python',
    'gemini',
    'hermes',
    'openclaw',
    'pi',
    'qwen',
    'vision',
  ].map((name): [string, string] => [
    `sandbox-runtime:${name}-build`,
    'installs what a lock file with checksums names',
  ]),
  ['sandbox-runtime:codex-build', 'downloads the agent its launcher starts'],
  ['sandbox-runtime:cursor-build', 'downloads the agent its launcher starts'],
  ['sandbox-runtime:playwright-build', 'downloads a browser'],
  ['sandbox-runtime:baked-skills-build', 'stands on the browser'],
  ['sandbox-runtime:runtime', 'takes every agent and all the tools'],
]);

const services = [...new Bun.Glob('services/*/Dockerfile').scanSync(root)]
  .map((file) => file.split('/')[1] ?? '')
  .sort();

interface Stage {
  name: string;
  /** The stages it stands on or copies from. */
  uses: string[];
  /** It takes a file of this repository, and runs something after that. */
  runsOurs: boolean;
  /** What it does, one instruction each, without the comments. */
  instructions: string[];
}

/** The stages of a Dockerfile, in its order. */
function stagesOf(service: string): Stage[] {
  const stages: Stage[] = [];
  let instruction = '';
  let documentEnd: string | undefined;
  let holdsOurs = false;
  for (const line of read(`services/${service}/Dockerfile`).split('\n')) {
    if (documentEnd !== undefined) {
      if (line === documentEnd) documentEnd = undefined;
      continue;
    }
    if (/^\s*(#|$)/.test(line)) continue;
    instruction += line.replace(/\\\s*$/, ' ');
    if (/\\\s*$/.test(line)) continue;
    const whole = instruction.trim();
    const [, keyword = '', rest = ''] = /^(\S+)\s+(.*)$/.exec(whole) ?? [];
    instruction = '';
    documentEnd = /<<-?(['"]?)(\w+)\1/.exec(rest)?.[2];
    if (/^FROM$/i.test(keyword)) {
      const [base = ''] = rest.replace(/^(--\S+\s+)+/, '').split(/\s+/);
      const name = /\sAS\s+(\S+)/i.exec(rest)?.[1] ?? '';
      stages.push({ name, uses: [base], runsOurs: false, instructions: [] });
      holdsOurs = false;
      continue;
    }
    const stage = stages.at(-1);
    if (!stage) continue;
    stage.instructions.push(whole.replaceAll(/\s+/g, ' '));
    if (/^(COPY|ADD)$/i.test(keyword)) {
      const from = /(?:^|\s)--from=(\S+)/.exec(rest)?.[1];
      if (from !== undefined) stage.uses.push(from);
      else if (documentEnd === undefined) holdsOurs = true;
    }
    if (/^RUN$/i.test(keyword) && holdsOurs) stage.runsOurs = true;
  }
  return stages;
}

/** The stages with all they stand on, as Docker builds them. */
function builtWith(stages: Stage[], names: string[]): Set<string> {
  const built = new Set<string>();
  const wanted = [...names];
  for (const next of wanted) {
    const stage = stages.find((one) => one.name === next);
    if (!stage || built.has(next)) continue;
    built.add(next);
    wanted.push(...stage.uses);
  }
  return built;
}

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      'runs-on': z.string(),
      steps: z
        .array(
          z.object({
            id: z.string().optional(),
            if: z.string().optional(),
            uses: z.string().optional(),
            run: z.string().optional(),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .default([]),
    }),
  ),
});
const jobsOf = (file: string) =>
  workflowSchema.parse(parse(read(`.forgejo/workflows/${file}`))).jobs;

/** The arguments a job gives the script. */
function argumentsOf(file: string, job: string): string[] {
  const commands = (jobsOf(file)[job]?.steps ?? []).flatMap(({ run }) =>
    run?.includes('scripts/build-images.sh') ? run : [],
  );
  expect(commands).toHaveLength(1);
  const [shell, script, ...args] = (commands[0] ?? '').trim().split(/\s+/);
  expect([shell, script]).toEqual(['bash', 'scripts/build-images.sh']);
  return args;
}

describe('what is built before a release', () => {
  test('a pull request builds every stage that runs a file of ours, or says why not', () => {
    const targets = argumentsOf('checks-jobs.yml', 'images');
    const unknown: string[] = [];
    const unbuilt: string[] = [];
    const excused = new Set<string>();
    const isExcused = (target: string) => {
      if (!LEFT_TO_THE_NIGHT.has(target)) return false;
      excused.add(target);
      return true;
    };
    for (const service of services) {
      if (targets.includes(service) || isExcused(service)) continue;
      const stages = stagesOf(service);
      const named = targets
        .filter((target) => target.startsWith(`${service}:`))
        .map((target) => target.slice(service.length + 1));
      for (const name of named) {
        if (!stages.some((stage) => stage.name === name))
          unknown.push(`${service}:${name}`);
      }
      const built = builtWith(stages, named);
      for (const { name, runsOurs } of stages) {
        const target = name === '' ? service : `${service}:${name}`;
        if (runsOurs && !built.has(name) && !isExcused(target))
          unbuilt.push(target);
      }
    }
    expect(
      unbuilt,
      'the job `images` in checks-jobs.yml builds these, or LEFT_TO_THE_NIGHT says why not',
    ).toEqual([]);
    expect(unknown, 'no Dockerfile has these stages').toEqual([]);
    expect(
      targets.filter((target) => {
        const [service = ''] = target.split(':');
        return !services.includes(service);
      }),
      'no service has these names',
    ).toEqual([]);
    expect(
      [...LEFT_TO_THE_NIGHT.keys()].filter((target) => !excused.has(target)),
      'these need no excuse any more',
    ).toEqual([]);
  });

  test('the night builds every image, whole and without a cache', () => {
    expect(services.length).toBeGreaterThanOrEqual(11);
    expect(argumentsOf('images.yml', 'images')).toEqual(['--no-cache']);
    // The machine with the disk for all of them.
    expect(jobsOf('images.yml').images?.['runs-on']).toBe('tale-ci-large');
  });

  test.each(['checks-jobs.yml', 'images.yml'])(
    '%s takes the images of Docker Hub from its mirror',
    (file) => {
      const builder = jobsOf(file).images?.steps.find(({ uses }) =>
        uses?.startsWith('docker/setup-buildx-action@'),
      );
      expect(builder?.with?.['driver-opts']).toStartWith(
        'image=mirror.gcr.io/',
      );
      expect(builder?.with?.['buildkitd-config-inline']).toBe(
        '[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]\n',
      );
    },
  );

  test('a pull request uses what its machine holds, and the night never does', async () => {
    const builder = (file: string) =>
      jobsOf(file).images?.steps.find(({ uses }) =>
        uses?.startsWith('docker/setup-buildx-action@'),
      );
    expect(builder('checks-jobs.yml')?.if).toBe(
      "steps.kept.outputs.here != 'true'",
    );
    expect(builder('images.yml')?.if).toBeUndefined();

    const look =
      jobsOf('checks-jobs.yml').images?.steps.find(({ id }) => id === 'kept')
        ?.run ?? '';
    const home = mkdtempSync(join(tmpdir(), 'tale-kept-steps-'));
    try {
      const written = (name: string) => readFileSync(join(home, name), 'utf8');
      /** What the step says of a machine whose record has these lines. */
      const say = async (record?: string) => {
        for (const name of ['output', 'env'])
          writeFileSync(join(home, name), '');
        if (record !== undefined) writeFileSync(join(home, 'record'), record);
        const child = Bun.spawn(
          [
            'bash',
            '-eo',
            'pipefail',
            '-c',
            look.replace('/etc/tale-b0-image', join(home, 'record')),
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: home,
              GITHUB_OUTPUT: join(home, 'output'),
              GITHUB_ENV: join(home, 'env'),
            },
            stderr: 'pipe',
          },
        );
        expect(await child.stderr.text()).toBe('');
        expect(await child.exited).toBe(0);
        return [written('output'), written('env')];
      };
      expect(await say(), 'a runner that is no such machine').toEqual(['', '']);
      expect(await say('swap=8 GiB\n'), 'a machine without them').toEqual([
        '',
        '',
      ]);
      writeFileSync(
        join(home, '.bunfig.toml'),
        '# B0\n[install]\nregistry = "http://127.0.0.1:4873/"\n',
      );
      expect(
        await say('images-from=tale c0ffee of 2027-01-15T06:00:00+00:00\n'),
      ).toEqual(['here=true\n', 'PACKAGES_FROM=http://127.0.0.1:4873/\n']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the packages of the workspace', () => {
  /** They bundle what they install, or copy a part of it. The platform ships
   * what its production install brings, so its list has no site in it. */
  const sharing = ['docs', 'ui-docs', 'web'];

  test('are installed once for the images that install the same', () => {
    const [first, ...others] = sharing.map((service) =>
      stagesOf(service).find(({ name }) => name === 'workspace-deps'),
    );
    expect(first?.instructions.at(-1)).toContain('bun install');
    for (const [index, other] of others.entries())
      expect(other, `${sharing[index + 1]} against ${sharing[0]}`).toEqual(
        first,
      );
    // Each image has an ignore list of its own, so the same folder can be
    // another one in the next image. A file is the same or missing.
    expect(
      first?.instructions
        .filter((line) => /^COPY (?!--from=)/i.test(line))
        .flatMap((line) => line.split(' ').slice(1, -1))
        .filter(
          (source) =>
            !source.endsWith('*.patch') &&
            !(
              existsSync(join(root, source)) &&
              statSync(join(root, source)).isFile()
            ),
        ),
      'these are no single files',
    ).toEqual([]);
  });

  // A manifest changes on most days. Whatever stands behind it in the stage is
  // done again each time, and on a pull request that was 2.5 GB of downloads.
  test.each([...sharing, 'platform'])(
    '%s installs them behind what changes less, from where it is told to',
    (service) => {
      const stages = stagesOf(service);
      const steps =
        stages.find(({ name }) => name === 'workspace-deps')?.instructions ??
        [];
      const first = (start: RegExp) =>
        steps.findIndex((step) => start.test(step));
      expect(first(/^RUN .*apt-get install/)).toBeGreaterThanOrEqual(0);
      expect(first(/^RUN .*apt-get install/)).toBeLessThan(
        first(/^COPY package\.json/),
      );
      // The build argument is the variable that `bun install` reads.
      const installs = stages.flatMap(({ instructions }) =>
        instructions.flatMap((step, index) =>
          /^RUN .*\bbun install\b/.test(step) ? [instructions[index - 1]] : [],
        ),
      );
      expect(new Set(installs)).toEqual(
        new Set(['ARG BUN_CONFIG_REGISTRY=https://registry.npmjs.org/']),
      );
    },
  );
});

describe("a service's own docker:build", () => {
  const manifestSchema = z.object({
    scripts: z.record(z.string(), z.string()).optional(),
  });
  /** The Dockerfile the command names: it runs in the service's folder. */
  function dockerfileOf(manifest: string): string | undefined {
    const { scripts } = manifestSchema.parse(JSON.parse(read(manifest)));
    const command = scripts?.['docker:build'] ?? '';
    return /^docker build .*(?:-f|--file)[ =](\S+)/.exec(command)?.[1];
  }

  test('finds the Dockerfile from the folder it runs in', () => {
    const named = [...new Bun.Glob('services/*/package.json').scanSync(root)]
      .map((manifest) => ({ manifest, dockerfile: dockerfileOf(manifest) }))
      .filter(({ dockerfile }) => dockerfile !== undefined);
    expect(named.length).toBeGreaterThan(0);
    expect(
      named.filter(
        ({ manifest, dockerfile = '' }) =>
          !existsSync(join(root, manifest, '..', dockerfile)),
      ),
    ).toEqual([]);
    expect(
      dockerfileOf('tools/plop/templates/service/docker/package.json.hbs'),
      'what `bun run gen service` writes',
    ).toBe('Dockerfile');
  });
});

describe('scripts/build-images.sh', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tale-build-images-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Runs it with a stand-in for Docker that fails as told. */
  async function build(
    args: string[],
    fails = 'false',
    given: Record<string, string> = {},
  ) {
    const calls = join(directory, 'calls');
    writeFileSync(
      join(directory, 'docker'),
      `#!/bin/bash
echo "$*" >> '${calls}'
echo "the log of $*"
if ${fails}; then exit 1; fi
`,
    );
    chmodSync(join(directory, 'docker'), 0o755);
    const child = Bun.spawn(['bash', 'scripts/build-images.sh', ...args], {
      cwd: root,
      env: {
        PATH: `${directory}:${process.env.PATH}`,
        TMPDIR: directory,
        JOBS: '4',
        ...given,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(stderr).toBe('');
    return {
      calls: existsSync(calls)
        ? readFileSync(calls, 'utf8').trim().split('\n').sort()
        : [],
      exitCode,
      stdout,
    };
  }
  const buildOf = (service: string, options = '') =>
    `buildx build --progress=plain --output=type=cacheonly --file services/${service}/Dockerfile${options} .`;

  test('builds every image when none is named', async () => {
    const { calls, exitCode, stdout } = await build(['--no-cache']);
    expect(exitCode).toBe(0);
    expect(calls).toEqual(
      services.map((service) => buildOf(service, ' --no-cache')).sort(),
    );
    for (const service of services)
      expect(stdout).toMatch(new RegExp(`^${service}: built in \\d+ s$`, 'm'));
  });

  test('lets the steps ask a server of this machine for the npm packages', async () => {
    const from = 'http://127.0.0.1:4873/';
    const { calls, exitCode } = await build(['web'], 'false', {
      PACKAGES_FROM: from,
    });
    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      buildOf('web', ` --network=host --build-arg BUN_CONFIG_REGISTRY=${from}`),
    ]);
  });

  test('builds an image, or one stage of it, by name', async () => {
    const { calls, exitCode } = await build([
      'web',
      'sandbox-runtime:daemon-build',
    ]);
    expect(exitCode).toBe(0);
    expect(calls).toEqual(
      [
        buildOf('sandbox-runtime', ' --target daemon-build'),
        buildOf('web'),
      ].sort(),
    );
  });

  test('tries once more, and goes on from the steps that are done', async () => {
    const { calls, exitCode, stdout } = await build(
      ['web', '--no-cache'],
      `[ ! -e '${directory}/tried' ] && touch '${directory}/tried'`,
    );
    expect(exitCode).toBe(0);
    expect(calls).toEqual(
      [buildOf('web', ' --no-cache'), buildOf('web')].sort(),
    );
    expect(stdout).toMatch(/^web: built in \d+ s, at the second try$/m);
  });

  test('says which one cannot be built and why, and builds the others', async () => {
    const { calls, exitCode, stdout } = await build(
      ['web', 'docs', 'proxy'],
      `[[ "$*" == *services/web/* ]]`,
    );
    expect(exitCode).not.toBe(0);
    expect(calls).toEqual(
      [
        buildOf('docs'),
        buildOf('proxy'),
        buildOf('web'),
        buildOf('web'),
      ].sort(),
    );
    expect(stdout).toContain('web: NOT BUILT, the end of its log:');
    expect(stdout).toContain('web  |the log of buildx build');
    expect(stdout).toMatch(/^docs: built/m);
    expect(stdout).toMatch(/^proxy: built/m);
  });
});
