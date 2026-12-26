// The base image is pinned by digest, so its Debian packages stay as old as the
// digest unless the Dockerfile upgrades them. The step that does must name each
// package with its first fixed version and stop the build when one is older.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APT_LISTS = '/var/lib/apt/lists';
const MINIMUMS: Record<string, string> = {
  libssl3t64: '3.5.5-1~deb13u2',
  openssl: '3.5.5-1~deb13u2',
  'openssl-provider-legacy': '3.5.5-1~deb13u2',
  libbrotli1: '1.1.0-2+deb13u1',
  libgnutls30t64: '3.8.9-3+deb13u4',
  'libperl5.40': '5.40.1-6+deb13u1',
  perl: '5.40.1-6+deb13u1',
  'perl-base': '5.40.1-6+deb13u1',
  'perl-modules-5.40': '5.40.1-6+deb13u1',
  libmariadb3: '1:11.8.8-1',
  'mariadb-common': '1:11.8.8-1',
};

const dockerfile = readFileSync(join(import.meta.dir, 'Dockerfile'), 'utf8');
const cleanup = /^FROM \S+ AS cleanup$([\s\S]*?)^FROM /m.exec(dockerfile)?.[1];
// Docker drops each backslash-newline before the shell sees the command.
const step = cleanup
  ?.replace(/\\\r?\n/g, '')
  .split('\n')
  .find((line) => line.startsWith('RUN ') && line.includes('--only-upgrade'))
  ?.slice('RUN '.length);

describe('Dockerfile Debian security packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'tale-db-packages-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // Run the real step with apt and dpkg replaced by doubles on PATH. Every
  // package reports the version "fixed", except the one named as outdated.
  function run({ outdated = '', aptExit = 0 } = {}) {
    if (!step) throw new Error('the cleanup stage has no --only-upgrade step');
    const sandbox = mkdtempSync(join(root, 'run-'));
    const bin = join(sandbox, 'bin');
    const lists = join(sandbox, 'lists');
    const log = join(sandbox, 'calls');
    mkdirSync(bin);
    mkdirSync(lists);
    writeFileSync(join(lists, 'index'), '');
    writeFileSync(log, '');
    const double = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    double('apt-get', `echo "apt-get $*" >> "${log}"\nexit ${aptExit}`);
    double(
      'dpkg-query',
      `for package; do :; done\n[ "$package" = "${outdated}" ] && echo old || echo fixed`,
    );
    double('dpkg', `echo "$*" >> "${log}"\n[ "$2" != old ]`);

    const script = step.replaceAll(APT_LISTS, lists);
    expect(script).not.toContain(APT_LISTS);
    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      calls: readFileSync(log, 'utf8').trim().split('\n'),
      listsLeft: existsSync(join(lists, 'index')),
    };
  }

  test('upgrades only the named packages and checks each against its minimum', () => {
    const { status, calls, listsLeft } = run();
    expect(status).toBe(0);
    const apt = calls.filter((call) => call.startsWith('apt-get '));
    expect(apt).toHaveLength(2);
    expect(apt[0]).toEndWith(' update');
    expect(apt[1]).toEndWith(
      ` install -y --only-upgrade --no-install-recommends ${Object.keys(MINIMUMS).join(' ')}`,
    );
    expect(calls.filter((call) => call.startsWith('--compare'))).toEqual(
      Object.values(MINIMUMS).map(
        (minimum) => `--compare-versions fixed ge ${minimum}`,
      ),
    );
    expect(listsLeft).toBe(false);
  });

  test.each(Object.keys(MINIMUMS))(
    'stops the build when %s is older than its minimum',
    (name) => {
      const { status, stderr } = run({ outdated: name });
      expect(status).toBe(1);
      expect(stderr).toContain(
        `${name} old is older than the fixed ${MINIMUMS[name]}`,
      );
    },
  );

  test('stops the build when apt fails', () => {
    expect(run({ aptExit: 100 }).status).toBe(100);
  });
});
