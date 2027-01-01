// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * A RUN that chains a required step and an optional cleanup into one sh
 * AND-OR list fails open when the cleanup's `|| true` is not braced: sh
 * groups `&&` and `||` left to right, so `install && swap && cleanup || true`
 * exits 0 when the install fails. The platform image shipped that way:
 * the pruner's production install printed Bun's "lockfile had changes, but
 * lockfile is frozen", its cleanup's `|| true` swallowed the exit, and the
 * runtime image carried the builder's full dev node_modules (#3996).
 *
 * This guard runs each such RUN's own text through /bin/sh, as BuildKit's
 * shell form does, with every command it calls replaced by a recording
 * double on a private PATH. A failed required step must fail the RUN; a
 * failed optional step must not. It also pins the pruner's manifests to
 * stage 1's: the one stage 1 copied and the pruner did not (tools/opengrep's)
 * was the lockfile change Bun refused. And it runs the root `prepare` the
 * pruner's install runs, which must start no hook tool while HUSKY=0.
 */

const PLATFORM_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const REPO_ROOT = path.resolve(PLATFORM_ROOT, '../..');
const PLATFORM_DOCKERFILE = path.join(PLATFORM_ROOT, 'Dockerfile');

/** Ends a script that hangs. Beside the other suites one that works has taken
 * 25 s, most of it waiting for its turn on the processor. */
const HANG_LIMIT_MS = 100_000;
const SANDBOX_RUNTIME_DOCKERFILE = path.join(
  REPO_ROOT,
  'services/sandbox-runtime/Dockerfile',
);
const ROOT_MANIFEST = path.join(REPO_ROOT, 'package.json');

interface Instruction {
  stage: string;
  keyword: string;
  args: string;
}

/**
 * Every instruction of a Dockerfile, joined as BuildKit joins them: a
 * trailing `\` continues the line, and full-line comments and blank lines
 * inside a continuation are dropped. `stage` is the `AS` name of the
 * enclosing FROM, or '' for an unnamed one.
 */
function parseInstructions(source: string): Instruction[] {
  const result: Instruction[] = [];
  let stage = '';
  let pending = '';
  for (const line of source.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    pending += line.replace(/\\\s*$/, '');
    if (/\\\s*$/.test(line)) continue;
    const [, word = '', args = ''] = /^\s*(\S+)\s*(.*)$/s.exec(pending) ?? [];
    pending = '';
    const keyword = word.toUpperCase();
    if (keyword === 'FROM') stage = /\sAS\s+(\S+)/i.exec(args)?.[1] ?? '';
    result.push({ stage, keyword, args });
  }
  return result;
}

function instructions(file: string): Instruction[] {
  return parseInstructions(readFileSync(file, 'utf8'));
}

/** Context and stage inputs reachable through FROM, COPY/ADD and RUN mounts. */
function contextInputs(
  source: string,
  stage: string,
  visited = new Set<string>(),
): Set<string> {
  const parsed = parseInstructions(source);
  const stages = parsed.filter((instruction) => instruction.keyword === 'FROM');
  const namedStages = new Map(
    stages.map((instruction) => [
      instruction.stage.toLowerCase(),
      instruction.stage,
    ]),
  );
  const inputs = new Set<string>();
  function resolve(reference: string): string | undefined {
    return /^\d+$/.test(reference)
      ? stages[Number(reference)]?.stage
      : namedStages.get(reference.toLowerCase());
  }
  function visit(reference: string): void {
    const name = resolve(reference);
    if (name === undefined || visited.has(name)) return;
    visited.add(name);
    for (const instruction of parsed.filter((item) => item.stage === name)) {
      const words = instruction.args.trim().split(/\s+/);
      if (instruction.keyword === 'FROM') {
        visit(words.find((word) => !word.startsWith('--')) ?? '');
      } else if (['COPY', 'ADD'].includes(instruction.keyword)) {
        const from = words.find((word) => word.startsWith('--from='));
        if (from !== undefined) {
          const parent = resolve(from.slice('--from='.length));
          // An external image or an empty reference cannot prove the local graph.
          expect(parent).toBeDefined();
          visit(parent ?? '');
        } else {
          for (const input of words
            .filter((word) => !word.startsWith('--'))
            .slice(0, -1)) {
            inputs.add(input);
          }
        }
      } else if (instruction.keyword === 'RUN') {
        for (const mount of instruction.args.matchAll(
          /(?:^|\s)--mount=(\S+)/g,
        )) {
          const options = mount[1] ?? '';
          const type = /(?:^|,)type=([^,]+)/.exec(options)?.[1] ?? 'bind';
          const from = /(?:^|,)from=([^,]*)/.exec(options)?.[1];
          expect(['bind', 'cache', 'tmpfs', 'secret', 'ssh']).toContain(type);
          if (type === 'bind' || from !== undefined) {
            // Bind is the default mount type and omitted from reads the context.
            expect(from).toBeTruthy();
            const parent = resolve(from ?? '');
            expect(parent).toBeDefined();
            visit(parent ?? '');
          }
        }
      }
    }
  }
  visit(stage);
  return inputs;
}

const isDependencyInput = (input: string) =>
  input === 'package.json' ||
  input.endsWith('/package.json') ||
  ['bun.lock', 'bunfig.toml', 'patches/'].includes(input);

function assertPrunerClosure(source: string): void {
  const dependencies = new Set<string>();
  const production = contextInputs(source, 'pruner', dependencies);
  const development = contextInputs(source, 'workspace-deps');
  expect(dependencies.has('pruner')).toBe(true);
  expect(dependencies.has('workspace-deps')).toBe(true);
  expect(dependencies.has('builder')).toBe(false);
  expect(dependencies.has('dev')).toBe(false);
  expect(production.has('bun.lock')).toBe(true);
  expect(production.has('patches/')).toBe(true);
  expect(production.size).toBeGreaterThanOrEqual(10);
  expect([...production].sort()).toEqual([...development].sort());
  expect([...production].every(isDependencyInput)).toBe(true);
}

/**
 * The sh command of the one RUN in `stage` that mentions `marker`, without
 * its `--mount` flags.
 */
