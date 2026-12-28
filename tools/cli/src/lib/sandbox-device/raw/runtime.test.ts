import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  claudeSettingsFor,
  layOutRawRuntime,
  nodeHelperLauncher,
  rawHelperContent,
  runtimeDirName,
} from './runtime';

// A raw device runs on Linux or macOS; what it lays out carries POSIX modes.
const testPosix = test.skipIf(process.platform === 'win32');

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

describe('the raw device runtime', () => {
  test("points Claude Code's hooks at the device's helpers", () => {
    expect(
      claudeSettingsFor(
        '{"command":"/usr/local/bin/tale-plan-gate"}',
        '/r/lib/x/bin',
      ),
    ).toBe('{"command":"/r/lib/x/bin/tale-plan-gate"}');
  });

  testPosix(
    'lays out the bundles and helpers once per build, runnable by every account',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'tale-raw-runtime-'));
      dirs.push(root);
      const binary = '/var/lib/tale-sandbox/bin/tale';
      const runtime = await layOutRawRuntime(root, '0.5.200', binary);
      expect(runtime.dir).toBe(join(root, 'lib', runtimeDirName('0.5.200')));
      expect(existsSync(runtime.spawner)).toBe(true);
      expect(existsSync(runtime.tools)).toBe(true);
      expect(existsSync(runtime.runnerd)).toBe(true);
      // The image's Node programs run with the device's own binary as Bun.
      for (const helper of ['tale-connectors-mcp', 'tale-vision-transcribe']) {
        expect(await readFile(join(runtime.bin, helper), 'utf8')).toBe(
          nodeHelperLauncher(
            helper,
            join(runtime.dir, 'device-binary'),
            join(runtime.dir, 'libexec', helper),
            runtime.bunfig,
          ),
        );
        expect(
          (
            await readFile(join(runtime.dir, 'libexec', helper), 'utf8')
          ).startsWith('#!/usr/bin/env node'),
        ).toBe(true);
      }
      expect(await readFile(join(runtime.dir, 'device-binary'), 'utf8')).toBe(
        `${binary}\n`,
      );
      expect(
        (
          await readFile(join(runtime.bin, 'tale-steer-hook'), 'utf8')
        ).startsWith('#!/bin/bash'),
      ).toBe(true);
      // The image's own Python is at a path a device need not have.
      for (const helper of [
        'tale-gemini-run',
        'tale-hermes-run',
        'tale-openclaw-run',
        'tale-pi-run',
        'tale-qwen-run',
      ]) {
        expect(
          (await readFile(join(runtime.bin, helper), 'utf8')).split('\n')[0],
        ).toBe('#!/usr/bin/env python3');
      }
      expect(existsSync(join(runtime.bin, 'tale-vision'))).toBe(true);
      expect(
        (await stat(join(runtime.bin, 'tale-git-credential'))).mode & 0o777,
      ).toBe(0o755);
      expect((await stat(runtime.runnerd)).mode & 0o777).toBe(0o644);
      const settings = await readFile(runtime.claudeSettings, 'utf8');
      expect(settings).toContain(`${runtime.bin}/tale-plan-gate`);
      expect(settings).not.toContain('/usr/local/bin/tale-');
      const before = (await stat(runtime.spawner)).mtimeMs;
      await layOutRawRuntime(root, '0.5.200', binary);
      expect((await stat(runtime.spawner)).mtimeMs).toBe(before);
      // Another binary is the one the helpers run, with nothing laid out
      // again under a running session.
      await layOutRawRuntime(root, '0.5.200', '/opt/tale/tale');
      expect((await stat(runtime.spawner)).mtimeMs).toBe(before);
      expect(await readFile(join(runtime.dir, 'device-binary'), 'utf8')).toBe(
        '/opt/tale/tale\n',
      );
    },
  );

  testPosix(
    'a launcher runs its program with the binary it names, whatever its path',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'tale-raw-launcher-'));
      dirs.push(dir);
      // A stand-in binary that says what it was asked to run, and how.
      const binary = join(dir, "it's here", 'tale');
      await mkdir(dirname(binary), { recursive: true });
      await writeFile(binary, '#!/bin/sh\nprintf "%s|" "$BUN_BE_BUN" "$@"\n', {
        mode: 0o755,
      });
      await writeFile(join(dir, 'device-binary'), `${binary}\n`);
      const launcher = join(dir, 'tale-x');
      await writeFile(
        launcher,
        nodeHelperLauncher(
          'tale-x',
          join(dir, 'device-binary'),
          '/r/libexec/tale-x',
          '/r/bunfig.toml',
        ),
        { mode: 0o755 },
      );
      const run = Bun.spawnSync([launcher, 'a b']);
      expect(run.stdout.toString()).toBe(
        '1|--no-env-file|--config=/r/bunfig.toml|/r/libexec/tale-x|a b|',
      );
    },
  );

  test("changes a helper's first line alone, and only the image's Python", () => {
    const image = '#!/usr/local/bin/python3 -I';
    expect(rawHelperContent(`${image}\nx = "${image}"\n`)).toBe(
      `#!/usr/bin/env python3\nx = "${image}"\n`,
    );
    expect(rawHelperContent(`#!/bin/sh\n${image}\n`)).toBe(
      `#!/bin/sh\n${image}\n`,
    );
  });

  test('names a development build as such', () => {
    expect(runtimeDirName('not a version!')).toMatch(/^dev-[0-9a-f]{12}$/);
  });
});
