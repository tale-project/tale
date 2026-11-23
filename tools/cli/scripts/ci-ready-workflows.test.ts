import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants, runInNewContext } from 'node:vm';

import picomatch from 'picomatch';
import { parse } from 'yaml';

import * as edge from '../src/lib/deployment/runtime-edge';
import {
  BUILD_FILTERS,
  CI_CONTEXTS,
  CI_JOBS,
  CLI_INCUS_PARKED,
  E2E_SERVICES,
  COMPOSE_SERVICES,
} from './ci-ready';
import { CANDIDATE_JOBS, IMAGE_SERVICES } from './release-candidate-gate';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const checkout = 'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd';
const scopeFiles = [
  '.github/actions/ci-scope/action.yml',
  '.github/ci-scope.yml',
  'tools/cli/scripts/ci-ready.ts',
];
const readyFiles = [
  '.github/actions/ci-ready/action.yml',
  'tools/cli/scripts/ci-ready.ts',
];
/** The CLI's module that names the Traefik edge's marker and the managed
 * runtime's refusal of it, which the CLI Incus E2E's PR scope imports. */
const edgeModule = 'tools/cli/src/lib/deployment/runtime-edge.ts';
/** What that PR scope checks out: its policy, the module and the marker. */
const parkingFiles = [...scopeFiles, edgeModule, edge.TRAEFIK_EDGE_MARKER];
const sparseInputs = (files: string[]) => ({
  'persist-credentials': false,
  'sparse-checkout': files.map((file) => `/${file}`).join('\n') + '\n',
  'sparse-checkout-cone-mode': false,
});
type Step = {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  name: string;
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps?: Step[];
  strategy?: { matrix: Record<string, unknown> };
  'continue-on-error'?: boolean;
};
type Workflow = {
  on: Record<
    string,
    {
      branches?: string[];
      'branches-ignore'?: string[];
      paths?: string[];
      types?: string[];
    } | null
  >;
  jobs: Record<string, Job>;
};
const yaml = async (relative: string) =>
  parse(await readFile(`${root}/${relative}`, 'utf8'));
const workflow = async (stem: string): Promise<Workflow> =>
  yaml(`.github/workflows/${stem}.yml`);
const actions = async (name: string): Promise<Step[]> =>
  (await yaml(`.github/actions/${name}/action.yml`)).runs.steps;

