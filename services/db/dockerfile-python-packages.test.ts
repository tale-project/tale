// The base image installs barman and its cloud SDKs with pip, outside apt's
// knowledge. Tale never runs them, so a Dockerfile step removes them and stops
// the build when one is left. Run that step on a copy of the base's layout.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const PREFIX = '/usr/local';
const PACKAGES = 'lib/python3.13/dist-packages';
const BASE: Record<string, string> = {
  [`${PACKAGES}/pyjwt-2.12.1.dist-info/METADATA`]: 'Name: PyJWT\n',
  [`${PACKAGES}/jwt/utils.py`]: '',
  [`${PACKAGES}/barman-3.18.0.dist-info/METADATA`]: 'Name: barman\n',
  'share/man/man1/barman.1': '',
  'share/man/man5/barman.5': '',
  'share/keyrings/postgres.gpg.asc': 'key',
  'bin/barman': '#!/usr/bin/python3\n',
  'bin/barman-cloud-backup': '#!/usr/bin/python3\n',
  'bin/jp.py': '#!/usr/bin/python3\n',
  'bin/normalizer': '#!/usr/bin/python3\n',
  'bin/docker-entrypoint.sh': '#!/usr/bin/env bash\n# not python\n',
  'bin/docker-ensure-initdb.sh': '#!/usr/bin/env bash\n',
  'bin/gosu': '\x7fELF\0\0',
};

const dockerfile = readFileSync(join(import.meta.dir, 'Dockerfile'), 'utf8');
const cleanup = /^FROM \S+ AS cleanup$([\s\S]*?)^FROM /m.exec(dockerfile)?.[1];
// Docker drops each backslash-newline before the shell sees the command.
const steps = (cleanup ?? '')
  .replace(/\\\r?\n/g, '')
  .split('\n')
  .filter(
    (line) =>
      line.startsWith('RUN ') && line.includes(`${PREFIX}/lib/python3*`),
  );

describe('Dockerfile Python packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'tale-db-python-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function run(extra: Record<string, string> = {}) {
    expect(steps).toHaveLength(1);
    const local = mkdtempSync(join(root, 'local-'));
    for (const [path, content] of Object.entries({ ...BASE, ...extra })) {
      mkdirSync(dirname(join(local, path)), { recursive: true });
      writeFileSync(join(local, path), content, { mode: 0o755 });
    }
    const script = (steps[0] ?? '')
      .slice('RUN '.length)
      .replaceAll(PREFIX, local);
    expect(script).not.toContain(PREFIX);
    // The base sets this shell, and the cleanup stage inherits it.
    const result = spawnSync('bash', ['-o', 'pipefail', '-c', '-e', script], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    return { local, status: result.status, stderr: result.stderr };
  }

  test('removes the packages and their commands, and nothing else', () => {
    const { local, status } = run();
    expect(status).toBe(0);
    expect(existsSync(join(local, 'lib/python3.13'))).toBe(false);
    expect(readdirSync(join(local, 'bin')).sort()).toEqual([
      'docker-ensure-initdb.sh',
      'docker-entrypoint.sh',
      'gosu',
    ]);
    expect(existsSync(join(local, 'share/keyrings/postgres.gpg.asc'))).toBe(
      true,
    );
  });

  test('stops the build when a package is left elsewhere', () => {
    const { status, stderr } = run({
      'venv/site-packages/pyjwt-2.12.1.dist-info/METADATA': '',
    });
    expect(status).toBe(1);
    expect(stderr).toContain('Python packages left in the image: ');
  });
});
