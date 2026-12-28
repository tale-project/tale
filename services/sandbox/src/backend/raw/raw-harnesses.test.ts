import { afterEach, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  detectHarnesses,
  HARNESS_PROBES,
  readVersion,
} from './raw-harnesses.ts';
import type { RawProcesses } from './raw-processes.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function binDir(programs: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tale-raw-harness-'));
  dirs.push(dir);
  await mkdir(dir, { recursive: true });
  for (const program of programs) {
    await writeFile(join(dir, program), '#!/bin/sh\n');
    await chmod(join(dir, program), 0o755);
  }
  return dir;
}

const versions: RawProcesses = {
  list: async () => [],
  identity: async () => null,
  signal: () => false,
  launch: async () => 0,
  run: async (argv) => ({
    code: 0,
    stdout: argv[0]?.endsWith('/claude')
      ? '2.1.285 (Claude Code)\n'
      : 'codex-cli 0.160.0\n',
    stderr: '',
  }),
  tagged: async () => new Set(),
};

/** A host where the slot account cannot start what lies under `denied`
 * (a home directory only its owner may enter); records each probe. */
function slotHost(denied: string): {
  processes: RawProcesses;
  runs: Array<{
    argv: string[];
    uid?: number;
    env?: Record<string, string>;
    cwd?: string;
  }>;
} {
  const runs: Array<{
    argv: string[];
    uid?: number;
    env?: Record<string, string>;
    cwd?: string;
  }> = [];
  return {
    runs,
    processes: {
      ...versions,
      run: async (argv, options) => {
        runs.push({
          argv,
          ...(options?.uid === undefined ? {} : { uid: options.uid }),
          ...(options?.env === undefined ? {} : { env: options.env }),
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        });
        if (options?.uid !== undefined && argv[0]?.startsWith(denied)) {
          throw Object.assign(new Error(`spawn ${argv[0]} EACCES`), {
            code: 'EACCES',
          });
        }
        return await versions.run(argv, options);
      },
    },
  };
}

describe('readVersion', () => {
  it('takes the first dotted number a program prints', () => {
    expect(readVersion('2.1.285 (Claude Code)')).toBe('2.1.285');
    expect(readVersion('codex-cli 0.160.0')).toBe('0.160.0');
    expect(readVersion('openclaw 2026.9.8-beta.1')).toBe('2026.9.8-beta.1');
    expect(readVersion('no version here')).toBeNull();
  });
});

describe('detectHarnesses', () => {
  it('reports a harness whose program and needs are found', async () => {
    const dir = await binDir(['claude', 'bash', 'jq', 'codex']);
    expect(await detectHarnesses([dir], versions)).toEqual([
      { id: 'claude-code', version: '2.1.285' },
      { id: 'codex', version: '0.160.0' },
    ]);
  });

  it('leaves out a harness whose wrapper needs are missing', async () => {
    const dir = await binDir(['claude', 'pi']);
    expect(await detectHarnesses([dir], versions)).toEqual([]);
  });

  it('reports only what the slot account itself can start', async () => {
    const own = await binDir(['claude', 'bash', 'jq']);
    const shared = await binDir(['codex']);
    const { processes, runs } = slotHost(own);
    const account = {
      uid: 61001,
      gid: 61001,
      home: '/h',
      user: 'tale-slot-01',
    };
    expect(await detectHarnesses([own, shared], processes, account)).toEqual([
      { id: 'codex', version: '0.160.0' },
    ]);
    // Every probe ran as the slot, with the sessions' PATH and nothing of
    // the spawner's own environment.
    expect(runs.every((run) => run.uid === 61001 && run.cwd === '/')).toBe(
      true,
    );
    expect(runs[0]?.env).toEqual({
      PATH: `${own}:${shared}`,
      LANG:
        process.env.LANG ??
        (process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'),
      HOME: '/h',
      USER: 'tale-slot-01',
      LOGNAME: 'tale-slot-01',
    });
  });

  it('knows every harness of the registry', () => {
    expect(HARNESS_PROBES.map((probe) => probe.id).sort()).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'gemini',
      'hermes',
      'openclaw',
      'opencode',
      'pi',
      'qwen-code',
    ]);
  });
});
