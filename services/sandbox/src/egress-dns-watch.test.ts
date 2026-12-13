// The egress proxy's watch on public lookups: its health probe asks dnsmasq
// for a name dnsmasq answers itself, so only this watch notices when no
// upstream resolver answers. Run the real probe function from the shipped
// entrypoint against a fake `nslookup` and read what it says.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'tale-egress-dns-watch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const source = readFileSync(
  resolve(import.meta.dir, '../../sandbox-egress/entrypoint.sh'),
  'utf8',
);

function extract(pattern: RegExp, what: string): string {
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(
      `${what} not found in sandbox-egress/entrypoint.sh — update this test alongside the entrypoint`,
    );
  }
  return match[0];
}

const probe = extract(/^probe_public_lookup\(\) \{$[\s\S]*?^\}$/m, 'probe');
const settings = [
  extract(/^DNS_PROBE_NAME=.*$/m, 'DNS_PROBE_NAME'),
  extract(/^DNS_PROBE_FAILURES=.*$/m, 'DNS_PROBE_FAILURES'),
].join('\n');

// One answer per probe, in order: `ok` answers, anything else fails.
function watch(answers: string[]) {
  const answerFile = join(root, 'answers');
  const calls = join(root, 'calls');
  writeFileSync(answerFile, `${answers.join('\n')}\n`);
  writeFileSync(calls, '');
  writeFileSync(
    join(root, 'nslookup'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> "${calls}"`,
      `answer=$(head -n 1 "${answerFile}")`,
      `tail -n +2 "${answerFile}" > "${answerFile}.next" && mv "${answerFile}.next" "${answerFile}"`,
      '[ "$answer" = ok ]',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const script = [
    'STOPPING=',
    settings,
    probe,
    `for _ in $(seq ${answers.length}); do probe_public_lookup; done`,
  ].join('\n');
  const result = spawnSync('/bin/sh', ['-c', script], {
    env: { PATH: `${root}:/usr/bin:/bin` },
    encoding: 'utf8',
  });
  return {
    result,
    lines: result.stdout.trim().split('\n').filter(Boolean),
    calls: readFileSync(calls, 'utf8').trim().split('\n'),
  };
}

describe('public lookup watch', () => {
  test('asks dnsmasq on 127.0.0.1 for a public name, the path sessions resolve through', () => {
    const { result, calls } = watch(['ok']);
    expect(result.status).toBe(0);
    expect(calls).toEqual(['-type=a -timeout=2 example.com 127.0.0.1']);
  });

  test('stays silent while lookups answer', () => {
    const { lines } = watch(['ok', 'ok', 'ok']);
    expect(lines).toEqual([]);
  });

  test('warns at the first failure and after every 30 more, then says when lookups answer again', () => {
    const { result, lines } = watch([
      ...Array.from({ length: 61 }, () => 'fail'),
      'ok',
    ]);
    expect(result.status).toBe(0);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('WARN: a public lookup failed');
    expect(lines[0]).toContain('1 failed checks in a row');
    expect(lines[1]).toContain('31 failed checks in a row');
    expect(lines[2]).toContain('61 failed checks in a row');
    expect(lines[3]).toBe(
      '[sandbox-egress] public lookups answer again (example.com through dnsmasq) after 61 failed checks',
    );
  });

  test('counts again from one after a recovery', () => {
    const { lines } = watch(['fail', 'ok', 'fail']);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('1 failed checks in a row');
  });
});
