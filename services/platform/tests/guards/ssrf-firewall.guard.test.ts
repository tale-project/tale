// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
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

/**
 * The docker-entrypoint SSRF fence must never sever the container from its
 * own compose network: the OUTPUT chain filters same-bridge traffic too, so
 * directly-connected (scope link) subnets are ACCEPTed ahead of the RFC1918
 * REJECTs — and ONLY those; a via-learned route (say 10.0.0.0/8 through a
 * gateway) must not widen the pass-list. When no subnet is derivable (no
 * iproute2, empty scope-link table) the RFC1918 fence is skipped entirely
 * rather than self-severing, while IMDS + link-local stay rejected in every
 * scenario. This guard runs the real `install_ssrf_firewall` from the
 * shipped entrypoint against stubbed `ip`/`iptables` and asserts the emitted
 * rule program. Regression lock for the smoke-stack outage where backend-api
 * crash-looped on CONNECT_TIMEOUT db:5432.
 */

const ENTRYPOINT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docker-entrypoint.sh',
);

const LINK_ROUTES = [
  '172.18.0.0/16 dev eth0 proto kernel scope link src 172.18.0.5',
  '10.89.0.0/24 dev eth1 proto kernel scope link src 10.89.0.7',
].join('\n');

// Emitted only when the implementation forgets `scope link`: a leaked ACCEPT
// for this subnet would swallow the whole 10/8 fence.
const VIA_ROUTE = '10.0.0.0/8 via 172.18.0.1 dev eth0';

function extractFirewallFunction(): string {
  const source = readFileSync(ENTRYPOINT, 'utf8');
  const match = /^install_ssrf_firewall\(\) \{$[\s\S]*?^\}$/m.exec(source);
  if (!match) {
    throw new Error(
      'install_ssrf_firewall() not found in docker-entrypoint.sh — update this guard alongside the entrypoint',
    );
  }
  return match[0];
}

function resolveAwk(): string {
  const candidate = ['/usr/bin/awk', '/bin/awk'].find((p) => existsSync(p));
  if (!candidate) {
    throw new Error('no awk binary found for the PATH-restricted harness');
  }
  return candidate;
}

interface HarnessResult {
  /** `-A OUTPUT …` invocations in emission order, argv joined by spaces. */
  rules: string[];
  /** Every iptables invocation, in order. */
  calls: string[];
  /** What the firewall's `log_info` said. */
  stdout: string;
  stderr: string;
  status: number | null;
}

