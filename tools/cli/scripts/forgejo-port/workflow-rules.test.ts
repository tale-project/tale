import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from 'yaml';

import { buildCache } from './cache';
import type { Rule } from './context';
import { portWorkflow } from './port';
import { emptyReport } from './workflow';
import {
  browserLocale,
  typecheckFewAtOnce,
  browserRetries,
  summaryUploadBestEffort,
  browserOneAtATime,
  bunSetupOf,
  dropForeignRows,
  dropJobs,
  githubApiToken,
  laneRunner,
  lintLinksBase,
  movePaths,
  ownPath,
  plainRunner,
  publishOnTag,
  publishRemote,
  readyJob,
  recordRemoved,
  runUrls,
} from './workflow-rules';

const SHA = 'a'.repeat(40);

/** A toolchain composite as Tale's setup-turbo has it: a Bun version input and a pinned setup-bun step. */
const TOOLCHAIN = `name: Setup toolchain
inputs:
  bun-version:
    description: Bun version
    default: '1.4.2'
runs:
  using: composite
  steps:
    - name: Setup Node
      uses: actions/setup-node@${SHA} # v7
    - name: Setup Bun
      uses: oven-sh/setup-bun@${'b'.repeat(40)} # v2
      with:
        bun-version: \${{ inputs.bun-version }}
`;

const BUN = bunSetupOf(TOOLCHAIN, 'action.yml');

function run(
  source: string,
  rules: readonly Rule[],
  file = 'w.yml',
  after: readonly Rule[] = [],
) {
  const report = emptyReport();
  const result = portWorkflow(source, file, report, { rules, after });
  return { ...result, report };
}

describe('readyJob', () => {
  const SOURCE = `name: Checks
on:
  push:
  pull_request:
jobs:
  candidate-source:
    if: github.event_name == 'repository_dispatch'
    uses: ./.github/workflows/release-candidate-source.yml
  lint:
    needs: candidate-source
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
  ci-ready:
    name: CI ready (Checks)
    if: always() && github.event_name == 'pull_request'
    needs: [candidate-source, lint]
    runs-on: ubuntu-latest
    timeout-minutes: 3
    permissions:
      contents: read
    steps:
      - name: Checkout verdict policy
        uses: actions/checkout@${SHA} # v6
        with:
          persist-credentials: false
          sparse-checkout: |
            /.github/actions/ci-ready/action.yml
            /tools/cli/scripts/ci-ready.ts
          sparse-checkout-cone-mode: false
      - name: Evaluate native workflow
        uses: ./.github/actions/ci-ready
        with:
          workflow: checks
          jobs: \${{ toJSON(needs) }}
`;

  test("judges a pull request's needs with Tale's policy", () => {
    const { text, jobs } = run(SOURCE, [readyJob(BUN)], 'checks.yml', [
      recordRemoved,
    ]);
    expect(jobs).toEqual(['lint', 'ci-ready']);
    expect(text).toContain(
      "if: always() && github.event_name == 'pull_request'",
    );
    expect(text).toContain('needs: [lint]');
    expect(text).toContain('CI_WORKFLOW: checks');
    expect(text).not.toContain('CI_TIER');
    expect(text).toContain('CI_NEEDS: ${{ toJSON(needs) }}');
    expect(text).toContain('run: bun tools/cli/scripts/forgejo-port/ready.ts');
    expect(text).toContain(`uses: actions/checkout@${SHA} # v6`);
    expect(text).not.toContain('permissions');
    expect(text).not.toContain('ci-ready/action.yml');
    const steps = (
      parse(text) as {
        jobs: {
          'ci-ready': {
            steps: { name: string; uses?: string; with?: object }[];
          };
        };
      }
    ).jobs['ci-ready'].steps;
    expect(steps.map((step) => step.name)).toEqual([
      'Checkout verdict policy',
      'Setup Bun',
      'Evaluate native workflow',
    ]);
    expect(steps[1]?.uses).toBe(`oven-sh/setup-bun@${'b'.repeat(40)}`);
    expect(steps[1]?.with).toEqual({ 'bun-version': '1.4.2' });
    expect(text).toContain(`uses: oven-sh/setup-bun@${'b'.repeat(40)} # v2`);
  });

  test('with no toolchain to copy, runs the Bun the runner holds', () => {
    const { text } = run(SOURCE, [readyJob(undefined)], 'checks.yml');
    expect(text).not.toContain('setup-bun');
    expect(text).toContain('run: bun tools/cli/scripts/forgejo-port/ready.ts');
  });

  test('says which jobs of the GitHub workflow are gone, and what each would have reported to a pull request', () => {
    const { text } = run(SOURCE, [readyJob(BUN)], 'checks.yml', [
      recordRemoved,
    ]);
    const recorded = /CI_PORT_REMOVED: \|\n([\s\S]*?)\n\s*run:/.exec(text);
    expect(JSON.parse(recorded?.[1] ?? 'null')).toEqual({
      'candidate-source': { result: 'skipped', outputs: {} },
    });
  });

  test('leaves a job it does not recognise alone, and says when it cannot rewrite', () => {
    const odd = `name: X
on:
  pull_request:
jobs:
  ci-ready:
    name: Something else
    runs-on: ubuntu-latest
    steps:
      - run: echo
`;
    expect(run(odd, [readyJob(BUN)]).text).toContain('Something else');
    const noCheckout = SOURCE.replace(
      / {6}- name: Checkout verdict policy[\s\S]*?cone-mode: false\n/,
      '',
    );
    expect(
      run(noCheckout, [readyJob(BUN)], 'checks.yml').report.warnings.map(
        (w) => w.rule,
      ),
    ).toEqual(['ready']);
  });
});

