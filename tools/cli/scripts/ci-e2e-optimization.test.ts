import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gunzipSync } from 'node:zlib';

import { parse } from 'yaml';

type Step = {
  id?: string;
  name?: string;
  run?: string;
  if?: string;
  uses?: string;
  'working-directory'?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
  'timeout-minutes'?: number;
};
type Job = {
  outputs?: Record<string, string>;
  name?: string;
  needs?: string[] | string;
  if?: string;
  strategy?: {
    'fail-fast'?: boolean;
    matrix?: { shard?: number[]; service?: string };
  };
  steps?: Step[];
};
type Workflow = {
  on: { pull_request: { paths: string[] } };
  jobs: Record<string, Job>;
};

const repository = fileURLToPath(new URL('../../..', import.meta.url));
const temporary: string[] = [];
afterEach(async () => {
  for (const directory of temporary.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const workflow = async (stem: string) =>
  parse(
    await readFile(
      join(repository, '.github/workflows', `${stem}.yml`),
      'utf8',
    ),
  ) as Workflow;
const step = (job: Job | undefined, name: string) => {
  const found = job?.steps?.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing CI step: ${name}`);
  return found;
};
const matches = (globs: string[], path: string) =>
  globs.some((pattern) => new Bun.Glob(pattern).match(path));

async function decide(environment: Record<string, string>) {
  const script = step((await workflow('e2e')).jobs.scope, 'Decide').run;
  if (!script) throw new Error('Missing E2E scope script');
  const directory = await mkdtemp(join(tmpdir(), 'tale-ci-e2e-'));
  temporary.push(directory);
  const output = join(directory, 'output');
  await writeFile(output, '');
  const child = Bun.spawn(['bash', '-c', script], {
    cwd: directory,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...environment },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr, output: await readFile(output, 'utf8') };
}

describe('E2E service scheduling', () => {
  test.skipIf(process.platform === 'win32')(
    'the actual PR scope script selects every combination of changed services',
    async () => {
      for (const platform of ['true', 'false'])
        for (const web of ['true', 'false'])
          for (const docs of ['true', 'false'])
            for (const manager of ['true', 'false']) {
              const result = await decide({
                EVENT_NAME: 'pull_request',
                PLATFORM: platform,
                WEB: web,
                DOCS: docs,
                SESSION_MANAGER: manager,
              });
              expect(result.code, result.stderr).toBe(0);
              const services = [
                ...(web === 'true' ? ['web'] : []),
                ...(docs === 'true' ? ['docs'] : []),
                ...(manager === 'true' ? ['session-manager'] : []),
              ];
              expect(result.output).toBe(
                `platform=${platform}\nstatic_services=${JSON.stringify(services)}\n`,
              );
            }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'candidate, nightly and manual runs always execute every service without a PR diff',
    async () => {
      for (const event of [
        'repository_dispatch',
        'schedule',
        'workflow_dispatch',
      ]) {
        const result = await decide({ EVENT_NAME: event });
        expect(result.code, result.stderr).toBe(0);
        expect(result.output).toBe(
          'platform=true\nstatic_services=["web","docs","session-manager"]\n',
        );
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'missing or malformed PR scope fails before publishing scheduling outputs',
    async () => {
      for (const key of ['PLATFORM', 'WEB', 'DOCS', 'SESSION_MANAGER'])
        for (const value of ['', 'yes', 'true\n', 'false; exit 0']) {
          const result = await decide({
            EVENT_NAME: 'pull_request',
            PLATFORM: 'true',
            WEB: 'false',
            DOCS: 'false',
            SESSION_MANAGER: 'false',
            [key]: value,
          });
          expect(result.code).not.toBe(0);
          expect(result.output).toBe('');
        }
    },
  );

  test('service and shared source edits trigger and select the suites that consume them', async () => {
    const file = await workflow('e2e');
    const policies = parse(
      await readFile(join(repository, '.github/ci-scope.yml'), 'utf8'),
    ) as Record<string, string[]>;
    const filters = Object.fromEntries(
      Object.entries(policies)
        .filter(([name]) => name.startsWith('e2e_'))
        .map(([name, globs]) => [name.slice(4), globs]),
    );
    expect(file.on.pull_request.paths).toBeUndefined();
    const cases: [string, string[]][] = [
      ['services/platform/tests/e2e/specs/chat.spec.ts', ['platform']],
      ['services/platform/backend/main.ts', ['platform']],
      ['services/platform/index.html', ['platform']],
      ['services/platform/app/routes/index.tsx', ['platform']],
      ['services/platform/vite-plugins/inject-boot-shell.ts', ['platform']],
      ['services/platform/scripts/prerender-boot-shell.tsx', ['platform']],
      ['services/platform/public/assets/logo.svg', ['platform']],
      ['configs/platform/custom/agents/assistant.json', ['platform']],
      ['services/platform/messages/en/chat.yml', ['platform']],
      ['configs/platform/system/harnesses/example.yml', ['platform']],
      ['services/sandbox-runtime/daemon/src/file-ops.ts', ['platform']],
      ['tools/cli/src/lib/compose/types.ts', ['platform']],
      ['scripts/ensure-sandbox-runtime-image.ts', ['platform']],
      ['compose.sandbox-llm-gateway.dev.yml', ['platform']],
      ['services/web/playwright.config.ts', ['web']],
      ['services/session-manager/playwright.config.ts', ['session-manager']],
      ['services/session-manager/tests/e2e/server.ts', ['session-manager']],
      ['services/docs/scripts/build-search-index.ts', ['docs']],
      ['docs/fr/self-hosted/install/overview.md', ['docs']],
      ...[
        'packages/ui/src/pwa/vite-plugin.ts',
        'packages/ui/tailwind-preset.ts',
        'packages/ui/src/components/button.tsx',
        'packages/marketing-ui/src/index.ts',
        'packages/shared/src/utils/site-urls.ts',
        'packages/shared/src/schemas/provider.ts',
        'packages/e2e/src/config.ts',
        'patches/postgres@3.4.7.patch',
        'package.json',
        'bun.lock',
        'bunfig.toml',
        'turbo.json',
        'tsconfig.dom.json',
        'tsconfig.vite.json',
        '.github/actions/setup-turbo/action.yml',
        '.github/workflows/e2e.yml',
      ].map((path): [string, string[]] => [
        path,
        ['docs', 'platform', 'session-manager', 'web'],
      ]),
    ];
    for (const [path, expected] of cases) {
      expect(matches(policies.e2e!, path), path).toBe(true);
      expect(
        Object.entries(filters)
          .filter(([, globs]) => matches(globs, path))
          .map(([service]) => service)
          .toSorted(),
        path,
      ).toEqual(expected.toSorted());
    }
  });

  test('four complete single-worker shards share one build and static sites avoid it', async () => {
    const file = await workflow('e2e');
    const shards = file.jobs.e2e!.strategy!.matrix!.shard!;
    expect(shards).toEqual(Array.from({ length: 4 }, (_, index) => index + 1));
    expect(file.jobs.e2e?.strategy?.['fail-fast']).toBe(false);
    expect(
      step(
        file.jobs.e2e,
        'Run E2E suite (shard ${{ matrix.shard }}/${{ strategy.job-total }})',
      ),
    ).toMatchObject({
      run: 'bunx playwright test --shard=${{ matrix.shard }}/${{ strategy.job-total }}',
      env: { E2E_WORKERS: '1', TALE_E2E_SERVE_BUILD: '1' },
    });
    expect(file.jobs.build?.if).toContain(
      "needs.scope.outputs.platform == 'true'",
    );
    expect(file.jobs['static-sites']?.needs).toEqual([
      'candidate-source',
      'scope',
    ]);
    expect(file.jobs['static-sites']?.strategy?.matrix?.service).toBe(
      '${{ fromJSON(needs.scope.outputs.static_services) }}',
    );
    expect(file.jobs['static-sites']?.if).toContain(
      "needs.scope.outputs.static_services != '[]'",
    );
    expect(file.jobs['candidate-gate']?.needs).toContain('scope');
    const suite = step(file.jobs['static-sites'], 'Run E2E suite').run!;
    expect(suite).toBe(
      "bun run --filter @tale/${{ matrix.service }} test:e2e ${{ matrix.service != 'session-manager' && '--workers=2' || '' }}",
    );
    // The sites isolate every page and take two workers. The session manager
    // starts one fake server per worker and picks the count itself (its
    // config: four, or the cores if fewer): a count on the command line would
    // leave workers without a server, so it is given none.
    const flag = /test:e2e \$\{\{ (.+) \}\}$/.exec(suite)![1]!;
    for (const [service, expected] of [
      ['web', '--workers=2'],
      ['docs', '--workers=2'],
      ['session-manager', ''],
    ] as const)
      expect(runInNewContext(flag, { matrix: { service } })).toBe(expected);
    const upload = step(file.jobs.build, 'Upload platform dist for the shards');
    expect(upload.with).toMatchObject({
      name: 'e2e-platform-dist-attempt-${{ github.run_attempt }}',
      path: 'services/platform/dist',
      'compression-level': 0,
      'if-no-files-found': 'error',
      'retention-days': 7,
    });
    const download = step(
      file.jobs.e2e,
      'Download platform dist (built once by the build job)',
    );
    expect(upload.id).toBe('bundle-artifact');
    expect(file.jobs.build?.outputs?.dist_artifact_id).toBe(
      '${{ steps.bundle-artifact.outputs.artifact-id }}',
    );
    expect(download.with).toEqual({
      'artifact-ids': '${{ needs.build.outputs.dist_artifact_id }}',
      path: upload.with?.path,
    });
    const validate = step(
      file.jobs.e2e,
      'Validate platform bundle artifact identity',
    );
    expect(download.with?.['artifact-ids']).toBe(
      validate.env?.DIST_ARTIFACT_ID,
    );
    expect(file.jobs.e2e!.steps!.indexOf(validate)).toBeLessThan(
      file.jobs.e2e!.steps!.indexOf(download),
    );
  });

  test('preview reuses the declared build task while Playwright cache lanes stay isolated', async () => {
    const file = await workflow('e2e');
    expect(step(file.jobs.build, 'Setup toolchain').with).toMatchObject({
      'cache-scope': 'build',
      'start-turbo-cache': 'false',
      'github-token': '${{ secrets.GITHUB_TOKEN }}',
    });
    expect(
      step(file.jobs.build, 'Setup toolchain').with?.['turbo-cache'],
    ).not.toBe('false');
    const build = step(
      file.jobs.build,
      'Build platform (prod bundle for E2E preview)',
    );
    expect(build.run).toBe('bunx turbo run build --filter=@tale/platform');
    expect(build.if).toBeUndefined();
    expect(
      file.jobs.build?.steps?.some(
        (entry) =>
          entry.id === 'dist-cache' ||
          (entry.with?.path === 'services/platform/dist' &&
            entry.uses?.startsWith('actions/cache@')),
      ),
    ).toBe(false);
    expect(step(file.jobs.e2e, 'Setup toolchain').with).toMatchObject({
      'turbo-cache': 'false',
      'start-turbo-cache': 'false',
      'github-token': '${{ secrets.GITHUB_TOKEN }}',
    });
    expect(
      step(file.jobs['static-sites'], 'Setup toolchain').with,
    ).toMatchObject({
      'turbo-cache': "${{ github.event_name != 'repository_dispatch' }}",
      'cache-scope': 'build',
      'cache-writer': 'static-${{ matrix.service }}',
      'start-turbo-cache': 'false',
      'github-token': '${{ secrets.GITHUB_TOKEN }}',
    });
    expect(
      step(file.jobs['static-sites'], 'Prerender SEO suite (web)').run,
    ).toContain('bun run --filter @tale/web test:prerender');
  });

  test('web SEO requires the completed build and still inspects it after browser failure', async () => {
    const job = (await workflow('e2e')).jobs['static-sites']!;
    const steps = job.steps!;
    const build = step(job, 'Build static site');
    const browser = step(job, 'Run E2E suite');
    const seo = step(job, 'Prerender SEO suite (web)');
    expect(build.id).toBe('site-build');
    expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(browser));
    expect(steps.indexOf(browser)).toBeLessThan(steps.indexOf(seo));
    // A status function prevents GitHub's implicit success() from suppressing
    // this step when Playwright fails; failed or missing builds remain barred.
    expect(seo.if).toMatch(/\b(?:always|cancelled|success|failure)\s*\(/);
    const condition = seo.if!.replace(
      'steps.site-build',
      "steps['site-build']",
    );
    for (const service of ['web', 'docs'])
      for (const outcome of ['success', 'failure', 'cancelled', 'skipped', ''])
        for (const browserOutcome of ['success', 'failure'])
          for (const cancelled of [false, true]) {
            const admitted = runInNewContext(condition, {
              matrix: { service },
              steps: { 'site-build': { outcome } },
              cancelled: () => cancelled,
              success: () =>
                outcome === 'success' && browserOutcome === 'success',
              failure: () =>
                outcome === 'failure' || browserOutcome === 'failure',
              always: () => true,
            });
            expect(
              admitted,
              `${service}/${outcome}/${browserOutcome}/${cancelled}`,
            ).toBe(service === 'web' && outcome === 'success' && !cancelled);
          }
  });

  test.each([
    ['e2e', 'e2e'],
    ['e2e', 'static-sites'],
    ['checks', 'test-browser'],
  ])(
    '%s/%s caches the installed browser version and always installs native dependencies',
    async (stem, job) => {
      const file = await workflow(stem);
      const steps = file.jobs[job]!.steps!;
      const version = step(file.jobs[job], 'Resolve Playwright version');
      expect(
        steps.filter((entry) => entry.id === 'playwright-version'),
      ).toHaveLength(1);
      expect(version.run).toContain(
        'require("@playwright/test/package.json").version',
      );
      // Assignment must fail before echo if version resolution fails. An echo
      // wrapping the substitution swallows the command's failed exit status.
      expect(version.run).toMatch(/^set -euo pipefail\nversion="\$\(bun /);
      expect(version['working-directory']).toBe(
        job === 'static-sites'
          ? 'services/${{ matrix.service }}'
          : 'services/platform',
      );
      const browserCache = step(file.jobs[job], 'Cache Playwright browsers');
      expect(browserCache.with?.key).toBe(
        'playwright-shell-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright-version.outputs.version }}',
      );
      expect(browserCache.with?.['restore-keys']).toBeUndefined();
      const install = step(file.jobs[job], 'Install Playwright Chromium');
      if (stem === 'checks')
        expect(install.if).toBe(
          "steps.browser-cache.outputs.provision != 'false'",
        );
      else expect(install.if).toBeUndefined();
      expect(install.run).toContain(
        'playwright install --with-deps --only-shell chromium',
      );
      expect(steps.indexOf(version)).toBeLessThan(steps.indexOf(browserCache));
    },
  );

  test.skipIf(process.platform === 'win32')(
    'browser version lookup propagates failure instead of restoring an empty key',
    async () => {
      for (const [stem, job] of [
        ['e2e', 'e2e'],
        ['e2e', 'static-sites'],
        ['checks', 'test-browser'],
      ] as const) {
        const file = await workflow(stem);
        const script = step(file.jobs[job], 'Resolve Playwright version').run!;
        for (const [mock, exitCode, output] of [
          ["printf '1.58.2'", 0, 'version=1.58.2\n'],
          ['return 19', 19, ''],
          ["printf '1.58.2'; return 19", 19, ''],
          ["printf ''", 1, ''],
          ["printf 'malformed'", 1, ''],
          ["printf '1.58.2\\n1.59.0'", 1, ''],
        ] as const) {
          const directory = await mkdtemp(join(tmpdir(), 'tale-ci-browser-'));
          temporary.push(directory);
          const versionOutput = join(directory, 'output');
          await writeFile(versionOutput, '');
          const result = Bun.spawnSync(
            ['bash', '-c', `bun() { ${mock}; }\n${script}`],
            {
              env: { ...process.env, GITHUB_OUTPUT: versionOutput },
              stdout: 'pipe',
              stderr: 'pipe',
            },
          );
          expect(result.exitCode, mock).toBe(exitCode);
          expect(await readFile(versionOutput, 'utf8'), mock).toBe(output);
        }
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'version resolution reads the actual installed Playwright package',
    async () => {
      const resolve = step(
        (await workflow('e2e')).jobs.e2e,
        'Resolve Playwright version',
      );
      if (!resolve.run || !resolve['working-directory'])
        throw new Error('Missing service-local Playwright version resolution');
      const directory = await mkdtemp(join(tmpdir(), 'tale-ci-playwright-'));
      temporary.push(directory);
      const output = join(directory, 'output');
      await writeFile(output, '');
      const child = Bun.spawn(['bash', '-c', resolve.run], {
        cwd: join(repository, resolve['working-directory']),
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      expect(code, stderr).toBe(0);
      const { version } = JSON.parse(
        await readFile(
          join(repository, 'node_modules/@playwright/test/package.json'),
          'utf8',
        ),
      ) as { version: string };
      expect(await readFile(output, 'utf8')).toBe(`version=${version}\n`);
    },
  );
});

test('SAST verifies reporting and blocking behavior on its provisioned engine', async () => {
  const sast = await workflow('sast');
  const job = sast.jobs.sast;
  const setup = step(job, 'Setup Bun for scanner regressions');
  const scan = step(job, 'Run Opengrep');
  const regression = step(
    job,
    'Verify scanner reporting and blocking behavior',
  );
  expect(setup.with?.['bun-version']).toBe('1.4.4');
  expect(setup.if).toBe("hashFiles('tools/opengrep/run.test.ts') != ''");
  expect(regression.run).toBe('bun test tools/opengrep/run.test.ts');
  expect(regression.if).toBe(
    "always() && !cancelled() && hashFiles('tools/opengrep/run.test.ts') != ''",
  );
  expect(regression['continue-on-error']).not.toBe(true);
  expect(job.steps?.indexOf(setup)).toBeLessThan(
    job.steps?.indexOf(scan) ?? -1,
  );
  expect(job.steps?.indexOf(scan)).toBeLessThan(
    job.steps?.indexOf(regression) ?? -1,
  );
});

test('candidate scans retain blocking policies without publishing SARIF', async () => {
  const sast = await workflow('sast');
  const scan = step(sast.jobs.sast, 'Run Opengrep');
  const expression = scan.env?.OPENGREP_SARIF_OUTPUT?.replace(
    /^\$\{\{\s*|\s*\}\}$/g,
    '',
  );
  expect(expression).toBeDefined();
  for (const event of [
    'repository_dispatch',
    'pull_request',
    'push',
    'schedule',
  ]) {
    expect(
      runInNewContext(expression!, { github: { event_name: event } }),
    ).toBe(event === 'repository_dispatch' ? '' : 'opengrep.sarif');
  }
  expect(scan.run).toContain('bash tools/opengrep/run.sh');
  const security = await workflow('security');
  const report = step(security.jobs['trivy-fs'], 'Run Trivy filesystem scan');
  expect(report.if).toBe("github.event_name != 'repository_dispatch'");
  for (const event of [
    'repository_dispatch',
    'pull_request',
    'push',
    'schedule',
  ])
    expect(runInNewContext(report.if!, { github: { event_name: event } })).toBe(
      event !== 'repository_dispatch',
    );
  const gate = step(
    security.jobs['trivy-fs'],
    'Trivy vulnerability gate (HIGH/CRITICAL)',
  );
  expect(gate.if).toBe("!cancelled() && steps.source.outcome == 'success'");
  expect(gate.with).toMatchObject({
    'exit-code': '1',
    severity: 'HIGH,CRITICAL',
    scanners: 'vuln',
    'ignore-unfixed': true,
    trivyignores: '.trivyignore.yaml',
  });
});

describe('security failure paths', () => {
  test('the independent Trivy gate reuses provisioning only after a successful report', async () => {
    const job = (await workflow('security')).jobs['trivy-fs'];
    const report = step(job, 'Run Trivy filesystem scan');
    const gate = step(job, 'Trivy vulnerability gate (HIGH/CRITICAL)');
    expect(report.id).toBe('report');
    expect(gate.uses).toBe(report.uses);
    expect(job?.steps?.indexOf(report)).toBeLessThan(
      job?.steps?.indexOf(gate) ?? -1,
    );
    expect(report.with?.['skip-setup-trivy']).toBeUndefined();
    expect(report.with?.cache).toBeUndefined();
    const skipSetup = String(gate.with?.['skip-setup-trivy']).replace(
      /^\$\{\{\s*|\s*\}\}$/g,
      '',
    );
    const cache = String(gate.with?.cache).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
    for (const [outcome, conclusion] of [
      ['success', 'success'],
      ['failure', 'failure'],
      ['failure', 'success'], // continue-on-error must still provision again
      ['cancelled', 'cancelled'],
      ['skipped', 'skipped'], // candidate reporting is deliberately skipped
      ['', ''],
      [undefined, undefined],
    ]) {
      const context = { steps: { report: { outcome, conclusion } } };
      expect(runInNewContext(skipSetup, context)).toBe(outcome === 'success');
      expect(runInNewContext(cache, context)).toBe(outcome !== 'success');
      for (const cancelled of [false, true])
        expect(
          runInNewContext(gate.if!, {
            ...context,
            cancelled: () => cancelled,
            steps: { ...context.steps, source: { outcome: 'success' } },
          }),
        ).toBe(!cancelled);
    }
    const {
      'skip-setup-trivy': _skipSetup,
      cache: _cache,
      ...scanInputs
    } = gate.with ?? {};
    expect(scanInputs).toEqual({
      'scan-type': 'fs',
      'scan-ref': '.',
      format: 'table',
      severity: 'HIGH,CRITICAL',
      'exit-code': '1',
      scanners: 'vuln',
      'ignore-unfixed': true,
      trivyignores: '.trivyignore.yaml',
      'skip-files': 'tools/plop/templates/**/Dockerfile.hbs',
    });
  });

  test('one production audit lookup supplies complete reporting and the native gate', async () => {
    const job = (await workflow('security')).jobs['bun-audit'];
    const gate = step(job, 'Gate on high/critical advisories');
    const scans = job?.steps?.filter((entry) =>
      entry.run?.includes('bun audit'),
    );
    expect(scans).toEqual([gate]);
    expect(gate.run).toContain(
      'timeout 240 bun audit --prod --audit-level=high --json',
    );
    expect(gate.run?.match(/bun audit/g)).toHaveLength(1);
    expect(gate['continue-on-error']).not.toBe(true);
    expect(step(job, 'Summary').if).toBe('always()');
    expect(step(job, 'Summary').run).toContain('bun-audit*.txt');
    expect(step(job, 'Retain advisory evidence').with?.path).toBe(
      'bun-audit*.txt',
    );
  });

  test('the installed audit engine retains low findings while gating high production advisories', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tale-native-audit-'));
    temporary.push(directory);
    const manifest = {
      name: 'tale-audit-proof',
      dependencies: { 'tale-audit-production': '1.0.0' },
      devDependencies: { 'tale-audit-development': '1.0.0' },
    };
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
    await writeFile(
      join(directory, 'bun.lock'),
      JSON.stringify({
        lockfileVersion: 1,
        configVersion: 1,
        workspaces: { '': manifest },
        packages: {
          'tale-audit-production': ['tale-audit-production@1.0.0', '', {}, ''],
          'tale-audit-development': [
            'tale-audit-development@1.0.0',
            '',
            {},
            '',
          ],
        },
      }),
    );
    const command = step(
      (await workflow('security')).jobs['bun-audit'],
      'Gate on high/critical advisories',
    ).run!;
    const flags = command.match(/timeout 240 bun (audit[^\n]+?) 2>&1/)?.[1];
    if (!flags) throw new Error('Missing bounded native audit command');
    const requests: unknown[] = [];
    let severity = 'low';
    let outage = false;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        expect(request.method).toBe('POST');
        expect(new URL(request.url).pathname).toBe(
          '/-/npm/v1/security/advisories/bulk',
        );
        const bytes = new Uint8Array(await request.arrayBuffer());
        requests.push(
          JSON.parse(
            new TextDecoder().decode(
              request.headers.get('content-encoding') === 'gzip'
                ? gunzipSync(bytes)
                : bytes,
            ),
          ),
        );
        if (outage)
          return new Response('Synthetic registry outage', { status: 503 });
        return Response.json({
          'tale-audit-production': [
            {
              id: 123456,
              title: 'Synthetic production advisory',
              severity,
              url: 'https://example.invalid/audit-proof',
              vulnerable_versions: '<2.0.0',
            },
          ],
        });
      },
    });
    const audit = async () => {
      const child = Bun.spawn([process.execPath, ...flags.split(' ')], {
        cwd: directory,
        env: {
          ...process.env,
          NPM_CONFIG_REGISTRY: server.url.origin,
          BUN_INSTALL_CACHE_DIR: join(directory, 'cache'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    try {
      for (severity of ['low', 'moderate', 'high', 'critical']) {
        const { code, stdout, stderr } = await audit();
        expect(stderr).toBe('');
        expect(code).toBe(['high', 'critical'].includes(severity) ? 1 : 0);
        expect(JSON.parse(stdout)['tale-audit-production'][0].severity).toBe(
          severity,
        );
        expect(requests.at(-1)).toEqual({ 'tale-audit-production': ['1.0.0'] });
      }
      expect(requests).toHaveLength(4);
      outage = true;
      const failed = await audit();
      expect(failed.code).toBe(1);
      expect(failed.stdout).toBe('');
      expect(failed.stderr).toMatch(
        /^error: POST http:\/\/127\.0\.0\.1:\d+\/-\/npm\/v1\/security\/advisories\/bulk - 503\n$/,
      );
      // Bun 1.4.4 sends the lookup again five times after a server error, then
      // gives up with the same line; 1.4.2 sent it once.
      expect(requests).toHaveLength(10);
    } finally {
      await server.stop(true);
    }
  });

  test('reporting failures cannot suppress or precede the blocking vulnerability gate', async () => {
    const job = (await workflow('security')).jobs['trivy-fs'];
    const gate = step(job, 'Trivy vulnerability gate (HIGH/CRITICAL)');
    const report = step(job, 'Run Trivy filesystem scan');
    const upload = step(job, 'Upload SARIF');
    expect(gate.if).toContain('cancelled()');
    expect(step(job, 'Checkout').id).toBe('source');
    for (const cancelled of [false, true])
      for (const previousFailure of [false, true]) {
        // The status function prevents GitHub from inserting success().
        for (const source of ['success', 'failure', 'skipped', ''])
          expect(
            runInNewContext(gate.if!, {
              cancelled: () => cancelled,
              failure: () => previousFailure,
              steps: { source: { outcome: source } },
            }),
          ).toBe(!cancelled && source === 'success');
      }
    expect(gate['continue-on-error']).not.toBe(true);
    expect(job?.steps?.indexOf(gate)).toBeLessThan(
      job?.steps?.indexOf(upload) ?? -1,
    );
    expect(upload.if).toContain("hashFiles('trivy-fs.sarif') != ''");
    expect(upload['continue-on-error']).toBe(true);
    expect(report['timeout-minutes']).toBe(3);
    expect(gate['timeout-minutes']).toBe(5);
    expect(upload['timeout-minutes']).toBe(1);
  });

  test.skipIf(process.platform === 'win32').each([
    ['clean', 0, 1, 0],
    ['finding', 1, 1, 0],
    ['transport-then-clean', 0, 2, 1],
    ['transport', 1, 3, 2],
    ['timeout', 1, 3, 2],
    ['tee-failure', 1, 1, 0],
  ] as const)(
    'the real audit gate handles %s without masking exits or delaying final failure',
    async (scenario, expectedCode, attempts, sleeps) => {
      const script = step(
        (await workflow('security')).jobs['bun-audit'],
        'Gate on high/critical advisories',
      ).run!;
      const directory = await mkdtemp(join(tmpdir(), 'tale-audit-gate-'));
      temporary.push(directory);
      await writeFile(join(directory, 'attempt-count'), '0');
      await writeFile(join(directory, 'sleeps'), '');
      const mocks = `
timeout() {
  count=$(cat attempt-count)
  count=$((count + 1))
  printf '%s' "$count" > attempt-count
  case "$SCENARIO:$count" in
    finding:*) printf 'HIGH production advisory\\n'; return 1 ;;
    transport:*|transport-then-clean:1) printf 'error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed\\n'; return 1 ;;
    timeout:*) return 124 ;;
    *) printf 'no high or critical findings\\n'; return 0 ;;
  esac
}
sleep() { printf '%s\\n' "$*" >> sleeps; }
tee() {
  if [ "$SCENARIO" = tee-failure ]; then cat; return 74; fi
  command tee "$@"
}
`;
      const result = await execute(
        ['bash', '-e', '-c', mocks + script],
        directory,
        { SCENARIO: scenario },
      );
      expect(result.code, result.stderr).toBe(expectedCode);
      expect(await readFile(join(directory, 'attempt-count'), 'utf8')).toBe(
        String(attempts),
      );
      expect(
        (await readFile(join(directory, 'sleeps'), 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean),
      ).toHaveLength(sleeps);
      if (scenario !== 'tee-failure')
        for (let attempt = 1; attempt <= attempts; attempt += 1)
          expect(
            await readFile(
              join(directory, `bun-audit-gate-attempt-${attempt}.txt`),
              'utf8',
            ),
          ).toBeDefined();
      if (scenario === 'tee-failure')
        expect(result.stdout).toContain(
          'Could not retain the advisory gate output',
        );
    },
  );

  test('scan evidence survives reporting failure with immutable rerun names', async () => {
    for (const [stem, job, name, artifact] of [
      ['security', 'bun-audit', 'Retain advisory evidence', 'bun-audit'],
      ['security', 'trivy-fs', 'Retain filesystem scan evidence', 'trivy-fs'],
      ['sast', 'sast', 'Retain scanner evidence', 'opengrep'],
    ] as const) {
      const retain = step((await workflow(stem)).jobs[job], name);
      expect(retain.if).toContain('!cancelled()');
      expect(retain.if).toContain('hashFiles(');
      expect(retain.with).toMatchObject({
        name: `${artifact}-attempt-\${{ github.run_attempt }}`,
        'retention-days': 14,
        'if-no-files-found': 'error',
      });
    }
  });
});

test('provisioned browser and scanner caches survive later test or finding failures', async () => {
  const file = await workflow('e2e');
  for (const id of ['e2e', 'static-sites']) {
    const job = file.jobs[id];
    const restore = step(job, 'Cache Playwright browsers');
    const install = step(job, 'Install Playwright Chromium');
    const save = step(job, 'Save Playwright browsers');
    const suite = job?.steps?.find(
      (entry) =>
        entry.run?.includes('test:e2e') ||
        entry.run?.includes('playwright test'),
    );
    expect(suite).toBeDefined();
    expect(restore.uses).toContain('actions/cache/restore@');
    expect(restore.id).toBe('playwright-cache');
    expect(restore.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS).toBe('2');
    expect(save.uses).toContain('actions/cache/save@');
    expect(save.if).toBe("steps.playwright-cache.outputs.cache-hit != 'true'");
    expect(save.with?.key).toBe(
      '${{ steps.playwright-cache.outputs.cache-primary-key }}',
    );
    expect(job?.steps?.indexOf(install)).toBeLessThan(
      job?.steps?.indexOf(save) ?? -1,
    );
    expect(job?.steps?.indexOf(save)).toBeLessThan(
      job?.steps?.indexOf(suite!) ?? -1,
    );
  }
  const job = (await workflow('sast')).jobs.sast;
  const restore = step(job, 'Cache Opengrep binary');
  const save = step(job, 'Save Opengrep binary');
  expect(restore.with?.key).toContain('${{ runner.arch }}');
  expect(restore.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS).toBe('2');
  expect(restore.uses).toContain('actions/cache/restore@');
  for (const outcome of ['success', 'failure', 'skipped'])
    for (const regression of ['success', 'failure', 'skipped'])
      for (const cancelled of [false, true])
        for (const hit of ['true', 'false', ''])
          expect(
            runInNewContext(save.if!.replace(/\.([\w-]*-[\w-]+)/g, "['$1']"), {
              cancelled: () => cancelled,
              steps: {
                'scanner-cache': { outputs: { 'cache-hit': hit } },
                scanner: { outcome },
                'scanner-regressions': { outcome: regression },
              },
            }),
          ).toBe(
            !cancelled &&
              hit !== 'true' &&
              (outcome === 'success' || regression === 'success'),
          );
});

test('invalid preview identity fails before dependency or browser setup', async () => {
  const job = (await workflow('e2e')).jobs.e2e;
  const validate = step(job, 'Validate platform bundle artifact identity');
  expect(job?.steps?.indexOf(validate)).toBeLessThan(
    job?.steps?.indexOf(step(job, 'Setup toolchain')) ?? -1,
  );
});

test('candidate commitlint needs only its commit while ordinary ranges keep history', async () => {
  const checkout = step(
    (await workflow('commitlint')).jobs.commitlint,
    'Checkout',
  );
  const depth = String(checkout.with?.['fetch-depth']).replace(
    /^\$\{\{\s*|\s*\}\}$/g,
    '',
  );
  for (const event of ['repository_dispatch', 'pull_request', 'push'])
    expect(runInNewContext(depth, { github: { event_name: event } })).toBe(
      event === 'repository_dispatch' ? 1 : 0,
    );
  expect(checkout.with?.filter).toBe('blob:none');
  expect(checkout.with?.['persist-credentials']).toBe(false);
});

async function execute(
  cmd: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

describe('E2E artifact and browser provenance', () => {
  test.skipIf(process.platform === 'win32').each([
    ['123456', true],
    ['', false],
    ['0', false],
    ['123,456', false],
    ['123\n456', false],
    ['wrong', false],
  ] as const)(
    'bundle download admits only one immutable artifact ID: %s',
    async (id, valid) => {
      const validate = step(
        (await workflow('e2e')).jobs.e2e!,
        'Validate platform bundle artifact identity',
      );
      const result = await execute(
        ['bash', '-e', '-c', validate.run!],
        repository,
        {
          DIST_ARTIFACT_ID: id,
        },
      );
      expect(result.code === 0, result.stderr).toBe(valid);
      if (!valid)
        expect(result.stdout).toContain(
          '::error::The platform build reported no valid bundle artifact ID',
        );
    },
  );

  test.each([
    'packages/e2e/src/config.ts',
    'services/platform/playwright.config.ts',
    'services/web/playwright.config.ts',
    'services/docs/playwright.config.ts',
    'services/session-manager/playwright.config.ts',
  ])(
    '%s uses headless Chromium without a full-browser channel',
    async (path) => {
      const source = await readFile(join(repository, path), 'utf8');
      expect(source).not.toMatch(/\bchannel\s*:/);
      expect(source).not.toMatch(/\bheadless\s*:\s*false\b/);
      for (const preset of source.matchAll(/\bdevices\[['"]([^'"]+)['"]\]/g))
        expect(preset[1]).toBe('Desktop Chrome');
      for (const browser of source.matchAll(
        /\bbrowserName\s*:\s*['"]([^'"]+)['"]/g,
      ))
        expect(browser[1]).toBe('chromium');
      // The platform supplies its Desktop Chrome project; static sites inherit
      // this factory's Chromium project. Resolve the real config with Playwright
      // --list when changing the project shape; don't load Playwright into every
      // CLI unit run merely to inspect these declarative settings.
      if (path.startsWith('packages/'))
        expect(source).toContain(
          "{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }",
        );
      else expect(source).toContain('createPlaywrightConfig({');
    },
  );
});
