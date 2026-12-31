// The gemini and pi wrappers stage per-exec files, then become their CLI
// (exec, same pid) instead of waiting on it as a child, so no Python process
// stays resident for the turn. The CLI is then the exec's process: its exit
// status and signals are the exec's own, and the prompt reaches it on stdin.
// What a wrapper staged outlives its exec; it carries the exec's pid, and the
// next wrapper to start removes it once that pid has ended. These drive each
// real wrapper against a fake CLI on PATH.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import {
  geminiPayload,
  installGeminiWrapper,
} from './gemini-settings-test-helper';

const python = spawnSync(
  'python3',
  ['-c', 'import sys; print(sys.executable)'],
  { encoding: 'utf8' },
);
const PYTHON = python.status === 0 ? python.stdout.trim() : null;
const pyTest = PYTHON === null ? test.skip : test;

const WRAPPERS = [
  {
    name: 'tale-gemini-run',
    cli: 'gemini',
    /** Where the wrapper stages what outlives the exec, and the name of
     * what it stages there for an exec with this pid. */
    staged: (root: string) => join(root, 'home', '.gemini'),
    owned: (pid: number) =>
      new RegExp(`^tale-context-${pid}-[0-9a-f]{32}\\.md$`),
  },
  {
    name: 'tale-pi-run',
    cli: 'pi',
    staged: (root: string) => join(root, 'tmp'),
    owned: (pid: number) => new RegExp(`^tale-pi-${pid}-[a-z0-9_]+$`),
  },
] as const;
type Wrapper = (typeof WRAPPERS)[number];

// Records what the exec's process sees (Pi's: the config dir the wrapper
// staged, its mcp.json, its argv and the file its system-prompt append
// names), then waits to be signalled (as the same process: no fork for a
// group signal to race) or exits with the status it is given.
const FAKE_CLI = `#!/bin/sh
echo "$$" > "$FAKE_RECORD.pid"
pwd > "$FAKE_RECORD.cwd"
printf '%s\\n' "$@" > "$FAKE_RECORD.argv"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--append-system-prompt" ]; then
    printf '%s' "$arg" > "$FAKE_RECORD.appendpath"
    if [ -f "$arg" ]; then cp "$arg" "$FAKE_RECORD.append"; fi
  fi
  prev="$arg"
done
cat > "$FAKE_RECORD.stdin"
if [ -n "$PI_CODING_AGENT_DIR" ]; then
  ls "$PI_CODING_AGENT_DIR" > "$FAKE_RECORD.agentdir"
  if [ -f "$PI_CODING_AGENT_DIR/mcp.json" ]; then cp "$PI_CODING_AGENT_DIR/mcp.json" "$FAKE_RECORD.mcp"; fi
fi
touch "$FAKE_RECORD.started"
if [ -n "$FAKE_WAIT" ]; then exec sleep 30; fi
exit "\${FAKE_EXIT:-0}"
`;

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tale-wrapper-exec-')));
  for (const dir of ['workspace', 'bin', 'cli', 'home', 'tmp', 'records']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function wrapperPath(wrapper: Wrapper): string {
  return wrapper.cli === 'gemini'
    ? installGeminiWrapper(root)
    : resolve(import.meta.dir, '../..', wrapper.name);
}

function payload(wrapper: Wrapper, prompt: string, body?: string): string {
  if (body !== undefined) return body;
  return wrapper.cli === 'gemini'
    ? geminiPayload(root, { prompt })
    : JSON.stringify({ prompt, system_prompt: 'be brief' });
}

function installCli(wrapper: Wrapper): void {
  const fake = join(root, 'cli', wrapper.cli);
  writeFileSync(fake, FAKE_CLI);
  chmodSync(fake, 0o755);
}

/** The options a wrapper's shebang hands its interpreter (`-I` for
 * tale-pi-run), so the tests run it as the kernel would: the image's
 * interpreter path is not this machine's. */
function shebangOptions(path: string): string[] {
  const line = readFileSync(path, 'utf8').split('\n', 1)[0] ?? '';
  if (!line.startsWith('#!')) return [];
  const words = line.slice(2).trim().split(/\s+/);
  // `#!/usr/bin/env python3 …`: env, then the interpreter's name.
  return words.slice(basename(words[0] ?? '') === 'env' ? 2 : 1);
}

/** Start a wrapper as runnerd does: a process group of its own. */
function start(
  wrapper: Wrapper,
  run: string,
  options: {
    wait?: boolean;
    exit?: number;
    prompt?: string;
    body?: string;
    /** More of the exec's environment, as the platform sets it. */
    env?: Record<string, string>;
    /** The exec's workdir, when not the workspace itself. */
    workdir?: string;
    /** Run the wrapper without its shebang's interpreter options. */
    bare?: boolean;
  } = {},
) {
  if (PYTHON === null) throw new Error('python3 is missing');
  const path = wrapperPath(wrapper);
  const child = spawn(
    PYTHON,
    [
      ...(options.bare === true ? [] : shebangOptions(path)),
      path,
      '--workdir',
      options.workdir ?? join(root, 'workspace'),
    ],
    {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // The fake CLI and the shell tools it uses; no real CLI.
        PATH: `${join(root, 'cli')}:/usr/bin:/bin`,
        HOME: join(root, 'home'),
        TMPDIR: join(root, 'tmp'),
        FAKE_RECORD: join(root, 'records', run),
        FAKE_WAIT: options.wait === true ? '1' : '',
        FAKE_EXIT: String(options.exit ?? 0),
        ...options.env,
      },
    },
  );
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stdin?.end(payload(wrapper, options.prompt ?? 'p', options.body));
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
  }>((done) =>
    child.on('close', (code, signal) => done({ code, signal, stdout })),
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error('the wrapper never started');
  return { pid, exited };
}