describe('bunSetupOf', () => {
  test("finds the toolchain's pinned setup-bun and its Bun version", () => {
    expect(BUN?.version).toBe('1.4.2');
    expect(BUN?.uses.value).toBe(`oven-sh/setup-bun@${'b'.repeat(40)}`);
  });

  test('finds nothing without the step or without the version', () => {
    expect(
      bunSetupOf(
        TOOLCHAIN.replace(/ {4}- name: Setup Bun[\s\S]*$/, ''),
        'action.yml',
      ),
    ).toBeUndefined();
    expect(
      bunSetupOf(TOOLCHAIN.replace("    default: '1.4.2'\n", ''), 'action.yml'),
    ).toBeUndefined();
  });
});

describe('dropJobs', () => {
  test('removes a job the port cannot run and lets the jobs that needed it see it skipped', () => {
    const { text, removed } = run(
      `name: CLI
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  release:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: gh release upload
  after:
    needs: [build, release]
    if: always() && needs.release.result == 'skipped'
    runs-on: ubuntu-latest
    steps:
      - run: echo after
`,
      [dropJobs([{ id: 'release', why: 'uses gh' }])],
    );
    expect(text).not.toContain('gh release');
    expect(text).toContain('needs: [build]');
    expect(text).toContain('if: always()');
    expect(removed.get('release')).toBe('uses gh');
  });
});

describe('dropForeignRows', () => {
  const CLI = `name: CLI
on:
  pull_request:
jobs:
  build:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            platform: linux
          - os: macos-latest
            platform: macos
          - os: windows-latest
            platform: windows
          - os: ubuntu-latest
            platform: linux-arm64
    steps:
      - run: echo \${{ matrix.platform }}
`;

  test('removes the rows whose runner the pool does not have', () => {
    const { text, report } = run(CLI, [
      dropForeignRows(['ubuntu-latest', 'ubuntu-24.04']),
    ]);
    expect(text).toContain('platform: linux');
    expect(text).toContain('platform: linux-arm64');
    expect(text).not.toContain('macos');
    expect(text).not.toContain('windows');
    expect(
      report.changes.filter((change) => change.rule === 'matrix-row'),
    ).toHaveLength(2);
  });

  test('leaves a job with a plain label alone', () => {
    const { report } = run(CLI.replace('${{ matrix.os }}', 'ubuntu-latest'), [
      dropForeignRows(['ubuntu-latest']),
    ]);
    expect(report.changes).toEqual([]);
  });
});

