import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'tale-inner-network-'));
const bin = join(root, 'bin');
const log = join(root, 'calls');
const resolv = join(root, 'resolv.conf');
const dockerState = join(root, 'docker-network-state');
mkdirSync(bin);
const python = Bun.which('python3');
if (!python)
  throw new Error('Python 3 is required for the runtime network tests');
const source = readFileSync(
  resolve(import.meta.dir, '../../entrypoint.sh'),
  'utf8',
);
const helpers = source
  .slice(0, source.indexOf('# K8s transparent-egress native sidecar.'))
  .replaceAll('/usr/local/bin/python3', python)
  .replaceAll('/etc/resolv.conf', resolv)
  .replaceAll('/var/lib/docker/network/files/local-kv.db', dockerState)
  .replaceAll('/var/log/dockerd.log', join(root, 'dockerd.log'))
  .replaceAll('/etc/redsocks.conf', join(root, 'redsocks.conf'))
  .replaceAll('/var/log/redsocks.log', join(root, 'redsocks.log'))
  .replaceAll('/tmp/redsocks.log', join(root, 'redsocks.log'))
  .replaceAll('/tmp/redsocks.conf', join(root, 'redsocks.conf'))
  .replaceAll('/usr/sbin/redsocks', join(bin, 'redsocks'))
  .replaceAll('/usr/bin/dockerd', join(bin, 'dockerd'))
  .replaceAll('/usr/bin/docker', join(bin, 'docker'));
