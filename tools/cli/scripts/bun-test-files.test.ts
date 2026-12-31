import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findTestFiles,
  openServers,
  parseArguments,
  planRuns,
  readTally,
} from '../../../scripts/bun-test-files';

const RUNNER = fileURLToPath(
  new URL('../../../scripts/bun-test-files.ts', import.meta.url),
);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'bun-test-files-'));
  roots.push(root);
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  return root;
}

function run(root: string, ...argv: string[]) {
  const result = Bun.spawnSync([process.execPath, RUNNER, ...argv], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode,
    output: `${result.stdout.toString()}\n${result.stderr.toString()}`,
  };
}

const PASSES = `import { expect, test } from 'bun:test';
test('passes', () => expect(1).toBe(1));
`;
const FAILS = PASSES.replace('toBe(1)', 'toBe(2)');

/** A test file larger than those that share a process. */
const large = (source: string) => `${source}// ${'x'.repeat(7_000)}\n`;

describe('parseArguments', () => {
  test('tells files, options of bun test and its own apart', () => {
    expect(
      parseArguments(
        ['--timeout', '30000', './src/', '--workers', '3', '--bail', 'e2e/'],
        {},
        12,
      ),
    ).toEqual({
      workers: 3,
      selectors: ['src/', 'e2e/'],
      passThrough: ['--timeout', '30000', '--bail'],
    });
  });

  test('takes the worker count from the option, the environment, the machine', () => {
    const workers = (argv: string[], env = {}, cpus = 12) =>
      parseArguments(argv, env, cpus).workers;
    expect(workers(['--workers=2'], { TALE_TEST_WORKERS: '5' })).toBe(2);
    expect(workers([], { TALE_TEST_WORKERS: '5' })).toBe(5);
    expect([1, 2, 6, 12].map((cpus) => workers([], {}, cpus))).toEqual([
      4, 4, 6, 8,
    ]);
  });

  test.each(['0', 'many', '-1', ''])('refuses %p workers', (count) => {
    expect(() => parseArguments([], { TALE_TEST_WORKERS: count }, 4)).toThrow(
      'not a whole number',
    );
  });
});

describe('findTestFiles', () => {
  test('finds what bun test finds, outside node_modules and dot folders', () => {
    const root = workspace({
      'src/a.test.ts': PASSES,
      'src/b.spec.tsx': PASSES,
      'src/c_test.js': PASSES,
      'src/helper.ts': '',
      'node_modules/x/x.test.ts': FAILS,
      '.cache/y.test.ts': FAILS,
    });
    expect(findTestFiles(root, [])).toEqual([
      'src/a.test.ts',
      'src/b.spec.tsx',
      'src/c_test.js',
    ]);
    expect(findTestFiles(root, ['b.spec', 'c_'])).toEqual([
      'src/b.spec.tsx',
      'src/c_test.js',
    ]);
  });
});

describe('openServers', () => {
  // Written apart, or the runner would find these in this very file.
  const serve = ['Bun', 'serve'].join('.');

  test('finds a server on any free port that names no address', () => {
    expect(openServers(`${serve}({ port: 0, fetch: () => ok });`)).toEqual([1]);
    expect(
      openServers(
        [
          "const url = 'http://127.0.0.1';",
          `  server = ${serve}<Data>({`,
          '    port: 0,',
          '    fetch: () => forward({',
          "      hostname: 'elsewhere',",
          '    }),',
          '  });',
          "  const other = { hostname: 'later' };",
        ].join('\n'),
      ),
    ).toEqual([2]);
  });

  test('leaves one that names its address, or its port, alone', () => {
    const named = "hostname: '127.0.0.1'";
    expect(
      openServers(`${serve}({ ${named}, port: 0, fetch: () => ok });`),
    ).toEqual([]);
    expect(
      openServers(`${serve}({\n  port: 0,\n  fetch,\n  ${named},\n});`),
    ).toEqual([]);
    expect(openServers(`${serve}({\n  port: 8080,\n  fetch,\n});`)).toEqual([]);
  });
});

describe('planRuns', () => {
  test('starts the largest file first and runs small ones together', () => {
    const small = Array.from({ length: 7 }, (_, index) => ({
      path: `small-${index}`,
      bytes: 100,
    }));
    const runs = planRuns([
      ...small,
      { path: 'medium', bytes: 10_000 },
      { path: 'large', bytes: 90_000 },
    ]);
    expect(runs[0]).toEqual(['large']);
    expect(runs[1]).toEqual(['medium']);
    expect(runs.slice(2).map((files) => files.length)).toEqual([6, 1]);
    expect(runs.flat()).toHaveLength(9);
  });
});

describe('readTally', () => {
  test('reads the counts under their colours', () => {
    expect(
      readTally(
        '\u001B[32m 12 pass\u001B[0m\n 2 skip\n 1 todo\n\u001B[31m 3 fail\u001B[0m\nRan 18 tests across 2 files. [1.00s]\n',
      ),
    ).toEqual({ pass: 12, fail: 3, skip: 3, files: 2 });
  });

  test('says when a run never reached its counts', () => {
    expect(readTally('error: panic\n')).toBeNull();
  });
});

describe('a run', () => {
  test('passes when every file passed, and counts them', () => {
    const root = workspace({
      'a.test.ts': PASSES,
      'b.test.ts': large(PASSES),
      'c.test.ts': large(PASSES),
    });
    const { code, output } = run(root);
    expect(output).toContain('Ran 3 of 3 files');
    expect(output).toContain(' 3 pass');
    expect(code).toBe(0);
  });

  test('fails and names the file when one fails', () => {
    const root = workspace({
      'good.test.ts': large(PASSES),
      'bad.test.ts': large(FAILS),
    });
    const { code, output } = run(root);
    expect(output).toContain('FAILED (exit 1): bad.test.ts');
    expect(output).toContain('Ran 2 of 2 files');
    expect(code).toBe(1);
  });

  test('fails when a file ends the process before its tests are counted', () => {
    const root = workspace({
      'good.test.ts': large(PASSES),
      'quits.test.ts': large(`${PASSES}process.exit(0);\n`),
    });
    const { code, output } = run(root);
    expect(output).toContain('quits.test.ts');
    expect(output).toContain('Ran 1 of 2 files');
    expect(code).toBe(1);
  });

  test('fails before it starts when a test server names no address', () => {
    const serve = ['Bun', 'serve'].join('.');
    const root = workspace({
      'src/a.test.ts': PASSES,
      'src/b.test.ts': `${PASSES}${serve}({ port: 0, fetch });\n`,
    });
    const { code, output } = run(root);
    expect(output).toContain('Missing at src/b.test.ts:3');
    expect(output).not.toContain('pass');
    expect(code).toBe(1);
  });

  test('fails when nothing matches', () => {
    const root = workspace({ 'a.test.ts': PASSES });
    const { code, output } = run(root, 'renamed-folder/');
    expect(output).toContain('No test file matches renamed-folder/');
    expect(code).toBe(1);
  });

  test('keeps a replaced module from the other files', () => {
    const reads = (name: string, expected: string) =>
      large(`import { expect, mock, test } from 'bun:test';
${name === 'a' ? "await mock.module('./value', () => ({ value: 'replaced' }));" : ''}
const { value } = await import('./value');
test('reads', () => expect(value).toBe('${expected}'));
`);
    const root = workspace({
      'value.ts': "export const value = 'real';\n",
      'a.test.ts': reads('a', 'replaced'),
      'b.test.ts': reads('b', 'real'),
    });
    expect(run(root).code).toBe(0);
  });
});