describe('plainRunner', () => {
  const LABELS = ['ubuntu-latest', 'ubuntu-24.04'];
  const source = (runsOn: string): string => `name: Checks
on:
  pull_request:
jobs:
  lint:
    runs-on: ${runsOn}
    steps:
      - run: echo lint
`;
  const runsOnOf = (text: string): unknown =>
    (parse(text) as { jobs: { lint: Record<string, unknown> } }).jobs.lint[
      'runs-on'
    ];

  test('writes the label a runner variable falls back to', () => {
    const { text, report } = run(
      source(
        "${{ github.event.pull_request.head.repo.fork && 'ubuntu-latest' || vars.LINUX_RUNNER || 'ubuntu-latest' }}",
      ),
      [plainRunner(LABELS)],
    );
    expect(runsOnOf(text)).toBe('ubuntu-latest');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'runner-variable',
    ]);
  });

  test('takes a variable without the fork guard', () => {
    const { text } = run(
      source("${{ vars.LINUX_TEST_RUNNER || 'ubuntu-24.04' }}"),
      [plainRunner(LABELS)],
    );
    expect(runsOnOf(text)).toBe('ubuntu-24.04');
  });

  test('leaves a fallback the pool does not serve for the validation', () => {
    const runsOn = "${{ vars.LINUX_RUNNER || 'macos-latest' }}";
    const { text, report } = run(source(runsOn), [plainRunner(LABELS)]);
    expect(runsOnOf(text)).toBe(runsOn);
    expect(report.changes).toEqual([]);
  });

  test('leaves any other expression alone', () => {
    const runsOn = "${{ inputs.runner || 'ubuntu-latest' }}";
    const { text, report } = run(source(runsOn), [plainRunner(LABELS)]);
    expect(runsOnOf(text)).toBe(runsOn);
    expect(report.changes).toEqual([]);
  });
});

describe('laneRunner', () => {
  const LANE = {
    standard: 'tale-ci',
    large: 'tale-ci-large',
    standardHeapMiB: 4096,
  };
  const SERVED = ['ubuntu-latest', 'ubuntu-24.04'];
  const SOURCE = `name: Checks
on:
  pull_request:
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
  typecheck:
    runs-on: ubuntu-24.04
    env:
      NODE_OPTIONS: --max-old-space-size=8192
    steps:
      - run: echo typecheck
  small:
    runs-on: ubuntu-latest
    env:
      NODE_OPTIONS: --max-old-space-size=4096
    steps:
      - run: echo small
  mac:
    runs-on: macos-latest
    steps:
      - run: echo mac
  build:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            platform: linux
          - os: windows-latest
            platform: windows
    steps:
      - run: echo build
`;
  type Jobs = Record<
    string,
    {
      'runs-on': string;
      strategy?: { matrix: { include: { os: string }[] } };
    }
  >;
  const jobsOf = (text: string): Jobs => (parse(text) as { jobs: Jobs }).jobs;

  test("names the lane's standard label for each label it serves", () => {
    const { text, report } = run(SOURCE, [laneRunner(LANE, SERVED)]);
    const jobs = jobsOf(text);
    expect(jobs.lint?.['runs-on']).toBe('tale-ci');
    expect(jobs.small?.['runs-on']).toBe('tale-ci');
    expect(
      report.changes.filter((change) => change.rule === 'lane-label'),
    ).toHaveLength(4);
  });

  test('names the large label for a job whose heap the standard machine does not hold', () => {
    const { text, report } = run(SOURCE, [laneRunner(LANE, SERVED)]);
    expect(jobsOf(text).typecheck?.['runs-on']).toBe('tale-ci-large');
    expect(
      report.changes.find((change) => change.at === 'jobs.typecheck.runs-on')
        ?.detail,
    ).toContain('8192 MiB');
  });

  test('rewrites the matrix rows it serves and leaves the others for the validation', () => {
    const { text } = run(SOURCE, [laneRunner(LANE, SERVED)]);
    expect(
      jobsOf(text).build?.strategy?.matrix.include.map((row) => row.os),
    ).toEqual(['tale-ci', 'windows-latest']);
  });

  test('leaves a label it does not serve alone', () => {
    const { text } = run(SOURCE, [laneRunner(LANE, SERVED)]);
    expect(jobsOf(text).mac?.['runs-on']).toBe('macos-latest');
  });

  test('reads the heap at the workflow, at each step and as Node does, the last flag winning', () => {
    const source = `name: Heaps
on:
  pull_request:
env:
  NODE_OPTIONS: --max-old-space-size=2048
jobs:
  step-heavy:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
        env:
          NODE_OPTIONS: --max-old-space-size=6144
  repeated:
    runs-on: ubuntu-latest
    env:
      NODE_OPTIONS: --max-old-space-size=8192 --max-old-space-size=3072
    steps:
      - run: echo small
  workflow-only:
    runs-on: ubuntu-latest
    steps:
      - run: echo default
  underscores:
    runs-on: ubuntu-latest
    env:
      NODE_OPTIONS: --max_old_space_size=8192
    steps:
      - run: echo build
  spaced:
    runs-on: ubuntu-latest
    env:
      NODE_OPTIONS: --enable-source-maps --max-old-space-size 6144
    steps:
      - run: echo build
`;
    const jobs = jobsOf(run(source, [laneRunner(LANE, SERVED)]).text);
    expect(jobs['step-heavy']?.['runs-on']).toBe('tale-ci-large');
    expect(jobs.repeated?.['runs-on']).toBe('tale-ci');
    expect(jobs['workflow-only']?.['runs-on']).toBe('tale-ci');
    // V8 takes `_` for `-` in a flag's name, and its value after a space.
    expect(jobs.underscores?.['runs-on']).toBe('tale-ci-large');
    expect(jobs.spaced?.['runs-on']).toBe('tale-ci-large');
  });
});