writeFileSync(
  join(bin, 'ip'),
  `#!/usr/bin/env bun
if (process.env.TALE_NETWORK_TEST_HANG === '1') await new Promise(resolve => setTimeout(resolve, 30000));
if (process.env.TALE_NETWORK_TEST_READ_FAIL === '1') process.exit(1);
if (process.env.TALE_NETWORK_TEST_OVERSIZED === '1') console.log(' '.repeat(2 * 1024 * 1024));
else if (process.argv.includes('addr')) console.log(process.env.TALE_NETWORK_TEST_ADDRESSES);
else console.log(process.env.TALE_NETWORK_TEST_ROUTES);
`,
  { mode: 0o755 },
);
writeFileSync(
  join(bin, 'getent'),
  `#!/usr/bin/env bun
if (process.env.TALE_NETWORK_TEST_DNS_HANG === '1') await new Promise(resolve => setTimeout(resolve, 30000));
const records = JSON.parse(process.env.TALE_NETWORK_TEST_HOSTS || '{}');
const addresses = records[process.argv.at(-1)];
if (!addresses) process.exit(2);
for (const address of addresses) console.log(address + ' STREAM configured-host');
`,
  { mode: 0o755 },
);
writeFileSync(
  join(bin, 'dockerd'),
  `#!/bin/sh
sleep 0.1
printf 'inner dockerd diagnostic\\n' >&2
[ "$TALE_NETWORK_TEST_DOCKERD_FAIL" != '1' ] || exit 1
printf 'dockerd %s\\n' "$*" >> "$TALE_NETWORK_TEST_LOG"
printf 'dockerd-env NO_PROXY=%s no_proxy=%s\\n' "$NO_PROXY" "$no_proxy" >> "$TALE_NETWORK_TEST_LOG"
exec sleep 30
`,
  { mode: 0o755 },
);
// Match real readiness: the background daemon must start before `docker info`
// succeeds. An unconditional success lets EXIT kill the stub before it logs
// argv on a busy CI runner. The delayed startup above makes that race explicit.
writeFileSync(
  join(bin, 'docker'),
  '#!/bin/sh\nif [ "$TALE_NETWORK_TEST_PROBE_HANG" = "1" ]; then printf "%s" "$$" > "$TALE_NETWORK_TEST_PROBE_PID"; exec sleep 30; fi\n[ "$TALE_NETWORK_TEST_DOCKER_HANG" != 1 ] || exec sleep 30\ngrep -q "^dockerd " "$TALE_NETWORK_TEST_LOG"\n',
  { mode: 0o755 },
);
writeFileSync(
  join(bin, 'redsocks'),
  // Ends the restart loop the session runs it under, so a test's `wait`
  // returns once this one run has printed its diagnostic.
  '#!/bin/sh\nprintf "redsocks diagnostic\\n" >&2\nkill -TERM "$PPID" 2>/dev/null\n',
  { mode: 0o755 },
);
writeFileSync(
  join(bin, 'setpriv'),
  '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
  { mode: 0o755 },
);
writeFileSync(join(bin, 'python3'), '#!/bin/sh\nexit 77\n', { mode: 0o755 });
writeFileSync(
  join(root, 'ipaddress.py'),
  'raise RuntimeError("User module must never run")\n',
);
writeFileSync(
  join(bin, 'iptables'),
  `#!/bin/sh
printf 'iptables %s\\n' "$*" >> "$TALE_NETWORK_TEST_LOG"
[ "$3" != '-C' ]
`,
  { mode: 0o755 },
);
const initialRoutes = [{ dst: '172.18.0.0/16', dev: 'eth0' }];
function run(
  command: string,
  env: Record<string, string> = {},
  helperSource = helpers,
) {
  writeFileSync(log, '');
  rmSync(dockerState, { recursive: true, force: true });
  if (env.TALE_NETWORK_TEST_DOCKER_STATE === 'directory') {
    mkdirSync(dockerState);
  } else if (env.TALE_NETWORK_TEST_DOCKER_STATE) {
    writeFileSync(dockerState, 'retained Docker network state', {
      mode: env.TALE_NETWORK_TEST_DOCKER_STATE === 'writable' ? 0o666 : 0o644,
    });
    if (env.TALE_NETWORK_TEST_DOCKER_STATE === 'writable')
      chmodSync(dockerState, 0o666);
  }
  writeFileSync(
    resolv,
    env.TALE_NETWORK_TEST_RESOLV ?? 'nameserver 127.0.0.11\n',
  );
  const result = spawnSync(
    '/bin/sh',
    [
      '-c',
      `${helperSource}\n_IP='${join(bin, 'ip')}'\n_GETENT='${join(bin, 'getent')}'\n_DOCKER='${join(bin, 'docker')}'\n_DOCKERD='${join(bin, 'dockerd')}'\n${command}`,
    ],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        TALE_NETWORK_TEST_ROUTES: JSON.stringify(initialRoutes),
        TALE_NETWORK_TEST_ADDRESSES: JSON.stringify([
          {
            ifname: 'eth0',
            addr_info: [{ family: 'inet', local: '172.18.0.2', prefixlen: 16 }],
          },
        ]),
        TALE_NETWORK_TEST_READ_FAIL: '0',
        TALE_NETWORK_TEST_HANG: '0',
        TALE_NETWORK_TEST_OVERSIZED: '0',
        TALE_NETWORK_TEST_LOG: log,
        TALE_NETWORK_TEST_HOSTS: '{}',
        TALE_NETWORK_TEST_DNS_HANG: '0',
        TALE_NETWORK_TEST_DOCKER_HANG: '0',
        TALE_BUILDKITD_ENDPOINT: 'tcp://org-builder:1234',
        TALE_BUILDKIT_NETWORK_SUBNETS: '["172.19.0.0/23"]',
        TALE_DIND_INNER_POOL_OVERRIDE: '',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        TALE_GATEWAY_URL: '',
        TALE_RUNTIME_TIER: 'runc',
        TALE_NETWORK_TEST_DOCKERD_FAIL: '0',
        TALE_NETWORK_TEST_PROBE_HANG: '0',
        ...env,
      },
      encoding: 'utf8',
      timeout: 8_000,
    },
  );
  return { result, calls: readFileSync(log, 'utf8') };
}
const select =
  'select_inner_docker_pool\nprintf "POOL=%s BIP=%s\\n" "$TALE_DIND_INNER_POOL" "$TALE_DIND_INNER_BIP"';