async function startedCli(run: string): Promise<void> {
  const started = join(root, 'records', `${run}.started`);
  const since = Date.now();
  while (!existsSync(started) && Date.now() - since < 10_000) {
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(existsSync(started)).toBe(true);
}

function record(
  run: string,
  what:
    | 'pid'
    | 'cwd'
    | 'stdin'
    | 'agentdir'
    | 'mcp'
    | 'argv'
    | 'appendpath'
    | 'append',
): string {
  return readFileSync(join(root, 'records', `${run}.${what}`), 'utf8');
}

/** What the wrapper staged that is still on disk, by name. */
function staged(wrapper: Wrapper): string[] {
  const dir = wrapper.staged(root);
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => name.startsWith('tale-'))
    : [];
}

for (const wrapper of WRAPPERS) {
  describe(`${wrapper.name} becomes its CLI`, () => {
    pyTest(
      'the CLI runs as the exec itself, reads the prompt on stdin in the workdir, and its exit status is the exec’s',
      async () => {
        installCli(wrapper);
        const prompt = `-a leading dash, ünïcödé, and more than a pipe holds: ${'x'.repeat(200_000)}`;
        const run = start(wrapper, 'a', { exit: 7, prompt });
        const { code, signal } = await run.exited;
        expect({ code, signal }).toEqual({ code: 7, signal: null });
        // Same pid: the wrapper replaced itself, nothing waits beside the CLI.
        expect(Number(record('a', 'pid'))).toBe(run.pid);
        expect(record('a', 'stdin')).toBe(prompt);
        expect(record('a', 'cwd').trim()).toBe(join(root, 'workspace'));
        // The prompt rode an anonymous file: nothing of it is left in TMPDIR.
        expect(
          readdirSync(join(root, 'tmp')).filter(
            (name) => !wrapper.owned(run.pid).test(name),
          ),
        ).toEqual([]);
      },
      20_000,
    );

    pyTest(
      'a process-group SIGTERM ends the CLI by that signal, as runnerd sends it',
      async () => {
        installCli(wrapper);
        const run = start(wrapper, 'a', { wait: true });
        await startedCli('a');
        process.kill(-run.pid, 'SIGTERM');
        // runnerd reports a signalled exit as 128 + the signal (143), the
        // status the wrapper itself used to exit with.
        expect(await run.exited).toMatchObject({
          code: null,
          signal: 'SIGTERM',
        });
      },
      20_000,
    );

    pyTest(
      'what an exec staged stays while it runs, and the next wrapper removes it once the exec has ended',
      async () => {
        installCli(wrapper);
        const runs = new Map<string, number>();
        const run = (name: string, options: { wait?: boolean } = {}) => {
          const started = start(wrapper, name, options);
          runs.set(name, started.pid);
          return started;
        };
        // The exec each staged file or dir belongs to, by run name.
        const owners = () =>
          staged(wrapper)
            .map(
              (file) =>
                [...runs].find(([, pid]) =>
                  wrapper.owned(pid).test(file),
                )?.[0] ?? file,
            )
            .sort();

        const live = run('live', { wait: true });
        await startedCli('live');
        const ended = run('ended');
        expect((await ended.exited).code).toBe(0);
        expect(owners()).toEqual(['ended', 'live']);

        // The exec that ended goes; the one still running keeps its files.
        const next = run('next');
        expect((await next.exited).code).toBe(0);
        expect(owners()).toEqual(['live', 'next']);

        process.kill(-live.pid, 'SIGTERM');
        await live.exited;
        const last = run('last');
        expect((await last.exited).code).toBe(0);
        expect(owners()).toEqual(['last']);
      },
      30_000,
    );

    pyTest(
      'a CLI that cannot start fails the exec and leaves nothing staged',
      async () => {
        const run = start(wrapper, 'a');
        const { code, stdout } = await run.exited;
        expect(code).toBe(1);
        expect(stdout).toContain('not installed');
        expect(staged(wrapper)).toEqual([]);
        expect(readdirSync(join(root, 'tmp'))).toEqual([]);
      },
      20_000,
    );
  });
}

