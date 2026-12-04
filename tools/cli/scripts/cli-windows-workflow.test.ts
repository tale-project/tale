import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

type Step = {
  name: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  name: string;
  needs?: string | string[];
  'runs-on': string;
  permissions?: Record<string, string>;
  strategy: { matrix: { include: Record<string, string>[] } };
  steps: Step[];
};
type Workflow = {
  on: Record<string, { paths?: string[] } | null>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = async (path: string) => readFile(`${root}/${path}`, 'utf8');
const windows = async (): Promise<Workflow> =>
  parse(await read('.github/workflows/cli-windows.yml'));
const cli = async (): Promise<Workflow> =>
  parse(await read('.github/workflows/cli.yml'));
const scripts = async (): Promise<Record<string, string>> =>
  JSON.parse(await read('tools/cli/package.json')).scripts;

describe('the CLI Windows workflow', () => {
  test('starts on the paths cli.yml builds the binary from', async () => {
    const own = '.github/workflows/cli-windows.yml';
    const expected = (await cli()).on.push!.paths!.map((path) =>
      path === '.github/workflows/cli.yml' ? own : path,
    );
    const { on } = await windows();
    expect(on.pull_request?.paths?.toSorted()).toEqual(expected.toSorted());
    expect(on.push?.paths?.toSorted()).toEqual(expected.toSorted());
  });

  test('cross-compiles both Windows architectures on Linux', async () => {
    const { build } = (await windows()).jobs;
    expect(build!['runs-on']).toBe(
      "${{ github.event.pull_request.head.repo.fork && 'ubuntu-latest' || vars.LINUX_RUNNER || 'ubuntu-latest' }}",
    );
    const manifest = await scripts();
    const targets = build!.strategy.matrix.include.map(
      ({ arch, build_script }) => {
        const command = manifest[build_script!]!;
        expect(command, build_script).toContain('--outfile=dist/tale.exe');
        expect(command, build_script).toContain('scripts/check-bundle.ts');
        return [arch, command.match(/--target=(\S+)/)?.[1]];
      },
    );
    expect(targets).toEqual([
      ['x64', 'bun-windows-x64'],
      ['arm64', 'bun-windows-arm64'],
    ]);
    const verify = build!.steps.find(
      (step) => step.name === 'Verify architecture',
    );
    expect(verify?.run).toContain(
      'scripts/pe-machine.ts dist/tale.exe "$ARCH"',
    );
  });

  test('tests each binary on a Windows host its variable names, hosted by default', async () => {
    const { test: leg } = (await windows()).jobs;
    expect(leg!.needs).toBe('build');
    expect(leg!['runs-on']).toBe(
      '${{ github.event.pull_request.head.repo.fork && matrix.hosted || vars[matrix.variable] || matrix.hosted }}',
    );
    expect(leg!.strategy.matrix.include).toEqual([
      {
        arch: 'arm64',
        hosted: 'windows-11-arm',
        variable: 'WINDOWS_ARM64_RUNNER',
      },
      { arch: 'x64', hosted: 'windows-latest', variable: 'WINDOWS_X64_RUNNER' },
    ]);
    const download = leg!.steps.find((step) => step.name === 'Download binary');
    expect(download?.with?.name).toBe('tale_windows_${{ matrix.arch }}.exe');
    const smoke = leg!.steps.find((step) => step.name === 'Run smoke tests');
    expect(smoke?.env?.TALE_BINARY).toBe(
      'dist/tale_windows_${{ matrix.arch }}.exe',
    );
    expect(smoke?.run).toBe('bun run test tests/');
  });

  test('installs a Bun that runs natively on Windows arm64', async () => {
    for (const job of Object.values((await windows()).jobs))
      for (const step of job.steps)
        if (step.uses?.startsWith('oven-sh/setup-bun@')) {
          const [major, minor, patch] = String(step.with?.['bun-version'])
            .split('.')
            .map(Number);
          // 1.3.10 is the first Bun with native Windows arm64 binaries.
          expect(
            major! * 1e6 + minor! * 1e3 + patch!,
            job.name,
          ).toBeGreaterThanOrEqual(1_003_010);
        }
  });

  test('stays out of every release path', async () => {
    const workflow = await windows();
    expect(Object.keys(workflow.on).toSorted()).toEqual([
      'pull_request',
      'push',
      'workflow_dispatch',
    ]);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(workflow.jobs))
      expect(job.permissions).toBeUndefined();
    const contract = JSON.parse(
      await read('.github/release-candidate-contract.json'),
    ) as { requiredWorkflows: string[] };
    expect(contract.requiredWorkflows).not.toContain(
      '.github/workflows/cli-windows.yml',
    );
    // The release attaches the native leg's binaries by name alone.
    const attach = (await cli()).jobs.release!.steps.find(
      (step) => step.name === 'Download artifacts',
    );
    expect(attach?.with?.pattern).toBe(
      '{tale_linux,tale_linux_arm64,tale_macos,tale_macos_x64,tale_windows.exe}',
    );
  });
});
