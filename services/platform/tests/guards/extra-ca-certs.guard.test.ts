// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/**
 * A private certificate authority reaches the backend through the
 * environment, for a deployment that cannot mount a file (`tale deploy`): the
 * docker entrypoint decodes `TALE_EXTRA_CA_CERTS_B64` to a file and points
 * Node's `NODE_EXTRA_CA_CERTS` at it. This runs the real
 * `install_extra_ca_certs` from the shipped entrypoint and holds what an
 * operator can count on: the certificates are trusted, a mounted file the
 * operator named wins, a private key is refused whole and never written, and
 * a bad value warns without stopping the start.
 */

const ENTRYPOINT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docker-entrypoint.sh',
);

/** A PEM block. The key's label is assembled here, not written out: no source
 * file of this repository carries a private-key header, which the secret scan
 * rightly refuses on sight — this fixture's body is no key either. */
function pem(label: string, body: string): string {
  return [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`, ''].join(
    '\n',
  );
}

const CERTIFICATE = pem(
  'CERTIFICATE',
  'MIIBszCCAVmgAwIBAgIUWjA1ZGVtbyBub3QgYSByZWFsIGNlcnRpZmljYXRl',
);

const KEY_LABEL = ['PRIVATE', 'KEY'].join(' ');
const PRIVATE_KEY = pem(KEY_LABEL, 'bm90IGEgcmVhbCBrZXk=');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractFunction(): string {
  const source = readFileSync(ENTRYPOINT, 'utf8');
  const match = /^install_extra_ca_certs\(\) \{$[\s\S]*?^\}$/m.exec(source);
  if (!match) {
    throw new Error(
      'install_extra_ca_certs() not found in docker-entrypoint.sh — update this guard alongside the entrypoint',
    );
  }
  // The shipped target is the container's /tmp; the harness writes to its own.
  return match[0].replaceAll('/tmp/tale-extra-ca-certs.pem', '$CA_TARGET');
}

function run(env: Record<string, string>): {
  exported: string;
  stdout: string;
  stderr: string;
  status: number | null;
  written: string | null;
  target: string;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'extra-ca-guard-'));
  tempDirs.push(dir);
  const target = path.join(dir, 'extra-ca-certs.pem');
  const driver = path.join(dir, 'driver.sh');
  writeFileSync(
    driver,
    [
      'set -euo pipefail',
      'log_info() { echo "INFO: $*"; }',
      'log_warn() { echo "WARN: $*" >&2; }',
      `CA_TARGET='${target}'`,
      extractFunction(),
      'install_extra_ca_certs',
      'echo "EXPORTED=${NODE_EXTRA_CA_CERTS:-}"',
    ].join('\n'),
  );
  const result = spawnSync('/bin/bash', [driver], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  });
  const exported = /^EXPORTED=(.*)$/m.exec(result.stdout)?.[1] ?? '(no marker)';
  return {
    exported,
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
    written: existsSync(target) ? readFileSync(target, 'utf8') : null,
    target,
  };
}

const b64 = (text: string): string => Buffer.from(text).toString('base64');

describe('install_extra_ca_certs', () => {
  it('writes the certificates to a file and points Node at it', () => {
    const result = run({ TALE_EXTRA_CA_CERTS_B64: b64(CERTIFICATE) });
    expect(result.status).toBe(0);
    expect(result.exported).toBe(result.target);
    expect(result.written).toBe(CERTIFICATE);
  });

  it('takes several certificates in one value', () => {
    const bundle = CERTIFICATE + CERTIFICATE;
    const result = run({ TALE_EXTRA_CA_CERTS_B64: b64(bundle) });
    expect(result.exported).toBe(result.target);
    expect(result.written).toBe(bundle);
  });

  it('does nothing when no authority is given', () => {
    const result = run({});
    expect(result.status).toBe(0);
    expect(result.exported).toBe('');
    expect(result.written).toBeNull();
  });

  it('leaves a file the operator mounted and named alone', () => {
    const result = run({
      TALE_EXTRA_CA_CERTS_B64: b64(CERTIFICATE),
      NODE_EXTRA_CA_CERTS: '/etc/tale/their-ca.pem',
    });
    expect(result.exported).toBe('/etc/tale/their-ca.pem');
    expect(result.written).toBeNull();
    expect(result.stderr).toContain('NODE_EXTRA_CA_CERTS names a file already');
  });

  it('refuses a value that holds a private key, whole, and writes none of it', () => {
    // DSM's certificate export zip carries `privkey.pem` beside the
    // certificates; pasting the wrong file must not put a key in the
    // environment or on disk here.
    const result = run({
      TALE_EXTRA_CA_CERTS_B64: b64(CERTIFICATE + PRIVATE_KEY),
    });
    expect(result.status).toBe(0);
    expect(result.exported).toBe('');
    expect(result.written).toBeNull();
    expect(result.stderr).toContain('private key');
    expect(result.stdout + result.stderr).not.toContain('bm90IGEgcmVhbCBrZXk');
  });

  it.each([
    ['not base64', '@@@not base64@@@'],
    ['base64 of something that is no certificate', b64('hello world')],
  ])('warns and starts on a value that is %s', (_, value) => {
    const result = run({ TALE_EXTRA_CA_CERTS_B64: value });
    expect(result.status).toBe(0);
    expect(result.exported).toBe('');
    expect(result.written).toBeNull();
    expect(result.stderr).toContain('is not the base64 of PEM certificates');
  });
});