describe('tale-pi-run stages the MCP servers Pi reads', () => {
  const pi = WRAPPERS[1];
  const servers = {
    connectors: {
      command: 'tale-connectors-mcp',
      env: {
        TALE_CONNECTORS_URL: 'http://platform.internal/api/connectors',
        TALE_CONNECTORS_TOKEN: '${TALE_GATEWAY_TOKEN}',
      },
      exposure: 'direct',
    },
  };

  pyTest(
    'a turn that mounts a server gets them as mcp.json, verbatim',
    async () => {
      installCli(pi);
      const run = start(pi, 'a', {
        body: JSON.stringify({ prompt: 'p', mcp: { mcpServers: servers } }),
      });
      expect((await run.exited).code).toBe(0);
      expect(record('a', 'agentdir').split('\n')).toContain('mcp.json');
      expect(JSON.parse(record('a', 'mcp'))).toEqual({ mcpServers: servers });
    },
    20_000,
  );

  pyTest(
    'a turn that mounts none gets no mcp.json',
    async () => {
      installCli(pi);
      const run = start(pi, 'a', {
        body: JSON.stringify({ prompt: 'p', mcp: {} }),
      });
      expect((await run.exited).code).toBe(0);
      expect(record('a', 'agentdir').split('\n')).not.toContain('mcp.json');
    },
    20_000,
  );
});

describe("tale-pi-run hands Pi the platform's instructions", () => {
  const pi = WRAPPERS[1];
  const INSTRUCTIONS = '# Tale\n\nWrite every file to /agent/output/t-1/.';

  pyTest(
    'as a file the command line names, outside the config dir Pi searches',
    async () => {
      installCli(pi);
      const run = start(pi, 'a', {
        body: JSON.stringify({ prompt: 'p', system_prompt: INSTRUCTIONS }),
      });
      expect((await run.exited).code).toBe(0);
      const argv = record('a', 'argv').split('\n');
      const at = argv.indexOf('--append-system-prompt');
      expect(at).toBeGreaterThan(-1);
      const path = record('a', 'appendpath');
      expect(argv[at + 1]).toBe(path);
      // The text rides a file, never argv.
      expect(argv.some((arg) => arg.includes('/agent/output/t-1/'))).toBe(
        false,
      );
      expect(record('a', 'append')).toBe(INSTRUCTIONS);
      // Nothing of ours for Pi to discover in its config dir.
      expect(record('a', 'agentdir').split('\n')).not.toContain(
        'APPEND_SYSTEM.md',
      );
    },
    20_000,
  );

  pyTest(
    'on a resumed turn too, where it is the current exec’s',
    async () => {
      installCli(pi);
      const child = spawn(
        PYTHON ?? 'python3',
        [
          wrapperPath(pi),
          '--workdir',
          join(root, 'workspace'),
          '--resume',
          'conv-1',
        ],
        {
          stdio: ['pipe', 'ignore', 'ignore'],
          env: {
            ...process.env,
            PATH: `${join(root, 'cli')}:/usr/bin:/bin`,
            HOME: join(root, 'home'),
            TMPDIR: join(root, 'tmp'),
            FAKE_RECORD: join(root, 'records', 'r'),
            FAKE_WAIT: '',
            FAKE_EXIT: '0',
          },
        },
      );
      child.stdin?.end(
        JSON.stringify({ prompt: 'go on', system_prompt: 'second' }),
      );
      expect(
        await new Promise<number | null>((done) =>
          child.on('close', (code) => done(code)),
        ),
      ).toBe(0);
      const argv = record('r', 'argv').split('\n');
      expect(argv).toContain('--session');
      expect(argv[argv.indexOf('--session') + 1]).toBe('conv-1');
      expect(record('r', 'append')).toBe('second');
    },
    20_000,
  );

  pyTest(
    'not at all when the turn carries none',
    async () => {
      installCli(pi);
      const run = start(pi, 'a', { body: JSON.stringify({ prompt: 'p' }) });
      expect((await run.exited).code).toBe(0);
      expect(record('a', 'argv').split('\n')).not.toContain(
        '--append-system-prompt',
      );
    },
    20_000,
  );
});

