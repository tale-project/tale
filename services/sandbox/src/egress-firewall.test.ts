// Exercise the egress entrypoint with fake netfilter commands. Keep its real
// control flow; substitute only /proc settings and the downstream proxy launcher.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'tale-egress-guard-'));
const bin = join(root, 'bin');
const ipv6 = join(root, 'ipv6');
const resolv = join(root, 'resolv.conf');
mkdirSync(bin);
mkdirSync(join(ipv6, 'conf/all'), { recursive: true });
mkdirSync(join(ipv6, 'conf/default'), { recursive: true });
mkdirSync(join(ipv6, 'conf/eth0'), { recursive: true });
mkdirSync(join(ipv6, 'conf/lo'), { recursive: true });
// A rule check (`-C`) finds only the rule named in TALE_FIREWALL_TEST_PRESENT;
// every other call succeeds unless it is TALE_FIREWALL_TEST_FAIL.
const firewall = `#!/bin/sh
name="\${0##*/}"
printf '%s %s\\n' "$name" "$*" >> "$TALE_FIREWALL_TEST_LOG"
if [ "$1" = "-C" ]; then
  [ "$name $*" = "$TALE_FIREWALL_TEST_PRESENT" ]
  exit
fi
[ "$name $*" != "$TALE_FIREWALL_TEST_FAIL" ]
`;
for (const name of ['iptables', 'ip6tables'])
  writeFileSync(join(bin, name), firewall, { mode: 0o755 });
const launch = join(bin, 'proxy-start');
writeFileSync(
  launch,
  '#!/bin/sh\nprintf "proxy-start\\n" >> "$TALE_FIREWALL_TEST_LOG"\n',
  { mode: 0o755 },
);
// util-linux setpriv: records its arguments, then runs the command after `--`.
const setpriv = join(bin, 'setpriv');
writeFileSync(
  setpriv,
  '#!/bin/sh\nprintf "setpriv %s\\n" "$*" >> "$TALE_FIREWALL_TEST_LOG"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
  { mode: 0o755 },
);
// The process status the entrypoint reads its capability sets from. Compose
// runs the proxy with cap_drop ALL plus its seven capabilities: 0x14e3 in the
// bounding set and no CAP_SETPCAP.
const procStatus = join(root, 'status');
const COMPOSE_CAPABILITIES = '00000000000014e3';
let capabilities = {
  bounding: COMPOSE_CAPABILITIES,
  effective: COMPOSE_CAPABILITIES,
};
const entrypoint = readFileSync(
  resolve(import.meta.dir, '../../sandbox-egress/docker-entrypoint.sh'),
  'utf8',
)
  .replaceAll('/proc/sys/net/ipv6', ipv6)
  .replaceAll('/etc/resolv.conf', resolv)
  .replaceAll('/proc/self/status', procStatus)
  .replaceAll('/usr/bin/setpriv', setpriv)
  .replaceAll('/entrypoint.sh "$@"', '"$TALE_FIREWALL_TEST_NEXT" "$@"');
afterAll(() => rmSync(root, { recursive: true, force: true }));

function boot(
  fail: string = '',
  ipv6Disabled: boolean = false,
  interfaceDisabled: boolean = ipv6Disabled,
  settingUnavailable: boolean = false,
  resolverConfig: string | null = 'nameserver 127.0.0.11\n',
  env: Record<string, string> = {},
) {
  const log = join(root, 'calls');
  writeFileSync(log, '');
  writeFileSync(
    procStatus,
    `Name:\tsh\nCapInh:\t0000000000000000\nCapPrm:\t${capabilities.effective}\nCapEff:\t${capabilities.effective}\nCapBnd:\t${capabilities.bounding}\n`,
  );
  rmSync(resolv, { recursive: true, force: true });
  if (resolverConfig === null) mkdirSync(resolv);
  else writeFileSync(resolv, resolverConfig);
  for (const profile of ['all', 'default', 'lo']) {
    rmSync(join(ipv6, `conf/${profile}/disable_ipv6`), {
      recursive: true,
      force: true,
    });
    writeFileSync(
      join(ipv6, `conf/${profile}/disable_ipv6`),
      ipv6Disabled ? '1' : '0',
    );
  }
  writeFileSync(
    join(ipv6, 'conf/eth0/disable_ipv6'),
    interfaceDisabled ? '1' : '0',
  );
  if (settingUnavailable) {
    rmSync(join(ipv6, 'conf/default/disable_ipv6'));
    mkdirSync(join(ipv6, 'conf/default/disable_ipv6'));
  }
  const result = spawnSync('/bin/sh', ['-c', entrypoint], {
    env: {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      TALE_SKIP_SSRF_FIREWALL: '0',
      TALE_FIREWALL_TEST_FAIL: fail,
      TALE_FIREWALL_TEST_LOG: log,
      TALE_FIREWALL_TEST_NEXT: launch,
      ...env,
    },
    encoding: 'utf8',
  });
  return { result, calls: readFileSync(log, 'utf8').trim().split('\n') };
}