function runCommand(file: string, stage: string, marker: string): string {
  const runs = instructions(file).filter(
    (instruction) =>
      instruction.stage === stage &&
      instruction.keyword === 'RUN' &&
      instruction.args.includes(marker),
  );
  if (runs.length !== 1) {
    throw new Error(
      `expected one RUN mentioning "${marker}" in stage "${stage}" of ${path.relative(REPO_ROOT, file)}, found ${runs.length} — update this guard alongside the Dockerfile`,
    );
  }
  return (runs[0]?.args ?? '').replace(/^(\s*--\S+)+\s+/, '').trim();
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A scratch directory whose `bin` holds a recording double for each of
 * `commands`: each appends `<name> <args>` to the call log (`CALL_LOG`),
 * then exits 1 when that line matches one of the sh `case` patterns in
 * `failing`, else 0. A command named in `outputs` prints that line first.
 */
function recordingDoubles(
  commands: string[],
  failing: string[],
  outputs: Record<string, string> = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dockerfile-fail-closed-'));
  tempDirs.push(dir);
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  for (const name of commands) {
    writeFileSync(
      path.join(bin, name),
      [
        '#!/bin/sh',
        `printf '%s\\n' "${name} $*" >> "$CALL_LOG"`,
        ...(name in outputs ? [`printf '%s\\n' '${outputs[name]}'`] : []),
        `case "${name} $*" in`,
        ...failing.map((pattern) => `  ${pattern}) exit 1 ;;`),
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
  return {
    dir,
    bin,
    log,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

/**
 * Run `command` through /bin/sh with a PATH holding only recording doubles
 * for `commands` (`recordingDoubles`). Builtins stay the shell's own, so
 * nothing is installed, moved or deleted; redirections into absolute paths
 * (other than /dev/null) are pointed into the scratch directory first.
 */
function runWithDoubles(
  command: string,
  commands: string[],
  failing: string[] = [],
  outputs: Record<string, string> = {},
) {
  const doubles = recordingDoubles(commands, failing, outputs);
  let redirects = 0;
  const contained = command.replace(
    /(>>?)\s*(\/(?!dev\/null\b)\S+)/g,
    (_match, operator: string) =>
      `${operator} ${path.join(doubles.dir, `redirect-${++redirects}`)}`,
  );
  const result = spawnSync('/bin/sh', ['-c', contained], {
    cwd: doubles.dir,
    env: { PATH: doubles.bin, CALL_LOG: doubles.log },
    encoding: 'utf8',
    timeout: HANG_LIMIT_MS,
  });
  return {
    error: result.error,
    status: result.status,
    stderr: result.stderr,
    calls: doubles.calls(),
  };
}

describe('platform pruner: the production install fails closed', () => {
  const command = runCommand(
    PLATFORM_DOCKERFILE,
    'pruner',
    'bun install --production',
  );
  const commands = ['bun', 'rm', 'mv', 'find'];
  const INSTALL = 'bun install --production';
  const SWAP = [
    'rm -rf /app/node_modules',
    'mv /tmp/workspace/node_modules /app/node_modules',
  ];
  const isCleanup = (call: string) =>
    call.startsWith('rm -rf /app/node_modules/') ||
    call.startsWith('find /app/node_modules ');

  it('installs, swaps the tree in, then cleans it', () => {
    const result = runWithDoubles(command, commands);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.calls.slice(0, 3)).toEqual([INSTALL, ...SWAP]);
    const cleanup = result.calls.slice(3);
    expect(cleanup.length).toBeGreaterThan(1);
    expect(cleanup.every(isCleanup)).toBe(true);
  });

  it('fails the build when the production install fails', () => {
    // Bun's frozen-lockfile refusal exits 1; nothing may be swapped or cleaned.
    const result = runWithDoubles(command, commands, [`"${INSTALL}"`]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([INSTALL]);
  });

  it.each(SWAP)('fails the build when `%s` fails', (step) => {
    const result = runWithDoubles(command, commands, [`"${step}"`]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.calls.at(-1)).toBe(step);
    expect(result.calls.some(isCleanup)).toBe(false);
  });

  it('tolerates every cleanup step failing', () => {
    const passing = runWithDoubles(command, commands);
    const result = runWithDoubles(command, commands, [
      '"rm -rf /app/node_modules/"*',
      '"find "*',
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    // Each cleanup step still ran after the one before it failed.
    expect(result.calls).toEqual(passing.calls);
  });
});

/**
 * The root manifest's `prepare`, which `bun install` runs after every install
 * of the repository, the pruner's production install included.
 */
function rootPrepare(): string {
  return z
    .object({ scripts: z.object({ prepare: z.string() }) })
    .parse(JSON.parse(readFileSync(ROOT_MANIFEST, 'utf8'))).scripts.prepare;
}

/** The absolute path of the `bun` on this suite's PATH. */
function bunExecutable(): string {
  const result = spawnSync(
    'bun',
    ['-e', 'process.stdout.write(process.execPath)'],
    { encoding: 'utf8', timeout: HANG_LIMIT_MS },
  );
  if (result.status !== 0 || !path.isAbsolute(result.stdout)) {
    throw new Error(
      `cannot locate bun: ${result.error?.message ?? result.stderr}`,
    );
  }
  return result.stdout;
}

describe('platform pruner: the production install starts no hook tool', () => {
  // HUSKY=0 tells husky to skip, but only husky reads it. The root `prepare`
  // was `bunx husky`, and the production install has no devDependencies, so
  // bunx first resolved husky into a tool cache of its own (a project and a
  // lockfile: "Saved lockfile" in the build log) only to hear it skip
  // (#4006). The `prepare` now asks HUSKY === '0' itself, the test husky
  // makes, before it starts bunx.
  const INSTALL = 'bun install --production';
  const SETUP = 'bunx husky';
  const prepare = rootPrepare();
  const bun = bunExecutable();

  /**
   * Run the root `prepare` through `bun <args>` in a scratch project whose
   * manifest holds nothing but that script. `bunx` is a recording double
   * (`recordingDoubles`); `bun` is the real one, linked beside it, and the
   * PATH holds nothing else.
   */
  function runPrepare(
    args: string[],
    env: Record<string, string>,
    failing: string[] = [],
  ) {
    const doubles = recordingDoubles(['bunx'], failing);
    symlinkSync(bun, path.join(doubles.bin, 'bun'));
    const project = path.join(doubles.dir, 'project');
    mkdirSync(project);
    writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        name: 'root-prepare',
        private: true,
        scripts: { prepare },
      }),
    );
    const result = spawnSync(path.join(doubles.bin, 'bun'), args, {
      cwd: project,
      env: {
        PATH: doubles.bin,
        HOME: doubles.dir,
        TMPDIR: doubles.dir,
        BUN_INSTALL_CACHE_DIR: path.join(doubles.dir, 'cache'),
        CALL_LOG: doubles.log,
        ...env,
      },
      encoding: 'utf8',
      timeout: HANG_LIMIT_MS,
    });
    return {
      error: result.error,
      status: result.status,
      stderr: result.stderr,
      calls: doubles.calls(),
    };
  }

  // How `bun install` runs a lifecycle script: through the system shell (the
  // pruner's own command, on a project with nothing to install), or through
  // Bun Shell (`bun exec`) where it finds no system shell, as on Windows.
  const runners: [string, string[]][] = [
    [INSTALL, ['install', '--production']],
    ['bun exec', ['exec', prepare]],
  ];
  // Husky skips on exactly '0'; any other value asks for the hooks.
  const wanted = runners.flatMap(
    ([runner, args]): [string, string, string[], Record<string, string>][] => [
      ['unset', runner, args, {}],
      ['1', runner, args, { HUSKY: '1' }],
      ['empty', runner, args, { HUSKY: '' }],
    ],
  );

  it('runs with hook setup disabled', () => {
    expect(runCommand(PLATFORM_DOCKERFILE, 'pruner', INSTALL)).toMatch(
      /^HUSKY=0 bun install --production\s/,
    );
  });

  it.each(runners)('starts no bunx when HUSKY=0 (%s)', (_runner, args) => {
    const result = runPrepare(args, { HUSKY: '0' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([]);
  });

  it.each(wanted)(
    'sets the hooks up with `bunx husky` when HUSKY is %s (%s)',
    (_husky, _runner, args, env) => {
      const result = runPrepare(args, env);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([SETUP]);
    },
  );

  it.each(runners)('fails when the hook setup fails (%s)', (_runner, args) => {
    const result = runPrepare(args, {}, [`"${SETUP}"`]);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([SETUP]);
  });
});

describe('platform pruner manifests', () => {
  it('keeps production dependencies independent of every source and build stage', () => {
    const source = readFileSync(PLATFORM_DOCKERFILE, 'utf8');
    assertPrunerClosure(source);
    const production = contextInputs(source, 'pruner');
    const development = contextInputs(source, 'workspace-deps');
    expect(production.has('bun.lock')).toBe(true);
    expect(production.has('patches/')).toBe(true);
    expect(production.size).toBeGreaterThanOrEqual(10);
    expect([...production].every(isDependencyInput)).toBe(true);
    expect([...production].sort()).toEqual([...development].sort());

    // Lock the prior regression: inheriting builder makes source-only edits
    // reinstall dependencies, even when the manifests themselves are unchanged.
    const regressed = source.replace(
      /FROM \S+ AS pruner/,
      'FROM builder AS pruner',
    );
    const changed = contextInputs(regressed, 'pruner');
    expect(changed.has('services/platform/app')).toBe(true);
    expect([...changed].sort()).not.toEqual([...development].sort());

    // Only the installed dependency tree comes from this manifest-only stage.
    const copies = instructions(PLATFORM_DOCKERFILE).filter(
      (instruction) =>
        instruction.stage === 'runner' &&
        instruction.keyword === 'COPY' &&
        instruction.args.includes('--from=pruner'),
    );
    expect(copies.map((instruction) => instruction.args)).toEqual([
      '--from=pruner --chown=app:app /app/node_modules ./node_modules',
    ]);
  });

  it('detects application source shared by both dependency input graphs', () => {
    const source = readFileSync(PLATFORM_DOCKERFILE, 'utf8').replace(
      /(FROM \S+ AS workspace-deps)/,
      '$1\nCOPY services/platform/app /app/unexpected-source/',
    );
    const production = contextInputs(source, 'pruner');
    const development = contextInputs(source, 'workspace-deps');
    // Graph equality alone misses a source copied into their shared parent.
    expect([...production].sort()).toEqual([...development].sort());
    expect(production.has('services/platform/app')).toBe(true);
    expect([...production].every(isDependencyInput)).toBe(false);
  });

  /**
   * Install-root-relative paths of the files a stage's COPYs (with exactly
   * the given `--from`, '' for the build context) place under `root`, each
   * checked to come from the same relative path under `sourceRoot`.
   */
  function manifests(
    stage: string,
    from: string,
    sourceRoot: string,
    root: string,
    config = readFileSync(PLATFORM_DOCKERFILE, 'utf8'),
  ): Set<string> {
    const placed = new Set<string>();
    for (const instruction of parseInstructions(config)) {
      if (instruction.stage !== stage || instruction.keyword !== 'COPY') {
        continue;
      }
      const words = instruction.args.trim().split(/\s+/);
      const fromFlag = words.find((word) => word.startsWith('--from=')) ?? '';
      if (fromFlag !== from) continue;
      const [destination = '', ...sources] = words
        .filter((word) => !word.startsWith('--'))
        .reverse();
      expect(destination.startsWith(root)).toBe(true);
      for (const source of sources) {
        // A directory source (`patches/ ./patches/`) lands as the directory.
        const file = source.endsWith('/')
          ? destination.slice(root.length)
          : path.posix.join(
              destination.slice(root.length),
              path.posix.basename(source),
            );
        expect(source).toBe(`${sourceRoot}${file}`);
        placed.add(file);
      }
    }
    return placed;
  }

  it('gives the production install every manifest stage 1 installed from', () => {
    const stage1 = manifests('workspace-deps', '', '', './');
    const pruner = manifests(
      'pruner',
      '--from=workspace-deps',
      '/app/',
      '/tmp/workspace/',
    );
    // Sanity: the parser saw both lists.
    expect(stage1.has('bun.lock')).toBe(true);
    expect(stage1.size).toBeGreaterThanOrEqual(10);
    // A manifest stage 1 installed from but the pruner lacks changes the
    // workspace graph, and --production refuses the lockfile stage 1 wrote.
    expect([...pruner].sort()).toEqual([...stage1].sort());
  });

  it.each(['tools/opengrep/package.json', 'patches/'])(
    'detects a pruner missing %s',
    (missing) => {
      const source = readFileSync(PLATFORM_DOCKERFILE, 'utf8');
      const incomplete = source
        .split('\n')
        .filter(
          (line) =>
            !line.startsWith(`COPY --from=workspace-deps /app/${missing}`),
        )
        .join('\n');
      expect(incomplete).not.toBe(source);
      const stage1 = manifests('workspace-deps', '', '', './', incomplete);
      const pruner = manifests(
        'pruner',
        '--from=workspace-deps',
        '/app/',
        '/tmp/workspace/',
        incomplete,
      );
      expect([...pruner].sort()).not.toEqual([...stage1].sort());
      expect(pruner.has(missing)).toBe(false);
    },
  );

  it('detects a manifest copied to the wrong workspace path', () => {
    const source = readFileSync(PLATFORM_DOCKERFILE, 'utf8').replace(
      '/app/tools/opengrep/package.json /tmp/workspace/tools/opengrep/',
      '/app/tools/opengrep/package.json /tmp/workspace/tools/other/',
    );
    expect(() =>
      manifests(
        'pruner',
        '--from=workspace-deps',
        '/app/',
        '/tmp/workspace/',
        source,
      ),
    ).toThrow();
  });
});

describe('platform production dependency branch', () => {
  const source = readFileSync(PLATFORM_DOCKERFILE, 'utf8');
  const all = parseInstructions(source);

  it.each([
    source.replace('FROM bun-base AS pruner', 'FROM builder AS pruner'),
    source.replace(
      'FROM bun-base AS pruner',
      'FROM builder AS source-alias\nFROM source-alias AS pruner',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'COPY --from=builder /app/services/platform/app /app/leaked\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type=bind,from=builder,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'COPY services/platform/app /app/leaked\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'ADD services/platform/app /app/leaked\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type=bind,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=source=services/platform/app,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type=bind,from=,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'COPY --from=4 /app/services/platform/app /app/leaked\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type=cache,from=builder,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type="bind",target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
    source.replace(
      'WORKDIR /tmp/workspace',
      'RUN --mount=type=bind,from=external-source,target=/tmp/source true\nWORKDIR /tmp/workspace',
    ),
  ])(
    'rejects source ancestry or source reads in the dependency branch (%#)',
    (mutated) => {
      expect(() => assertPrunerClosure(mutated)).toThrow();
    },
  );

  it('preserves the builder bare toolchain and production install environment', () => {
    for (const stage of ['builder', 'pruner']) {
      expect(
        all.find(
          (instruction) =>
            instruction.stage === stage && instruction.keyword === 'FROM',
        )?.args,
      ).toBe(`bun-base AS ${stage}`);
    }
    expect(
      all
        .filter((instruction) => instruction.stage === 'bun-base')
        .map(
          // The base image's digest is Renovate's to move; the stage's shape is
          // this guard's.
          (instruction) =>
            `${instruction.keyword} ${instruction.args.replace(/@sha256:[a-f0-9]{64}/, '')}`,
        ),
    ).toEqual([
      'FROM debian:bookworm-slim AS bun-base',
      'COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun',
      'RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx',
      'WORKDIR /app',
    ]);
    for (const stage of ['builder', 'pruner']) {
      expect(
        all
          .filter(
            (instruction) =>
              instruction.stage === stage && instruction.keyword === 'ENV',
          )
          .map((instruction) => instruction.args),
      ).toEqual(['NODE_ENV=production']);
    }
  });

  function assertRunnerClosure(dockerfile: string): void {
    const parsed = parseInstructions(dockerfile);
    expect(
      parsed
        .filter(
          (instruction) =>
            instruction.stage === 'runner' && instruction.keyword === 'WORKDIR',
        )
        .map((instruction) => instruction.args),
    ).toEqual(['/app']);
    // Runtime workspace symlinks need the full package sources in the builder.
    for (const name of ['shared', 'ui']) {
      expect(
        parsed.some(
          (instruction) =>
            instruction.stage === 'builder' &&
            instruction.keyword === 'COPY' &&
            instruction.args === `packages/${name} ./packages/${name}`,
        ),
      ).toBe(true);
    }
    const expected = [
      ['dist', './dist'],
      ['dist-seo', './dist-seo'],
      ['server.ts', './'],
      ['telemetry.ts', './'],
      ['sla-targets.ts', './'],
      ['status-probe.ts', './'],
      ['lib', './lib'],
      ['backend', './backend'],
      ['messages', './messages'],
      ['package.json', './'],
      ['docker-entrypoint.sh', './'],
      ['env.sh', './'],
    ].map(
      ([file, destination]) =>
        `builder app:app /app/services/platform/${file} ${destination}`,
    );
    expected.push(
      'builder app:app /app/packages ./packages',
      'pruner app:app /app/node_modules ./node_modules',
      'bun-bin - /usr/local/bin/bun /usr/local/bin/bun',
      'node-bin - /usr/local/bin/node /usr/local/bin/node',
      'context app:app services/db/migrations/knowledge-db ./db/migrations/knowledge-db',
      'context app:app configs/platform/system/ /app/system/',
      'context app:app configs/platform/custom/ /app/builtin/',
    );
    const actual = parsed
      .filter(
        (instruction) =>
          instruction.stage === 'runner' &&
          ['COPY', 'ADD'].includes(instruction.keyword),
      )
      .flatMap((instruction) => {
        const words = instruction.args.split(/\s+/);
        const from = words
          .find((word) => word.startsWith('--from='))
          ?.slice('--from='.length);
        const owner = words
          .find((word) => word.startsWith('--chown='))
          ?.slice('--chown='.length);
        const paths = words.filter((word) => !word.startsWith('--'));
        const destination = paths.at(-1);
        return paths
          .slice(0, -1)
          .map(
            (file) =>
              `${from ?? 'context'} ${owner ?? '-'} ${file} ${destination}`,
          );
      });
    expect(actual.sort()).toEqual(expected.sort());
  }

  it('ships complete builder sources and packages with only pruned production dependencies', () => {
    assertRunnerClosure(source);
  });

  it.each([
    source.replace(
      /^(FROM debian:bookworm-slim\S* AS runner)$/m,
      '$1\nWORKDIR /tmp/runtime',
    ),
    source.replace(
      '--from=builder --chown=app:app /app/packages',
      '--from=pruner --chown=app:app /app/packages',
    ),
    source.replace(
      '--from=pruner --chown=app:app /app/node_modules',
      '--from=builder --chown=app:app /app/node_modules',
    ),
    source.replace(
      '--from=builder --chown=app:app /app/services/platform/lib',
      '--from=builder /app/services/platform/lib',
    ),
    source.replace(
      'COPY packages/shared ./packages/shared',
      'COPY packages/shared/package.json ./packages/shared/',
    ),
    source.replace(
      'RUN chmod +x ./docker-entrypoint.sh',
      'COPY services/platform/lib ./lib\nRUN chmod +x ./docker-entrypoint.sh',
    ),
  ])('rejects incomplete or unowned runtime copies (%#)', (mutated) => {
    // A replacement that matched nothing leaves the source whole, and the case
    // would then fail (or pass) for the wrong reason.
    expect(mutated).not.toBe(source);
    expect(() => assertRunnerClosure(mutated)).toThrow();
  });
});

describe('platform runner: system packages fail closed', () => {
  const command = runCommand(PLATFORM_DOCKERFILE, 'runner', 'groupadd');
  const commands = [
    'apt-get',
    'curl',
    'dpkg',
    'dpkg-query',
    'node',
    'sha256sum',
    'chmod',
    'mkdir',
    'groupadd',
    'useradd',
    'rm',
  ];
  const run = (failing: string[] = [], arch = 'amd64', nodeAnswer = '-17') =>
    runWithDoubles(command, commands, failing, {
      dpkg: arch,
      'dpkg-query': 'installed',
      node: nodeAnswer,
    });

  it.each(['amd64', 'arm64'])(
    'installs, fetches and checks SOPS, creates the app user, then cleans up (%s)',
    (arch) => {
      const result = run([], arch);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.calls.map((call) => call.split(' ')[0])).toEqual([
        'apt-get',
        'apt-get',
        'dpkg-query',
        'dpkg',
        'node',
        'dpkg',
        'curl',
        'sha256sum',
        'chmod',
        'mkdir',
        'chmod',
        'groupadd',
        'useradd',
        'mkdir',
        'chmod',
        'rm',
      ]);
      expect(result.calls.find((call) => call.startsWith('curl '))).toContain(
        `.linux.${arch} `,
      );
    },
  );

  it('refuses an architecture it has no SOPS digest for', () => {
    const result = run([], 'riscv64');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unsupported arch for sops: riscv64');
    expect(result.calls.some((call) => call.startsWith('curl '))).toBe(false);
  });

  it('refuses a libbrotli1 older than its security fix', () => {
    const check = 'dpkg --compare-versions installed ge 1.0.9-2+deb12u1';
    expect(run().calls).toContain(check);
    const result = run([`"${check}"`]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'libbrotli1 installed is older than the fixed 1.0.9-2+deb12u1',
    );
    // Nothing after the check ran.
    expect(result.calls.at(-1)).toBe(check);
  });

  it('refuses a Node whose own Brotli lacks the same fix', () => {
    const result = run([], 'amd64', 'undefined');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'has a Brotli without the fix for CVE-2026-111497',
    );
    expect(result.calls.at(-1)).toBe('node --version');
  });

  it.each([
    ['the package install', '"apt-get install "*'],
    ['the libbrotli1 version query', '"dpkg-query "*'],
    ['the question to Node', '"node -p "*'],
    ['the SOPS download', '"curl "*'],
    ['the SOPS checksum', '"sha256sum "*'],
  ])('fails the build when %s fails', (_step, pattern) => {
    const result = run([pattern]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.calls.some((call) => call.startsWith('groupadd'))).toBe(
      false,
    );
  });

  it('tolerates the app group and user already existing', () => {
    const passing = run();
    const result = run(['"groupadd "*', '"useradd "*']);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(passing.calls);
  });
});

describe("sandbox-runtime: Node's own Brotli has its security fix", () => {
  // The step calls Node by its path: PATH names it only further down.
  const command = runCommand(
    SANDBOX_RUNTIME_DOCKERFILE,
    'runtime',
    '/opt/node/bin/nodejs',
  ).replaceAll('/opt/node/bin/node ', 'node ');
  const run = (answer: string, failing: string[] = []) =>
    runWithDoubles(command, ['ln', 'node'], failing, { node: answer });

  it('accepts a Node that knows the error code of the fix', () => {
    const result = run('-17');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.calls.filter((call) => call.startsWith('node '))).toEqual([
      "node -p require('node:zlib').constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH",
    ]);
  });

  it('refuses one that does not', () => {
    const result = run('undefined');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'has a Brotli without the fix for CVE-2026-111497',
    );
  });

  it('refuses one that does not start', () => {
    expect(run('-17', ['"node -p "*']).status).toBe(1);
  });
});

/**
 * The image ships no browser older than the floor its Dockerfile names. The
 * step asks the installed program itself, where the image's libraries are: one
 * that does not start there stops the build as well.
 */
describe('sandbox-runtime: the browser starts and is not older than its floor', () => {
  const command = runCommand(
    SANDBOX_RUNTIME_DOCKERFILE,
    'runtime',
    '--write-manifests',
  );
  const FLOOR = '160.0.8195.19';
  const COMPARE = `dpkg --compare-versions ${FLOOR} ge ${FLOOR}`;
  const run = (
    answer = `Google Chrome for Testing ${FLOOR}`,
    failing: string[] = [],
  ) =>
    runWithDoubles(command, ['python3', 'jq', 'the-browser', 'dpkg'], failing, {
      jq: 'the-browser',
      'the-browser': answer,
    });

  it('asks the recorded program for its version, after the manifests', () => {
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      'python3 -Es /usr/local/bin/tale-playwright-mcp --write-manifests /opt/tale/playwright-mcp/args.json',
      'jq -er .executablePath /opt/tale/playwright-mcp/browser.json',
      'the-browser --version',
      COMPARE,
    ]);
  });

  it('refuses a browser older than the floor', () => {
    const old = '141.0.7390.37';
    const result = run(`Chromium ${old}`, [
      `"dpkg --compare-versions ${old} ge ${FLOOR}"`,
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Chromium ${old} is older than the floor, ${FLOOR}`,
    );
  });

  it.each([
    ['the recording of the manifests', '"python3 "*'],
    ['the lookup of the program', '"jq "*'],
    ['the start of the browser', '"the-browser --version"'],
    ['the comparison', '"dpkg "*'],
  ])('fails the build when %s fails', (_step, pattern) => {
    const result = run(undefined, [pattern]);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
  });
});

describe('sandbox-runtime: independently cached toolchains', () => {
  const source = instructions(SANDBOX_RUNTIME_DOCKERFILE);
  const pins = [
    ['claude-build', 'CLAUDE_CODE_VERSION'],
    ['opencode-build', 'OPENCODE_VERSION'],
    ['cursor-build', 'CURSOR_AGENT_VERSION'],
    ['hermes-build', 'HERMES_AGENT_VERSION'],
    ['gemini-build', 'GEMINI_CLI_VERSION'],
    ['codex-build', 'CODEX_VERSION'],
    ['pi-build', 'PI_CODING_AGENT_VERSION'],
    ['openclaw-build', 'OPENCLAW_VERSION'],
    ['qwen-build', 'QWEN_CODE_VERSION'],
    ['playwright-build', 'PLAYWRIGHT_MCP_VERSION'],
    ['gh-build', 'GH_VERSION'],
    ['vision-build', 'PILLOW_VERSION'],
  ];
  const base = source.filter((item) => item.stage === 'tooling-base');
  const stageNames = new Set(
    source.filter((item) => item.keyword === 'FROM').map((item) => item.stage),
  );

  /**
   * Every stage of this Dockerfile that `stage` builds on: its FROM chain and
   * the stages it copies or mounts from. External images are leaves.
   */
  function reachedStages(stage: string, reached = new Set<string>()) {
    if (!stageNames.has(stage) || reached.has(stage)) return reached;
    reached.add(stage);
    for (const item of source.filter((entry) => entry.stage === stage)) {
      const words = item.args.trim().split(/\s+/);
      if (item.keyword === 'FROM') {
        reachedStages(
          words.find((word) => !word.startsWith('--')) ?? '',
          reached,
        );
      }
      for (const word of words) {
        const from = /(?:^--from=|[,=]from=)([^,\s]+)/.exec(word)?.[1];
        if (from !== undefined) reachedStages(from, reached);
      }
    }
    return reached;
  }

  /** The runtime stage's COPYs of what `stage` built. */
  function runtimeCopies(stage: string): Instruction[] {
    return source.filter(
      (item) =>
        item.stage === 'runtime' &&
        item.keyword === 'COPY' &&
        item.args.includes(`--from=${stage} `),
    );
  }

  it('keeps version pins out of the shared OS and document layers', () => {
    expect(base.some((item) => item.keyword === 'FROM')).toBe(true);
    expect(
      base.filter((item) => item.keyword === 'ARG').map((item) => item.args),
    ).toEqual(['TARGETARCH']);
    for (const tool of ['libreoffice-writer', 'texlive-xetex', 'docker-ce']) {
      expect(
        base.some((item) => item.keyword === 'RUN' && item.args.includes(tool)),
      ).toBe(true);
    }
    expect(
      source.find((item) => item.stage === 'runtime' && item.keyword === 'FROM')
        ?.args,
    ).toBe('tooling-base AS runtime');
  });

  // An ENV changes the cache key of every RUN after it: one in the OS chain
  // rebuilt every apt set below it and every stage built on them.
  it('keeps environment variables out of the OS chain', () => {
    expect(base.filter((item) => item.keyword === 'ENV')).toEqual([]);
  });

  it('runs the apt sets from the stablest to the most often extended', () => {
    const installs = base.filter(
      (item) => item.keyword === 'RUN' && item.args.includes('apt-get install'),
    );
    const position = (pkg: string) =>
      installs.findIndex((item) => item.args.includes(` ${pkg} `));
    const order = [
      'fonts-noto-cjk',
      'libreoffice-writer',
      'texlive-xetex',
      'docker-ce',
      'build-essential',
      'openssh-client',
    ].map(position);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(new Set(order).size).toBe(order.length);
    expect(order.at(-1)).toBe(installs.length - 1);
  });

  it.each(pins)(
    'isolates %s from every other version pin and from the OS chain',
    (stage, pin) => {
      expect(
        source
          .filter(
            (item) => item.keyword === 'ARG' && item.args.startsWith(`${pin}=`),
          )
          .map((item) => item.stage),
      ).toEqual([stage]);
      expect(reachedStages(stage).has('tooling-base')).toBe(false);
      const copies = runtimeCopies(stage);
      expect(copies.length).toBeGreaterThan(0);
      expect(copies.every((item) => item.args.startsWith('--link '))).toBe(
        true,
      );
    },
  );

  // Cursor ships its npm packages inside a prebuilt archive, so no lock file
  // here shows their versions. 2026.12.23 is checked to bundle piscina 4.9.4,
  // which fixes CVE-2026-102992; 2026.10.01 bundled 4.9.3. The container test
  // reads the installed package itself.
  it('pins a Cursor release that bundles the patched piscina', () => {
    const pin = source.find(
      (item) =>
        item.keyword === 'ARG' && item.args.startsWith('CURSOR_AGENT_VERSION='),
    )?.args;
    const released = /=(\d{4}\.\d{2}\.\d{2})-[0-9a-f]+$/.exec(pin ?? '')?.[1];
    expect(released).toBeDefined();
    // Zero-padded dates order as text.
    expect((released ?? '') >= '2026.12.23').toBe(true);
  });

  it.each(['document-python-build', 'document-node-build'])(
    'installs %s outside the OS chain, as layers of their own',
    (stage) => {
      expect(reachedStages(stage).has('tooling-base')).toBe(false);
      const copies = runtimeCopies(stage);
      expect(copies.length).toBeGreaterThan(0);
      expect(copies.every((item) => item.args.startsWith('--link '))).toBe(
        true,
      );
    },
  );

  it('reaches the OS chain from nothing but the runtime stage', () => {
    const builtOnBase = [...stageNames].filter(
      (stage) =>
        stage !== 'tooling-base' && reachedStages(stage).has('tooling-base'),
    );
    expect(builtOnBase).toEqual(['runtime']);
  });

  it('exports the complete private Hermes prefix, including wheel data files', () => {
    expect(runtimeCopies('hermes-build').map((item) => item.args)).toEqual([
      '--link --from=hermes-build /opt/tale-hermes/ /usr/local/',
    ]);
  });
});

/**
 * The gh release binary carries the Go toolchain and modules it was built
 * with, so only a newer gh release clears an advisory in either. gh 2.89.0 is
 * the first built with a google.golang.org/grpc that has the fix for
 * CVE-2026-33186 (1.79.3); its Go is also past the fix for CVE-2025-68121.
 */
describe('sandbox-runtime: the gh release is past its known advisories', () => {
  it('pins gh 2.89.0 or newer', () => {
    const pin = instructions(SANDBOX_RUNTIME_DOCKERFILE).find(
      (item) => item.keyword === 'ARG' && item.args.startsWith('GH_VERSION='),
    )?.args;
    const [, major, minor] =
      /^GH_VERSION=(\d+)\.(\d+)\.\d+$/.exec(pin ?? '') ?? [];
    expect(major, `not an exact release: ${pin}`).toBeDefined();
    expect(Number(major)).toBeGreaterThanOrEqual(2);
    if (Number(major) === 2) {
      expect(Number(minor)).toBeGreaterThanOrEqual(89);
    }
  });
});

/**
 * A version alone does not fix what a registry serves, and says nothing about
 * the package's dependencies. Every npm and pip install of the image therefore
 * takes a committed lock whose hashes the installer checks. The version ARG
 * beside a lock is what the container test and a reader go by, so a lock that
 * moved without its ARG (or the reverse) fails here.
 */
describe('sandbox-runtime: package installs are pinned by hash', () => {
  const source = instructions(SANDBOX_RUNTIME_DOCKERFILE);
  const runtimeRoot = path.dirname(SANDBOX_RUNTIME_DOCKERFILE);

  const npmLocks = [
    [
      'claude-build',
      'CLAUDE_CODE_VERSION',
      'claude-code',
      '@anthropic-ai/claude-code',
    ],
    [
      'playwright-build',
      'PLAYWRIGHT_MCP_VERSION',
      'playwright-mcp',
      '@playwright/mcp',
    ],
    ['gemini-build', 'GEMINI_CLI_VERSION', 'gemini-cli', '@google/gemini-cli'],
    ['codex-build', 'CODEX_VERSION', 'codex', '@openai/codex'],
    ['openclaw-build', 'OPENCLAW_VERSION', 'openclaw', 'openclaw'],
    ['qwen-build', 'QWEN_CODE_VERSION', 'qwen-code', '@qwen-code/qwen-code'],
    [
      'pi-build',
      'PI_CODING_AGENT_VERSION',
      'pi',
      '@earendil-works/pi-coding-agent',
    ],
  ] as const;

  const pythonLocks = [
    [
      'hermes-build',
      'HERMES_AGENT_VERSION',
      'hermes-python-requirements.txt',
      'hermes-agent',
    ],
    [
      'vision-build',
      'PILLOW_VERSION',
      'vision-python-requirements.txt',
      'pillow',
    ],
  ] as const;

  const manifestSchema = z.object({
    dependencies: z.record(z.string(), z.string()),
  });
  const lockSchema = z.object({
    packages: z.record(
      z.string(),
      z.object({
        version: z.string().optional(),
        resolved: z.string().optional(),
        integrity: z.string().optional(),
        inBundle: z.boolean().optional(),
        dependencies: z.record(z.string(), z.string()).optional(),
      }),
    ),
  });

  type LockPackages = z.infer<typeof lockSchema>['packages'];

  /**
   * The locked packages no hash covers. A bundled package has no hash of its
   * own: it arrives inside the tarball of a package above it, whose hash
   * covers it, so it counts only when no such package is in the lock.
   */
  function unhashedPackages(packages: LockPackages): string[] {
    const hashed = (key: string): boolean => {
      const entry = packages[key];
      if (!entry) return false;
      if (entry.inBundle) {
        const parent = key.lastIndexOf('/node_modules/');
        return parent > 0 && hashed(key.slice(0, parent));
      }
      return (
        entry.integrity?.startsWith('sha512-') === true &&
        entry.resolved?.startsWith('https://registry.npmjs.org/') === true
      );
    };
    return Object.keys(packages).filter((key) => !hashed(key));
  }

  /** The npm and pip install commands of a RUN that check no hash. */
  function unhashedInstalls(run: string): string[] {
    return run
      .split(/&&|\|\||;|\n/)
      .map((command) => command.trim())
      .filter(
        (command) =>
          /\bnpm\s+(?:install|i|add)\b/.test(command) ||
          (/\bpip3?\s+install\b/.test(command) &&
            !(
              command.includes('--require-hashes') &&
              command.includes('--only-binary=:all:')
            )),
      );
  }

  function pinnedVersion(pin: string): string | undefined {
    return source
      .find((item) => item.keyword === 'ARG' && item.args.startsWith(`${pin}=`))
      ?.args.slice(pin.length + 1);
  }

  /** Whether `stage` copies `file` in from the build context. */
  function copiesIn(stage: string, file: string): boolean {
    return source.some(
      (item) =>
        item.stage === stage &&
        item.keyword === 'COPY' &&
        item.args.split(/\s+/).includes(`services/sandbox-runtime/${file}`),
    );
  }

  /** Name to version of a hashed requirements file; throws on any other line. */
  function requirements(file: string): Map<string, string> {
    const pins = new Map<string, string>();
    for (const line of readFileSync(path.join(runtimeRoot, file), 'utf8').split(
      '\n',
    )) {
      if (line === '' || line.startsWith('#')) continue;
      const match = /^([\w.-]+)==(\S+)(?: --hash=sha256:[a-f0-9]{64})+$/.exec(
        line,
      );
      if (!match) throw new Error(`${file}: not a hashed pin: ${line}`);
      // PyPI reads case and runs of `-`, `_` and `.` in a name as one.
      pins.set(match[1].toLowerCase().replace(/[-_.]+/g, '-'), match[2]);
    }
    return pins;
  }

  it.each([
    ['npm install -g --prefix /opt/agents "x@1.0.0"', 1],
    ['npm ci --prefix /opt/agents/lib && npm cache clean --force', 0],
    ['pip install --no-cache-dir "x==1.0.0"', 1],
    ['python3 -m pip install --require-hashes -r x.txt', 1],
    ['pip install --require-hashes --only-binary=:all: -r x.txt', 0],
  ])('tells a hashed install from an unhashed one: %s', (run, count) => {
    expect(unhashedInstalls(run)).toHaveLength(count);
  });

  it('accepts a bundled package only inside a hashed one', () => {
    const hash = {
      integrity: 'sha512-x',
      resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
    };
    expect(
      unhashedPackages({
        'node_modules/a': hash,
        'node_modules/a/node_modules/b': { inBundle: true },
        'node_modules/a/node_modules/b/node_modules/c': { inBundle: true },
        'node_modules/a/node_modules/d': {},
        'node_modules/a/node_modules/d/node_modules/e': { inBundle: true },
        'node_modules/f': { inBundle: true },
      }),
    ).toEqual([
      'node_modules/a/node_modules/d',
      'node_modules/a/node_modules/d/node_modules/e',
      'node_modules/f',
    ]);
  });

  // CVE-2026-137199: cross-spawn before 7.1.0.
  it.each(['openclaw', 'pi'])(
    'locks %s to a cross-spawn with the fix',
    (directory) => {
      const { packages } = lockSchema.parse(
        JSON.parse(
          readFileSync(
            path.join(
              runtimeRoot,
              `harness-node/${directory}/package-lock.json`,
            ),
            'utf8',
          ),
        ),
      );
      const versions = Object.entries(packages)
        .filter(([key]) => key.endsWith('node_modules/cross-spawn'))
        .map(([, entry]) => entry.version ?? '');
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        const [major, minor] = version.split('.').map(Number);
        expect(major > 7 || (major === 7 && minor >= 1), version).toBe(true);
      }
    },
  );

  it('installs no package by version alone', () => {
    const stages = source
      .filter(
        (item) =>
          item.keyword === 'RUN' && unhashedInstalls(item.args).length > 0,
      )
      .map((item) => item.stage);
    expect(stages).toEqual([]);
  });

  it.each(npmLocks)(
    '%s installs the lock that %s names',
    (stage, pin, directory, name) => {
      const files = ['package.json', 'package-lock.json'].map(
        (file) => `harness-node/${directory}/${file}`,
      );
      for (const file of files) expect(copiesIn(stage, file)).toBe(true);
      const [manifest, lock] = files.map((file) =>
        JSON.parse(readFileSync(path.join(runtimeRoot, file), 'utf8')),
      );
      const expected = { [name]: pinnedVersion(pin) };
      expect(manifestSchema.parse(manifest).dependencies).toEqual(expected);
      const { '': root, ...packages } = lockSchema.parse(lock).packages;
      expect(root.dependencies).toEqual(expected);
      expect(packages[`node_modules/${name}`]?.version).toBe(
        pinnedVersion(pin),
      );
      expect(unhashedPackages(packages)).toEqual([]);
    },
  );

  it.each(pythonLocks)(
    '%s installs the lock that %s names',
    (stage, pin, file, name) => {
      expect(copiesIn(stage, file)).toBe(true);
      expect(requirements(file).get(name)).toBe(pinnedVersion(pin));
    },
  );

  // Pillow before 13.0.0 has known advisories (CVE-2026-112398 among them), and
  // the vision tool opens images a session was given.
  it('locks the vision tool to a Pillow with the fixes', () => {
    const pillow = requirements('vision-python-requirements.txt').get('pillow');
    expect(Number(pillow?.split('.')[0])).toBeGreaterThanOrEqual(13);
  });

  // Hermes installs over the document libraries: a second version of one of
  // them would shadow the locked one in the shared environment.
  it('locks Hermes to the document libraries it shares', () => {
    const documents = requirements('document-python-requirements.txt');
    const shared = [...requirements('hermes-python-requirements.txt')].filter(
      ([name]) => documents.has(name),
    );
    expect(shared.length).toBeGreaterThan(0);
    expect(shared).toEqual(shared.map(([name]) => [name, documents.get(name)]));
  });

  // Pillow before 13.0.0 overflows the heap when it saves a TIFF to memory
  // (CVE-2026-112393).
  it.each([
    'document-python-requirements.txt',
    'hermes-python-requirements.txt',
  ])('locks a Pillow without the TIFF heap overflow in %s', (file) => {
    const major = Number(requirements(file).get('pillow')?.split('.')[0]);
    expect(major).toBeGreaterThanOrEqual(13);
  });

  // certifi before 2026.10.18 and cryptography before 50.0.0 have known
  // advisories (CVE-2026-144304 and CVE-2026-69247 among them). certifi
  // 2026.10.18 dropped every emSign root; 2026.10.19 restores the unaffected.
  it.each([
    'document-python-requirements.txt',
    'hermes-python-requirements.txt',
  ])('locks a certifi and a cryptography with the fixes in %s', (file) => {
    const [year = 0, month = 0, day = 0] = (
      requirements(file).get('certifi') ?? ''
    )
      .split('.')
      .map(Number);
    expect(year * 10_000 + month * 100 + day).toBeGreaterThanOrEqual(
      2026_10_19,
    );
    const major = Number(requirements(file).get('cryptography')?.split('.')[0]);
    expect(major).toBeGreaterThanOrEqual(50);
  });

  // hermes-agent pins releases with known advisories: the four above, and a
  // PyJWT (CVE-2026-102268 and CVE-2026-101918, fixed in 2.14.0 and 2.15.0).
  // The lock overrides them.
  describe('the releases that override the pins of hermes-agent', () => {
    const hermes = requirements('hermes-python-requirements.txt');
    const command = runCommand(
      SANDBOX_RUNTIME_DOCKERFILE,
      'hermes-build',
      '--prefix /opt/tale-hermes',
    );

    it('hold a PyJWT with the fixes', () => {
      const [major = 0, minor = 0] = (hermes.get('pyjwt') ?? '')
        .split('.')
        .map(Number);
      expect(major > 2 || (major === 2 && minor >= 15)).toBe(true);
    });

    it('are the only mismatches the build accepts from pip check', () => {
      expect(command).toMatch(/\bpip install\b[^&]* --no-deps /);
      const accepted = [...command.matchAll(/but you have (\S+) (\S+)\." /g)];
      expect(accepted.map(([, name, version]) => [name, version])).toEqual(
        ['certifi', 'cryptography', 'pillow', 'pyjwt'].map((name) => [
          name,
          hermes.get(name),
        ]),
      );
      expect(command).toMatch(/\| diff - \/tmp\/hermes-pip-check\s+&& /);
    });
  });
});

describe('sandbox-runtime: the container engine install fails closed', () => {
  const command = runCommand(
    SANDBOX_RUNTIME_DOCKERFILE,
    'tooling-base',
    'docker-ce',
  );
  const commands = ['install', 'curl', 'chmod', 'dpkg', 'apt-get', 'rm'];
  const STRIP =
    'rm -f /etc/systemd/system/multi-user.target.wants/docker.service';

  it('installs the engine, then strips its auto-start unit', () => {
    const result = runWithDoubles(command, commands);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(
      result.calls.some((call) => call.startsWith('apt-get install')),
    ).toBe(true);
    expect(result.calls.at(-1)).toBe(STRIP);
  });

  it.each([
    ['the signing key download', '"curl "*'],
    ['the package index update', '"apt-get update"'],
    ['the engine install', '"apt-get install "*'],
  ])('fails the build when %s fails', (_step, pattern) => {
    const result = runWithDoubles(command, commands, [pattern]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain(STRIP);
  });

  it('tolerates the auto-start unit strip failing', () => {
    const result = runWithDoubles(command, commands, [`"${STRIP}"`]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.calls.at(-1)).toBe(STRIP);
  });
});