const start = `
setup_cgroup_nesting() { :; }
resolve_egress_endpoint() { TALE_EGRESS_IP=''; }
apply_inner_egress_fence() { :; }
protect_shared_cache_network() { :; }
setup_inner_transparent_egress() { printf 'egress %s\\n' "$TALE_DIND_INNER_POOL" >> "$TALE_NETWORK_TEST_LOG"; }
mkdir() { :; }
trap '[ -z "\${TALE_DOCKERD_PID:-}" ] || kill "$TALE_DOCKERD_PID" 2>/dev/null || true' EXIT
start_inner_dockerd
`;
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('adaptive inner Docker network', () => {
  test('keeps the historical pool when it does not overlap outer or planned routes', () => {
    const { result } = run(select);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.31.0.0/16 BIP=172.31.0.1/24');
  });
  test('ignores inherited pool values and user Python module or PATH overrides', () => {
    const { result } = run(select, {
      TALE_DIND_INNER_POOL: '8.8.0.0/16',
      TALE_DIND_INNER_BIP: '8.8.0.1/24',
      PYTHONPATH: root,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.31.0.0/16 BIP=172.31.0.1/24');
  });
  test('moves away from a control network using 172.31/16', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES: '[{"dst":"172.31.0.0/16","dev":"eth0"}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.16.0.0/16 BIP=172.16.0.1/24');
  });
  test('Pod addresses exclude their pool even with only a link-local default route', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"default","gateway":"169.254.1.1","dev":"eth0"}]',
      TALE_NETWORK_TEST_ADDRESSES:
        '[{"ifname":"eth0","addr_info":[{"family":"inet","local":"172.31.45.9","prefixlen":32}]}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.16.0.0/16');
  });
  test('interface prefixes and default gateway IPs also exclude candidate pools', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"default","gateway":"10.0.0.1","dev":"net1"}]',
      TALE_NETWORK_TEST_ADDRESSES:
        '[{"ifname":"net1","addr_info":[{"family":"inet","local":"172.20.4.3","prefixlen":12}]}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=10.1.0.0/16');
  });
  test('numeric gateways cannot masquerade as a complete route observation', () => {
    const automatic = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"default","gateway":123,"dev":"eth0"}]',
    });
    expect(automatic.result.status).toBe(1);
    expect(automatic.result.stderr).toContain('invalid gateway');
    const override = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"default","gateway":123,"dev":"eth0"},{"dst":"10.200.0.0/24","dev":"eth0"}]',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(override.result.status).toBe(1);
    expect(override.result.stderr).toContain(
      'configured inner Docker pool overlaps',
    );
  });
  test('sparse Pod routes cannot hide cluster DNS or configured proxy and gateway IPs', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"default","gateway":"169.254.1.1","dev":"eth0"}]',
      TALE_NETWORK_TEST_RESOLV:
        'search sandbox.svc.cluster.local\nnameserver 172.31.0.10\n',
      HTTPS_PROXY: 'http://172.16.4.10:3128',
      HTTP_PROXY: 'http://proxy.sandbox.svc:3128',
      TALE_GATEWAY_URL: 'http://gateway.sandbox.svc:8080',
      TALE_NETWORK_TEST_HOSTS:
        '{"proxy.sandbox.svc":["172.17.3.20"],"gateway.sandbox.svc":["172.20.0.10","172.21.0.10"]}',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.22.0.0/16');
  });
  test('an explicit private /16 remains subject to known network and DNS overlaps', () => {
    const cases: Record<string, string>[] = [
      { TALE_BUILDKIT_NETWORK_SUBNETS: '["10.200.2.0/23"]' },
      { TALE_NETWORK_TEST_RESOLV: 'nameserver 10.200.0.10\n' },
      { HTTPS_PROXY: 'http://10.200.0.20:3128' },
    ];
    for (const env of cases) {
      const { result } = run(select, {
        TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
        ...env,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('configured inner Docker pool overlaps');
    }
  });
  test('an operator override can handle unavailable inventory while preserving known conflicts', () => {
    const unavailable = run(select, {
      TALE_NETWORK_TEST_READ_FAIL: '1',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(unavailable.result.status).toBe(0);
    expect(unavailable.result.stderr).toContain('WARN');
    expect(unavailable.result.stderr).toContain('outer route inventory');
    expect(unavailable.result.stdout).toContain(
      'POOL=10.200.0.0/16 BIP=10.200.0.1/24',
    );
    const conflict = run(select, {
      TALE_NETWORK_TEST_READ_FAIL: '1',
      TALE_NETWORK_TEST_RESOLV: 'nameserver 10.200.0.10\n',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(conflict.result.status).toBe(1);
    expect(conflict.result.stderr).toContain(
      'configured inner Docker pool overlaps',
    );
  });
  test('partial malformed inventory cannot discard a known overlap under override', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"invalid"},{"dst":"10.200.0.0/24","dev":"eth0"}]',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('configured inner Docker pool overlaps');
  });
  test('a broken address observation cannot hide another interface conflict from an override', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ADDRESSES:
        '[{}, {"ifname":"eth0","addr_info":[{"family":"inet","local":"10.200.4.6","prefixlen":32}]}]',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('configured inner Docker pool overlaps');
  });
  test('malformed addresses or resolver settings refuse automatic selection', () => {
    const cases: Record<string, string>[] = [
      {
        TALE_NETWORK_TEST_ADDRESSES:
          '[{"ifname":"eth0","addr_info":[{"family":"inet","local":"bad","prefixlen":32}]}]',
      },
      { TALE_NETWORK_TEST_RESOLV: 'nameserver invalid-address\n' },
      { TALE_NETWORK_TEST_RESOLV: '#'.repeat(65537) },
    ];
    for (const env of cases) {
      const { result } = run(select, env);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('POOL=');
    }
  });
  test.each([
    '172.31.0.1/16',
    '172.31.0.0/24',
    '8.8.0.0/16',
    'fc00::/16',
    'invalid',
  ])('an invalid operator override never falls back: %s', (pool) => {
    const { result } = run(select, { TALE_DIND_INNER_POOL_OVERRIDE: pool });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('configured inner Docker pool');
    expect(result.stdout).not.toContain('POOL=');
  });
  test('unresolved configured hosts refuse automatic selection but permit an explicit override warning', () => {
    const automatic = run(select, {
      HTTPS_PROXY: 'http://missing.sandbox.svc:3128',
    });
    expect(automatic.result.status).toBe(1);
    expect(automatic.result.stderr).toContain('HTTPS_PROXY IPv4 resolution');
    const override = run(select, {
      HTTPS_PROXY: 'http://missing.sandbox.svc:3128',
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
    });
    expect(override.result.status).toBe(0);
    expect(override.result.stderr).toContain('WARN');
    expect(override.result.stdout).toContain('POOL=10.200.0.0/16');
  });
  test('configured hostname resolution shares the bounded startup budget', () => {
    const { result } = run(select, {
      HTTPS_PROXY: 'http://proxy.sandbox.svc:3128',
      TALE_NETWORK_TEST_DNS_HANG: '1',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('HTTPS_PROXY IPv4 resolution');
  }, 60_000);
  test('reserves the planned build network before its eth1 exists', () => {
    const { result } = run(select, {
      TALE_BUILDKIT_NETWORK_SUBNETS: '["172.31.12.0/23","172.16.0.0/16"]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.17.0.0/16 BIP=172.17.0.1/24');
  });
  test('tries other private ranges when all 172.16/12 routes are occupied', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"172.16.0.0/12","dev":"eth0"},{"dst":"default","gateway":"172.18.0.1","dev":"eth0"}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=10.0.0.0/16 BIP=10.0.0.1/24');
  });
  test('ignores default routing but avoids host routes in secondary routing tables', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"0.0.0.0/0","dev":"eth0"},{"dst":"172.31.55.9","table":"100","dev":"eth0"}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.16.0.0/16');
  });
  test('missing hints are compatible only with already dual-homed legacy startup', () => {
    const legacy = run(select, {
      TALE_BUILDKIT_NETWORK_SUBNETS: '',
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"172.18.0.0/16","dev":"eth0"},{"dst":"172.31.0.0/16","dev":"eth1"}]',
    });
    expect(legacy.result.status).toBe(0);
    expect(legacy.result.stdout).toContain('POOL=172.16.0.0/16');
    const unsafe = run(select, { TALE_BUILDKIT_NETWORK_SUBNETS: '' });
    expect(unsafe.result.status).toBe(1);
    expect(unsafe.result.stderr).toContain('planned build-network');
  });
  test.each([
    'no-json',
    '{}',
    '[]',
    '["not-a-subnet"]',
    '["172.31.0.1/16"]',
    '["::1/128"]',
  ])('malformed planned hints fail closed: %s', (hints) => {
    const { result } = run(select, { TALE_BUILDKIT_NETWORK_SUBNETS: hints });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('POOL=');
  });
  test.each(['no-json', '{}', '[{}]', '[{"dst":"invalid"}]'])(
    'malformed route inventory fails closed: %s',
    (routes) => {
      const { result } = run(select, { TALE_NETWORK_TEST_ROUTES: routes });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('POOL=');
    },
  );
  test('unreadable or oversized routes do not become an empty inventory', () => {
    for (const key of [
      'TALE_NETWORK_TEST_READ_FAIL',
      'TALE_NETWORK_TEST_OVERSIZED',
    ]) {
      const { result } = run(select, { [key]: '1' });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('POOL=');
    }
  });
  test('a stalled route reader is killed within its startup budget', () => {
    const { result } = run(select, { TALE_NETWORK_TEST_HANG: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('outer route inventory timed out');
  }, 60_000);
  test('exhausted private space refuses dockerd startup', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"10.0.0.0/8","dev":"eth0"},{"dst":"172.16.0.0/12","dev":"eth0"},{"dst":"192.168.0.0/16","dev":"eth0"}]',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no non-overlapping private /16');
  });
  test('non-cache DinD derives its pool without planned network hints', () => {
    const { result } = run(select, {
      TALE_BUILDKITD_ENDPOINT: '',
      TALE_BUILDKIT_NETWORK_SUBNETS: '',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.31.0.0/16');
  });
  test('retained default and generated inner bridges do not shift the pool on Pod container restart', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_DOCKER_STATE: 'valid',
      TALE_NETWORK_TEST_ROUTES:
        '[{"dst":"172.18.0.0/16","dev":"eth0"},{"dst":"172.31.0.0/24","dev":"docker0","protocol":"kernel"},{"dst":"172.31.1.0/24","dev":"br-40efa8f48502","protocol":"kernel"},{"dst":"172.31.1.1","dev":"br-40efa8f48502","protocol":"kernel","type":"local"}]',
      TALE_NETWORK_TEST_ADDRESSES:
        '[{"ifname":"eth0","addr_info":[{"family":"inet","local":"172.18.0.2","prefixlen":16}]},{"ifname":"docker0","linkinfo":{"info_kind":"bridge"},"addr_info":[{"family":"inet","local":"172.31.0.1","prefixlen":24}]},{"ifname":"br-40efa8f48502","linkinfo":{"info_kind":"bridge"},"addr_info":[{"family":"inet","local":"172.31.1.1","prefixlen":24}]}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.31.0.0/16');
  });
  test('an explicit pool can reuse verified retained inner bridge addresses', () => {
    const { result } = run(select, {
      TALE_DIND_INNER_POOL_OVERRIDE: '10.200.0.0/16',
      TALE_NETWORK_TEST_DOCKER_STATE: 'valid',
      TALE_NETWORK_TEST_ADDRESSES:
        '[{"ifname":"docker0","linkinfo":{"info_kind":"bridge"},"addr_info":[{"family":"inet","local":"10.200.0.1","prefixlen":24}]}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=10.200.0.0/16');
  });
  test('Docker-looking names without verified bridge kind or protected state remain occupied', () => {
    const cases: [string, string][] = [
      ['', 'bridge'],
      ['directory', 'bridge'],
      ['writable', 'bridge'],
      ['valid', 'veth'],
      ['valid', 'unknown'],
    ];
    for (const [state, kind] of cases) {
      const { result } = run(select, {
        TALE_NETWORK_TEST_DOCKER_STATE: state,
        TALE_NETWORK_TEST_ADDRESSES: JSON.stringify([
          {
            ifname: 'br-40efa8f48502',
            linkinfo: { info_kind: kind },
            addr_info: [{ family: 'inet', local: '172.31.1.1', prefixlen: 24 }],
          },
        ]),
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('POOL=172.16.0.0/16');
    }
  });
  test('verified Docker bridges cannot hide unrelated static routes or route gateways', () => {
    for (const route of [
      { dst: '172.31.0.0/24', dev: 'docker0', protocol: 'static' },
      { dst: '172.31.88.0/24', dev: 'docker0', protocol: 'kernel' },
      { dst: 'default', dev: 'docker0', gateway: '172.31.0.2' },
    ]) {
      const { result } = run(select, {
        TALE_NETWORK_TEST_DOCKER_STATE: 'valid',
        TALE_NETWORK_TEST_ROUTES: JSON.stringify([route]),
        TALE_NETWORK_TEST_ADDRESSES:
          '[{"ifname":"docker0","linkinfo":{"info_kind":"bridge"},"addr_info":[{"family":"inet","local":"172.31.0.1","prefixlen":24}]}]',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('POOL=172.16.0.0/16');
    }
  });
  test('unrecognized custom bridge names remain occupied instead of claiming Docker ownership', () => {
    const { result } = run(select, {
      TALE_NETWORK_TEST_DOCKER_STATE: 'valid',
      TALE_NETWORK_TEST_ADDRESSES:
        '[{"ifname":"custom-bridge","linkinfo":{"info_kind":"bridge"},"addr_info":[{"family":"inet","local":"172.31.0.1","prefixlen":24}]}]',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('POOL=172.16.0.0/16');
  });
  test('the actual transparent egress rule uses the selected inner source pool', () => {
    const { result, calls } = run(
      `
select_inner_docker_pool
_IPTABLES='${join(bin, 'iptables')}'
TALE_EGRESS_IP='172.31.0.2'
TALE_EGRESS_PORT='3128'
rm() { :; }
setup_inner_transparent_egress
wait
`,
      { TALE_NETWORK_TEST_ROUTES: '[{"dst":"172.31.0.0/16","dev":"eth0"}]' },
    );
    expect(result.status).toBe(0);
    expect(calls).toContain(
      '-t nat -A PREROUTING -s 172.16.0.0/16 -p tcp -j REDSOCKS',
    );
    expect(calls).not.toContain('-s 172.31.0.0/16');
    expect(result.stderr).toContain('redsocks diagnostic');
  });
  test('a hung Docker client cannot outlive the whole readiness deadline', () => {
    const started = performance.now();
    const { result } = run('TALE_DOCKERD_PID=$$\nwait_inner_dockerd 0.2', {
      TALE_NETWORK_TEST_DOCKER_HANG: '1',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('readiness deadline exceeded');
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  test('Docker readiness isolates inherited client configuration and removes it afterward', () => {
    const inheritedConfig = join(root, 'inherited-docker-config');
    mkdirSync(inheritedConfig);
    const inheritedContents = '{"currentContext":"untrusted-context"}';
    writeFileSync(join(inheritedConfig, 'config.json'), inheritedContents);
    const probe = join(bin, 'docker-config-probe');
    writeFileSync(
      probe,
      `#!/usr/bin/env bun
import { readdirSync, statSync, writeFileSync } from 'node:fs';
const config = process.env.DOCKER_CONFIG;
writeFileSync(process.env.TALE_NETWORK_TEST_LOG, JSON.stringify({
  config,
  mode: statSync(config).mode & 0o777,
  entries: readdirSync(config),
  context: process.env.DOCKER_CONTEXT,
  tls: process.env.DOCKER_TLS_VERIFY,
  certificatePath: process.env.DOCKER_CERT_PATH,
  args: process.argv.slice(2),
}));
`,
      { mode: 0o755 },
    );
    const { result, calls } = run(
      // The probe answers at once; a busy machine takes a while to start it.
      `TALE_DOCKERD_PID=$$\n_DOCKER='${probe}'\nwait_inner_dockerd 20 /private/engine.sock`,
      {
        DOCKER_CONFIG: inheritedConfig,
        DOCKER_CONTEXT: 'untrusted-context',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: inheritedConfig,
      },
    );
    expect(result.status).toBe(0);
    const observed = JSON.parse(calls);
    expect(observed).toEqual({
      config: expect.any(String),
      mode: 0o700,
      entries: [],
      args: ['--host=unix:///private/engine.sock', 'info'],
    });
    expect(observed.config).not.toBe(inheritedConfig);
    expect(existsSync(observed.config)).toBe(false);
    expect(readFileSync(join(inheritedConfig, 'config.json'), 'utf8')).toBe(
      inheritedContents,
    );
  });
  test('later engine activations reuse the protected selection despite retained Docker routes', () => {
    const { result } = run(`
select_inner_docker_pool
_chosen_pool="$TALE_DIND_INNER_POOL"
select_inner_docker_pool() { echo UNEXPECTED_RESELECTION >&2; exit 1; }
setup_cgroup_nesting() { :; }
resolve_egress_endpoint() { TALE_EGRESS_IP=''; }
apply_inner_egress_fence() { :; }
protect_shared_cache_network() { :; }
setup_inner_transparent_egress() { :; }
mkdir() { :; }
trap 'kill "$TALE_DOCKERD_PID" 2>/dev/null || true' EXIT
start_inner_dockerd /private/engine.sock
printf 'POOL=%s\\n' "$TALE_DIND_INNER_POOL"
`);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('UNEXPECTED_RESELECTION');
    expect(readFileSync(log, 'utf8')).toContain(
      '--host=unix:///private/engine.sock',
    );
  });

  test('dockerd receives the selected bip and address pool before any readiness work', () => {
    const { result, calls } = run(start, {
      TALE_NETWORK_TEST_ROUTES: '[{"dst":"172.31.0.0/16","dev":"eth0"}]',
    });
    expect(result.status).toBe(0);
    expect(calls).toContain('--bip=172.16.0.1/24');
    expect(calls).toContain(
      '--default-address-pool base=172.16.0.0/16,size=24',
    );
    expect(calls).toContain('egress 172.16.0.0/16');
    expect(calls.indexOf('dockerd ')).toBeLessThan(calls.indexOf('egress '));
  });
  test('bounds new inner container logs and streams daemon diagnostics to the outer logger', () => {
    const { result, calls } = run(start);
    expect(result.status).toBe(0);
    expect(calls).toContain('--log-driver=json-file');
    expect(calls).toContain('--log-opt=max-size=10m');
    expect(calls).toContain('--log-opt=max-file=1');
    expect(calls).toContain('--log-opt=compress=false');
    expect(result.stderr).toContain('inner dockerd diagnostic');
  });
  test("pulls docker.io through the organization's mirror, outside the proxy", () => {
    const mirror =
      'tale-buildkitd-mirror-0123456789abcdef01234567-docker-io:5000';
    const { result, calls } = run(start, {
      TALE_DOCKER_HUB_MIRROR: mirror,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '',
    });
    expect(result.status).toBe(0);
    expect(calls).toContain(`--registry-mirror=http://${mirror}`);
    expect(calls).toContain(`--insecure-registry=${mirror}`);
    const host = mirror.slice(0, mirror.lastIndexOf(':'));
    expect(calls).toContain(
      `dockerd-env NO_PROXY=127.0.0.1,localhost,${host} no_proxy=127.0.0.1,localhost,${host}\n`,
    );
  });
  test('without the organization build network, or with a malformed mirror, dockerd pulls from Docker Hub', () => {
    const cases: Record<string, string>[] = [
      {
        TALE_BUILDKITD_ENDPOINT: '',
        TALE_DOCKER_HUB_MIRROR: 'tale-buildkitd-mirror-a-docker-io:5000',
      },
      { TALE_DOCKER_HUB_MIRROR: 'mirror:5000 --insecure-registry=0.0.0.0/0' },
    ];
    for (const env of cases) {
      const { result, calls } = run(start, {
        ...env,
        NO_PROXY: '127.0.0.1',
        no_proxy: '',
      });
      expect(result.status).toBe(0);
      expect(calls).not.toContain('--registry-mirror');
      expect(calls).not.toContain('--insecure-registry');
      expect(calls).toContain('dockerd-env NO_PROXY=127.0.0.1 no_proxy=\n');
      if (env.TALE_BUILDKITD_ENDPOINT !== '')
        expect(result.stderr).toContain('malformed TALE_DOCKER_HUB_MIRROR');
    }
  });
  test('a mirror is exactly one lowercase host and port', () => {
    const values = {
      'tale-buildkitd-mirror-0123456789abcdef01234567-docker-io:5000': true,
      'mirror.internal:1': true,
      'mirror:5000 --insecure-registry=0.0.0.0/0': false,
      mirror: false,
      'mirror:': false,
      ':5000': false,
      'mirror:5000:1': false,
      'Mirror:5000': false,
      '-mirror:5000': false,
      'mirror:123456': false,
      'mirror:5000\nother:5000': false,
      [`${'m'.repeat(129)}:5000`]: false,
    };
    const { result } = run(
      Object.keys(values)
        .map(
          (value) =>
            `if _valid_registry_mirror '${value}'; then echo yes; else echo no; fi`,
        )
        .join('\n'),
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(
      Object.values(values).map((valid) => (valid ? 'yes' : 'no')),
    );
  });
  test('a daemon startup failure keeps its diagnostic on container stderr', () => {
    const { result } = run(start, { TALE_NETWORK_TEST_DOCKERD_FAIL: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('inner dockerd diagnostic');
    expect(result.stderr).toContain('FATAL: inner dockerd exited');
  });
  test('bounded logging does not bypass the readiness deadline or retain a hung probe', () => {
    const pidFile = join(root, 'hung-probe.pid');
    const began = Date.now();
    const { result, calls } = run(
      start,
      {
        TALE_NETWORK_TEST_PROBE_HANG: '1',
        TALE_NETWORK_TEST_PROBE_PID: pidFile,
      },
      helpers.replace(
        'time.monotonic() + budget',
        'time.monotonic() + min(budget, 1.2)',
      ),
    );
    expect(result.status).toBe(1);
    expect(result.error).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(result.stderr).toContain('inner dockerd diagnostic');
    expect(result.stderr).toContain('see container logs');
    expect(calls).toContain('--log-opt=max-size=10m');
    expect(calls).not.toContain('egress ');
    const probe = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(probe, 0)).toThrow();
    expect(existsSync(join(root, 'dockerd.log'))).toBe(false);
    expect(existsSync(join(root, 'redsocks.log'))).toBe(false);
  });
  test('session redsocks streams diagnostics without filling its temporary filesystem', () => {
    const { result } = run(`
TALE_EGRESS_IP='172.18.0.2'
TALE_EGRESS_PORT='3128'
_launch_session_redsocks
wait
`);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('redsocks diagnostic');
  });
});