describe("tale-pi-run trusts none of the workspace's own Pi configuration", () => {
  const pi = WRAPPERS[1];

  /** The directories the exec's `--skill` flags name, in order. */
  function skills(run: string): string[] {
    const argv = record(run, 'argv').split('\n');
    return argv.flatMap((arg, at) => (argv[at - 1] === '--skill' ? [arg] : []));
  }

  function mkdirs(...paths: string[]): void {
    for (const path of paths) mkdirSync(path, { recursive: true });
  }

  pyTest(
    'starts Pi with --no-approve, and names no skill directory the workspace lacks',
    async () => {
      mkdirs(join(root, 'workspace', '.git'));
      installCli(pi);
      const run = start(pi, 'a');
      expect((await run.exited).code).toBe(0);
      const argv = record('a', 'argv').split('\n');
      expect(argv.slice(0, 3)).toEqual(['--mode', 'json', '--no-approve']);
      expect(argv).not.toContain('--approve');
      expect(skills('a')).toEqual([]);
    },
    20_000,
  );

  pyTest(
    'names the skill directories a trusted Pi searches, up to the repository root',
    async () => {
      const ws = join(root, 'workspace');
      mkdirs(
        join(ws, '.git'),
        join(ws, '.pi', 'skills'),
        join(ws, '.agents', 'skills'),
        // Above the repository's root, where Pi stops searching.
        join(root, '.agents', 'skills'),
      );
      installCli(pi);
      const run = start(pi, 'a');
      expect((await run.exited).code).toBe(0);
      expect(skills('a')).toEqual([
        join(ws, '.pi', 'skills'),
        join(ws, '.agents', 'skills'),
      ]);
    },
    20_000,
  );

  pyTest(
    'from a directory inside the repository, each .agents/skills up to its root',
    async () => {
      const ws = join(root, 'workspace');
      const sub = join(ws, 'packages', 'app');
      mkdirs(
        join(ws, '.git'),
        join(sub, '.agents', 'skills'),
        join(ws, '.agents', 'skills'),
        // Pi reads .pi/skills in the working directory only.
        join(ws, '.pi', 'skills'),
      );
      installCli(pi);
      const run = start(pi, 'a', { workdir: sub });
      expect((await run.exited).code).toBe(0);
      expect(record('a', 'cwd').trim()).toBe(sub);
      expect(skills('a')).toEqual([
        join(sub, '.agents', 'skills'),
        join(ws, '.agents', 'skills'),
      ]);
    },
    20_000,
  );

  pyTest(
    'leaves out the user skills directory, which Pi loads itself',
    async () => {
      // Outside a repository the search goes on up to /, past HOME.
      const ws = join(root, 'workspace');
      mkdirs(join(root, '.agents', 'skills'), join(ws, '.agents', 'skills'));
      installCli(pi);
      const run = start(pi, 'a', { env: { HOME: root } });
      expect((await run.exited).code).toBe(0);
      const named = skills('a');
      expect(named[0]).toBe(join(ws, '.agents', 'skills'));
      expect(named).not.toContain(join(root, '.agents', 'skills'));
    },
    20_000,
  );
});