describe('browserOneAtATime', () => {
  const source = (command: string) => `name: Checks
on:
  pull_request:
jobs:
  test-browser:
    runs-on: ubuntu-latest
    steps:
      - name: Inspect cached browser prerequisites
        run: bun scripts/ci-task-cache.ts test:browser
      - name: Run browser-mode component tests
        run: ${command}
`;
  const runsOf = (text: string): string[] =>
    (
      parse(text) as { jobs: { 'test-browser': { steps: { run: string }[] } } }
    ).jobs['test-browser'].steps.map((step) => step.run);

  test("runs the workspaces' browser projects one after the other, and says why", () => {
    const { text, report } = run(
      source('bunx turbo run test:browser --output-logs=errors-only'),
      [browserOneAtATime],
    );
    expect(runsOf(text)).toEqual([
      'bun scripts/ci-task-cache.ts test:browser',
      'bunx turbo run test:browser --concurrency=1 --output-logs=errors-only',
    ]);
    expect(text).toContain('# One workspace at a time');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'browser-concurrency',
    ]);
  });

  test('leaves a run that sets its own concurrency, and another task, alone', () => {
    for (const command of [
      'bunx turbo run test:browser --concurrency=2',
      'bunx turbo run test:browser-smoke',
    ]) {
      const { text, report } = run(source(command), [browserOneAtATime]);
      expect(runsOf(text)[1]).toBe(command);
      expect(report.changes).toEqual([]);
    }
  });
});

describe('browserLocale', () => {
  const source = (env: string) => `
jobs:
  test-browser:
    runs-on: ubuntu-latest
    steps:
      - name: Run browser-mode component tests${env}
        run: bunx turbo run test:browser --output-logs=errors-only
`;
  const envOf = (text: string): Record<string, string> | undefined =>
    (
      parse(text) as {
        jobs: { 'test-browser': { steps: { env?: Record<string, string> }[] } };
      }
    ).jobs['test-browser'].steps[0]?.env;

  test('gives the browser run a real locale, and says why', () => {
    const { text, report } = run(source(''), [browserLocale]);
    expect(envOf(text)).toEqual({ LANG: 'en_US.UTF-8' });
    expect(text).toContain('# A lane job starts with no LANG');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'browser-locale',
    ]);
  });

  test('adds to an env the step has, and keeps a locale it names', () => {
    const { text } = run(source('\n        env:\n          CI: "1"'), [
      browserLocale,
    ]);
    expect(envOf(text)).toEqual({ CI: '1', LANG: 'en_US.UTF-8' });
    const kept = run(source('\n        env:\n          LANG: de_CH.UTF-8'), [
      browserLocale,
    ]);
    expect(envOf(kept.text)).toEqual({ LANG: 'de_CH.UTF-8' });
    expect(kept.report.changes).toEqual([]);
  });
});

