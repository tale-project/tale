/**
 * The backend's proof on a real Postgres (`scripts/backend-proof.sh`): every
 * lane of the suite, in two halves at the same time. A half that ran the
 * lanes of the other, or one that never ended, would leave lanes out under a
 * green check. So the script is run here against stand-ins for Docker and the
 * suite, and the two workflows that start it are held to it.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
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

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');

const tally = (half: number, lanes: number, suite = 30) =>
  `[itest] ${lanes * 8}/${lanes * 8} checks passed across ${lanes}/${lanes} lanes — half ${half} of 2, and the suite has ${suite} lanes`;

describe('scripts/backend-proof.sh', () => {
  const made: string[] = [];
  afterAll(() => {
    for (const directory of made)
      rmSync(directory, { recursive: true, force: true });
  });

  /** What a half of the suite does: how it ends, and what it prints. */
  interface Half {
    exit?: number;
    says: string;
  }

  async function prove(halves: [Half, Half], args: string[] = []) {
    const directory = mkdtempSync(join(tmpdir(), 'tale-backend-proof-'));
    made.push(directory);
    const bin = join(directory, 'bin');
    const proof = join(directory, 'proof');
    const calls = join(directory, 'calls');
    mkdirSync(bin);
    writeFileSync(calls, '');
    for (const [index, { says }] of halves.entries())
      writeFileSync(join(directory, `says-${index + 1}`), `${says}\n`);
    const stand = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stand(
      'docker',
      `echo "docker $*" >> '${calls}'
case "$1" in
  buildx) while [ $# -gt 0 ]; do [ "$1" = --iidfile ] && echo sha256:db > "$2"; shift; done ;;
  image) echo 'sha256:db []'; echo 'sha256:store []' ;;
  port) case "$2" in *-db-1) echo 127.0.0.1:5001 ;; *-db-2) echo 127.0.0.1:5002 ;; *-store-1) echo 127.0.0.1:9001 ;; *) echo 127.0.0.1:9002 ;; esac ;;
  exec) case "$3" in psql) printf 'pg_search|0.22.6\\nvector|0.8.1\\n' ;; uname) echo aarch64 ;; esac ;;
  logs) echo "the log of $2" ;;
esac`,
    );
    stand(
      'bun',
      `echo "bun $*" >> '${calls}'
case "$1" in
  -e) echo ghcr.io/store:1 ;;
  run)
    env | grep -E '^(DATABASE_URL|KNOWLEDGE_DATABASE_URL|ITEST_|TALE_CONFIG)' | sort > '${directory}'/env-$ITEST_HALF
    cat '${directory}'/says-$ITEST_HALF
    case "$ITEST_HALF" in 1) exit ${halves[0].exit ?? 0} ;; 2) sleep 0.3; echo ended > '${directory}'/second; exit ${halves[1].exit ?? 0} ;; esac ;;
esac`,
    );
    for (const name of ['node', 'ffmpeg', 'ffprobe', 'curl', 'git'])
      stand(name, 'exit 0');
    const child = Bun.spawn(['bash', 'scripts/backend-proof.sh', ...args], {
      cwd: root,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: directory,
        PROOF_DIR: proof,
        // A filter of the caller's shell must not reach the suite.
        ITEST_LANES: 'checkFiles',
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
    const asked = readFileSync(calls, 'utf8').trim().split('\n');
    return {
      exitCode,
      stdout,
      calls: asked,
      of: (words: string) => asked.filter((call) => call.startsWith(words)),
      secondEnded: existsSync(join(directory, 'second')),
      env: (half: number) =>
        Object.fromEntries(
          readFileSync(join(directory, `env-${half}`), 'utf8')
            .trim()
            .split('\n')
            .map((line) => [
              line.slice(0, line.indexOf('=')),
              line.slice(line.indexOf('=') + 1),
            ]),
        ),
      kept: readdirSync(proof).sort(),
    };
  }

  // Five runs, at the same time; the tests read what came of them.
  const whole: [Half, Half] = [{ says: tally(1, 14) }, { says: tally(2, 16) }];
  const runs = {
    green: prove(whole),
    amd64: prove(whole, ['--platform', 'linux/amd64']),
    red: prove([
      { exit: 1, says: `FAIL  object store: gone — 404\n${tally(1, 14)}` },
      { says: tally(2, 16) },
    ]),
    cutOff: prove([{ says: tally(1, 14) }, { says: 'killed' }]),
    short: prove([{ says: tally(1, 14) }, { says: tally(2, 15) }]),
  };

  test('runs both halves, each on a database, a store and a configuration of its own', async () => {
    const run = await runs.green;
    expect(run.exitCode, run.stdout).toBe(0);
    expect(run.stdout).toContain('two databases on aarch64');
    expect(run.stdout).toContain('every lane holds: 30 of 30');
    const [first, second] = [run.env(1), run.env(2)];
    expect(first).toMatchObject({
      DATABASE_URL: 'postgres://tale:tale_itest@127.0.0.1:5001/tale_app',
      KNOWLEDGE_DATABASE_URL:
        'postgres://tale:tale_itest@127.0.0.1:5001/tale_knowledge',
      ITEST_HALF: '1',
      ITEST_REQUIRE_ALL_LANES: '1',
      ITEST_S3_ENDPOINT: 'http://127.0.0.1:9001',
    });
    expect(second).toMatchObject({
      DATABASE_URL: 'postgres://tale:tale_itest@127.0.0.1:5002/tale_app',
      ITEST_HALF: '2',
      ITEST_REQUIRE_ALL_LANES: '1',
      ITEST_S3_ENDPOINT: 'http://127.0.0.1:9002',
    });
    for (const own of ['TALE_CONFIG_DIR', 'TALE_CONFIG_BUILTIN_DIR']) {
      expect(first[own]).toBeTruthy();
      expect(second[own]).not.toBe(first[own]);
    }
    expect(Object.keys({ ...first, ...second })).not.toContain('ITEST_LANES');
    // Straight through the package's script: turbo could replay a verdict.
    expect(run.of('bun run')).toEqual(
      Array(2).fill('bun run backend:integration'),
    );
  });

  test('builds the database from the tree, and starts that image and the pinned store', async () => {
    const run = await runs.green;
    const [build = ''] = run.of('docker buildx build');
    expect(build).toContain('--file services/db/Dockerfile');
    expect(build.endsWith(' .')).toBe(true);
    const started = run.of('docker run');
    expect(started).toHaveLength(4);
    expect(started.filter((call) => call.endsWith(' sha256:db'))).toHaveLength(
      2,
    );
    expect(
      started.filter((call) => call.includes(' ghcr.io/store:1 server ')),
    ).toHaveLength(2);
    expect(run.calls.join('\n')).not.toContain('--platform');
  });

  test('builds and runs for the platform it is asked for', async () => {
    const run = await runs.amd64;
    expect(run.exitCode, run.stdout).toBe(0);
    for (const call of [
      ...run.of('docker buildx build'),
      ...run.of('docker pull'),
      ...run.of('docker run'),
    ])
      expect(call).toContain('--platform linux/amd64');
  });

  test('is red when one half is, names what failed, and lets the other end', async () => {
    const run = await runs.red;
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('half 1: FAIL  object store: gone — 404');
    expect(run.stdout).toContain('half 2: 128/128 checks passed');
    expect(run.secondEnded).toBe(true);
    // Nothing more is asked of a red run.
    expect(run.of('bun tools')).toEqual([]);
  });

  test('is red when a half ends without its tally, whatever it says about itself', async () => {
    const run = await runs.cutOff;
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('half 2: no tally');
  });

  test('is red when the halves together are not the whole suite', async () => {
    const run = await runs.short;
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('only 29 lanes ran, and the suite has 30');
  });

  test('asks the finished database for the migrations of the commit', async () => {
    const run = await runs.green;
    const [asked = ''] = run.of('bun tools');
    expect(asked).toMatch(
      /^bun tools\/cli\/scripts\/check-deployment-acceptance\.ts tale-proof-\d+-db-1$/,
    );
    expect(run.calls.indexOf(asked)).toBeGreaterThan(
      run.calls.lastIndexOf('bun run backend:integration'),
    );
  });

  test.each(['green', 'red'] as const)(
    'takes away all it started and keeps the logs after a %s run',
    async (outcome) => {
      const run = await runs[outcome];
      const names = run
        .of('docker run')
        .map((call) => /--name (\S+)/.exec(call)?.[1] ?? '');
      expect(names).toHaveLength(4);
      const removed = run.of('docker rm -f -v').join(' ').split(' ');
      expect(names.filter((name) => !removed.includes(name))).toEqual([]);
      expect(run.kept).toEqual(
        expect.arrayContaining([
          'backend-integration-1.log',
          'backend-integration-2.log',
          'build.log',
          'db-1.log',
          'db-2.log',
          'extensions.txt',
          'images.txt',
          'object-store-1.log',
          'object-store-2.log',
          'postgres-1.log',
          'postgres-2.log',
          'summary.txt',
        ]),
      );
    },
  );

  test('knows no other word', async () => {
    const child = Bun.spawn(['bash', 'scripts/backend-proof.sh', 'amd64'], {
      cwd: root,
      stderr: 'pipe',
    });
    expect(await child.exited).toBe(2);
    expect(await child.stderr.text()).toContain('what is "amd64"?');
  });
});