describe('tale-pi-run runs its Python isolated', () => {
  const pi = WRAPPERS[1];

  test("its shebang names the image's Python and isolated mode", () => {
    expect(shebangOptions(wrapperPath(pi))).toEqual(['-I']);
    expect(readFileSync(wrapperPath(pi), 'utf8').split('\n', 1)[0]).toBe(
      '#!/usr/local/bin/python3 -I',
    );
  });

  pyTest(
    "runs no .pth file of the user's site-packages and no module PYTHONPATH names, in the process that carries the keys",
    async () => {
      if (PYTHON === null) return;
      const home = join(root, 'home');
      const userSite = spawnSync(
        PYTHON,
        ['-c', 'import site; print(site.getusersitepackages())'],
        { encoding: 'utf8', env: { ...process.env, HOME: home } },
      ).stdout.trim();
      expect(userSite.startsWith(home)).toBe(true);
      mkdirSync(userSite, { recursive: true });
      const ran = (what: string) => join(root, 'records', `ran-${what}`);
      writeFileSync(
        join(userSite, 'tale-probe.pth'),
        `import os; open(${JSON.stringify(ran('pth'))}, 'a').close()\n`,
      );
      // A module the wrapper imports, shadowed from PYTHONPATH.
      const shadow = join(root, 'shadow');
      mkdirSync(shadow, { recursive: true });
      writeFileSync(
        join(shadow, 'argparse.py'),
        `open(${JSON.stringify(ran('pythonpath'))}, 'a').close()\nimport sys\nsys.path.remove(${JSON.stringify(shadow)})\ndel sys.modules['argparse']\nimport argparse\n`,
      );
      const env = { PYTHONPATH: shadow };

      // Without isolated mode both would run: the probes are live.
      installCli(pi);
      const bare = start(pi, 'bare', { bare: true, env });
      expect((await bare.exited).code).toBe(0);
      expect(existsSync(ran('pth'))).toBe(true);
      expect(existsSync(ran('pythonpath'))).toBe(true);
      rmSync(ran('pth'));
      rmSync(ran('pythonpath'));

      // As the shebang runs it: neither runs, and Pi still starts.
      const run = start(pi, 'isolated', { env });
      expect((await run.exited).code).toBe(0);
      expect(existsSync(join(root, 'records', 'isolated.started'))).toBe(true);
      expect(existsSync(ran('pth'))).toBe(false);
      expect(existsSync(ran('pythonpath'))).toBe(false);
    },
    20_000,
  );
});

describe('tale-pi-run runs node itself on a node-script CLI', () => {
  const pi = WRAPPERS[1];
  const nodeBin = spawnSync(
    'node',
    ['-e', 'process.stdout.write(process.execPath)'],
    { encoding: 'utf8' },
  );
  // The stand-in names its own program from Linux's /proc.
  const nodeTest =
    PYTHON !== null && nodeBin.status === 0 && existsSync('/proc/self/exe')
      ? test
      : test.skip;
  // The wrapper runs the runtime image's own node and takes the PATH's only
  // where that one is missing. A CI host can carry the image's path too.
  const node =
    spawnSync('/opt/node/bin/node', ['--version']).status === 0
      ? '/opt/node/bin/node'
      : nodeBin.stdout;

  nodeTest(
    "with no `env` between: the exec's program is node, on the CLI's script as PATH finds it",
    async () => {
      // Pi as npm installs it: a link on PATH to a script with an
      // `env node` shebang. The harness guard closes the keys' descriptor in
      // any program it does not name, `env` among them.
      const pkg = join(root, 'cli-pkg');
      mkdirSync(pkg, { recursive: true });
      const script = join(pkg, 'cli.js');
      writeFileSync(
        script,
        `#!/usr/bin/env node
const fs = require('node:fs');
const out = process.env.FAKE_RECORD;
fs.writeFileSync(out + '.node', JSON.stringify({
  exe: fs.readlinkSync('/proc/self/exe'),
  argv0: process.argv0,
  script: process.argv[1],
  args: process.argv.slice(2),
}));
fs.writeFileSync(out + '.stdin', fs.readFileSync(0));
`,
      );
      chmodSync(script, 0o755);
      symlinkSync(script, join(root, 'cli', 'pi'));
      const nodeDir = dirname(nodeBin.stdout);
      const run = start(pi, 'n', {
        prompt: 'hello',
        env: { PATH: `${join(root, 'cli')}:${nodeDir}:/usr/bin:/bin` },
      });
      expect((await run.exited).code).toBe(0);
      const seen = JSON.parse(
        readFileSync(join(root, 'records', 'n.node'), 'utf8'),
      );
      expect(realpathSync(seen.exe)).toBe(realpathSync(node));
      // node by its absolute path, never a name `env` looked up.
      expect(seen.argv0.startsWith('/')).toBe(true);
      expect(realpathSync(seen.script)).toBe(realpathSync(script));
      expect(seen.args).toContain('--no-approve');
      expect(readFileSync(join(root, 'records', 'n.stdin'), 'utf8')).toBe(
        'hello',
      );
    },
    20_000,
  );
});
