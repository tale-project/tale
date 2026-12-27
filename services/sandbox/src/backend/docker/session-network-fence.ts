// The spawner's side of the sandbox network. The spawner joins the network its
// sessions run on because it calls them (runnerd); no session has a reason to
// call the spawner. This rule refuses every new connection that arrives on
// that network's interface, on every port and protocol, and lets the replies
// to the spawner's own calls through. The platform calls the spawner on the
// `internal` network, which the rule does not touch.
//
// It fails closed: whatever keeps the rule from being installed and read back
// ends the boot (server.ts exits 1 when a backend's init throws).

import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

import { Address4 } from 'ip-address';

import { ipv4Subnet, isIpv4Address } from '../../network-address.ts';
import { runDocker } from '../../spawn-util.ts';
import type { SpawnerConfig } from '../../types.ts';

/** Set to `1` by the package's `dev` script only: a spawner that runs on the
 * host itself has no interface of its own on the sandbox network, and the
 * rule would land in the host's firewall. */
export const SKIP_FENCE_VARIABLE = 'SANDBOX_SKIP_NETWORK_FENCE';

const IPV6_ROOT = '/proc/sys/net/ipv6';
const TOOL_TIMEOUT_MS = 10_000;

type Family = 'iptables' | 'ip6tables';

export interface FirewallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SessionNetworkFenceDeps {
  docker?: typeof runDocker;
  firewall?: (family: Family, args: string[]) => Promise<FirewallResult>;
  /** The IPv4 addresses of each interface of this network namespace. */
  interfaces?: () => Array<{ name: string; address: string }>;
  /** Is IPv6 off on this interface? */
  ipv6Disabled?: (name: string) => boolean;
}

async function runFirewall(
  family: Family,
  args: string[],
): Promise<FirewallResult> {
  const proc = Bun.spawn([`/usr/sbin/${family}`, '-w', '5', ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function hostInterfaces(): Array<{ name: string; address: string }> {
  return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? []).map(({ address }) => ({ name, address })),
  );
}

function interfaceIpv6Disabled(name: string): boolean {
  if (!existsSync(IPV6_ROOT)) return true;
  try {
    return (
      readFileSync(`${IPV6_ROOT}/conf/${name}/disable_ipv6`, 'utf8').trim() ===
      '1'
    );
  } catch (error) {
    // Unreadable is not proof that it is off.
    console.warn(`[sandbox] cannot read the IPv6 state of ${name}:`, error);
    return false;
  }
}

function refuse(reason: string): Error {
  return new Error(`sandbox network fence: ${reason}; refusing to start`);
}

/** The IPv4 subnets in a `docker network inspect` IPAM listing. */
export function sessionSubnets(listing: string): Address4[] {
  const parsed: unknown = JSON.parse(listing);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || !('Subnet' in entry)) {
      return [];
    }
    const subnet = entry.Subnet;
    return typeof subnet === 'string' && !subnet.includes(':')
      ? [ipv4Subnet(subnet)]
      : [];
  });
}

async function sessionInterfaces(
  network: string,
  docker: typeof runDocker,
  interfaces: () => Array<{ name: string; address: string }>,
): Promise<string[]> {
  const inspected = await docker(
    ['network', 'inspect', '--format', '{{json .IPAM.Config}}', network],
    { timeoutMs: TOOL_TIMEOUT_MS },
  );
  if (inspected.exitCode !== 0) {
    throw refuse(
      `cannot inspect the network ${network} (${inspected.stderr.trim() || `exit ${inspected.exitCode}`})`,
    );
  }
  const subnets = sessionSubnets(inspected.stdout);
  const names = interfaces()
    .filter(
      ({ address }) =>
        isIpv4Address(address) &&
        subnets.some((subnet) => new Address4(address).isInSubnet(subnet)),
    )
    .map(({ name }) => name);
  if (names.length === 0) {
    throw refuse(`this container has no interface on the network ${network}`);
  }
  return [...new Set(names)];
}

/** Do the first rules of an `-S INPUT` listing refuse new connections on
 * every one of these interfaces? A rule before them could accept one. */
export function isFenced(listing: string, names: readonly string[]): boolean {
  const fenced = new Set(
    listing
      .split('\n')
      .filter((line) => line.startsWith('-A '))
      .slice(0, names.length)
      .map(
        (line) =>
          /^-A INPUT -i (\S+) -m conntrack ! --ctstate (?:ESTABLISHED,RELATED|RELATED,ESTABLISHED) -j REJECT(?: --reject-with \S+)?$/.exec(
            line.trim(),
          )?.[1],
      ),
  );
  return names.every((name) => fenced.has(name));
}

async function fenceFamily(
  family: Family,
  names: readonly string[],
  before: string,
  firewall: NonNullable<SessionNetworkFenceDeps['firewall']>,
): Promise<void> {
  if (isFenced(before, names)) return;
  for (const name of names) {
    const added = await firewall(family, [
      '-I',
      'INPUT',
      '1',
      '-i',
      name,
      '-m',
      'conntrack',
      '!',
      '--ctstate',
      'ESTABLISHED,RELATED',
      '-j',
      'REJECT',
    ]);
    if (added.exitCode !== 0) {
      throw refuse(
        `${family} did not take the rule for ${name} (${added.stderr.trim() || `exit ${added.exitCode}`})`,
      );
    }
  }
  // The kernel's own listing is the proof, not the exit status.
  const after = await firewall(family, ['-S', 'INPUT']);
  if (after.exitCode !== 0 || !isFenced(after.stdout, names)) {
    throw refuse(`${family} does not list the rule first after installing it`);
  }
}

/** Refuse new inbound connections on the sandbox network's interface, or
 * throw. */
export async function fenceSessionNetwork(
  cfg: Pick<SpawnerConfig, 'egressNetwork'>,
  deps: SessionNetworkFenceDeps = {},
): Promise<void> {
  if (process.env[SKIP_FENCE_VARIABLE] === '1') {
    console.warn(
      `[sandbox] ${SKIP_FENCE_VARIABLE}=1: new connections from the sandbox network are NOT refused; for a development spawner on the host only`,
    );
    return;
  }
  const firewall = deps.firewall ?? runFirewall;
  const names = await sessionInterfaces(
    cfg.egressNetwork,
    deps.docker ?? runDocker,
    deps.interfaces ?? hostInterfaces,
  );
  const ipv4 = await firewall('iptables', ['-S', 'INPUT']);
  if (ipv4.exitCode !== 0) {
    throw refuse(
      `iptables is not usable (${ipv4.stderr.trim() || `exit ${ipv4.exitCode}`}); the sandbox service needs cap_add: [NET_ADMIN]`,
    );
  }
  await fenceFamily('iptables', names, ipv4.stdout, firewall);

  const ipv6 = await firewall('ip6tables', ['-S', 'INPUT']);
  if (ipv6.exitCode === 0) {
    await fenceFamily('ip6tables', names, ipv6.stdout, firewall);
  } else if (!names.every(deps.ipv6Disabled ?? interfaceIpv6Disabled)) {
    throw refuse(
      `ip6tables is not usable (${ipv6.stderr.trim() || `exit ${ipv6.exitCode}`}) and IPv6 is not off on ${names.join(', ')}`,
    );
  }
  console.log(
    `[sandbox] new connections from ${cfg.egressNetwork} are refused (${names.join(', ')})`,
  );
}