describe('nine complete native merge gates', () => {
  test('unique direct contexts cover every actual job, including explicit event-only lanes', async () => {
    const names: string[] = [];
    for (const [stem, expected] of Object.entries(CI_JOBS)) {
      const file = await workflow(stem);
      const gate = file.jobs['ci-ready']!;
      expect(gate.name).toBe(CI_CONTEXTS[stem as keyof typeof CI_CONTEXTS]);
      expect(gate.name).toMatch(
        /^CI ready \((Checks|Commitlint|SAST|Security|CLI|E2E|Build|Sandbox Incus E2E|CLI Incus E2E)\)$/,
      );
      names.push(gate.name);
      expect(gate.if).toBe("always() && github.event_name == 'pull_request'");
      expect([gate.needs].flat().toSorted()).toEqual(
        Object.keys(file.jobs)
          .filter((id) => id !== 'ci-ready')
          .toSorted(),
      );
      expect([gate.needs].flat().toSorted()).toEqual([...expected].toSorted());
      expect(gate.permissions).toEqual({ contents: 'read' });
      expect(gate.steps?.map((step) => step.uses)).toEqual([
        expect.stringMatching(/^actions\/checkout@/),
        './.github/actions/ci-ready',
      ]);
      expect(gate.steps?.[0]?.uses).toBe(checkout);
      expect(gate.steps?.[0]?.with).toEqual(sparseInputs(readyFiles));
      expect(gate.steps?.[1]?.with).toEqual({
        workflow: stem,
        jobs: '${{ toJSON(needs) }}',
      });
      expect(file.on.pull_request?.paths).toBeUndefined();
      expect(file.on.pull_request?.types).toContain('ready_for_review');
      if (stem === 'sandbox-incus-e2e' || stem === 'cli-incus-e2e') {
        // No release workflow: a release candidate never runs it.
        expect(CANDIDATE_JOBS[stem]).toBeUndefined();
        expect(file.jobs['candidate-gate']).toBeUndefined();
      } else {
        expect(file.jobs['candidate-gate']!.needs).toEqual(
          expect.arrayContaining(CANDIDATE_JOBS[stem]!.ids),
        );
        expect([file.jobs['candidate-gate']!.needs].flat()).not.toContain(
          'ci-ready',
        );
        expect([file.jobs['candidate-gate']!.needs].flat()).not.toContain(
          'pr-scope',
        );
      }
      for (const job of Object.values(file.jobs))
        expect([undefined, false]).toContain(job['continue-on-error']);
    }
    expect(new Set(names).size).toBe(9);
    const observed: string[] = [];
    for (const file of await readdir(`${root}/.github/workflows`)) {
      if (!/\.ya?ml$/.test(file)) continue;
      const source = (await yaml(`.github/workflows/${file}`)) as Workflow;
      for (const job of Object.values(source.jobs)) {
        if (names.includes(job.name)) observed.push(job.name);
      }
    }
    expect(observed.toSorted()).toEqual(names.toSorted());
    const turbo = JSON.parse(
      await readFile(`${root}/tools/cli/turbo.json`, 'utf8'),
    );
    expect(turbo.tasks.test.inputs).toEqual(
      expect.arrayContaining([
        '$TURBO_ROOT$/.github/workflows/*.yml',
        '$TURBO_ROOT$/.github/workflows/*.yaml',
      ]),
    );
    const body = await readFile(
      `${root}/.github/actions/ci-ready/action.yml`,
      'utf8',
    );
    expect(body).not.toMatch(
      /setup-turbo|bun install|npm install|gh api|github\.rest|setInterval|setTimeout/,
    );
    expect(body).toContain('process.env.GITHUB_RUN_ATTEMPT');
    expect(body).toContain('context.sha');
    expect(body).toContain('core.setFailed');
  });

  test('a pull request into main or a release line starts all nine, and a push starts them on main alone', async () => {
    for (const stem of Object.keys(CI_JOBS)) {
      const triggers = (await workflow(stem)).on;
      expect(triggers.pull_request?.['branches-ignore'], stem).toBeUndefined();
      // CLI and SAST start for a pull request into any branch.
      if (stem === 'cli' || stem === 'sast')
        expect(triggers.pull_request?.branches, stem).toBeUndefined();
      else
        expect(triggers.pull_request?.branches, stem).toEqual([
          'main',
          'release/**',
        ]);
      if (triggers.push) expect(triggers.push.branches, stem).toEqual(['main']);
    }
  });

  test('scope, readiness and commit ranges compare a pull request with its own base, never with main', async () => {
    // A pull request into release/0.6 is scoped and judged against
    // release/0.6: nothing on these paths may name main.
    const main = /(?<![.\w])main\b|default_branch/;
    for (const file of [
      '.github/actions/ci-scope/action.yml',
      '.github/actions/ci-ready/action.yml',
      'tools/cli/scripts/ci-ready.ts',
    ])
      expect(await readFile(`${root}/${file}`, 'utf8'), file).not.toMatch(main);
    let jobs = 0;
    for (const stem of Object.keys(CI_JOBS)) {
      for (const [id, job] of Object.entries((await workflow(stem)).jobs)) {
        const uses = job.steps?.map((step) => step.uses) ?? [];
        if (
          !uses.includes('./.github/actions/ci-scope') &&
          !uses.includes('./.github/actions/ci-ready')
        )
          continue;
        jobs++;
        expect(JSON.stringify(job), `${stem} ${id}`).not.toMatch(main);
      }
    }
    // Six PR scopes, Checks' integration scope and nine verdicts.
    expect(jobs).toBe(16);
    const commitlint = (await workflow('commitlint')).jobs.commitlint!.steps!;
    expect(
      commitlint.find((step) => step.name === 'Run commitlint')?.env?.PR_BASE,
    ).toBe('${{ github.event.pull_request.base.sha }}');
  });

  test('all current native matrix legs and fork dispositions survive', async () => {
    const build = await workflow('build');
    expect(build.jobs.build!.strategy?.matrix.service).toEqual(IMAGE_SERVICES);
    expect<readonly string[]>(COMPOSE_SERVICES).toEqual(IMAGE_SERVICES);
    const checks = await workflow('checks');
    expect(checks.jobs['test-platform-shards']!.strategy?.matrix.shard).toEqual(
      [1, 2],
    );
    expect(checks.jobs.test!.needs).toEqual([
      'candidate-source',
      'test-platform-shards',
      'test-workspaces',
    ]);
    expect(checks.jobs['test-ui-shards']!.strategy?.matrix.shard).toEqual([
      1, 2, 3, 4,
    ]);
    expect(checks.jobs['test-ui']!.needs).toContain('test-ui-shards');
    const e2e = await workflow('e2e');
    expect(e2e.jobs.e2e!.strategy?.matrix.shard).toEqual(
      Array.from({ length: 4 }, (_, i) => i + 1),
    );
    expect(e2e.jobs['static-sites']!.strategy?.matrix.service).toBe(
      '${{ fromJSON(needs.scope.outputs.static_services) }}',
    );
    expect(e2e.jobs.scope!.name).toBe('E2E scope');
    const cli = await workflow('cli');
    expect(
      (cli.jobs.build!.strategy!.matrix.include as { platform: string }[]).map(
        (leg) => leg.platform,
      ),
    ).toEqual(['linux', 'linux-arm64', 'macos', 'macos-x64', 'windows']);
    for (const id of ['smoke-test', 'image-validate']) {
      expect(build.jobs[id]!.if).toContain(
        'github.event.pull_request.head.repo.fork != true',
      );
      expect(build.jobs[`${id}-fork`]!.if).toContain(
        'github.event.pull_request.head.repo.fork == true',
      );
    }
    expect(cli.jobs.release!.if).toContain(
      "github.event_name == 'workflow_dispatch'",
    );
  });

  test('E2E exports the frozen discovery into the existing native scope producer', async () => {
    const file = await workflow('e2e');
    const scope = file.jobs.scope!;
    expect(
      scope.steps?.some((step) => step.uses?.startsWith('dorny/paths-filter')),
    ).toBe(false);
    const decide = scope.steps?.find((step) => step.id === 'decide');
    expect(E2E_SERVICES).toEqual([
      'platform',
      'web',
      'docs',
      'session-manager',
    ]);
    expect(decide?.env).toEqual({
      EVENT_NAME: '${{ github.event_name }}',
      ...Object.fromEntries(
        E2E_SERVICES.map((name) => [
          name.replaceAll('-', '_').toUpperCase(),
          '${{ needs.pr-scope.outputs.' + name + ' }}',
        ]),
      ),
    });
    for (const id of ['build', 'static-sites']) {
      expect([file.jobs[id]!.needs].flat()).toContain('scope');
      expect(file.jobs[id]!.if).toContain("needs.scope.result == 'success'");
    }
    expect([file.jobs.e2e!.needs].flat()).toContain('build');
  });

  test('scope lifts the existing PR path policy without changing push filters', async () => {
    const filters = (await yaml('.github/ci-scope.yml')) as Record<
      string,
      string[]
    >;
    for (const stem of ['build', 'cli', 'security']) {
      const file = await workflow(stem);
      expect(filters[stem]).toEqual(file.on.push?.paths ?? []);
    }
    expect(filters.e2e).toEqual([
      'services/platform/**',
      'services/web/**',
      'services/docs/**',
      'services/session-manager/**',
      'packages/**',
      'configs/platform/**',
      'services/sandbox-runtime/daemon/**',
      'tools/cli/**',
      'scripts/**',
      'compose*.yml',
      'docs/**',
      'patches/**',
      '.github/workflows/e2e.yml',
      '.github/actions/setup-turbo/**',
      'package.json',
      'bun.lock',
      'bunfig.toml',
      'turbo.json',
      'tsconfig*.json',
    ]);
    expect(filters.all).toEqual(['**']);
    expect(filters.guard).toContain('.github/ci-scope.yml');
    expect(filters.guard).toContain('.github/actions/ci-scope/**');
    expect(filters.guard).toContain('tools/cli/scripts/ci-ready.ts');
    for (const stem of ['build', 'cli', 'security', 'e2e']) {
      const file = await workflow(stem);
      const scope = file.jobs['pr-scope']!;
      expect(scope.if).toBe("github.event_name == 'pull_request'");
      expect(scope.permissions).toEqual({
        contents: 'read',
        'pull-requests': 'read',
      });
      expect(scope.steps?.[0]?.uses).toBe(checkout);
      expect(scope.steps?.[0]?.with).toEqual(sparseInputs(scopeFiles));
      expect(scope.steps?.find((step) => step.id === 'scope')?.with).toEqual({
        filter: stem,
      });
      const roots = {
        build: ['changes'],
        cli: ['prepare', 'build'],
        security: ['bun-audit', 'trivy-fs'],
        e2e: ['scope'],
      }[stem]!;
      for (const id of roots) {
        expect([file.jobs[id]!.needs].flat()).toContain('pr-scope');
        expect(file.jobs[id]!.if).toContain(
          "needs.pr-scope.result == 'success' && needs.pr-scope.outputs.run == 'true'",
        );
      }
    }
    const checks = await workflow('checks');
    const integrationCheckout = checks.jobs['integration-scope']?.steps?.find(
      (step) => step.uses === checkout,
    );
    expect(integrationCheckout?.if).toBe("github.event_name == 'pull_request'");
    expect(integrationCheckout?.with).toEqual({
      ref: '${{ needs.candidate-source.outputs.candidate_sha }}',
      ...sparseInputs(scopeFiles),
    });
    expect(
      checks.jobs['integration-scope']?.steps?.find(
        (step) => step.id === 'decide',
      )?.uses,
    ).toBe('./.github/actions/ci-scope');
    for (const unit of ['tools/cli', 'services/platform']) {
      const turbo = await yaml(`${unit}/turbo.json`);
      expect(turbo.tasks.test.inputs).toContain(
        '$TURBO_ROOT$/.github/ci-scope.yml',
      );
    }
  });
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const pr = () => ({
  number: 1,
  base: { sha: A },
  head: { sha: B },
  changed_files: 2,
});
async function execute(
  step: Step,
  payload: unknown,
  eventName: string,
  env: Record<string, string>,
  answer: unknown,
  workspace = root,
  coreOverrides: Record<string, unknown> = {},
) {
  const outputs: Record<string, string> = {};
  let calls = 0;
  // Execute repository-owned action source with fixture API/environment objects.
  await runInNewContext(
    `(async () => { ${step.with?.script} })()`,
    {
      core: {
        setOutput: (name: string, value: string) => {
          outputs[name] = value;
        },
        info: () => {},
        ...coreOverrides,
      },
      github: {
        rest: {
          pulls: {
            get: async () => {
              calls++;
              if (answer instanceof Error) throw answer;
              return { data: answer };
            },
          },
        },
      },
      context: {
        eventName,
        payload,
        repo: { owner: 'test', repo: 'test' },
        sha: B,
        runId: 1,
      },
      require: (specifier: string) => {
        if (specifier === 'node:url') return { pathToFileURL };
        if (specifier === 'node:fs') return { existsSync, lstatSync };
        throw new Error('Unexpected require');
      },
      process: { env: { GITHUB_WORKSPACE: workspace, ...env } },
    },
    {
      timeout: 1000,
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    },
  );
  return { outputs, calls };
}

// Use native Node as well as Bun's VM: the pinned github-script runtime must
// resolve the sparse TypeScript module without a package manifest or install.
function executeNative(
  step: Step,
  workspace: string,
  env: Record<string, string>,
  answer: unknown = pr(),
) {
  const script = `
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
Object.assign(process.env, input.env, { GITHUB_WORKSPACE: process.cwd() });
const outputs = {}, failures = [], notices = [];
let calls = 0;
const summary = {};
for (const name of ['addHeading', 'addRaw', 'addTable', 'addList']) summary[name] = () => summary;
summary.write = async () => {};
const core = { summary, info: () => {}, notice: message => notices.push(message), setOutput: (name, value) => { outputs[name] = value; }, setFailed: message => failures.push(message) };
const github = { rest: { pulls: { get: async () => { calls++; return { data: input.answer }; } } } };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
new AsyncFunction('core', 'github', 'context', 'require', input.script)(core, github, input.context, require)
  .then(() => process.stdout.write(JSON.stringify({ outputs, failures, calls, notices })))
  .catch(error => { console.error(error); process.exitCode = 1; });
`;
  const result = spawnSync('node', ['--input-type=commonjs', '-e', script], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 10_000,
    input: JSON.stringify({
      script: step.with?.script,
      env,
      answer,
      context: {
        eventName: 'pull_request',
        sha: B,
        runId: 1,
        repo: { owner: 'test', repo: 'test' },
        payload: {
          pull_request: {
            ...pr(),
            draft: false,
            head: { sha: B, repo: { fork: false } },
          },
        },
      },
    }),
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    outputs: Record<string, string>;
    failures: string[];
    calls: number;
    notices: string[];
  };
}

async function sparseFixture(
  checkoutStep: Step,
  files: string[],
  verify: (workspace: string) => Promise<void>,
  // Files of the fixture's revision beside the scope and readiness sources,
  // with their contents.
  revision: Record<string, string> = {},
) {
  const workspace = await mkdtemp(join(tmpdir(), 'tale-ci-sparse-'));
  try {
    const sources = [
      ...new Set([...scopeFiles, ...readyFiles, ...Object.keys(revision)]),
    ];
    const excluded = [
      'README.md',
      'package.json',
      'node_modules/synthetic/index.js',
      '.github/actions/ci-scope/sibling.yml',
      '.github/actions/ci-ready/sibling.yml',
      'tools/cli/scripts/sibling.ts',
      'tools/cli/src/lib/deployment/runtime-model.ts',
      'services/proxy/render/sibling.js',
      ...sources.map((file) => `nested/${file}`),
    ];
    for (const file of [...sources, ...excluded]) {
      await mkdir(join(workspace, dirname(file)), { recursive: true });
      await writeFile(
        join(workspace, file),
        Object.hasOwn(revision, file)
          ? revision[file]!
          : sources.includes(file)
            ? await readFile(join(root, file))
            : 'not needed by scope or readiness\n',
      );
    }
    const git = (args: string[], input?: string) => {
      const result = spawnSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', timeout: 10_000, input },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    git(['init', '--quiet']);
    git(['add', '.']);
    git([
      '-c',
      'user.name=CI sparse fixture',
      '-c',
      'user.email=ci-sparse-fixture@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ]);
    git(
      ['sparse-checkout', 'set', '--no-cone', '--stdin'],
      String(checkoutStep.with?.['sparse-checkout']),
    );
    expect(git(['config', 'core.sparseCheckoutCone']).trim()).toBe('false');
    expect(
      git(['ls-files', '-t'])
        .split('\n')
        .filter((line) => line.startsWith('H '))
        .map((line) => line.slice(2))
        .toSorted(),
    ).toEqual(files.toSorted());
    for (const file of [
      ...excluded,
      ...sources.filter((source) => !files.includes(source)),
    ])
      expect(await Bun.file(join(workspace, file)).exists(), file).toBe(false);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(
      new Bun.Transpiler({ loader: 'ts' }).scanImports(
        await readFile(
          join(workspace, 'tools/cli/scripts/ci-ready.ts'),
          'utf8',
        ),
      ),
    ).toEqual([]);
    await verify(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

describe('real non-cone scope and readiness checkouts', () => {
  test('three materialized scope files retain API discovery and all five policies', async () => {
    const checkoutStep = (await workflow('checks')).jobs[
      'integration-scope'
    ]!.steps!.find((step) => step.uses === checkout)!;
    await sparseFixture(checkoutStep, scopeFiles, async (workspace) => {
      const steps: Step[] = parse(
        await readFile(
          join(workspace, '.github/actions/ci-scope/action.yml'),
          'utf8',
        ),
      ).runs.steps;
      const filters = parse(
        await readFile(join(workspace, '.github/ci-scope.yml'), 'utf8'),
      );
      expect(steps[1]?.uses).toBe(
        'dorny/paths-filter@fbd0ab8f3e69293af611ebaee6363fc25e6d187d',
      );
      expect(steps[1]?.with).toEqual({
        filters: '.github/ci-scope.yml',
        'list-files': 'json',
      });
      const before = await execute(
        steps[0]!,
        { pull_request: pr() },
        'pull_request',
        {},
        pr(),
        workspace,
      );
      expect(before.calls).toBe(1);
      expect(before.outputs.full).toBe('false');
      expect(executeNative(steps[0]!, workspace, {})).toMatchObject(before);
      expect(JSON.parse(before.outputs.identity!)).toEqual({
        base: { sha: A },
        head: { sha: B },
        changed_files: 2,
      });
      for (const filter of [
        'integration',
        'build',
        'e2e',
        'cli',
        'security',
        'sandbox-incus',
        'cli-incus',
      ]) {
        expect(filters[filter].length).toBeGreaterThan(0);
        const env = {
          SCOPE_FILTER: filter,
          SCOPE_FULL: before.outputs.full!,
          SCOPE_BEFORE: before.outputs.identity!,
          SCOPE_TOUCHED: 'true',
          SCOPE_REQUIRED: 'false',
          SCOPE_GUARD: 'false',
          SCOPE_COUNT: '2',
          SCOPE_FILES: '["services/web/a.ts","README.md"]',
          SCOPE_ADDED: 'false',
          SCOPE_DELETED: 'false',
          ...Object.fromEntries(
            BUILD_FILTERS.map((name) => [
              `BUILD_${name.replaceAll('-', '_')}`,
              'false',
            ]),
          ),
          E2E_platform: 'false',
          E2E_web: 'true',
          E2E_docs: 'false',
          E2E_session_manager: 'false',
        };
        const result = await execute(
          steps[2]!,
          { pull_request: pr() },
          'pull_request',
          env,
          pr(),
          workspace,
        );
        expect(executeNative(steps[2]!, workspace, env)).toMatchObject(result);
        expect(result.calls).toBe(1);
        expect(result.outputs).toMatchObject({ run: 'true', full: 'false' });
        // This checkout holds neither the CLI's edge module nor the marker:
        // the CLI Incus lab is not parked.
        if (filter === 'cli-incus')
          expect(result.outputs).toMatchObject({
            required: 'false',
            parked: 'false',
          });
        else {
          expect(result.outputs.required).toBeUndefined();
          expect(result.outputs.parked).toBeUndefined();
        }
        if (filter === 'build')
          expect(result.outputs).toMatchObject({
            changes: '[]',
            ci_tests: 'false',
            storybook: 'false',
          });
        if (filter === 'e2e')
          expect(result.outputs).toMatchObject({
            platform: 'false',
            web: 'true',
            docs: 'false',
            'session-manager': 'false',
          });
      }
    });
  });

  test('two materialized readiness files execute the complete native verdict without dependencies', async () => {
    const checkoutStep = (await workflow('sast')).jobs['ci-ready']!.steps![0]!;
    await sparseFixture(checkoutStep, readyFiles, async (workspace) => {
      const step: Step = parse(
        await readFile(
          join(workspace, '.github/actions/ci-ready/action.yml'),
          'utf8',
        ),
      ).runs.steps[0];
      const headings: string[] = [];
      const raw: string[] = [];
      const failures: string[] = [];
      let writes = 0;
      const summary = {
        addHeading: (value: string) => {
          headings.push(value);
          return summary;
        },
        addRaw: (value: string) => {
          raw.push(value);
          return summary;
        },
        addTable: () => summary,
        addList: () => summary,
        write: async () => {
          writes++;
        },
      };
      const needs = {
        'candidate-source': { result: 'skipped' },
        sast: { result: 'success' },
        'candidate-gate': { result: 'skipped' },
      };
      const run = (nativeNeeds: unknown) =>
        execute(
          step,
          {
            pull_request: {
              ...pr(),
              draft: false,
              head: { sha: B, repo: { fork: false } },
            },
          },
          'pull_request',
          {
            CI_WORKFLOW: 'sast',
            CI_NEEDS: JSON.stringify(nativeNeeds),
            GITHUB_RUN_ATTEMPT: '2',
          },
          null,
          workspace,
          { summary, setFailed: (reason: string) => failures.push(reason) },
        );
      expect((await run(needs)).calls).toBe(0);
      expect(headings).toEqual(['CI readiness: passed']);
      expect(raw).toEqual([`Run 1, attempt 2, source ${B}\n`]);
      expect(failures).toEqual([]);
      const native = (nativeNeeds: unknown) =>
        executeNative(step, workspace, {
          CI_WORKFLOW: 'sast',
          CI_NEEDS: JSON.stringify(nativeNeeds),
          GITHUB_RUN_ATTEMPT: '2',
        });
      expect(native(needs)).toEqual({
        outputs: {},
        failures: [],
        calls: 0,
        notices: [],
      });
      expect(
        native({ ...needs, sast: { result: 'failure' } }).failures,
      ).toEqual(['sast: expected success, got failure']);
      expect(native({ sast: needs.sast }).failures).toEqual([
        'Native needs must cover every classified job exactly',
      ]);
      await run({ ...needs, sast: { result: 'failure' } });
      expect(failures).toEqual(['sast: expected success, got failure']);
      await run({
        'candidate-source': needs['candidate-source'],
        sast: needs.sast,
      });
      expect(failures.at(-1)).toBe(
        'Native needs must cover every classified job exactly',
      );
      expect(headings).toEqual([
        'CI readiness: passed',
        'CI readiness: held',
        'CI readiness: held',
      ]);
      expect(writes).toBe(3);
    });
  });
});

describe('actual scope action boundaries', () => {
  test('E2E service decisions use the same frozen identity and refuse incomplete discovery', async () => {
    const decide = (await actions('ci-scope'))[2]!;
    const env = {
      SCOPE_FILTER: 'e2e',
      SCOPE_FULL: 'false',
      SCOPE_BEFORE: JSON.stringify(pr()),
      SCOPE_TOUCHED: 'true',
      SCOPE_GUARD: 'false',
      SCOPE_COUNT: '2',
      SCOPE_FILES: '["services/web/a.ts","README.md"]',
      SCOPE_ADDED: 'false',
      SCOPE_DELETED: 'false',
      E2E_platform: 'false',
      E2E_web: 'true',
      E2E_docs: 'false',
      E2E_session_manager: 'false',
    };
    expect(
      (await execute(decide, { pull_request: pr() }, 'pull_request', env, pr()))
        .outputs,
    ).toEqual({
      platform: 'false',
      web: 'true',
      docs: 'false',
      'session-manager': 'false',
      run: 'true',
      full: 'false',
    });
    expect(
      (
        await execute(decide, { pull_request: pr() }, 'pull_request', env, {
          ...pr(),
          head: { sha: A },
        })
      ).outputs,
    ).toEqual({
      platform: 'true',
      web: 'true',
      docs: 'true',
      'session-manager': 'true',
      run: 'true',
      full: 'true',
    });
    for (const service of ['E2E_docs', 'E2E_session_manager'])
      await expect(
        execute(
          decide,
          { pull_request: pr() },
          'pull_request',
          { ...env, [service]: '' },
          pr(),
        ),
      ).rejects.toThrow();
    await expect(
      execute(
        decide,
        { pull_request: pr() },
        'pull_request',
        { ...env, SCOPE_COUNT: '1' },
        pr(),
      ),
    ).rejects.toThrow();
    expect(
      (
        await execute(
          decide,
          {},
          'schedule',
          { SCOPE_FILTER: 'e2e', SCOPE_FULL: 'true' },
          null,
        )
      ).outputs,
    ).toEqual({
      platform: 'true',
      web: 'true',
      docs: 'true',
      'session-manager': 'true',
      run: 'true',
      full: 'true',
    });
  });

  test('Build exports one validated immutable service decision and widens source movement', async () => {
    const decide = (await actions('ci-scope'))[2]!;
    const env = {
      SCOPE_FILTER: 'build',
      SCOPE_FULL: 'false',
      SCOPE_BEFORE: JSON.stringify(pr()),
      SCOPE_TOUCHED: 'true',
      SCOPE_GUARD: 'false',
      SCOPE_COUNT: '2',
      SCOPE_FILES: '["services/platform/a.ts","README.md"]',
      SCOPE_ADDED: 'false',
      SCOPE_DELETED: 'false',
      ...Object.fromEntries(
        BUILD_FILTERS.map((name) => [
          `BUILD_${name.replaceAll('-', '_')}`,
          name === 'platform' || name === 'ci_tests' ? 'true' : 'false',
        ]),
      ),
    };
    const result = await execute(
      decide,
      { pull_request: pr() },
      'pull_request',
      env,
      pr(),
    );
    expect(result.outputs).toEqual({
      changes: '["platform","ci_tests"]',
      ci_tests: 'true',
      storybook: 'false',
      run: 'true',
      full: 'false',
    });
    expect(result.calls).toBe(1);
    const shared = await execute(
      decide,
      { pull_request: pr() },
      'pull_request',
      { ...env, BUILD_image_inputs: 'true' },
      pr(),
    );
    expect(shared.calls).toBe(1);
    expect(shared.outputs).toEqual({
      changes: JSON.stringify(
        BUILD_FILTERS.filter((name) => name !== 'image_inputs'),
      ),
      ci_tests: 'true',
      storybook: 'true',
      run: 'true',
      full: 'false',
    });
    const moved = await execute(
      decide,
      { pull_request: pr() },
      'pull_request',
      env,
      { ...pr(), head: { sha: A } },
    );
    expect(JSON.parse(moved.outputs.changes!)).toEqual(
      BUILD_FILTERS.filter((name) => name !== 'image_inputs'),
    );
    expect(moved.outputs.full).toBe('true');
    await expect(
      execute(
        decide,
        { pull_request: pr() },
        'pull_request',
        { ...env, BUILD_platform: '' },
        pr(),
      ),
    ).rejects.toThrow();
  });

  test('preflight freezes only identity data and handles PR, candidate and other events', async () => {
    const before = (await actions('ci-scope'))[0]!;
    const current = { ...pr(), body: 'not part of the scope identity' };
    const result = await execute(
      before,
      { pull_request: pr() },
      'pull_request',
      {},
      current,
    );
    expect(result.calls).toBe(1);
    expect(result.outputs.full).toBe('false');
    expect(JSON.parse(result.outputs.identity!)).toEqual({
      base: { sha: A },
      head: { sha: B },
      changed_files: 2,
    });
    for (const event of [
      'repository_dispatch',
      'push',
      'schedule',
      'workflow_dispatch',
    ]) {
      expect(await execute(before, {}, event, {}, null)).toEqual({
        calls: 0,
        outputs: { full: 'true' },
      });
    }
    await expect(execute(before, {}, 'unknown', {}, null)).rejects.toThrow();
    await expect(
      execute(
        before,
        { pull_request: pr() },
        'pull_request',
        {},
        new Error('API unavailable'),
      ),
    ).rejects.toThrow('API unavailable');
  });

  test('postflight preserves valid false and widens a branch that moved during filtering', async () => {
    const decide = (await actions('ci-scope'))[2]!;
    const env = {
      SCOPE_FILTER: 'integration',
      SCOPE_FULL: 'false',
      SCOPE_BEFORE: JSON.stringify(pr()),
      SCOPE_TOUCHED: 'false',
      SCOPE_GUARD: 'false',
      SCOPE_COUNT: '2',
      SCOPE_FILES: '["README.md","LICENSE"]',
      SCOPE_ADDED: 'false',
      SCOPE_DELETED: 'false',
    };
    expect(
      (await execute(decide, { pull_request: pr() }, 'pull_request', env, pr()))
        .outputs,
    ).toEqual({ run: 'false', full: 'false' });
    const moved = { ...pr(), head: { sha: A } };
    expect(
      (
        await execute(
          decide,
          { pull_request: pr() },
          'pull_request',
          env,
          moved,
        )
      ).outputs,
    ).toEqual({ run: 'true', full: 'true' });
    await expect(
      execute(
        decide,
        { pull_request: pr() },
        'pull_request',
        { ...env, SCOPE_TOUCHED: '' },
        pr(),
      ),
    ).rejects.toThrow();
    await expect(
      execute(
        decide,
        { pull_request: pr() },
        'pull_request',
        env,
        new Error('API unavailable'),
      ),
    ).rejects.toThrow();
    expect(
      (await execute(decide, {}, 'push', { ...env, SCOPE_FULL: 'true' }, null))
        .outputs,
    ).toEqual({ run: 'true', full: 'true' });
  });
});

describe('the CLI Incus E2E scope', () => {
  const pathFilters = async () =>
    (await yaml('.github/ci-scope.yml')) as Record<string, string[]>;

  test('blocks on the paths the Incus runtime owns, inside the paths it runs for', async () => {
    const filters = await pathFilters();
    expect(filters['cli-incus-required']).toEqual([
      'tools/cli/src/lib/runtime/incus/**',
      'packages/incus/**',
      '.github/workflows/cli-incus-e2e.yml',
    ]);
    // Every path that blocks is one the lab runs for.
    const broad = picomatch(filters['cli-incus']!, { dot: true });
    let required = 0;
    for (const pattern of filters['cli-incus-required']!)
      for await (const path of new Bun.Glob(pattern).scan({
        cwd: root,
        dot: true,
      })) {
        required++;
        expect(broad(path), path).toBe(true);
      }
    expect(required).toBeGreaterThan(50);
    const file = await workflow('cli-incus-e2e');
    const scope = file.jobs['pr-scope']!;
    expect(scope.steps?.find((step) => step.id === 'scope')?.with).toEqual({
      filter: 'cli-incus',
    });
    expect(
      (scope as Job & { outputs?: Record<string, string> }).outputs,
    ).toEqual({
      run: '${{ steps.scope.outputs.run }}',
      full: '${{ steps.scope.outputs.full }}',
      required: '${{ steps.scope.outputs.required }}',
      parked: '${{ steps.scope.outputs.parked }}',
    });
    const lab = file.jobs.incus!;
    expect([lab.needs].flat()).toEqual(['pr-scope']);
    for (const condition of [
      "needs.pr-scope.outputs.run == 'true'",
      // Parking is an explicit answer: a lab no scope answered does not run.
      "needs.pr-scope.outputs.parked == 'false'",
      'github.event.pull_request.draft != true',
      'github.event.pull_request.head.repo.fork != true',
    ])
      expect(lab.if).toContain(condition);
    // The lab's own verdict never decides whether it runs: only the scope does.
    expect(lab.if).not.toContain('required');
    // A dispatch is never parked: every condition on the scope is a pull
    // request's alone.
    expect(lab.if).toContain("github.event_name != 'pull_request' ||");
  });

  const scopeCheckout = async () =>
    (await workflow('cli-incus-e2e')).jobs['pr-scope']!.steps![0]!;
  /** What the scope action decides for the CLI Incus E2E in a checkout, from
   * the action that checkout holds, in Bun's VM and in native Node, which
   * must agree. */
  const park = async (workspace: string) => {
    const decide: Step = parse(
      await readFile(
        join(workspace, '.github/actions/ci-scope/action.yml'),
        'utf8',
      ),
    ).runs.steps[2];
    const env = {
      SCOPE_FILTER: 'cli-incus',
      SCOPE_FULL: 'false',
      SCOPE_BEFORE: JSON.stringify(pr()),
      SCOPE_TOUCHED: 'true',
      SCOPE_REQUIRED: 'false',
      SCOPE_GUARD: 'false',
      SCOPE_COUNT: '2',
      SCOPE_FILES: '["tools/cli/src/lib/deployment/a.ts","README.md"]',
      SCOPE_ADDED: 'false',
      SCOPE_DELETED: 'false',
    };
    const notices: string[] = [];
    const vm = await execute(
      decide,
      { pull_request: pr() },
      'pull_request',
      env,
      pr(),
      workspace,
      { notice: (message: string) => notices.push(message) },
    );
    expect(vm.calls).toBe(1);
    expect(executeNative(decide, workspace, env)).toEqual({
      outputs: vm.outputs,
      failures: [],
      calls: 1,
      notices,
    });
    // Parking leaves the paths' answers as they are.
    expect(vm.outputs).toMatchObject({
      run: 'true',
      full: 'false',
      required: 'false',
    });
    return { parked: vm.outputs.parked, notices };
  };
  /** What PR scope says of a revision the CLI refuses. */
  const parkedNotice = (refusal: string) =>
    `CLI Incus E2E parked: the CLI under test refuses this revision. ${refusal}`;

  test('PR scope decides parking from its sparse checkout, with no install', async () => {
    const scope = (await workflow('cli-incus-e2e')).jobs['pr-scope']!;
    // The scope action alone decides, so the job stays a scope job.
    expect(scope.steps?.map((step) => step.id ?? step.uses)).toEqual([
      checkout,
      'scope',
    ]);
    expect(scope.steps?.[0]?.with).toEqual(sparseInputs(parkingFiles));
    // The module imports nothing, so Node imports it from that checkout.
    expect(
      new Bun.Transpiler({ loader: 'ts' }).scanImports(
        await readFile(join(root, edgeModule), 'utf8'),
      ),
    ).toEqual([]);
    // The verdict names the issue the refusal waits on.
    expect(CLI_INCUS_PARKED).toContain('tale-project/tale#5282');
  });

  // Each revision as PR scope checks it out: a module that names the marker,
  // with the refusal or without it (the switch-role port landed), or none, and
  // the marker, or not.
  const refusal = 'A synthetic refusal of the Traefik edge.';
  const moduleText = (refuses: boolean) =>
    [
      `export const TRAEFIK_EDGE_MARKER = ${JSON.stringify(edge.TRAEFIK_EDGE_MARKER)};`,
      ...(refuses
        ? [`export const TRAEFIK_EDGE_REFUSAL = ${JSON.stringify(refusal)};`]
        : []),
      '',
    ].join('\n');
  for (const [name, module, marker, parked] of [
    ['the marker, and a CLI that refuses it', moduleText(true), true, true],
    ['the marker, and no refusal', moduleText(false), true, false],
    ['a refusal, and no marker', moduleText(true), false, false],
    ['the marker, and no module', null, true, false],
    ['neither module nor marker', null, false, false],
  ] as const)
    test(`a revision with ${name} is ${parked ? 'parked' : 'not parked'}`, async () => {
      const revision: Record<string, string> = {};
      if (module !== null) revision[edgeModule] = module;
      if (marker) revision[edge.TRAEFIK_EDGE_MARKER] = 'export default {};\n';
      await sparseFixture(
        await scopeCheckout(),
        [...scopeFiles, ...Object.keys(revision)],
        async (workspace) => {
          expect(await park(workspace)).toEqual({
            parked: String(parked),
            notices: parked ? [parkedNotice(refusal)] : [],
          });
        },
        revision,
      );
    });

  // Read by name, as PR scope reads it, so these outlive the refusal.
  const repositoryRefusal: unknown = Reflect.get(edge, 'TRAEFIK_EDGE_REFUSAL');

  test("the repository's own module is parked from a sparse checkout while it exports the refusal", async () => {
    const revision = {
      [edgeModule]: await readFile(join(root, edgeModule), 'utf8'),
      [edge.TRAEFIK_EDGE_MARKER]: 'export default {};\n',
    };
    await sparseFixture(
      await scopeCheckout(),
      [...scopeFiles, ...Object.keys(revision)],
      async (workspace) => {
        expect((await park(workspace)).parked).toBe(
          String(typeof repositoryRefusal === 'string'),
        );
      },
      revision,
    );
  });

  test('the revision under test is parked exactly while it carries the marker and its CLI refuses it', async () => {
    const parked =
      lstatSync(join(root, edge.TRAEFIK_EDGE_MARKER), {
        throwIfNoEntry: false,
      })?.isFile() === true && typeof repositoryRefusal === 'string';
    expect(await park(root)).toEqual({
      parked: String(parked),
      notices: parked ? [parkedNotice(String(repositoryRefusal))] : [],
    });
  });

  test("covers the CLI's import closure of lib/runtime/incus", async () => {
    const filters = await pathFilters();
    const matches = picomatch(filters['cli-incus']!, { dot: true });
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    const packages: Record<string, string> = {};
    for (const name of ['incus', 'shared', 'ui']) {
      const manifest = JSON.parse(
        await readFile(`${root}/packages/${name}/package.json`, 'utf8'),
      ) as { name: string };
      packages[manifest.name] = `packages/${name}`;
    }
    const resolveImport = async (
      from: string,
      specifier: string,
    ): Promise<string | null> => {
      let base: string | null = null;
      if (specifier.startsWith('.')) base = join(dirname(from), specifier);
      else
        for (const [name, directory] of Object.entries(packages)) {
          if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
          const manifest = JSON.parse(
            await readFile(`${root}/${directory}/package.json`, 'utf8'),
          ) as { exports: Record<string, string | { default?: string }> };
          const entry =
            manifest.exports[
              specifier === name ? '.' : `./${specifier.slice(name.length + 1)}`
            ];
          const target = typeof entry === 'string' ? entry : entry?.default;
          if (target !== undefined) base = join(directory, target);
        }
      if (base === null) return null;
      for (const candidate of [base, `${base}.ts`, `${base}/index.ts`])
        if (await Bun.file(`${root}/${candidate}`).exists())
          return candidate.replace(/^\.\//, '');
      return null;
    };
    const start = 'tools/cli/src/lib/runtime/incus';
    const queue: string[] = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(`${root}/${directory}`, {
        withFileTypes: true,
      })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) await walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.test.ts'))
          queue.push(path);
      }
    };
    await walk(start);
    const closure = new Set<string>();
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (closure.has(file)) continue;
      closure.add(file);
      if (!file.endsWith('.ts')) continue;
      for (const { path } of transpiler.scanImports(
        await readFile(`${root}/${file}`, 'utf8'),
      )) {
        const resolved = await resolveImport(file, path);
        if (resolved !== null && !closure.has(resolved)) queue.push(resolved);
      }
    }
    expect(closure.size).toBeGreaterThan(100);
    // The generated embedded trees are the configuration catalogue's, built
    // from configs/platform at generate time; nothing the runtime reads.
    const outside = [...closure].filter(
      (file) => !file.startsWith('tools/cli/src/generated/') && !matches(file),
    );
    expect(outside).toEqual([]);
  });
});