describe('multi-network egress isolation', () => {
  test('client ACL accepts every admitted private build-network range and loopback only', () => {
    const template = readFileSync(
      resolve(import.meta.dir, '../../sandbox-egress/tinyproxy.conf.template'),
      'utf8',
    );
    const clients = template
      .split('\n')
      .filter((line) => line.startsWith('Allow '));
    expect(clients).toEqual([
      'Allow 127.0.0.1',
      'Allow ::1',
      'Allow 10.0.0.0/8',
      'Allow 172.16.0.0/12',
      'Allow 192.168.0.0/16',
    ]);
  });

  test('drops forwarded IPv4 and IPv6 before starting the proxy; retains response traffic', () => {
    const { result, calls } = boot();
    expect(result.status).toBe(0);
    expect(calls).toContain('iptables -I FORWARD 1 -j DROP');
    expect(calls).toContain('ip6tables -I FORWARD 1 -j DROP');
    expect(calls).toContain(
      'iptables -I OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
    );
    expect(calls).toContain(
      'ip6tables -I OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
    );
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('cannot start when either forwarding rule fails', () => {
    for (const family of ['iptables', 'ip6tables']) {
      const { result, calls } = boot(`${family} -I FORWARD 1 -j DROP`);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('forwarding guard unavailable');
      expect(calls).not.toContain('proxy-start');
    }
  });

  test('private-destination filtering must install before the proxy starts', () => {
    for (const rule of [
      'iptables -I OUTPUT -d 172.16.0.0/12 -j REJECT --reject-with icmp-net-prohibited',
      'ip6tables -I OUTPUT -d fc00::/7 -j REJECT',
    ]) {
      const { result, calls } = boot(rule);
      expect(result.status).toBe(1);
      expect(calls).not.toContain('proxy-start');
    }
  });

  test('an enabled interface is disabled and verified before proxy start without ip6tables', () => {
    const { result, calls } = boot('ip6tables -L FORWARD', true, false);
    expect(result.status).toBe(0);
    expect(calls.at(-1)).toBe('proxy-start');
    expect(
      readFileSync(join(ipv6, 'conf/eth0/disable_ipv6'), 'utf8').trim(),
    ).toBe('1');
  });

  test('unfilterable IPv6 is permitted only when disabled for current and future interfaces', () => {
    const enabled = boot('ip6tables -L FORWARD');
    expect(enabled.result.status).toBe(0);
    for (const profile of ['all', 'default', 'eth0', 'lo']) {
      expect(
        readFileSync(join(ipv6, `conf/${profile}/disable_ipv6`), 'utf8').trim(),
      ).toBe('1');
    }
    const disabled = boot('ip6tables -L FORWARD', true);
    expect(disabled.result.status).toBe(0);
    expect(disabled.calls.at(-1)).toBe('proxy-start');
  });

  test('missing netfilter still refuses startup when namespace IPv6 disablement cannot be verified', () => {
    const { result, calls } = boot('ip6tables -L FORWARD', false, false, true);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('enable IPv6 netfilter');
    expect(calls).not.toContain('proxy-start');
  });

  test('cluster DNS is the only exact private destination admitted for new UDP and TCP port 53 traffic', () => {
    const { result, calls } = boot(
      '',
      false,
      false,
      false,
      'nameserver 172.31.0.10\n',
    );
    expect(result.status).toBe(0);
    for (const protocol of ['udp', 'tcp']) {
      const rule = `iptables -I OUTPUT -d 172.31.0.10/32 -p ${protocol} --dport 53 -j ACCEPT`;
      expect(calls).toContain(rule);
      expect(calls.indexOf(rule)).toBeGreaterThan(
        calls.indexOf(
          'iptables -I OUTPUT -d 172.16.0.0/12 -j REJECT --reject-with icmp-net-prohibited',
        ),
      );
    }
    expect(
      calls.filter(
        (call) =>
          call.includes('-j ACCEPT') &&
          !call.includes('--ctstate') &&
          !call.includes('--dport 53'),
      ),
    ).toEqual([]);
    expect(calls).toContain('iptables -I FORWARD 1 -j DROP');
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('filterable IPv6 DNS receives only an exact /128 destination port 53 allowance', () => {
    const { result, calls } = boot(
      '',
      false,
      false,
      false,
      'nameserver fd00:1234::a\n',
    );
    expect(result.status).toBe(0);
    for (const protocol of ['udp', 'tcp']) {
      expect(calls).toContain(
        `ip6tables -I OUTPUT -d fd00:1234::a/128 -p ${protocol} --dport 53 -j ACCEPT`,
      );
    }
    expect(calls).toContain('ip6tables -I OUTPUT -d fc00::/7 -j REJECT');
  });

  test.each([
    'nameserver cluster-dns\n',
    'nameserver 172.31.0.0/16\n',
    'nameserver 172.031.0.10\n',
    'nameserver 172.31.0.256\n',
    'nameserver 172.31.0.10 extra\n',
    '#'.repeat(65537),
    Array.from(
      { length: 65 },
      (_, index) => `nameserver 10.0.0.${index + 1}\n`,
    ).join(''),
    null,
  ])(
    'invalid DNS inventory refuses startup without a hostname or broad-subnet exception',
    (config) => {
      const { result, calls } = boot('', false, false, false, config);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('DNS resolver');
      expect(calls).not.toContain('proxy-start');
      expect(calls.some((call) => call.includes('--dport 53'))).toBe(false);
    },
  );

  test('a failed DNS allowance never starts an unusable proxy', () => {
    const { result, calls } = boot(
      'iptables -I OUTPUT -d 172.31.0.10/32 -p udp --dport 53 -j ACCEPT',
      false,
      false,
      false,
      'nameserver 172.31.0.10\n',
    );
    expect(result.status).toBe(1);
    expect(calls).not.toContain('proxy-start');
  });

  test('a configured IPv6 resolver cannot bypass verified IPv6 disablement', () => {
    const { result, calls } = boot(
      'ip6tables -L FORWARD',
      true,
      true,
      false,
      'nameserver fd00:1234::a\n',
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'configured IPv6 DNS resolver requires IPv6 netfilter',
    );
    expect(calls).not.toContain('proxy-start');
  });
});

// Docker's embedded resolver forwards external names to the daemon's upstream
// resolvers from inside the proxy's network namespace; its resolv.conf names
// them in an `# ExtServers: [...]` comment. A private upstream (an Incus bridge
// gateway) needs its own port 53 allowance, or every external lookup fails.
describe("the embedded resolver's upstream resolvers", () => {
  const embedded = (extServers: string) =>
    [
      '# Generated by Docker Engine.',
      'nameserver 127.0.0.11',
      'search .',
      'options edns0 trust-ad ndots:0',
      '',
      "# Based on host file: '/etc/resolv.conf' (internal resolver)",
      `# ExtServers: [${extServers}]`,
      '# Overrides: []',
      '',
    ].join('\n');
  const allowance = (address: string, protocol: string) =>
    `iptables -I OUTPUT -d ${address}/32 -p ${protocol} --dport 53 -j ACCEPT`;
  const privateReject =
    'iptables -I OUTPUT -d 10.0.0.0/8 -j REJECT --reject-with icmp-net-prohibited';

  test('a private upstream gets an exact port 53 allowance ahead of the private-address REJECTs', () => {
    const { result, calls } = boot(
      '',
      false,
      false,
      false,
      embedded('10.66.0.1 host(192.168.8.1) 10.66.0.1'),
    );
    expect(result.status).toBe(0);
    for (const protocol of ['udp', 'tcp']) {
      const rule = allowance('10.66.0.1', protocol);
      expect(calls.filter((call) => call === rule)).toHaveLength(1);
      // Inserted later, so it sits above the REJECT in the chain.
      expect(calls.indexOf(rule)).toBeGreaterThan(calls.indexOf(privateReject));
    }
    expect(calls.some((call) => call.includes('192.168.8.1'))).toBe(false);
    expect(result.stdout).toContain(
      "DNS (udp+tcp 53) allowed to the embedded resolver's upstreams: 10.66.0.1",
    );
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('host entries, loopback, link-local and malformed upstreams open nothing', () => {
    const { result, calls } = boot(
      '',
      false,
      false,
      false,
      embedded(
        'host(127.0.0.53) 127.0.0.53 0.0.0.0 169.254.169.253 10.066.0.1 10.66.0 fd00::1 resolver.lan',
      ),
    );
    expect(result.status).toBe(0);
    expect(
      calls.filter(
        (call) =>
          call.includes('--dport 53') && !call.includes('-d 127.0.0.11/32'),
      ),
    ).toEqual([]);
    expect(result.stdout).not.toContain("embedded resolver's upstreams");
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('more than 64 upstreams refuse the start', () => {
    const many = Array.from(
      { length: 65 },
      (_, index) => `10.66.0.${index + 1}`,
    ).join(', ');
    const { result, calls } = boot('', false, false, false, embedded(many));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('more than 64 upstream resolvers');
    expect(calls).not.toContain('proxy-start');
  });

  test('a failed upstream allowance never starts an unusable proxy', () => {
    const { result, calls } = boot(
      allowance('10.66.0.1', 'tcp'),
      false,
      false,
      false,
      embedded('10.66.0.1'),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'DNS upstream allowance could not be installed',
    );
    expect(calls).not.toContain('proxy-start');
  });
});

describe('per-session connection cap', () => {
  const cap = (limit: number) =>
    `INPUT -p tcp --syn --dport 3128 -m connlimit --connlimit-above ${limit} --connlimit-mask 32 -j REJECT --reject-with tcp-reset`;
  const capCalls = (calls: string[]) =>
    calls.filter((call) => call.includes('connlimit'));

  test('caps each client address at 256 proxy connections before the proxy starts', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: '256',
    });
    expect(result.status).toBe(0);
    expect(calls).toContain(`iptables -C ${cap(256)}`);
    expect(calls).toContain(`iptables -I ${cap(256)}`);
    expect(calls.indexOf(`iptables -I ${cap(256)}`)).toBeGreaterThan(
      calls.indexOf('iptables -I FORWARD 1 -j DROP'),
    );
    expect(calls.at(-1)).toBe('proxy-start');
    expect(result.stdout).toContain(
      'each session holds at most 256 proxy connections at once',
    );
  });

  test('caps at 256 connections when the setting is unset or empty', () => {
    const unset: Record<string, string>[] = [
      {},
      { SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: '' },
    ];
    for (const env of unset) {
      const { result, calls } = boot('', false, false, false, undefined, env);
      expect(result.status).toBe(0);
      expect(calls).toContain(`iptables -I ${cap(256)}`);
    }
  });

  test('takes the cap from SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: '64',
    });
    expect(result.status).toBe(0);
    expect(calls).toContain(`iptables -I ${cap(64)}`);
    expect(calls.some((call) => call.includes('--connlimit-above 256'))).toBe(
      false,
    );
  });

  test('adds the rule only once: a restart in the same network namespace finds it in place', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      TALE_FIREWALL_TEST_PRESENT: `iptables -C ${cap(256)}`,
    });
    expect(result.status).toBe(0);
    expect(capCalls(calls)).toEqual([`iptables -C ${cap(256)}`]);
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('starts without the cap and warns when the kernel has no connlimit match', () => {
    const { result, calls } = boot(`iptables -I ${cap(256)}`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'WARN: per-session connection cap unavailable',
    );
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('0 turns the cap off', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: '0',
    });
    expect(result.status).toBe(0);
    expect(capCalls(calls)).toEqual([]);
    expect(result.stdout).toContain('no per-session connection cap');
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('a development run without the SSRF firewall still caps each session', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      TALE_SKIP_SSRF_FIREWALL: '1',
    });
    expect(result.status).toBe(0);
    expect(calls).not.toContain('iptables -I FORWARD 1 -j DROP');
    expect(calls).toContain(`iptables -I ${cap(256)}`);
  });

  test.each(['4294967296', '99999999999'])(
    'refuses to start on a cap past what connlimit counts (%p)',
    (value) => {
      const { result, calls } = boot('', false, false, false, undefined, {
        SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: value,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('must be at most 4294967295');
      expect(calls).not.toContain('proxy-start');
    },
  );

  test('takes the largest cap connlimit counts', () => {
    const { result, calls } = boot('', false, false, false, undefined, {
      SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: '4294967295',
    });
    expect(result.status).toBe(0);
    expect(calls).toContain(`iptables -I ${cap(4294967295)}`);
  });

  test.each(['lots', '-5', '0100', '256 ', '1e3'])(
    'refuses to start on a cap that is no whole number (%p)',
    (value) => {
      const { result, calls } = boot('', false, false, false, undefined, {
        SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION: value,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        'SANDBOX_EGRESS_MAX_CONNECTIONS_PER_SESSION must be a whole number',
      );
      expect(calls).not.toContain('proxy-start');
      expect(calls.filter((call) => call.startsWith('ip'))).toEqual([]);
    },
  );
});

describe('capability bounding set', () => {
  const FULL = '000001ffffffffff';
  const narrowed = `setpriv --bounding-set -all,+chown,+dac_override,+kill,+setgid,+setuid,+net_bind_service,+net_admin -- ${launch}`;
  afterAll(() => {
    capabilities = {
      bounding: COMPOSE_CAPABILITIES,
      effective: COMPOSE_CAPABILITIES,
    };
  });

  test("Compose's seven capabilities skip setpriv, which would fail there without CAP_SETPCAP", () => {
    capabilities = {
      bounding: COMPOSE_CAPABILITIES,
      effective: COMPOSE_CAPABILITIES,
    };
    const { result, calls } = boot();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('setpriv skipped');
    expect(calls.some((call) => call.startsWith('setpriv'))).toBe(false);
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('a wider bounding set (root on Incus) is narrowed to the seven before the proxy starts', () => {
    capabilities = { bounding: FULL, effective: FULL };
    const { result, calls } = boot();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('narrowing the bounding set');
    // Last, after the firewall: the proxy and its helpers run narrowed.
    expect(calls.slice(-2)).toEqual([narrowed, 'proxy-start']);
    expect(calls.indexOf('iptables -I FORWARD 1 -j DROP')).toBeLessThan(
      calls.length - 2,
    );
  });

  test('a wider bounding set without CAP_SETPCAP warns and starts as before', () => {
    capabilities = { bounding: FULL, effective: COMPOSE_CAPABILITIES };
    const { result, calls } = boot();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'without CAP_SETPCAP it cannot be narrowed',
    );
    expect(calls.some((call) => call.startsWith('setpriv'))).toBe(false);
    expect(calls.at(-1)).toBe('proxy-start');
  });

  test('a failed setpriv stops the start instead of running the proxy unnarrowed', () => {
    capabilities = { bounding: FULL, effective: FULL };
    writeFileSync(setpriv, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    try {
      const { result, calls } = boot();
      expect(result.status).toBe(1);
      expect(calls).not.toContain('proxy-start');
    } finally {
      writeFileSync(
        setpriv,
        '#!/bin/sh\nprintf "setpriv %s\\n" "$*" >> "$TALE_FIREWALL_TEST_LOG"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
        { mode: 0o755 },
      );
    }
  });
});
