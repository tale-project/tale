import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import {
  geminiPayload,
  installGeminiWrapper,
} from './gemini-settings-test-helper';

const pyTest = spawnSync('python3', ['-V']).status === 0 ? test : test.skip;
let root: string;
let wrapper: string;

const FAKE_CLI = `#!/usr/bin/env python3
import json, os, pathlib, stat, sys
p = pathlib.Path(os.environ["GEMINI_CLI_SYSTEM_SETTINGS_PATH"])
context = pathlib.Path(os.environ["HOME"]) / ".gemini" / os.environ["TALE_GEMINI_CONTEXT_FILE"]
print(json.dumps({"settings": json.loads(p.read_text()), "path": str(p), "prompt": sys.stdin.read(), "argv": sys.argv[1:], "bridge": os.environ.get("TALE_GEMINI_BRIDGE_URL"), "context": context.read_text() if context.exists() else None, "mode": stat.S_IMODE(context.stat().st_mode) if context.exists() else None}))
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tale-gemini-settings-')));
  for (const dir of ['workspace', 'home']) mkdirSync(join(root, dir));
  wrapper = installGeminiWrapper(root);
  writeFileSync(join(root, 'bin/gemini'), FAKE_CLI);
  chmodSync(join(root, 'bin/gemini'), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(payload: string, exit = '0') {
  return spawnSync('python3', [wrapper, '--workdir', join(root, 'workspace')], {
    input: payload,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: join(root, 'home'),
      FAKE_EXIT: exit,
    },
  });
}

/** Whether the ignore file beside a Dockerfile leaves a path to the build: the last rule that names it, or a folder above it, decides. */
function buildContext(ignoreFile: string): (path: string) => boolean {
  const rules = readFileSync(ignoreFile, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((rule) => ({
      keeps: rule.startsWith('!'),
      names: new Bun.Glob(rule.replace(/^!/, '').replace(/\/$/, '')),
    }));
  return (path) => {
    const parts = path.split('/');
    const named = parts.map((_, at) => parts.slice(0, at + 1).join('/'));
    const last = rules.findLast(({ names }) =>
      named.some((name) => names.match(name)),
    );
    return last?.keeps ?? true;
  };
}

describe('Gemini immutable system settings', () => {
  // No check of a pull request builds the image, so an import that left the
  // files the stage gets was found only by the release build of v0.5.117.
  test('the image stage builds them from the files it gets, and fetches no package', () => {
    const repository = resolve(import.meta.dir, '../../../..');
    const dockerfile = join(repository, 'services/sandbox-runtime/Dockerfile');
    const reaches = buildContext(`${dockerfile}.dockerignore`);
    const stage =
      readFileSync(dockerfile, 'utf8')
        .split(/^(?=FROM )/m)
        .find((part) => /^FROM .* AS gemini-settings-build$/m.test(part)) ?? '';
    const command = /^RUN bun (--no-install .+) \/gemini-settings$/m.exec(
      stage,
    );
    const stageRoot = join(root, 'stage');
    for (const [, from = '', to = ''] of stage.matchAll(
      /^COPY (\S+) (\S+)$/gm,
    )) {
      cpSync(join(repository, from), join(stageRoot, to), {
        recursive: true,
        filter: (source) =>
          statSync(source).isDirectory() ||
          reaches(relative(repository, source)),
      });
    }

    const built = spawnSync(
      process.execPath,
      [...(command?.[1] ?? '').split(' '), join(root, 'built')],
      { cwd: stageRoot, encoding: 'utf8' },
    );

    expect(built.stderr).toBe('');
    expect(built.status).toBe(0);
    expect(readdirSync(join(root, 'built')).toSorted()).toEqual(
      readdirSync(join(root, 'share/tale/gemini-settings')).toSorted(),
    );
  });

  test('derives six distinct policy shapes from the existing harness interpreter', () => {
    const dir = join(root, 'share/tale/gemini-settings');
    expect(readdirSync(dir).length).toBe(6);
    for (const name of readdirSync(dir)) {
      const policy = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      expect(name).toMatch(/^[a-f\d]{64}\.json$/);
      expect(policy).toMatchObject({
        model: { maxSessionTurns: 200 },
        advanced: { ignoreLocalEnv: true },
        context: { fileName: ['GEMINI.md', '${TALE_GEMINI_CONTEXT_FILE}'] },
      });
    }
  });

  pyTest(
    'keeps managed policy immutable while passing only per-exec strings through env',
    () => {
      const bridge = 'https://platform.invalid/bridge?q="ü"';
      const result = run(
        geminiPayload(root, {
          prompt: '-private prompt',
          instructions: 'private instructions',
          managed: true,
          browser: true,
          bridgeUrl: bridge,
        }),
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const observed = JSON.parse(result.stdout);
      expect(observed).toMatchObject({
        prompt: '-private prompt',
        context: 'private instructions',
        mode: 0o600,
        bridge,
        settings: {
          security: { auth: { selectedType: 'gemini-api-key' } },
          tools: { exclude: ['google_web_search', 'web_fetch'] },
          mcpServers: {
            connectors: {
              env: {
                TALE_CONNECTORS_URL: '${TALE_GEMINI_BRIDGE_URL}',
                TALE_CONNECTORS_TOKEN: '${TALE_GATEWAY_TOKEN}',
              },
            },
          },
        },
      });
      expect(observed.path).toStartWith(
        join(root, 'share/tale/gemini-settings/'),
      );
      expect(observed.argv).not.toContain('-private prompt');
      expect(result.stdout).not.toContain('private-token');
      // The CLI took the wrapper's place, so the context file stays, named
      // for the exec, until a later wrapper sees that exec has ended.
      expect(readdirSync(join(root, 'home/.gemini'))).toEqual([
        expect.stringMatching(
          new RegExp(`^tale-context-${result.pid}-[0-9a-f]{32}\\.md$`),
        ),
      ]);
    },
  );

  pyTest('leaves BYO native tools and authentication inference intact', () => {
    const result = run(geminiPayload(root, { instructions: null }));
    expect(result.status).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.settings).not.toHaveProperty('security');
    expect(observed.settings).not.toHaveProperty('tools');
    expect(observed.settings).not.toHaveProperty('mcpServers');
    expect(observed.context).toBeNull();
  });

  pyTest.each([
    { model: { maxSessionTurns: -1 } },
    { tools: { exclude: [] } },
    {
      mcpServers: {
        connectors: {
          command: 'untrusted',
          env: { TALE_CONNECTORS_URL: 'https://wrong.invalid' },
        },
      },
    },
  ])('refuses policy drift before launching the CLI: %j', (override) => {
    const payload = JSON.parse(geminiPayload(root));
    Object.assign(payload.settings, override);
    const result = run(JSON.stringify(payload));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('settings do not match this sandbox image');
    expect(result.stdout).not.toContain('"argv"');
  });

  pyTest.each([
    ['the working directory', 'workspace'],
    ['a directory above it', '.'],
  ])(
    "refuses a Gemini environment file of the workspace's own in %s",
    (_where, dir) => {
      mkdirSync(join(root, dir, '.gemini'), { recursive: true });
      writeFileSync(join(root, dir, '.gemini/.env'), 'GEMINI_SYSTEM_MD=x\n');
      const result = run(geminiPayload(root));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Gemini CLI environment file');
      expect(result.stdout).not.toContain('"argv"');
      expect(readdirSync(join(root, 'home'))).toEqual([]);
    },
  );

  pyTest('starts beside a plain .env, which its settings leave unread', () => {
    writeFileSync(join(root, 'workspace/.env'), 'GEMINI_SYSTEM_MD=x\n');
    const result = run(geminiPayload(root));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).settings).toMatchObject({
      advanced: { ignoreLocalEnv: true },
    });
  });

  pyTest(
    "returns the CLI exit code, and the next exec removes the failed one's private context",
    () => {
      const failed = run(geminiPayload(root), '53');
      expect(failed.status).toBe(53);
      const next = run(geminiPayload(root));
      expect(next.status).toBe(0);
      expect(readdirSync(join(root, 'home/.gemini'))).toEqual([
        expect.stringMatching(
          new RegExp(`^tale-context-${next.pid}-[0-9a-f]{32}\\.md$`),
        ),
      ]);
    },
  );
});
