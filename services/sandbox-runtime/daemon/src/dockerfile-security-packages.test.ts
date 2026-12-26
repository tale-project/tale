// The runtime image's first package step installs curl and the font libraries,
// which bring in Brotli. A build that reuses an old layer, or a mirror that
// lags, would keep a version without Debian's security fix, so the step itself
// must stop the build. This runs the real step with every command it calls
// replaced by a double: PATH holds nothing else, so nothing is installed or
// removed on the machine that runs the test.

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FIXED = '1.0.9-2+deb12u1';
const OUTDATED = '1.0.9-2+b6';

const dockerfile = readFileSync(
  resolve(import.meta.dir, '../../Dockerfile'),
  'utf8',
);

/** The shell command of the first package step of `tooling-base`, as Docker
 * reads it: comment lines dropped, continued lines joined. */
function packageStep(): string {
  const stage = dockerfile.split(/^FROM .* AS tooling-base$/m)[1];
  if (stage === undefined) throw new Error('no tooling-base stage');
  const lines = stage.split('\n').filter((line) => !/^\s*#/.test(line));
  const start = lines.findIndex((line) => line.startsWith('RUN apt-get '));
  if (start === -1) throw new Error('tooling-base installs no packages');
  const length = lines
    .slice(start)
    .findIndex((line) => !line.trimEnd().endsWith('\\'));
  return lines
    .slice(start, start + length + 1)
    .join('\n')
    .replace(/^RUN /, '')
    .replace(/\\\n/g, ' ');
}

const bin = mkdtempSync(join(tmpdir(), 'tale-runtime-packages-'));
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const DOUBLES: Record<string, string> = {
  'apt-get': 'exit 0',
  rm: 'exit 0',
  'fc-cache': 'echo step-finished',
  // Like dpkg-query, a package that is not installed is an error.
  'dpkg-query':
    'for name; do :; done\n[ "$name" = libbrotli1 ] && [ -n "$INSTALLED" ] && printf %s "$INSTALLED"',
  // Knows one comparison: whether the version is the fixed one.
  dpkg: `[ "$1 $3 $4" = "--compare-versions ge ${FIXED}" ] && [ "$2" = "${FIXED}" ]`,
};
for (const [name, body] of Object.entries(DOUBLES)) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** Run the step on an image where apt left `installed` as Brotli's version. */
function build(installed: string) {
  const result = spawnSync('/bin/sh', ['-c', packageStep()], {
    env: { PATH: bin, INSTALLED: installed },
    encoding: 'utf8',
  });
  return {
    passed: result.status === 0,
    finished: result.stdout.includes('step-finished'),
  };
}

describe('the runtime image refuses Brotli older than its security fix', () => {
  test('the fixed version builds', () => {
    expect(build(FIXED)).toEqual({ passed: true, finished: true });
  });

  test('an outdated version stops the build', () => {
    expect(build(OUTDATED)).toEqual({ passed: false, finished: false });
  });

  test('a version that cannot be read stops the build', () => {
    expect(build('')).toEqual({ passed: false, finished: false });
  });
});
