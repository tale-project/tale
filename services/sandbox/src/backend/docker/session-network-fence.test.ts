// The spawner refuses new connections from the network its sessions run on, or
// it does not start. The firewall here is a fake that keeps an INPUT chain per
// address family and lists it as iptables does.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { rejects } from 'node:assert/strict';

import { loadConfig } from '../../config.ts';
import type { RunDockerResult, runDocker } from '../../spawn-util.ts';
import { DockerBackend } from './docker-backend.ts';
import {
  fenceSessionNetwork,
  isFenced,
  sessionSubnets,
  SKIP_FENCE_VARIABLE,
  type FirewallResult,
  type SessionNetworkFenceDeps,
} from './session-network-fence.ts';

const NETWORK = { egressNetwork: 'tale-sandbox-net' };
const RULE =
  '-A INPUT -i eth1 -m conntrack ! --ctstate RELATED,ESTABLISHED -j REJECT --reject-with icmp-port-unreachable';

function dockerAnswer(
  stdout: string,
  exitCode = 0,
  stderr = '',
): RunDockerResult {
  return {
    exitCode,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

interface FakeOptions {
  network?: RunDockerResult;
  interfaces?: Array<{ name: string; address: string }>;
  ipv6Disabled?: boolean;
  /** Rules the chain already holds. */
  existing?: string[];
  /** Answers a call before the fake chain sees it. */
  intercept?: (family: string, args: string[]) => FirewallResult | undefined;
}

function fake(options: FakeOptions = {}) {
  const chains: Record<string, string[]> = {
    iptables: [...(options.existing ?? [])],
    ip6tables: [...(options.existing ?? [])],
  };
  const inserted: string[] = [];
  const dockerCalls: string[][] = [];
  const docker: typeof runDocker = async (args) => {
    dockerCalls.push(args);
    return options.network ?? dockerAnswer('[{"Subnet":"172.30.0.0/16"}]\n');
  };
  const deps: SessionNetworkFenceDeps = {
    docker,
    interfaces: () =>
      options.interfaces ?? [
        { name: 'lo', address: '127.0.0.1' },
        { name: 'eth0', address: '172.18.0.4' },
        { name: 'eth1', address: '172.30.0.3' },
        { name: 'eth1', address: 'fe80::1' },
      ],
    ipv6Disabled: () => options.ipv6Disabled ?? false,
    firewall: async (family, args) => {
      const answered = options.intercept?.(family, args);
      if (answered !== undefined) return answered;
      const chain = chains[family]!;
      if (args[0] === '-S') {
        return {
          exitCode: 0,
          stdout: ['-P INPUT ACCEPT', ...chain, ''].join('\n'),
          stderr: '',
        };
      }
      inserted.push([family, ...args].join(' '));
      chain.unshift(
        `-A INPUT -i ${args[4]} -m conntrack ! --ctstate RELATED,ESTABLISHED -j REJECT --reject-with icmp-port-unreachable`,
      );
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return { deps, chains, inserted, dockerCalls };
}

const failed = (stderr: string): FirewallResult => ({
  exitCode: 1,
  stdout: '',
  stderr,
});

const savedSkip = process.env[SKIP_FENCE_VARIABLE];
const savedToken = process.env.SANDBOX_TOKEN;
let spies: Array<{ mockRestore(): void }> = [];
let warnings: string[] = [];

beforeEach(() => {
  delete process.env[SKIP_FENCE_VARIABLE];
  process.env.SANDBOX_TOKEN = 'session-network-fence-test';
  warnings = [];
  spies = [
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    }),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  for (const [name, value] of [
    [SKIP_FENCE_VARIABLE, savedSkip],
    ['SANDBOX_TOKEN', savedToken],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('fenceSessionNetwork', () => {
  test('refuses new connections on the sandbox network interface alone, in both families', async () => {
    const { deps, inserted, dockerCalls } = fake();
    await fenceSessionNetwork(NETWORK, deps);
    // The interface is found by address: `eth0` is the platform's side, which
    // keeps reaching the spawner. Replies to the spawner's own calls pass.
    const rule =
      '-I INPUT 1 -i eth1 -m conntrack ! --ctstate ESTABLISHED,RELATED -j REJECT';
    expect(inserted).toEqual([`iptables ${rule}`, `ip6tables ${rule}`]);
    expect(dockerCalls).toEqual([
      [
        'network',
        'inspect',
        '--format',
        '{{json .IPAM.Config}}',
        'tale-sandbox-net',
      ],
    ]);
  });

  test('goes in front of a rule that would accept first', async () => {
    const accept = '-A INPUT -p tcp -m tcp --dport 8003 -j ACCEPT';
    const { deps, chains } = fake({ existing: [accept] });
    await fenceSessionNetwork(NETWORK, deps);
    expect(chains.iptables).toEqual([RULE, accept]);
  });

  test('adds nothing where the rule already stands', async () => {
    const { deps, inserted } = fake({ existing: [RULE] });
    await fenceSessionNetwork(NETWORK, deps);
    expect(inserted).toEqual([]);
  });

  test('without IPv6 netfilter, starts only when IPv6 is off on the interface', async () => {
    const intercept: FakeOptions['intercept'] = (family) =>
      family === 'ip6tables' ? failed('no ip6 tables') : undefined;
    const off = fake({ intercept, ipv6Disabled: true });
    await fenceSessionNetwork(NETWORK, off.deps);
    expect(off.inserted).toHaveLength(1);

    const on = fake({ intercept, ipv6Disabled: false });
    await rejects(
      fenceSessionNetwork(NETWORK, on.deps),
      /IPv6 is not off on eth1; refusing to start/,
    );
  });

  test.each<[string, FakeOptions, string]>([
    [
      'the network cannot be inspected',
      { network: dockerAnswer('', 1, 'No such network') },
      'No such network',
    ],
    [
      'the network lists no subnet',
      { network: dockerAnswer('null') },
      'no interface on the network',
    ],
    [
      'the container is not on the network',
      { interfaces: [{ name: 'eth0', address: '172.18.0.4' }] },
      'no interface on the network',
    ],
    [
      'the capability is missing',
      { intercept: () => failed('Permission denied') },
      'NET_ADMIN',
    ],
    [
      'the rule is refused',
      {
        intercept: (_family, args) =>
          args[0] === '-I' ? failed('No chain/target/match') : undefined,
      },
      'did not take the rule for eth1',
    ],
    [
      'the kernel does not list the rule afterwards',
      {
        intercept: (_family, args) =>
          args[0] === '-I'
            ? { exitCode: 0, stdout: '', stderr: '' }
            : undefined,
      },
      'does not list the rule first',
    ],
  ])('refuses to start when %s', async (_case, options, message) => {
    await rejects(
      fenceSessionNetwork(NETWORK, fake(options).deps),
      new RegExp(message),
    );
  });

  test('the development opt-out touches no firewall and says so', async () => {
    process.env[SKIP_FENCE_VARIABLE] = '1';
    const { deps, inserted, dockerCalls } = fake();
    await fenceSessionNetwork(NETWORK, deps);
    expect(inserted).toEqual([]);
    expect(dockerCalls).toEqual([]);
    expect(warnings.join('\n')).toContain('NOT refused');
  });
});

describe('the Docker backend', () => {
  test('puts the fence up before anything else of its boot', async () => {
    const order: string[] = [];
    await new DockerBackend(loadConfig(), {
      fence: async () => void order.push('fence'),
      boot: async () => void order.push('boot'),
    }).init();
    expect(order).toEqual(['fence', 'boot']);
  });

  test('does not start without it', async () => {
    let booted = false;
    const backend = new DockerBackend(loadConfig(), {
      fence: () => Promise.reject(new Error('no rule')),
      boot: async () => {
        booted = true;
      },
    });
    await rejects(backend.init(), /no rule/);
    expect(booted).toBe(false);
  });

  test('leaves a connected device alone: its sessions use the relays it serves on that network', async () => {
    let fenced = false;
    await new DockerBackend(
      { ...loadConfig(), deviceConfigPath: '/etc/tale/device.json' },
      {
        fence: async () => {
          fenced = true;
        },
        boot: async () => {},
      },
    ).init();
    expect(fenced).toBe(false);
  });
});

test('reads the IPv4 subnets of a dual-stack network', () => {
  expect(
    sessionSubnets(
      '[{"Subnet":"fd00::/64"},{"Subnet":"10.9.0.0/24","Gateway":"10.9.0.1"}]',
    ).map((subnet) => subnet.address),
  ).toEqual(['10.9.0.0/24']);
});

test('a rule for another interface, state or verdict is no fence', () => {
  expect(isFenced(RULE, ['eth1'])).toBe(true);
  expect(isFenced(RULE, ['eth0'])).toBe(false);
  expect(isFenced(RULE.replace('! ', ''), ['eth1'])).toBe(false);
  expect(isFenced(RULE.replace(/REJECT.*/, 'ACCEPT'), ['eth1'])).toBe(false);
  expect(isFenced(`-A INPUT -j ACCEPT\n${RULE}`, ['eth1'])).toBe(false);
  expect(isFenced('', ['eth1'])).toBe(false);
});