describe('typecheckFewAtOnce', () => {
  const source = (command: string) => `
jobs:
  typecheck:
    runs-on: ubuntu-latest
    steps:
      - name: Run TypeScript type check
        run: ${command}
`;

  test('runs the type checks two at a time, and says why', () => {
    const { text, report } = run(
      source('bunx turbo run typecheck --summarize'),
      [typecheckFewAtOnce],
    );
    expect(text).toContain(
      'run: bunx turbo run typecheck --concurrency=2 --summarize',
    );
    expect(text).toContain("# The lane's machine has 12 GiB");
    expect(report.changes.map((change) => change.rule)).toEqual([
      'typecheck-concurrency',
    ]);
  });

  test('keeps a concurrency the command names', () => {
    const { report } = run(source('bunx turbo run typecheck --concurrency=1'), [
      typecheckFewAtOnce,
    ]);
    expect(report.changes).toEqual([]);
  });
});

describe('browserRetries', () => {
  const source = (command: string) => `
jobs:
  test-browser:
    runs-on: ubuntu-latest
    steps:
      - name: Run browser-mode component tests
        run: ${command}
`;

  test("retries a failed browser test twice, after turbo's own flags", () => {
    const { text, report } = run(
      source('bunx turbo run test:browser --concurrency=1 --summarize'),
      [browserRetries],
    );
    expect(text).toContain(
      'run: bunx turbo run test:browser --concurrency=1 --summarize -- --retry=2',
    );
    expect(report.changes.map((change) => change.rule)).toEqual([
      'browser-retries',
    ]);
  });

  test('keeps a retry the command names, and leaves other runs', () => {
    expect(
      run(source('bunx turbo run test:browser -- --retry=1'), [browserRetries])
        .report.changes,
    ).toEqual([]);
    expect(
      run(source('bunx turbo run test:ui'), [browserRetries]).report.changes,
    ).toEqual([]);
  });
});

describe('summaryUploadBestEffort', () => {
  const source = (name: string) => `
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - name: Upload
        if: always()
        uses: actions/upload-artifact@v5
        with:
          name: ${name}
          path: x
`;

  test('lets the Turbo summary upload fail without failing the job', () => {
    const { text, report } = run(source('turbo-lint-1-1'), [
      summaryUploadBestEffort,
    ]);
    expect(text).toContain('continue-on-error: true');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'summary-upload-best-effort',
    ]);
  });

  test('keeps every other upload as it is', () => {
    expect(
      run(source('coverage'), [summaryUploadBestEffort]).report.changes,
    ).toEqual([]);
  });
});