function runFirewall(options: {
  withIp: boolean;
  routes: string;
  /** The deployment's TALE_ALLOW_PRIVATE_PROVIDER_HOSTS. */
  allowPrivateProviders?: string;
  /** Exit status of the stub for the conntrack match (kernel without it). */
  conntrackExit?: number;
  /** The deployment's TALE_WEBDAV_SOURCE_HOSTS. */
  webdavSourceHosts?: string;
  /** What the `getent ahostsv4` stub answers, by host name (absent: no such
   * host, exit 2). */
  names?: Record<string, string[]>;
}): HarnessResult {
  const dir = mkdtempSync(path.join(tmpdir(), 'ssrf-guard-'));
  tempDirs.push(dir);
  const log = path.join(dir, 'iptables.log');

  writeFileSync(
    path.join(dir, 'iptables'),
    [
      '#!/bin/bash',
      `echo "$*" >> "${log}"`,
      `case "$*" in *conntrack*) exit ${options.conntrackExit ?? 0} ;; esac`,
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  if (options.withIp) {
    // Scope-link queries get the connected subnets; any broader query also
    // gets the via-learned route, so dropping `scope link` leaks it.
    const routeArgs = options.routes
      .split('\n')
      .filter(Boolean)
      .map((route) => `"${route}"`)
      .join(' ');
    writeFileSync(
      path.join(dir, 'ip'),
      [
        '#!/bin/bash',
        'case "$*" in',
        `  *"scope link"*) [ -n '${routeArgs}' ] && printf '%s\\n' ${routeArgs} ;;`,
        `  *) printf '%s\\n' ${routeArgs} "${VIA_ROUTE}" ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
  symlinkSync(resolveAwk(), path.join(dir, 'awk'));
  if (options.names !== undefined) {
    // `getent ahostsv4 <name>` prints one line per socket type per address.
    const arms = Object.entries(options.names)
      .map(([name, addresses]) => {
        const lines = addresses
          .flatMap((address) => [
            `${address} STREAM ${name}`,
            `${address} DGRAM`,
            `${address} RAW`,
          ])
          .map((line) => `printf '%s\\n' '${line}'`)
          .join('; ');
        return `  ${name}) ${lines} ;;`;
      })
      .join('\n');
    writeFileSync(
      path.join(dir, 'getent'),
      ['#!/bin/bash', 'case "$2" in', arms, '  *) exit 2 ;;', 'esac', ''].join(
        '\n',
      ),
      { mode: 0o755 },
    );
  }

  const driver = path.join(dir, 'driver.sh');
  writeFileSync(
    driver,
    [
      'set -u',
      'log_info() { echo "INFO: $*"; }',
      'log_warn() { echo "WARN: $*" >&2; }',
      extractFirewallFunction(),
      'install_ssrf_firewall',
    ].join('\n'),
  );

  const result = spawnSync('/bin/bash', [driver], {
    env: {
      PATH: dir,
      IPTABLES_LOG: log,
      ...(options.allowPrivateProviders !== undefined
        ? { TALE_ALLOW_PRIVATE_PROVIDER_HOSTS: options.allowPrivateProviders }
        : {}),
      ...(options.webdavSourceHosts !== undefined
        ? { TALE_WEBDAV_SOURCE_HOSTS: options.webdavSourceHosts }
        : {}),
    },
    encoding: 'utf8',
  });
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  return {
    rules: calls.filter((line) => line.startsWith('-A OUTPUT')),
    calls,
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('install_ssrf_firewall rule program', () => {
  it('accepts scope-link subnets ahead of the RFC1918 rejects, never via routes', () => {
    const { rules, status } = runFirewall({
      withIp: true,
      routes: LINK_ROUTES,
    });
    expect(status).toBe(0);

    const accepts = rules.filter((r) => r.endsWith('-j ACCEPT'));
    expect(accepts).toEqual([
      '-A OUTPUT -d 172.18.0.0/16 -j ACCEPT',
      '-A OUTPUT -d 10.89.0.0/24 -j ACCEPT',
    ]);
    // The via-learned 10.0.0.0/8 must never be passed.
    expect(accepts.some((r) => r.includes('10.0.0.0/8'))).toBe(false);

    // IMDS + link-local rejected before anything else.
    expect(rules[0]).toContain('-d 169.254.169.254/32 -j REJECT');
    expect(rules[1]).toContain('-d 169.254.0.0/16 -j REJECT');

    // The full RFC1918 fence lands after the ACCEPTs.
    const lastAccept = rules.indexOf(accepts[accepts.length - 1]!);
    for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      const reject = rules.findIndex(
        (r) => r.includes(`-d ${cidr}`) && r.includes('-j REJECT'),
      );
      expect(reject, `REJECT for ${cidr}`).toBeGreaterThan(lastAccept);
    }
  });

  it('admits private networks where the operator admits private providers, never IMDS or link-local', () => {
    const { rules, stderr } = runFirewall({
      withIp: true,
      routes: LINK_ROUTES,
      allowPrivateProviders: '1',
    });
    expect(rules.some((rule) => rule.includes('10.0.0.0/8'))).toBe(false);
    expect(rules.some((rule) => rule.includes('172.16.0.0/12'))).toBe(false);
    expect(rules.some((rule) => rule.includes('192.168.0.0/16'))).toBe(false);
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.stringContaining('169.254.169.254/32'),
        expect.stringContaining('169.254.0.0/16'),
      ]),
    );
    expect(stderr).toContain('private provider hosts admitted');
    // Any other value keeps the fence.
    const kept = runFirewall({
      withIp: true,
      routes: LINK_ROUTES,
      allowPrivateProviders: 'true',
    });
    expect(kept.rules.some((rule) => rule.includes('10.0.0.0/8'))).toBe(true);
  });

  describe('the hosts of the WebDAV file source', () => {
    const accepts = (rules: string[]) =>
      rules.filter((r) => r.endsWith('-j ACCEPT') && !r.includes('172.18.'));

    it('passes a NAS the operator named, by address and by name, and nothing else of the private space', () => {
      const { rules, stdout, status } = runFirewall({
        withIp: true,
        routes: LINK_ROUTES,
        webdavSourceHosts: '192.168.1.20,\tnas.lan;\r\nnas2.lan.',
        names: {
          'nas.lan': ['192.168.1.30', '192.168.1.31'],
          'nas2.lan': ['10.20.0.5'],
        },
      });
      expect(status).toBe(0);
      // Each pass-rule is said once, so an operator can tell from the log that
      // the fence lets the NAS through.
      expect(
        stdout.split('\n').filter((line) => line.includes('passes the egress')),
      ).toEqual([
        'INFO: TALE_WEBDAV_SOURCE_HOSTS: 192.168.1.20 passes the egress fence',
        'INFO: TALE_WEBDAV_SOURCE_HOSTS: nas.lan (192.168.1.30) passes the egress fence',
        'INFO: TALE_WEBDAV_SOURCE_HOSTS: nas.lan (192.168.1.31) passes the egress fence',
        'INFO: TALE_WEBDAV_SOURCE_HOSTS: nas2.lan (10.20.0.5) passes the egress fence',
      ]);
      expect(
        accepts(rules).filter((rule) => !rule.includes('10.89.0.0/24')),
      ).toEqual([
        '-A OUTPUT -d 192.168.1.20/32 -j ACCEPT',
        '-A OUTPUT -d 192.168.1.30/32 -j ACCEPT',
        '-A OUTPUT -d 192.168.1.31/32 -j ACCEPT',
        '-A OUTPUT -d 10.20.0.5/32 -j ACCEPT',
      ]);
      // The rest of the private space is still fenced, and the pass-rules
      // come ahead of that fence — and behind the metadata and link-local
      // rejects, which always win.
      const linkLocalReject = rules.findIndex((r) =>
        r.includes('-d 169.254.0.0/16 -j REJECT'),
      );
      for (const address of ['192.168.1.20', '10.20.0.5']) {
        const pass = rules.indexOf(`-A OUTPUT -d ${address}/32 -j ACCEPT`);
        expect(pass, `pass for ${address}`).toBeGreaterThan(linkLocalReject);
        for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
          const reject = rules.findIndex(
            (r) => r.includes(`-d ${cidr}`) && r.includes('-j REJECT'),
          );
          expect(reject, `REJECT for ${cidr}`).toBeGreaterThan(pass);
        }
      }
    });

    it('never passes an address in link-local, loopback or this-network space, named or resolved', () => {
      const { rules, stdout, status } = runFirewall({
        withIp: true,
        routes: LINK_ROUTES,
        webdavSourceHosts: '169.254.169.254,127.0.0.1,0.0.0.0,sneaky.lan',
        names: { 'sneaky.lan': ['169.254.10.10', '127.0.0.9'] },
      });
      expect(status).toBe(0);
      expect(stdout).not.toContain('passes the egress fence');
      expect(
        accepts(rules).filter((rule) => !rule.includes('10.89.0.0/24')),
      ).toEqual([]);
    });

    it('reads only IPv4 addresses and host names, and warns of a name that does not resolve, without stopping the start', () => {
      const { rules, stderr, status } = runFirewall({
        withIp: true,
        routes: LINK_ROUTES,
        webdavSourceHosts: 'fd00::5,[fd00::6],-bad,nas.invalid,,1.2.3',
        names: {},
      });
      expect(status).toBe(0);
      expect(
        accepts(rules).filter((rule) => !rule.includes('10.89.0.0/24')),
      ).toEqual([]);
      expect(stderr).toContain('nas.invalid does not resolve');
      // IPv6 needs no rule and says nothing; a name this can never be warns.
      expect(stderr).toContain("ignoring '-bad'");
      expect(stderr).not.toContain('fd00');
      // The fence itself is whole.
      expect(rules.some((r) => r.includes('-d 192.168.0.0/16 -j REJECT'))).toBe(
        true,
      );
    });

    it('says an entry with a port, a path, a scheme or a wildcard opens nothing, and passes the rest', () => {
      const { rules, stderr, status } = runFirewall({
        withIp: true,
        routes: LINK_ROUTES,
        webdavSourceHosts:
          'nas.lan:5006,http://nas.lan,nas.lan/dav,*.lan,192.168.1.20',
        names: { 'nas.lan': ['192.168.1.30'] },
      });
      expect(status).toBe(0);
      expect(
        accepts(rules).filter((rule) => !rule.includes('10.89.0.0/24')),
      ).toEqual(['-A OUTPUT -d 192.168.1.20/32 -j ACCEPT']);
      for (const entry of [
        'nas.lan:5006',
        'http://nas.lan',
        'nas.lan/dav',
        '*.lan',
      ]) {
        expect(stderr).toContain(`ignoring '${entry}'`);
      }
    });

    it('adds nothing when the operator named no host', () => {
      const unset = runFirewall({ withIp: true, routes: LINK_ROUTES });
      const empty = runFirewall({
        withIp: true,
        routes: LINK_ROUTES,
        webdavSourceHosts: '',
      });
      expect(empty.rules).toEqual(unset.rules);
    });
  });

  it('skips the RFC1918 fence when the scope-link table is empty', () => {
    const { rules, stderr } = runFirewall({ withIp: true, routes: '' });
    expect(rules.some((r) => r.includes('169.254.169.254/32'))).toBe(true);
    expect(rules.some((r) => r.includes('169.254.0.0/16'))).toBe(true);
    expect(rules.some((r) => r.endsWith('-j ACCEPT'))).toBe(false);
    for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      expect(
        rules.some((r) => r.includes(`-d ${cidr}`)),
        `no fence for ${cidr}`,
      ).toBe(false);
    }
    expect(stderr).toContain('RFC1918 fence NOT installed');
  });

  it('skips the RFC1918 fence when iproute2 is unavailable', () => {
    const { rules, stderr } = runFirewall({ withIp: false, routes: '' });
    expect(rules.some((r) => r.includes('169.254.169.254/32'))).toBe(true);
    expect(rules.some((r) => r.endsWith('-j ACCEPT'))).toBe(false);
    for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      expect(
        rules.some((r) => r.includes(`-d ${cidr}`)),
        `no fence for ${cidr}`,
      ).toBe(false);
    }
    expect(stderr).toContain('RFC1918 fence NOT installed');
  });

  // A reply is not SSRF. A peer outside the directly-connected subnets (a
  // sandbox session routed in from another network, as on Incus) must get
  // the answer to a connection it opened: the accept for established
  // connections goes first in OUTPUT, ahead of every REJECT, as the sandbox
  // egress installs it.
  it.each([
    ['connected subnets', { withIp: true, routes: LINK_ROUTES }],
    ['no derivable subnet', { withIp: true, routes: '' }],
    ['no iproute2', { withIp: false, routes: '' }],
  ])('accepts replies on established connections first (%s)', (_, options) => {
    const { calls, status } = runFirewall(options);
    expect(status).toBe(0);
    const established =
      '-I OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT';
    expect(calls).toContain(established);
    // Inserted (-I) at the head of the chain, after every appended rule.
    expect(calls.indexOf(established)).toBe(calls.length - 1);
  });

  it('falls back to the state match, and never stops the start, without conntrack', () => {
    const { calls, status, stderr } = runFirewall({
      withIp: true,
      routes: LINK_ROUTES,
      conntrackExit: 1,
    });
    expect(status).toBe(0);
    expect(calls.at(-1)).toBe(
      '-I OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT',
    );
    expect(stderr).not.toContain('failed to accept replies');
  });
});