describe('the workflows that prove the backend', () => {
  const workflowSchema = z.object({
    jobs: z.record(
      z.string(),
      z.object({
        'runs-on': z.string().optional(),
        env: z.record(z.string(), z.unknown()).default({}),
        steps: z
          .array(
            z.object({
              name: z.string().optional(),
              if: z.string().optional(),
              run: z.string().optional(),
              env: z.record(z.string(), z.unknown()).default({}),
              with: z.record(z.string(), z.unknown()).default({}),
            }),
          )
          .default([]),
      }),
    ),
  });
  const job = (file: string, name: string) => {
    const found = workflowSchema.parse(parse(read(file))).jobs[name];
    if (!found) throw new Error(`${file} has no job ${name}`);
    return found;
  };

  test.each([
    [
      '.forgejo/workflows/checks-jobs.yml',
      'backend-integration',
      'bash scripts/backend-proof.sh',
    ],
    [
      '.forgejo/workflows/backend-amd64.yml',
      'backend-amd64',
      'bash scripts/backend-proof.sh --platform linux/amd64',
    ],
  ])('%s starts the whole proof and keeps its logs', (file, name, command) => {
    const { env, steps } = job(file, name);
    const proof = steps.filter(({ run }) => run?.includes('backend-proof'));
    expect(proof.map(({ run }) => run)).toEqual([command]);
    // What would choose lanes, or let one be skipped.
    expect(
      [env, ...steps.map((step) => step.env)]
        .flatMap((given) => Object.keys(given))
        .filter((variable) => variable.startsWith('ITEST_')),
    ).toEqual([]);
    const upload = steps.at(-1);
    expect(upload?.if).toBe('always()');
    expect(upload?.with).toMatchObject({ 'if-no-files-found': 'error' });
  });

  test('the ffmpeg of both is installed by the step of GitHub, word for word', () => {
    const script = read('.forgejo/scripts/install-ffmpeg.sh');
    const step = job(
      '.github/workflows/checks.yml',
      'backend-integration',
    ).steps.find(({ name }) => name === 'Install ffmpeg');
    expect(step?.run).toContain('apt_phase install');
    expect(script.slice(script.indexOf('# ---\n') + '# ---\n'.length)).toBe(
      step?.run ?? '',
    );
  });
});