describe('lintLinksBase', () => {
  const SOURCE = `name: Checks
on:
  pull_request:
jobs:
  format:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@${SHA} # v6
        with:
          persist-credentials: false
          # lint:links compares a change with HEAD^1 (a pull request's merge
          # commit has the base branch as its first parent).
          fetch-depth: 2
      - name: Refuse links that do not land
        run: bun run lint:links
`;

  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });

  /** A repository with the commits a Forgejo run sees: main, and a branch of two commits off it. */
  function repository() {
    const root = mkdtempSync(join(tmpdir(), 'forgejo-port-links-'));
    roots.push(root);
    const config = join(root, 'gitconfig');
    writeFileSync(config, '');
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !name.startsWith('GIT_'),
        ),
      ),
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const work = join(root, 'work');
    const git = (...args: string[]): string => {
      const result = spawnSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=f@example.invalid',
          ...args,
        ],
        { cwd: work, env, encoding: 'utf8' },
      );
      if (result.status !== 0)
        throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout.trim();
    };
    spawnSync('git', ['init', '--quiet', '--initial-branch', 'main', work], {
      env,
    });
    const commit = (name: string): string => {
      writeFileSync(join(work, name), `${name}\n`);
      git('add', '--all');
      git('commit', '--quiet', '-m', name);
      return git('rev-parse', 'HEAD');
    };
    return { work, env, git, commit };
  }

  test('compares a pull request with the merge base with the branch it targets, with the history to find it', () => {
    const { text, report } = run(SOURCE, [lintLinksBase], 'checks.yml');
    expect(text).toContain('fetch-depth: 0');
    expect(text).not.toContain('fetch-depth: 2');
    expect(text).not.toContain('compares a change with HEAD^1');
    expect(text).toContain('if [ "$GITHUB_EVENT_NAME" = pull_request ]; then');
    expect(text).toContain('git merge-base HEAD "origin/$GITHUB_BASE_REF"');
    expect(text).not.toContain('origin/main');
    expect(text).toContain('LINT_LINKS_BASE="$base" bun run lint:links');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'lint-links-base',
    ]);
  });

  /** What the step runs, with lint:links itself replaced by what it would be given. */
  function probe(): string {
    const { text } = run(SOURCE, [lintLinksBase], 'checks.yml');
    const steps = (
      parse(text) as { jobs: { format: { steps: { run?: string }[] } } }
    ).jobs.format.steps;
    const script = steps[1]?.run ?? '';
    const probed = script.replace(
      'bun run lint:links',
      `sh -c 'printf %s "$LINT_LINKS_BASE"'`,
    );
    expect(probed).not.toBe(script);
    return probed;
  }

  test('gives a pull request of two commits the commit it branched from', () => {
    const { work, env, git, commit } = repository();
    const main = commit('main.txt');
    git('update-ref', 'refs/remotes/origin/main', main);
    git('checkout', '--quiet', '-b', 'change');
    const first = commit('first.txt');
    commit('second.txt');
    const result = spawnSync('bash', ['-e', '-c', probe()], {
      cwd: work,
      env: {
        ...env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    // `HEAD^1` is the first commit, which hides what that commit retired.
    expect(git('rev-parse', 'HEAD^1')).toBe(first);
    expect(result.stdout).toBe(main);
  });

  test('gives a pull request into a release line the commit it branched from on that line, not on main', () => {
    const { work, env, git, commit } = repository();
    const main = commit('main.txt');
    git('update-ref', 'refs/remotes/origin/main', main);
    git('checkout', '--quiet', '-b', 'line');
    const line = commit('feature.txt');
    git('update-ref', 'refs/remotes/origin/release/0.6', line);
    git('checkout', '--quiet', '-b', 'change');
    commit('first.txt');
    commit('second.txt');
    const result = spawnSync('bash', ['-e', '-c', probe()], {
      cwd: work,
      env: {
        ...env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'release/0.6',
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    // The merge base with main would hand the line's own commit to the change.
    expect(git('merge-base', 'HEAD', 'origin/main')).toBe(main);
    expect(result.stdout).toBe(line);
  });

  test('gives a push to main the commit before it, as GitHub does', () => {
    const { work, env, git, commit } = repository();
    const before = commit('main.txt');
    const pushed = commit('retires-a-page.txt');
    git('update-ref', 'refs/remotes/origin/main', pushed);
    const result = spawnSync('bash', ['-e', '-c', probe()], {
      cwd: work,
      env: { ...env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    // The merge base of main with itself is the pushed commit, which retires nothing.
    expect(git('merge-base', 'HEAD', 'origin/main')).toBe(pushed);
    expect(result.stdout).toBe(before);
  });

  test('fails the step when there is no base to compare with', () => {
    const { text } = run(SOURCE, [lintLinksBase], 'checks.yml');
    const script =
      (parse(text) as { jobs: { format: { steps: { run?: string }[] } } }).jobs
        .format.steps[1]?.run ?? '';
    const { work, env, commit } = repository();
    commit('main.txt');
    // A pull request without its base branch to branch from, one that names no
    // base branch, and a push without a commit before it.
    for (const [event, base] of [
      ['pull_request', 'main'],
      ['pull_request', ''],
      ['push', ''],
    ] as const) {
      const result = spawnSync(
        'bash',
        ['-e', '-c', script.replace('bun run lint:links', 'echo ran')],
        {
          cwd: work,
          env: { ...env, GITHUB_EVENT_NAME: event, GITHUB_BASE_REF: base },
          encoding: 'utf8',
        },
      );
      expect(result.status, `${event} ${base}`).not.toBe(0);
      expect(result.stdout, `${event} ${base}`).not.toContain('ran');
    }
  });

  test('adds the history and the base where the checkout has no inputs, and says when the step is gone', () => {
    const bare = run(
      SOURCE.replace(/ {8}with:[\s\S]*?fetch-depth: 2\n/, ''),
      [lintLinksBase],
      'checks.yml',
    );
    expect(bare.text).toContain('fetch-depth: 0');
    const gone = run(
      SOURCE.replace('bun run lint:links', 'bun run lint:conflicts'),
      [lintLinksBase],
      'checks.yml',
    );
    expect(gone.report.warnings.map((warning) => warning.rule)).toEqual([
      'anchor',
    ]);
    expect(run(SOURCE, [lintLinksBase], 'other.yml').text).toContain(
      'fetch-depth: 2',
    );
  });
});

describe('publishRemote', () => {
  test('pushes to the Forgejo repository and prints the GitHub spec', () => {
    const { text } = run(
      `name: Publish
on:
  workflow_dispatch:
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: |
          REMOTE="https://x-access-token:\${GITHUB_TOKEN}@github.com/\${GITHUB_REPOSITORY}.git"
          echo "github:\${GITHUB_REPOSITORY}#dist/ui"
`,
      [publishRemote],
      'publish-packages.yml',
    );
    expect(text).toContain(
      '@${GITHUB_SERVER_URL#https://}/${GITHUB_REPOSITORY}.git',
    );
    expect(text).toContain('github:tale-project/tale#dist/ui');
    expect(text).not.toContain('github.com');
  });

  test('warns twice when both anchors are gone', () => {
    const { report } = run(
      `name: P\non:\n  push:\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`,
      [publishRemote],
      'publish-packages.yml',
    );
    expect(report.warnings).toHaveLength(2);
  });
});

describe('publishOnTag', () => {
  const PUBLISH = `name: Publish packages
on:
  push:
    branches:
      - main
    paths:
      - 'packages/ui/**'
  workflow_dispatch:
    inputs:
      release_tag:
        required: false
        type: string
jobs:
  publish:
    name: Publish
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@${SHA}
        with:
          persist-credentials: false
      - name: Resolve snapshot tag
        id: tag
        env:
          REF: \${{ github.ref }}
          RELEASE_TAG: \${{ inputs.release_tag }}
          SOURCE_SHA: \${{ inputs.source_sha }}
        run: echo "$REF"
`;

  test("a release tag pins the snapshots from main's tooling and the tag's commit", () => {
    const { text, report } = run(
      PUBLISH,
      [publishOnTag],
      'publish-packages.yml',
    );
    // the branch and path filters still hold for main; a tag is matched on its own
    expect(text).toContain("tags: ['v*.*.*']");
    expect(text).toContain(
      '# A release tag pins the snapshot of its own commit.',
    );
    expect(text).toContain(
      "ref: ${{ startsWith(github.ref, 'refs/tags/') && 'main' || '' }}",
    );
    expect(text).toContain(
      "REF: ${{ startsWith(github.ref, 'refs/tags/') && 'refs/heads/main' || github.ref }}",
    );
    expect(text).toContain(
      "RELEASE_TAG: ${{ inputs.release_tag || startsWith(github.ref, 'refs/tags/') && github.ref_name || '' }}",
    );
    expect(text).toContain(
      "SOURCE_SHA: ${{ inputs.source_sha || startsWith(github.ref, 'refs/tags/') && github.sha || '' }}",
    );
    expect(report.changes.map((change) => change.rule)).toEqual([
      'publish-on-tag',
    ]);
  });

  test('says when the publisher is not the one it knows, and leaves it alone', () => {
    const odd = PUBLISH.replace(
      'REF: ${{ github.ref }}',
      'REF: refs/heads/main',
    );
    const { text, report } = run(odd, [publishOnTag], 'publish-packages.yml');
    expect(text).not.toContain('tags:');
    expect(report.warnings.map((warning) => warning.rule)).toEqual(['anchor']);
    expect(run(PUBLISH, [publishOnTag], 'other.yml').text).not.toContain(
      'tags:',
    );
  });
});

describe('small text rules', () => {
  test('run URLs use the run number', () => {
    const { text } = run(
      `name: B\non:\n  push:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}\n`,
      [runUrls],
    );
    expect(text).toContain('/actions/runs/${{ github.run_number }}');
  });

  test('a build that feeds the release feed takes a GitHub token, a publisher keeps the job token', () => {
    const source = `name: B
on:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: bunx turbo run build
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
      - run: bun publish.ts
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
    const { text } = run(source, [githubApiToken('CI_GITHUB_TOKEN')]);
    expect(text).toContain('GITHUB_TOKEN: ${{ secrets.CI_GITHUB_TOKEN }}');
    expect(text.match(/secrets\.GITHUB_TOKEN/g)).toHaveLength(1);
  });

  test("with no GitHub token to hand, a build keeps the committed release snapshot and empties Forgejo's job token, a publisher keeps the job token", () => {
    const source = `name: B
on:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: bunx turbo run build
        env:
          # fetch-releases calls api.github.com, so hand it the workflow token.
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
      - run: bunx turbo run test
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          CI: 'true'
      - run: bun publish.ts
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
    const { text, report } = run(source, [githubApiToken(undefined)]);
    const steps = (
      parse(text) as {
        jobs: { build: { steps: { env?: Record<string, string> }[] } };
      }
    ).jobs.build.steps;
    // Forgejo's runner puts the job token in every step's GITHUB_TOKEN; only the step's
    // own env comes after it, so the step empties it rather than leaving it out.
    expect(steps[0]?.env).toEqual({
      GITHUB_TOKEN: '',
      TALE_RELEASES_SNAPSHOT: 'committed',
    });
    expect(steps[1]?.env).toEqual({
      GITHUB_TOKEN: '',
      CI: 'true',
      TALE_RELEASES_SNAPSHOT: 'committed',
    });
    expect(steps[2]?.env).toEqual({
      GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
    });
    expect(text).toContain("GITHUB_TOKEN: ''");
    expect(text).not.toContain('hand it the workflow token');
    expect(text.match(/GitHub\n\s*# refuses it: emptied here/g)).toHaveLength(
      2,
    );
    expect(text).not.toContain('CI_GITHUB_TOKEN');
    expect(report.changes.map((change) => change.rule)).toEqual([
      'github-api-token',
      'github-api-token',
    ]);
  });

  test('a workflow names its own copy, and moved paths are written once', () => {
    const { text } = run(
      `name: P\non:\n  push:\n    paths:\n      - '.github/workflows/w.yml'\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash .github/scripts/x.sh\n`,
      [
        ownPath,
        movePaths([
          { from: '.github/scripts/x.sh', to: '.forgejo/scripts/x.sh' },
        ]),
      ],
    );
    expect(text).toContain("'.forgejo/workflows/w.yml'");
    expect(text).toContain('bash .forgejo/scripts/x.sh');
  });
});

describe('buildCache', () => {
  const BUILD = `name: Build
on:
  push:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/build-push-action@${SHA}
        with:
          cache-from: |
            type=gha,scope=\${{ matrix.service }}
            type=registry,ref=\${{ env.REGISTRY }}/\${{ github.repository }}/tale-\${{ matrix.service }}-buildcache:amd64
          cache-to: \${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('type=gha,scope={0},mode=max,ghtoken={1},repository={2}', matrix.service, secrets.GITHUB_TOKEN, github.repository) || '' }}
      - uses: docker/bake-action@${SHA}
        with:
          set: |
            *.cache-from=type=gha,scope=web
            \${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('*.cache-to=type=gha,scope=web,mode=max,ghtoken={0},repository={1}', secrets.GITHUB_TOKEN, github.repository) || '' }}
          provenance: false
      - uses: docker/build-push-action@${SHA}
        with:
          cache-from: type=gha,scope=db
`;

  test('keeps the registry cache the build already reads and writes it from main only', () => {
    const { text } = run(BUILD, [buildCache]);
    expect(text).not.toContain('type=gha');
    expect(text).toContain(
      'type=registry,ref=${{ env.REGISTRY }}/${{ github.repository }}/tale-${{ matrix.service }}-buildcache:amd64',
    );
    expect(text).toContain(
      "cache-to: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('type=registry,ref={0}/{1}/tale-{2}-buildcache:amd64,mode=max,ignore-error=true,compression=zstd', env.REGISTRY, github.repository, matrix.service) || '' }}",
    );
  });

  test('builds the site images and the database image without a layer cache', () => {
    const { text } = run(BUILD, [buildCache]);
    expect(text).not.toContain('scope=web');
    expect(text).not.toContain('scope=db');
    expect(text).toContain('provenance: false');
    expect(text).not.toMatch(/set:\s*\n\s*\n/);
  });
});
