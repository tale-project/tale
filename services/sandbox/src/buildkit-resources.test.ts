import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  egressProxyAddress,
  ensureBuildkitNetwork,
  createLegacyBuildkitRetirer,
  inspectBuildkitContainer,
  retireLegacyBuildkitd as retireConfiguredLegacyBuildkitd,
} from './buildkit-resources.ts';
import {
  buildkitdCacheVolumeName,
  buildkitdContainerName,
  buildkitdEndpoint,
  buildkitdMirrorContainerName,
  buildkitdMirrorRef,
  buildkitdNetworkName,
  ensureBuildkitd,
  forgetVerifiedBuildkitd,
  MIRROR_REGISTRIES,
  provisionBuildkitd,
  resetBuildkitObservations,
} from './buildkitd.ts';
import { TEST_SESSION_CONFIG } from './session/session-test-config.ts';
import {
  DOCKER_CLI_CONCURRENCY,
  dockerCliLoad,
  runDocker,
} from './spawn-util.ts';
import type { SpawnerConfig } from './types.ts';

// A fake Docker CLI exercises real resource orchestration, including inspect
// failures and pre-existing resources. No network/volume on the host is touched.
const FAKE_DOCKER = String.raw`#!/usr/bin/env bun
import { mkdirSync as lockDir, rmdirSync as unlockDir, renameSync, readdirSync } from 'node:fs';
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
const dir = dirname(process.argv[1]);
const path = join(dir, 'state.json');
const s = JSON.parse(readFileSync(path, 'utf8'));
const before = structuredClone(s);
// Merge only this command's mutations into the fake daemon's state. Atomic
// rename keeps concurrent readers from observing half of the JSON file.
function merge(old, next, live) {
  if (JSON.stringify(old) === JSON.stringify(next)) return live;
  if (old && next && !Array.isArray(next) && typeof old === 'object' && typeof next === 'object') {
    const out = { ...live };
    for (const key of Object.keys(old)) if (!(key in next)) delete out[key];
    for (const key of Object.keys(next)) out[key] = merge(old[key], next[key], live?.[key]);
    return out;
  }
  return next;
}
function commit() {
  const lock = join(dir, 'state.lock');
  while (true) {
    try { lockDir(lock); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); }
  }
  try {
    const live = JSON.parse(readFileSync(path, 'utf8'));
    const temp = path + '.' + process.pid;
    writeFileSync(temp, JSON.stringify(merge(before, s, live)));
    renameSync(temp, path);
  } finally { unlockDir(lock); }
}

const a = process.argv.slice(2);
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify(a) + '\n');
function done(value = '', observation = '') {
  commit();
  let output = typeof value === 'string' ? value : JSON.stringify(value);
  if (s.oversizedStdout?.observation === observation) output = s.oversizedStdout.prefix.padEnd(2 * 1024 * 1024, '\n') + s.oversizedStdout.suffix;
  console.log(output);
  process.exit(0);
}
function fail(message) { console.error(message); process.exit(1); }
function flags(name) { return a.filter((v, i) => a[i - 1] === name); }
function flag(name) { return flags(name)[0]; }
function labels() { return Object.fromEntries(flags('--label').map(v => v.split('='))); }
function containerId(name) { return s.containers[name].legacyId ?? new Bun.CryptoHasher('sha256').update('container:' + name).digest('hex'); }
if (s.daemonError) fail('Cannot connect to the Docker daemon');
if (a[0] === 'info') done(s.addressPools ?? null, 'pools');
if (a[0] === 'hold') { while (!existsSync(join(dir, 'release-hold'))) await Bun.sleep(5); process.exit(0); }
if (a[0] === 'ps') done(s.sessions.map(session => session.id + '\t' + session.status).join('\n'), 'inventory');
if (a[0] === 'network') {
  const name = a.at(-1);
  const idFor = name => new Bun.CryptoHasher('sha256').update(name).digest('hex');
  const inventory = { 'tale-sandbox-net': { Id: idFor('tale-sandbox-net'), IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } }, ...s.networks };
  if (a[1] === 'ls') done(Object.keys(inventory).map(idFor).join('\n'), 'networks');
  if (a[1] === 'inspect' && flag('--format').includes('"ranges"')) done(Object.entries(inventory).filter(([key]) => a.includes(idFor(key))).map(([key, value]) => JSON.stringify({ id: idFor(key), ranges: value.IPAM.Config })).join('\n'), 'network-ranges');
  if (a[1] === 'rm') {
    const key = Object.keys(s.networks).find(key => key === name || s.networks[key].Id === name);
    if (!key) fail('Error: No such network: ' + name);
    if (Object.keys(s.networks[key].Containers ?? {}).length) fail('network has active endpoints');
    delete s.networks[key]; done();
  }
  if (a[1] === 'inspect') {
    if (name === 'tale-sandbox-net') done({ [s.egressId]: { Name: 'compose-egress-1' } }, 'egress-network');
    if (!s.networks[name]) fail('Error: No such network: ' + name);
    // The proxy's endpoint shows once it is attached, as Docker lists it. A
    // seeded network without endpoints stands for one whose are unknown.
    const network = { Id: idFor(name), ...s.networks[name] };
    if (s.attachments.includes(name)) network.Containers = { ...network.Containers, [s.egressId]: { Name: 'compose-egress-1', IPv4Address: '172.22.0.2/16' } };
    done(network, 'resource');
  }
  if (a[1] === 'create') {
    s.networks[name] = { Id: idFor(name), Containers: {}, Labels: labels(), Driver: flag('--driver'), Internal: a.includes('--internal'), EnableIPv6: !a.includes('--ipv6=false'), IPAM: { Config: [{ Subnet: flag('--subnet') ?? '172.31.0.0/16' }] } };
    done(name);
  }
  if (a[1] === 'connect') {
    const net = a.at(-2);
    if (s.attachments.includes(net)) fail('endpoint already exists in network');
    s.attachments.push(net);
    done();
  }
}
if (a[0] === 'volume') {
  const name = a.at(-1);
  if (s.volumeFails?.[name] === a[1]) fail('Error response from daemon: context deadline exceeded');
  if (a[1] === 'inspect') {
    if (!s.volumes[name]) fail('Error: No such volume: ' + name);
    done(s.volumes[name], 'resource');
  }
  if (a[1] === 'create') { s.volumes[name] ??= labels(); done(name); }
  if (a[1] === 'rm') { if (!s.volumes[name]) fail('Error: No such volume: ' + name); delete s.volumes[name]; done(name); }
}
if (a[0] === 'inspect') {
  if (flag('--format').includes('.Config.Env')) {
    if (s.legacyReplacement) {
      const { name, id } = s.legacyReplacement;
      s.containers[name] = { ...s.containers[name], labels: {}, legacyId: id };
      delete s.legacyReplacement;
    }
    done(s.sessions.filter(session => a.includes(session.id)).map(session => 'TALE_BUILDKITD_ENDPOINT=' + session.endpoint).join('\n'), 'endpoints');
  }
  const format = flag('--format');
  const targets = a.slice(a.indexOf('--format') + 2);
  if (format.includes('"legacyId"')) {
    const name = targets[0];
    if (!s.containers[name]) fail('Error: No such object: ' + name);
    done({ ...s.containers[name], legacyId: containerId(name) }, 'resource');
  }
  // Every target answers on its own line; missing ones fail the call after
  // the others are printed, as the Docker CLI does.
  const egress = () => {
    const networks = { 'tale-sandbox-net': { Aliases: [s.egressAlias], IPAddress: s.egressAddress ?? '172.30.0.3', NetworkID: 'f'.repeat(64) } };
    for (const net of s.attachments) networks[net] = { Aliases: ['tale-buildkit-egress'], IPAddress: '172.22.0.2', NetworkID: new Bun.CryptoHasher('sha256').update(net).digest('hex') };
    return { id: s.egressId, name: '/compose-egress-1', running: true, startedAt: s.egressStartedAt ?? '2026-10-01T00:00:00Z', networks };
  };
  const lines = [];
  const missing = [];
  let observation = 'resource';
  for (const target of targets) {
    if (target === s.egressId) { lines.push(JSON.stringify(egress())); observation = 'egress-containers'; continue; }
    const name = Object.keys(s.containers).find(key => key === target || containerId(key) === target);
    if (!name) { missing.push(target); continue; }
    // Docker names each endpoint's network by id too.
    const record = s.containers[name];
    const networks = Object.fromEntries(Object.entries(record.networks).map(([net, value]) => [net, { NetworkID: new Bun.CryptoHasher('sha256').update(net).digest('hex'), ...value }]));
    lines.push(JSON.stringify({ id: containerId(name), name: '/' + name, startedAt: '2026-10-01T00:00:00Z', ...record, networks }));
  }
  if (missing.length) {
    commit();
    if (lines.length) console.log(lines.join('\n'));
    console.error(missing.map(target => 'Error: No such object: ' + target).join('\n'));
    process.exit(1);
  }
  done(lines.join('\n'), observation);
}
if (a[0] === 'exec') {
  if (a[2] === 'iptables') {
    if (s.firewallFails) fail('iptables permission denied');
    if (a[3] === '-S') done('-P FORWARD ACCEPT\n' + (s.firewallBlocked ? '-A FORWARD -j DROP\n' : ''), 'firewall');
    if (a[3] === '-I') { s.firewallBlocked = true; done(); }
  }
  if (a[2] === '/bin/sh') done('#tale-fence marker 0\n#tale-fence toml\n[dns]\n nameservers = ["172.22.0.2"]\n#tale-fence resolved\n172.22.0.2 tale-buildkit-egress');
}
if (a[0] === 'run') {
  if (a.includes('tale.buildkit-probe=1')) {
    if (s.hostRouteFailure) fail('host route observation unavailable');
    done(JSON.stringify(s.hostRoutes ?? [{dst:'default',gateway:'172.17.0.1'},{dst:'172.17.0.0/16'}]) + '\n---tale-resolvers---\n' + (s.hostDns ?? 'nameserver 8.8.8.8\n'), 'host-routes');
  }
  const name = flag('--name');
  if (s.requireParallelMirrors && name.startsWith('tale-buildkitd-mirror-')) {
    writeFileSync(join(dir, 'mirror-start-' + name), '');
    const deadline = Date.now() + 60_000;
    while (readdirSync(dir).filter(name => name.startsWith('mirror-start-')).length < 3) {
      if (Date.now() > deadline) fail('mirrors did not start concurrently');
      await Bun.sleep(2);
    }
  }
  if (s.failRun === name) fail('image unavailable');
  s.containers[name] = { labels: labels(), networks: { [flag('--network')]: {} }, ports: null, running: true };
  if (s.race && s.race.name === name) {
    s.containers[name].running = s.race.running;
    if (s.race.foreign) s.containers[name].labels['tale.org'] = 'another-org';
    commit();
    fail('container name already in use');
  }
  done(name);
}
if (a[0] === 'stop') {
  const name = Object.keys(s.containers).find(name => name === a.at(-1) || containerId(name) === a.at(-1));
  if (!name) fail('Error: No such container: ' + a.at(-1));
  s.containers[name].running = false; done();
}
if (a[0] === 'rm') {
  const name = Object.keys(s.containers).find(name => name === a.at(-1) || containerId(name) === a.at(-1));
  if (name && s.containers[name].running && !a.includes('-f') && !a.includes('--force')) fail('Error response from daemon: cannot remove container: container is running');
  if (name) delete s.containers[name];
  done();
}
if (a[0] === 'start') {
  const name = Object.keys(s.containers).find(name => name === a.at(-1) || containerId(name) === a.at(-1));
  if (!name) fail('Error: No such container: ' + a.at(-1));
  s.containers[name].running = true; done(a.at(-1));
}
fail('Unhandled fake docker call: ' + JSON.stringify(a));
`;

interface FakeState {
  requireParallelMirrors?: boolean;
  /** The container name whose `docker run` fails. */
  failRun?: string;
  /** The volume call (`inspect` or `rm`) that fails, by volume name. */
  volumeFails?: Record<string, string>;
  hostRoutes?: object[];
  hostDns?: string;
  hostRouteFailure?: boolean;
  legacyReplacement?: { name: string; id: string };
  addressPools?: Array<{ Base: string; Size: number }>;
  oversizedStdout: {
    observation: string;
    prefix: string;
    suffix: string;
  } | null;
  race: { name: string; running: boolean; foreign: boolean } | null;
  sessions: Array<{ id: string; status: string; endpoint: string }>;
  networks: Record<
    string,
    {
      Id?: string;
      Containers?: Record<string, object>;
      Labels: Record<string, string>;
      Driver: string;
      Internal: boolean;
      EnableIPv6: boolean;
      IPAM: { Config: Array<{ Subnet: string }> };
    }
  >;
  volumes: Record<string, Record<string, string>>;
  containers: Record<
    string,
    {
      labels: Record<string, string>;
      networks: Record<string, object>;
      ports: Record<string, object> | null;
      running: boolean;
      legacyId?: string;
      finishedAt?: string;
      created?: string;
    }
  >;
  egressId: string;
  /** The proxy's address on the sandbox network (172.30.0.3 by default). */
  egressAddress?: string;
  egressStartedAt?: string;
  egressAlias: string;
  firewallBlocked: boolean;
  firewallFails: boolean;
  daemonError: boolean;
  attachments: string[];
}

const cfg: SpawnerConfig = {
  instance: '',
  hub: null,
  deviceConfigPath: null,
  backend: 'docker',
  port: 8003,
  sandboxToken: 'test',
  runtimeImage: 'runtime:test',
  runtimeTier: 'sysbox',
  dockerInContainer: true,
  dockerBuildCache: true,
  buildkitdImage: 'buildkit:test',
  buildkitdMirrorImage: 'registry:2',
  transparentEgress: true,
  k8s: {
    namespace: 'sandbox',
    runtimeClassName: null,
    workspaceSizeLimit: '4Gi',
  },
  maxTimeoutMs: 300_000,
  hostSessionRoot: '/unused',
  cacheVolumePrefix: { pip: 'pip', npm: 'npm', bun: 'bun' },
  egressNetwork: 'tale-sandbox-net',
  // These tests are not about how fast the stand-in docker starts, which on a
  // machine that runs other suites takes longer than the default allows.
  buildkitdProvisionTimeoutMs: 60_000,
  egressProxy: 'http://sandbox-egress:3128',
  stdoutMaxBytes: 1000,
  stderrMaxBytes: 1000,
  maxRequestBodyBytes: 1000,
  session: TEST_SESSION_CONFIG,
};

let root = '';
let retireLegacyBuildkitd = createLegacyBuildkitRetirer();
const originalDockerBin = process.env.DOCKER_BIN;
/** Forget verified helpers while keeping the remembered egress proxy. */
function resetVerifiedOnly(): void {
  forgetVerifiedBuildkitd();
}
function owned(organizationId: string) {
  return { 'tale.buildkitd': '1', 'tale.org': organizationId };
}
function initialState(): FakeState {
  return {
    oversizedStdout: null,
    race: null,
    sessions: [],
    networks: {},
    volumes: {},
    containers: {},
    attachments: [],
    egressId: 'a'.repeat(64),
    egressAlias: 'sandbox-egress',
    firewallBlocked: false,
    firewallFails: false,
    daemonError: false,
  };
}
async function save(snapshot: FakeState): Promise<void> {
  await writeFile(join(root, 'state.json'), JSON.stringify(snapshot));
}
async function state(): Promise<FakeState> {
  return JSON.parse(await readFile(join(root, 'state.json'), 'utf8'));
}
async function calls(): Promise<string[][]> {
  const lines = (await readFile(join(root, 'calls.jsonl'), 'utf8')).trim();
  return lines ? lines.split('\n').map((line) => JSON.parse(line)) : [];
}
async function rejection(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tale-buildkit-test-'));
  const executable = join(root, 'docker');
  await writeFile(executable, FAKE_DOCKER);
  await chmod(executable, 0o755);
  process.env.DOCKER_BIN = executable;
});
beforeEach(async () => {
  resetBuildkitObservations();
  retireLegacyBuildkitd = createLegacyBuildkitRetirer();
  await save(initialState());
  await writeFile(join(root, 'calls.jsonl'), '');
});
afterAll(async () => {
  if (originalDockerBin === undefined) delete process.env.DOCKER_BIN;
  else process.env.DOCKER_BIN = originalDockerBin;
  await rm(root, { recursive: true, force: true });
});

describe('organization BuildKit provisioning', () => {
  test('reserves the operator inner Docker pool while allocating an organization bridge', async () => {
    const name = buildkitdNetworkName('org-a');
    await ensureBuildkitNetwork(
      { ...cfg, dindInnerPool: '172.19.0.0/16' },
      'org-a',
      name,
    );
    expect((await state()).networks[name]?.IPAM.Config[0]?.Subnet).toBe(
      '172.20.0.0/23',
    );
  });

  test('an existing attached cache network overlapping an operator pool is unavailable without mutation', async () => {
    const seeded = initialState();
    const name = buildkitdNetworkName('org-a');
    seeded.networks[name] = {
      Id: 'f'.repeat(64),
      Containers: { ['c'.repeat(64)]: { Name: 'live-session' } },
      Labels: owned('org-a'),
      Driver: 'bridge',
      Internal: true,
      EnableIPv6: false,
      IPAM: { Config: [{ Subnet: '172.19.0.0/23' }] },
    };
    await save(seeded);
    expect(
      (
        await rejection(
          ensureBuildkitNetwork(
            { ...cfg, dindInnerPool: '172.19.0.0/16' },
            'org-a',
            name,
          ),
        )
      )?.message,
    ).toMatch(/configured inner Docker pool/);
    expect(await calls()).toHaveLength(1);
    expect(await state()).toEqual(seeded);
  });

  test('reads daemon-host routes and DNS before selecting a subnet', async () => {
    const seeded = initialState();
    seeded.addressPools = [{ Base: '10.0.0.0/16', Size: 23 }];
    seeded.hostRoutes = [
      { dst: '10.0.0.0/24' },
      { dst: 'default', gateway: '172.17.0.1' },
    ];
    seeded.hostDns = 'nameserver 10.0.2.12\n';
    await save(seeded);
    const name = buildkitdNetworkName('org-a');
    await ensureBuildkitNetwork(cfg, 'org-a', name);
    expect((await state()).networks[name]?.IPAM.Config[0]?.Subnet).toBe(
      '10.0.4.0/23',
    );
    const probe = (await calls()).find((args) =>
      args.includes('tale.buildkit-probe=1'),
    );
    expect(probe).toContain('host');
    expect(probe).toContain('--read-only');
    expect(probe).toContain('ALL');
    expect(probe).toContain('65534:65534');
  });

  test('does not create a network if daemon host routes cannot be observed', async () => {
    const seeded = initialState();
    seeded.hostRouteFailure = true;
    await save(seeded);
    expect(
      (
        await rejection(
          ensureBuildkitNetwork(cfg, 'org-a', buildkitdNetworkName('org-a')),
        )
      )?.message,
    ).toContain('cannot read daemon host routes');
    expect(
      (await calls()).some(
        (args) => args[0] === 'network' && args[1] === 'create',
      ),
    ).toBe(false);
    expect((await state()).networks).toEqual({});
  });

  test.each(['networks', 'network-ranges', 'host-routes', 'pools'])(
    'refuses truncated %s before claiming an explicit subnet',
    async (observation) => {
      const seeded = initialState();
      const id = new Bun.CryptoHasher('sha256')
        .update('tale-sandbox-net')
        .digest('hex');
      const prefixes: Record<string, string> = {
        networks: `${id}\n`,
        'network-ranges': JSON.stringify({
          id,
          ranges: [{ Subnet: '172.18.0.0/16' }],
        }),
        'host-routes':
          '[{"dst":"172.17.0.0/16"}]\n---tale-resolvers---\nnameserver 8.8.8.8\n',
        pools: '[]',
      };
      seeded.oversizedStdout = {
        observation,
        prefix: prefixes[observation]!,
        suffix: '',
      };
      await save(seeded);
      expect(
        (
          await rejection(
            ensureBuildkitNetwork(cfg, 'org-a', buildkitdNetworkName('org-a')),
          )
        )?.message,
      ).toMatch(/truncated/);
      expect(
        (await calls()).some(
          (args) => args[0] === 'network' && args[1] === 'create',
        ),
      ).toBe(false);
      expect((await state()).networks).toEqual({});
    },
  );

  test('allocates an explicit subnet instead of accepting the reserved default pool', async () => {
    const result = await ensureBuildkitNetwork(
      cfg,
      'org-new',
      buildkitdNetworkName('org-new'),
    );
    expect(result.network).toBe(buildkitdNetworkName('org-new'));
    const created = (await calls()).find(
      (args) => args[0] === 'network' && args[1] === 'create',
    );
    expect(created).toContain('--subnet');
    expect(
      (await state()).networks[result.network]?.IPAM.Config[0]?.Subnet,
    ).not.toBe('172.31.0.0/16');
  });

  test('recovers an unused owned network stranded in the nested Docker pool', async () => {
    const seeded = initialState();
    const name = buildkitdNetworkName('org-a');
    seeded.networks[name] = {
      Id: 'f'.repeat(64),
      Containers: {},
      Labels: owned('org-a'),
      Driver: 'bridge',
      Internal: true,
      EnableIPv6: false,
      IPAM: { Config: [{ Subnet: '172.31.0.0/16' }] },
    };
    seeded.volumes['retained-cache'] = owned('org-a');
    await save(seeded);
    await ensureBuildkitNetwork(cfg, 'org-a', name);
    await ensureBuildkitNetwork(cfg, 'org-a', name);
    const commands = await calls();
    expect(
      commands.filter((args) => args[0] === 'network' && args[1] === 'rm'),
    ).toEqual([['network', 'rm', 'f'.repeat(64)]]);
    expect(
      commands.filter((args) => args[0] === 'network' && args[1] === 'create'),
    ).toHaveLength(1);
    expect((await state()).volumes).toEqual(seeded.volumes);
  });

  test('never removes a conflicting network while an endpoint remains attached', async () => {
    const seeded = initialState();
    const name = buildkitdNetworkName('org-a');
    seeded.networks[name] = {
      Id: 'f'.repeat(64),
      Containers: { ['c'.repeat(64)]: { Name: 'live-session' } },
      Labels: owned('org-a'),
      Driver: 'bridge',
      Internal: true,
      EnableIPv6: false,
      IPAM: { Config: [{ Subnet: '172.31.0.0/16' }] },
    };
    await save(seeded);
    expect(
      (await rejection(ensureBuildkitNetwork(cfg, 'org-a', name)))?.message,
    ).toMatch(/overlaps the inner Docker/);
    expect(await calls()).toHaveLength(1);
    expect(await state()).toEqual(seeded);
  });

  test('two orgs receive private builders, mirrors and volumes; legacy cache data is preserved', async () => {
    const seeded = initialState();
    seeded.containers['tale-buildkitd'] = {
      labels: { 'tale.buildkitd': '1' },
      networks: { 'tale-sandbox-net': {} },
      ports: null,
      running: true,
    };
    seeded.volumes['tale-buildkitd-cache'] = { 'tale.buildkitd': '1' };
    seeded.volumes['tale-buildkitd-mirror-cache-docker-io'] = {
      'tale.buildkitd': '1',
    };
    await save(seeded);

    for (const org of ['org-a', 'org-b']) {
      expect(await ensureBuildkitd(cfg, org)).toBe(buildkitdEndpoint(org));
    }

    const final = await state();
    expect(final.containers['tale-buildkitd']).toEqual({
      ...seeded.containers['tale-buildkitd'],
      running: false,
    });
    expect(final.volumes['tale-buildkitd-cache']).toEqual(
      seeded.volumes['tale-buildkitd-cache'],
    );
    expect(final.volumes['tale-buildkitd-mirror-cache-docker-io']).toEqual(
      seeded.volumes['tale-buildkitd-mirror-cache-docker-io'],
    );
    expect(final.firewallBlocked).toBe(true);
    expect(Object.keys(final.volumes)).toHaveLength(10);
    for (const org of ['org-a', 'org-b']) {
      const network = buildkitdNetworkName(org);
      expect(final.networks[network]).toMatchObject({
        Labels: owned(org),
        Driver: 'bridge',
        Internal: true,
        EnableIPv6: false,
        IPAM: { Config: [{ Subnet: expect.any(String) }] },
      });
      for (const name of [
        buildkitdContainerName(org),
        ...MIRROR_REGISTRIES.map((registry) =>
          buildkitdMirrorContainerName(org, registry),
        ),
      ]) {
        expect(final.containers[name]).toMatchObject({
          labels: owned(org),
          networks: { [network]: {} },
          ports: null,
        });
        expect(Object.keys(final.containers[name]!.networks)).toEqual([
          network,
        ]);
      }
    }
    const commands = await calls();
    const launched = commands.filter(
      (a) => a[0] === 'run' && !a.includes('tale.buildkit-probe=1'),
    );
    expect(launched).toHaveLength(8);
    for (const org of ['org-a', 'org-b']) {
      const builder = launched.find((a) =>
        a.includes(buildkitdContainerName(org)),
      )!;
      expect(builder).toContain(
        'HTTPS_PROXY=http://tale-buildkit-egress:3128/',
      );
      expect(builder).toContain(
        `TALE_BUILDKITD_MIRRORS=${MIRROR_REGISTRIES.map((registry) => `${registry}=${buildkitdMirrorRef(org, registry)}`).join(';')}`,
      );
      for (const registry of MIRROR_REGISTRIES) {
        const mirror = launched.find((a) =>
          a.includes(buildkitdMirrorContainerName(org, registry)),
        )!;
        // Without this the proxy's expiry scheduler rejects blob deletion,
        // leaving every pulled image layer on disk indefinitely.
        expect(mirror).toContain('REGISTRY_STORAGE_DELETE_ENABLED=true');
      }
    }
    expect(commands.some((a) => a[0] === 'rm' || a[1] === 'rm')).toBe(false);
    expect(commands.findIndex((a) => a.includes('-I'))).toBeLessThan(
      commands.findIndex((a) => a[1] === 'connect'),
    );
  });

  test('starts all registry mirrors before awaiting any one mirror', async () => {
    const initial = initialState();
    initial.requireParallelMirrors = true;
    await save(initial);
    await ensureBuildkitd(cfg, 'parallel-mirrors');
    const launched = Object.entries((await state()).containers)
      .filter(([name]) => name.startsWith('tale-buildkitd-mirror-'))
      .map(([, container]) => container);
    expect(launched).toHaveLength(3);
    expect(launched.every((container) => container.running)).toBe(true);
  });

  test('reports the docker.io mirror to sessions only while it is up', async () => {
    const org = 'hub-mirror-down';
    const hub = buildkitdMirrorContainerName(org, 'docker.io');
    const down = initialState();
    down.failRun = hub;
    await save(down);
    // The builder still comes up without the docker.io mirror, but no session
    // engine may be pointed at a mirror name that does not resolve.
    const ready = await provisionBuildkitd(cfg, org);
    expect(ready.endpoint).toBe(buildkitdEndpoint(org));
    expect(ready).not.toHaveProperty('dockerHubMirror');
    const builder = (await calls()).find(
      (a) => a[0] === 'run' && a.includes(buildkitdContainerName(org)),
    );
    expect(builder?.find((a) => a.startsWith('TALE_BUILDKITD_MIRRORS='))).toBe(
      `TALE_BUILDKITD_MIRRORS=${['ghcr.io', 'quay.io'].map((registry) => `${registry}=${buildkitdMirrorRef(org, registry)}`).join(';')}`,
    );

    // The healthy builder is reused and revives the mirror; sessions get it again.
    const up = await state();
    delete up.failRun;
    await save(up);
    expect(await provisionBuildkitd(cfg, org)).toMatchObject({
      endpoint: buildkitdEndpoint(org),
      dockerHubMirror: buildkitdMirrorRef(org, 'docker.io'),
    });
  });

  test('coalesces same-org provisioning and reuses healthy caches after restart', async () => {
    expect(
      await Promise.all([
        ensureBuildkitd(cfg, 'org-a'),
        ensureBuildkitd(cfg, 'org-a'),
      ]),
    ).toEqual([buildkitdEndpoint('org-a'), buildkitdEndpoint('org-a')]);
    const restarted = await state();
    restarted.egressId = 'b'.repeat(64);
    restarted.attachments = [];
    restarted.firewallBlocked = false;
    await save(restarted);

    await ensureBuildkitd(cfg, 'org-a');

    const commands = await calls();
    expect(
      commands.filter(
        (a) => a[0] === 'run' && !a.includes('tale.buildkit-probe=1'),
      ),
    ).toHaveLength(4);
    expect(commands.findLast((a) => a[1] === 'connect')?.at(-1)).toBe(
      'b'.repeat(64),
    );
    expect((await state()).firewallBlocked).toBe(true);
  });

  test('a warm ensure reuses the known proxy and the one network inspect, and skips a needless connect', async () => {
    const org = 'org-warm';
    await ensureBuildkitd(cfg, org);
    // The next full check (verification forgotten, the proxy remembered).
    resetVerifiedOnly();
    await writeFile(join(root, 'calls.jsonl'), '');
    const ready = await provisionBuildkitd(cfg, org);
    const network = buildkitdNetworkName(org);
    expect(ready).toEqual({
      endpoint: buildkitdEndpoint(org),
      plan: {
        id: new Bun.CryptoHasher('sha256').update(network).digest('hex'),
        subnets: [(await state()).networks[network]!.IPAM.Config[0]!.Subnet],
      },
      // Every mirror is up, so sessions pull Docker Hub through this one.
      dockerHubMirror: buildkitdMirrorRef(org, 'docker.io'),
    });
    const commands = await calls();
    // The organization network once; the proxy by its id alone, never a
    // scan of the egress network or an inspect of every container on it.
    expect(
      commands.filter((args) => args[0] === 'network' && args[1] === 'inspect'),
    ).toEqual([['network', 'inspect', '--format', '{{json .}}', network]]);
    expect(
      commands.filter(
        (args) => args[0] === 'inspect' && args.includes('a'.repeat(64)),
      ),
    ).toHaveLength(1);
    expect(commands.some((args) => args[1] === 'connect')).toBe(false);
    // The fence in one exec, the four helpers in one inspect.
    expect(
      commands.filter((args) => args[0] === 'exec' && args.includes('/bin/sh')),
    ).toHaveLength(1);
    expect(
      commands.filter(
        (args) =>
          args[0] === 'inspect' &&
          args.includes(buildkitdContainerName(org)) &&
          MIRROR_REGISTRIES.every((registry) =>
            args.includes(buildkitdMirrorContainerName(org, registry)),
          ),
      ),
    ).toHaveLength(1);
    expect(commands.length).toBeLessThanOrEqual(7);
  });

  test('verified helpers cost one inspect for a minute; a recreated or restarted proxy is checked in full', async () => {
    const org = 'org-verified';
    await ensureBuildkitd(cfg, org);
    await ensureBuildkitd(cfg, org);
    await writeFile(join(root, 'calls.jsonl'), '');
    const ready = await provisionBuildkitd(cfg, org);
    const warm = await calls();
    expect(warm).toHaveLength(1);
    expect(warm[0]?.slice(0, 1)).toEqual(['inspect']);
    expect(warm[0]).toContain('a'.repeat(64));
    expect(ready.endpoint).toBe(buildkitdEndpoint(org));
    // Verified helpers include the running docker.io mirror, so a session
    // still pulls Docker Hub through it on the one-inspect path.
    expect(ready.dockerHubMirror).toBe(buildkitdMirrorRef(org, 'docker.io'));

    // The proxy restarted in place: its fence pin may be stale.
    const restarted = await state();
    restarted.egressStartedAt = '2026-10-02T00:00:00Z';
    await save(restarted);
    await writeFile(join(root, 'calls.jsonl'), '');
    await ensureBuildkitd(cfg, org);
    expect(
      (await calls()).some(
        (args) => args[0] === 'exec' && args.includes('/bin/sh'),
      ),
    ).toBe(true);

    // A stack restart recreated the proxy: it is found again and attached.
    const recreated = await state();
    recreated.egressId = 'b'.repeat(64);
    recreated.attachments = [];
    await save(recreated);
    await writeFile(join(root, 'calls.jsonl'), '');
    await ensureBuildkitd(cfg, org);
    const commands = await calls();
    expect(commands.findLast((args) => args[1] === 'connect')?.at(-1)).toBe(
      'b'.repeat(64),
    );

    // An adoption's reconcile asks for the full check regardless.
    await ensureBuildkitd(cfg, org);
    await writeFile(join(root, 'calls.jsonl'), '');
    await ensureBuildkitd(cfg, org, { fresh: true });
    expect((await calls()).length).toBeGreaterThan(1);
  });

  test('a stopped helper is never taken as verified', async () => {
    const org = 'org-verified-stop';
    await ensureBuildkitd(cfg, org);
    await ensureBuildkitd(cfg, org);
    const stopped = await state();
    stopped.containers[buildkitdMirrorContainerName(org, 'ghcr.io')]!.running =
      false;
    await save(stopped);
    await writeFile(join(root, 'calls.jsonl'), '');
    await ensureBuildkitd(cfg, org);
    expect(
      (await state()).containers[buildkitdMirrorContainerName(org, 'ghcr.io')]
        ?.running,
    ).toBe(true);
  });

  test.each(['foreign', 'public', 'ipv6', 'dind-overlap'])(
    'refuses an unsafe existing network (%s) without modifying it',
    async (kind) => {
      const seeded = initialState();
      seeded.networks[buildkitdNetworkName('org-a')] = {
        Labels: owned(kind === 'foreign' ? 'org-b' : 'org-a'),
        Driver: 'bridge',
        Internal: kind !== 'public',
        EnableIPv6: kind === 'ipv6',
        IPAM: {
          Config: [
            {
              Subnet:
                kind === 'dind-overlap' ? '172.16.0.0/12' : '172.22.0.0/16',
            },
          ],
        },
      };
      await save(seeded);

      expect(await rejection(ensureBuildkitd(cfg, 'org-a'))).not.toBeNull();

      expect(await state()).toEqual(seeded);
      expect((await calls()).filter((a) => a[0] === 'network')).toHaveLength(1);
    },
  );

  test.each(['192.168.64.0/24', '10.80.0.0/16'])(
    'accepts RFC1918 build-network allocations supported by the proxy ACL (%s)',
    async (subnet) => {
      const seeded = initialState();
      const name = buildkitdNetworkName('org-a');
      seeded.networks[name] = {
        Labels: owned('org-a'),
        Driver: 'bridge',
        Internal: true,
        EnableIPv6: false,
        IPAM: { Config: [{ Subnet: subnet }] },
      };
      await save(seeded);

      expect(await ensureBuildkitd(cfg, 'org-a')).toBe(
        buildkitdEndpoint('org-a'),
      );

      const final = await state();
      expect(final.networks[name]).toEqual(seeded.networks[name]);
      expect(
        Object.keys(
          final.containers[buildkitdContainerName('org-a')]!.networks,
        ),
      ).toEqual([name]);
    },
  );

  test.each([
    '203.0.113.0/24',
    '172.32.0.0/16',
    '10.0.0.0/7',
    '172.16.0.0/11',
    '192.168.0.0/15',
  ])(
    'refuses a subnet extending outside RFC1918 before connecting egress (%s)',
    async (subnet) => {
      const seeded = initialState();
      seeded.networks[buildkitdNetworkName('org-a')] = {
        Labels: owned('org-a'),
        Driver: 'bridge',
        Internal: true,
        EnableIPv6: false,
        IPAM: { Config: [{ Subnet: subnet }] },
      };
      await save(seeded);

      expect((await rejection(ensureBuildkitd(cfg, 'org-a')))?.message).toMatch(
        /RFC1918|nonzero host bits/,
      );

      expect(await state()).toEqual(seeded);
      expect(
        (await calls()).some(
          (args) =>
            args[1] === 'connect' ||
            (args[0] === 'run' && !args.includes('tale.buildkit-probe=1')),
        ),
      ).toBe(false);
    },
  );

  test.each(['foreign', 'shared-network', 'published-port'])(
    'refuses an unsafe same-name builder (%s) without reaping it',
    async (kind) => {
      const seeded = initialState();
      const name = buildkitdContainerName('org-a');
      seeded.containers[name] = {
        labels: owned(kind === 'foreign' ? 'org-b' : 'org-a'),
        networks: {
          [kind === 'shared-network'
            ? cfg.egressNetwork
            : buildkitdNetworkName('org-a')]: {},
        },
        ports: kind === 'published-port' ? { '1234/tcp': {} } : null,
        running: false,
      };
      await save(seeded);

      expect(await rejection(ensureBuildkitd(cfg, 'org-a'))).not.toBeNull();

      expect((await state()).containers[name]).toEqual(seeded.containers[name]);
      expect(
        (await calls()).some(
          (a) =>
            a[0] === 'rm' ||
            (a[0] === 'run' && !a.includes('tale.buildkit-probe=1')),
        ),
      ).toBe(false);
    },
  );

  test('refuses a foreign cache volume without relabelling or deleting it', async () => {
    const seeded = initialState();
    const name = buildkitdCacheVolumeName('org-a');
    seeded.volumes[name] = owned('org-b');
    await save(seeded);

    expect((await rejection(ensureBuildkitd(cfg, 'org-a')))?.message).toMatch(
      /foreign or unowned/,
    );

    expect((await state()).volumes[name]).toEqual(owned('org-b'));
    expect(
      (await calls()).some(
        (a) =>
          (a[0] === 'run' && !a.includes('tale.buildkit-probe=1')) ||
          (a[1] === 'create' && a[0] === 'volume'),
      ),
    ).toBe(false);
  });

  test('does not attach the proxy or launch builders when forwarding cannot be blocked', async () => {
    const seeded = initialState();
    seeded.firewallFails = true;
    await save(seeded);

    expect((await rejection(ensureBuildkitd(cfg, 'org-a')))?.message).toMatch(
      /forwarding firewall/,
    );

    expect(
      (await calls()).some(
        (a) =>
          a[1] === 'connect' ||
          (a[0] === 'run' && !a.includes('tale.buildkit-probe=1')),
      ),
    ).toBe(false);
  });

  test.each(['egress-network', 'egress-containers', 'firewall'])(
    'refuses truncated %s observations before attaching the proxy',
    async (observation) => {
      const seeded = initialState();
      const network = buildkitdNetworkName('org-a');
      seeded.networks[network] = {
        Labels: owned('org-a'),
        Driver: 'bridge',
        Internal: true,
        EnableIPv6: false,
        IPAM: { Config: [{ Subnet: '172.22.0.0/16' }] },
      };
      const prefixes: Record<string, string> = {
        'egress-network': JSON.stringify({
          [seeded.egressId]: { Name: 'compose-egress-1' },
        }),
        'egress-containers': JSON.stringify({
          id: seeded.egressId,
          name: '/compose-egress-1',
          networks: {
            [cfg.egressNetwork]: {
              Aliases: [seeded.egressAlias],
              IPAddress: '172.30.0.3',
            },
          },
        }),
        firewall: '-P FORWARD ACCEPT\n-A FORWARD -j DROP\n',
      };
      seeded.oversizedStdout = {
        observation,
        prefix: prefixes[observation]!,
        suffix: '',
      };
      await save(seeded);

      expect(
        (await rejection(ensureBuildkitNetwork(cfg, 'org-a', network)))
          ?.message,
      ).toMatch(/truncated/);

      expect(await state()).toEqual(seeded);
      expect((await calls()).some((args) => args[1] === 'connect')).toBe(false);
    },
  );

  test('an unresolved proxy refuses private provisioning instead of falling back to the shared network', async () => {
    const seeded = initialState();
    seeded.egressAlias = 'another-proxy';
    await save(seeded);

    expect((await rejection(ensureBuildkitd(cfg, 'org-a')))?.message).toMatch(
      /exactly one container/,
    );

    expect(
      (await calls()).some(
        (a) =>
          a[1] === 'connect' ||
          (a[0] === 'run' && !a.includes('tale.buildkit-probe=1')),
      ),
    ).toBe(false);
  });

  test('a Docker outage is not mistaken for absent resources', async () => {
    const seeded = initialState();
    seeded.daemonError = true;
    await save(seeded);

    expect((await rejection(ensureBuildkitd(cfg, 'org-a')))?.message).toMatch(
      /Cannot connect to the Docker daemon/,
    );

    expect(await calls()).toHaveLength(1);
  });

  test.each(['healthy', 'stopped', 'foreign'])(
    'a create-name race adopts only a running owned builder (%s)',
    async (kind) => {
      const seeded = initialState();
      seeded.race = {
        name: buildkitdContainerName('org-a'),
        running: kind !== 'stopped',
        foreign: kind === 'foreign',
      };
      await save(seeded);

      const error = await rejection(ensureBuildkitd(cfg, 'org-a'));

      if (kind === 'healthy') expect(error).toBeNull();
      else
        expect(error?.message).toMatch(/failed to launch|foreign or unowned/);
      expect((await calls()).some((a) => a[0] === 'rm')).toBe(false);
    },
  );
});

describe('the egress proxy address sessions pin', () => {
  const inspectsOf = (recorded: string[][]) =>
    recorded.map((args) => args.slice(0, 2).join(' '));

  test('the first read finds the proxy on the sandbox network; later ones inspect only that container', async () => {
    expect(await egressProxyAddress(cfg)).toBe('172.30.0.3');
    expect(inspectsOf(await calls())).toEqual([
      'network inspect',
      'inspect --format',
    ]);
    await writeFile(join(root, 'calls.jsonl'), '');
    expect(await egressProxyAddress(cfg)).toBe('172.30.0.3');
    const again = await calls();
    expect(again).toHaveLength(1);
    expect(again[0]?.at(-1)).toBe('a'.repeat(64));
  });

  test('concurrent reads share one lookup', async () => {
    const reads = await Promise.all([
      egressProxyAddress(cfg),
      egressProxyAddress(cfg),
      egressProxyAddress(cfg),
    ]);
    expect(reads).toEqual(['172.30.0.3', '172.30.0.3', '172.30.0.3']);
    expect(await calls()).toHaveLength(2);
  });

  test('a fresh read never joins a lookup that began before it', async () => {
    const [shared, fresh] = await Promise.all([
      egressProxyAddress(cfg),
      egressProxyAddress(cfg, { fresh: true }),
    ]);
    expect([shared, fresh]).toEqual(['172.30.0.3', '172.30.0.3']);
    // Shared reads make one lookup of two calls (see above); the fresh read
    // makes its own.
    expect((await calls()).length).toBeGreaterThan(2);
  });

  test('a recreated proxy is found again at its new address', async () => {
    expect(await egressProxyAddress(cfg)).toBe('172.30.0.3');
    await save({
      ...initialState(),
      egressId: 'b'.repeat(64),
      egressAddress: '172.30.0.9',
    });
    expect(await egressProxyAddress(cfg)).toBe('172.30.0.9');
  });

  test('a literal proxy address has no move to follow and costs no call', async () => {
    expect(
      await egressProxyAddress({
        ...cfg,
        egressProxy: 'http://172.30.0.3:3128',
      }),
    ).toBeNull();
    expect(await calls()).toEqual([]);
  });

  test('a proxy the sandbox network does not name is an error, never a guess', async () => {
    await save({ ...initialState(), egressAlias: 'another-proxy' });
    expect((await rejection(egressProxyAddress(cfg)))?.message).toMatch(
      /exactly one container/,
    );
  });

  test('a proxy without an IPv4 address there is an error', async () => {
    await save({ ...initialState(), egressAddress: '' });
    expect((await rejection(egressProxyAddress(cfg)))?.message).toMatch(
      /no IPv4 address/,
    );
  });
});

describe('helper inspects and the docker CLI lanes', () => {
  test('upkeep waits in the shared lane while a create’s inspect takes a reserved slot', async () => {
    const org = 'org-lanes';
    const name = buildkitdContainerName(org);
    const seeded = initialState();
    seeded.containers[name] = {
      labels: owned(org),
      networks: { [buildkitdNetworkName(org)]: {} },
      ports: null,
      running: false,
    };
    await save(seeded);
    // Every shared slot busy with a long call.
    const holders = Array.from({ length: DOCKER_CLI_CONCURRENCY }, () =>
      runDocker(['hold'], { timeoutMs: 30_000 }),
    );
    try {
      while (dockerCliLoad().running < DOCKER_CLI_CONCURRENCY) {
        await Bun.sleep(5);
      }
      const create = inspectBuildkitContainer(
        name,
        org,
        buildkitdNetworkName(org),
      );
      expect(await create).toBe('stopped');
      const upkeep = inspectBuildkitContainer(
        name,
        org,
        buildkitdNetworkName(org),
        'shared',
      );
      await Bun.sleep(50);
      expect(dockerCliLoad().waiting).toBe(1);
      expect(dockerCliLoad('priority').running).toBe(0);
      await writeFile(join(root, 'release-hold'), '');
      expect(await upkeep).toBe('stopped');
    } finally {
      await writeFile(join(root, 'release-hold'), '');
      await Promise.all(holders);
      await rm(join(root, 'release-hold'), { force: true });
    }
  });
});

describe('legacy global build-cache retirement', () => {
  test('a different configured Docker target gets its own retirement observation', async () => {
    const previous = process.env.DOCKER_BIN;
    try {
      for (const name of ['docker-empty', 'docker-legacy']) {
        const executable = join(root, name);
        await writeFile(executable, FAKE_DOCKER);
        await chmod(executable, 0o755);
        process.env.DOCKER_BIN = executable;
        await save(name === 'docker-empty' ? initialState() : legacyState());
        const expected = {
          stopped: name === 'docker-empty' ? 0 : 2,
          deferred: false,
        };
        expect(await retireConfiguredLegacyBuildkitd()).toEqual(expected);
        const observedCalls = await calls();
        expect(await retireConfiguredLegacyBuildkitd()).toEqual({
          stopped: 0,
          deferred: false,
        });
        expect(await calls()).toEqual(observedCalls);
      }
    } finally {
      if (previous === undefined) delete process.env.DOCKER_BIN;
      else process.env.DOCKER_BIN = previous;
    }
  });

  test('remembers an already retired deployment without inventorying sessions', async () => {
    await retireLegacyBuildkitd();
    const first = await calls();
    await retireLegacyBuildkitd();
    expect(first).toHaveLength(5);
    expect(first.every((args) => args[0] === 'inspect')).toBe(true);
    expect(await calls()).toEqual(first);
  });

  function legacyState(): FakeState {
    const seeded = initialState();
    for (const name of ['tale-buildkitd', 'tale-buildkitd-mirror-docker-io']) {
      seeded.containers[name] = {
        labels: { 'tale.buildkitd': '1' },
        networks: { 'tale-sandbox-net': {} },
        ports: null,
        running: true,
      };
    }
    seeded.volumes['tale-buildkitd-cache'] = { 'tale.buildkitd': '1' };
    return seeded;
  }

  const DAY = 24 * 60 * 60 * 1000;
  /** Two legacy helpers stopped this long ago, the legacy volumes, and
   * look-alikes that are never removed. */
  function stoppedLegacyState(stoppedForMs: number): FakeState {
    const seeded = initialState();
    const finishedAt = new Date(Date.now() - stoppedForMs).toISOString();
    for (const name of [
      'tale-buildkitd',
      'tale-buildkitd-mirror-docker-io',
      'tale-buildkitd-custom',
    ]) {
      seeded.containers[name] = {
        labels: { 'tale.buildkitd': '1' },
        networks: { 'tale-sandbox-net': {} },
        ports: null,
        running: false,
        finishedAt,
      };
    }
    for (const volume of [
      'tale-buildkitd-cache',
      'tale-buildkitd-mirror-cache-docker-io',
      'tale-buildkitd-mirror-cache-ghcr-io',
      'tale-buildkitd-cache-custom',
    ]) {
      seeded.volumes[volume] = { 'tale.buildkitd': '1' };
    }
    // A legacy name an organization's label claims.
    seeded.volumes['tale-buildkitd-mirror-cache-quay-io'] = owned('org-a');
    return seeded;
  }

  test('removes stopped legacy helpers and their exact volumes once past the retention and unused', async () => {
    const seeded = stoppedLegacyState(15 * DAY);
    await save(seeded);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await retireLegacyBuildkitd()).toEqual({
        stopped: 0,
        deferred: false,
        removed: 5,
      });
      // One line per removal (two helpers, three volumes), and the refused
      // volume named.
      expect(log.mock.calls).toHaveLength(5);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'tale-buildkitd-mirror-cache-quay-io',
      );
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    const final = await state();
    expect(Object.keys(final.containers)).toEqual(['tale-buildkitd-custom']);
    expect(final.volumes).toEqual({
      'tale-buildkitd-cache-custom': { 'tale.buildkitd': '1' },
      'tale-buildkitd-mirror-cache-quay-io': owned('org-a'),
    });
    // By the ids they were inspected under, never by name.
    expect((await calls()).filter((args) => args[0] === 'rm')).toEqual(
      ['tale-buildkitd', 'tale-buildkitd-mirror-docker-io'].map((name) => [
        'rm',
        new Bun.CryptoHasher('sha256')
          .update(`container:${name}`)
          .digest('hex'),
      ]),
    );
    // Nothing is left to retire: no call again.
    await writeFile(join(root, 'calls.jsonl'), '');
    await retireLegacyBuildkitd();
    expect(await calls()).toEqual([]);
  });

  test('a legacy helper that never ran counts its retention from its creation', async () => {
    const seeded = stoppedLegacyState(15 * DAY);
    // Created long ago and never started: Docker reports the zero time as
    // its stop time.
    seeded.containers['tale-buildkitd-mirror-docker-io'] = {
      ...seeded.containers['tale-buildkitd-mirror-docker-io']!,
      finishedAt: '0001-01-01T00:00:00Z',
      created: new Date(Date.now() - 20 * DAY).toISOString(),
    };
    await save(seeded);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await retireLegacyBuildkitd()).toMatchObject({ removed: 5 });
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    expect(Object.keys((await state()).containers)).toEqual([
      'tale-buildkitd-custom',
    ]);
  });

  test('a create only stops legacy helpers: their removal past the retention is left to the upkeep sweep', async () => {
    const previous = process.env.DOCKER_BIN;
    // A Docker target of its own: the create path's retirer is per target.
    const executable = join(root, 'docker-create-path');
    await writeFile(executable, FAKE_DOCKER);
    await chmod(executable, 0o755);
    process.env.DOCKER_BIN = executable;
    try {
      const seeded = stoppedLegacyState(15 * DAY);
      await save(seeded);
      expect(await ensureBuildkitd(cfg, 'org-a')).toBe(
        buildkitdEndpoint('org-a'),
      );
      const afterCreate = await state();
      expect(afterCreate.containers).toMatchObject(seeded.containers);
      expect(afterCreate.volumes).toMatchObject(seeded.volumes);
      expect(
        (await calls()).filter(
          (args) =>
            args[0] === 'rm' || (args[0] === 'volume' && args[1] === 'rm'),
        ),
      ).toEqual([]);
      // The next create does not look at them again.
      resetVerifiedOnly();
      await writeFile(join(root, 'calls.jsonl'), '');
      await ensureBuildkitd(cfg, 'org-a');
      expect(
        (await calls()).some((args) =>
          args.some((arg) => arg.includes('"legacyId"')),
        ),
      ).toBe(false);

      const log = spyOn(console, 'log').mockImplementation(() => {});
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await retireConfiguredLegacyBuildkitd()).toEqual({
          stopped: 0,
          deferred: false,
          removed: 5,
        });
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    } finally {
      if (previous === undefined) delete process.env.DOCKER_BIN;
      else process.env.DOCKER_BIN = previous;
    }
  });

  test('a legacy volume that cannot be removed is tried again an hour later, its helpers gone', async () => {
    const seeded = stoppedLegacyState(15 * DAY);
    seeded.volumeFails = {
      'tale-buildkitd-cache': 'inspect',
      'tale-buildkitd-mirror-cache-docker-io': 'rm',
    };
    await save(seeded);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const realNow = Date.now;
    let shiftMs = 0;
    const now = spyOn(Date, 'now').mockImplementation(
      () => realNow() + shiftMs,
    );
    try {
      // Both helpers and the ghcr.io volume go; the two that failed stay.
      expect(await retireLegacyBuildkitd()).toEqual({
        stopped: 0,
        deferred: false,
        removed: 3,
      });
      let final = await state();
      expect(Object.keys(final.containers)).toEqual(['tale-buildkitd-custom']);
      expect(Object.keys(final.volumes).sort()).toEqual(
        [
          'tale-buildkitd-cache',
          'tale-buildkitd-cache-custom',
          'tale-buildkitd-mirror-cache-docker-io',
          'tale-buildkitd-mirror-cache-quay-io',
        ].sort(),
      );
      // Within the hour, nothing is tried again.
      await save({ ...final, volumeFails: {} });
      await writeFile(join(root, 'calls.jsonl'), '');
      shiftMs = 59 * 60_000;
      await retireLegacyBuildkitd();
      expect(await calls()).toEqual([]);

      shiftMs = 61 * 60_000;
      expect(await retireLegacyBuildkitd()).toEqual({
        stopped: 0,
        deferred: false,
        removed: 2,
      });
      final = await state();
      expect(final.volumes).toEqual({
        'tale-buildkitd-cache-custom': { 'tale.buildkitd': '1' },
        'tale-buildkitd-mirror-cache-quay-io': owned('org-a'),
      });
      // Nothing is left to retire.
      await writeFile(join(root, 'calls.jsonl'), '');
      shiftMs = 3 * 60 * 60_000;
      await retireLegacyBuildkitd();
      expect(await calls()).toEqual([]);
    } finally {
      now.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    }
  });

  test('keeps stopped legacy helpers within the retention, inspecting nothing until it could have passed', async () => {
    const seeded = stoppedLegacyState(2 * DAY);
    await save(seeded);
    expect(await retireLegacyBuildkitd()).toEqual({
      stopped: 0,
      deferred: false,
    });
    const first = await calls();
    expect(first.every(([command]) => command === 'inspect')).toBe(true);
    await retireLegacyBuildkitd();
    expect(await calls()).toEqual(first);
    expect(await state()).toEqual(seeded);
  });

  test('keeps stopped legacy helpers while a session still uses them, and with the retention off', async () => {
    const seeded = stoppedLegacyState(30 * DAY);
    seeded.sessions.push({
      id: 'c'.repeat(64),
      status: 'running',
      endpoint: 'tcp://tale-buildkitd:1234',
    });
    await save(seeded);
    expect(await retireLegacyBuildkitd()).toEqual({
      stopped: 0,
      deferred: true,
    });
    expect(await state()).toEqual(seeded);

    retireLegacyBuildkitd = createLegacyBuildkitRetirer();
    const drained = { ...seeded, sessions: [] };
    await save(drained);
    expect(await retireLegacyBuildkitd(0)).toEqual({
      stopped: 0,
      deferred: false,
    });
    expect(await state()).toEqual(drained);
  });

  test('helpers stopped just now are removed only a full retention later', async () => {
    const seeded = legacyState();
    await save(seeded);
    expect(await retireLegacyBuildkitd()).toEqual({
      stopped: 2,
      deferred: false,
    });
    await writeFile(join(root, 'calls.jsonl'), '');
    expect(await retireLegacyBuildkitd()).toEqual({
      stopped: 0,
      deferred: false,
    });
    expect(await calls()).toEqual([]);
    expect(Object.keys((await state()).containers)).toHaveLength(2);
  });

  test.each(['inventory', 'endpoints'])(
    'refuses truncated %s even when the visible prefix contains no legacy dependency',
    async (observation) => {
      const seeded = legacyState();
      const modernId = 'd'.repeat(64);
      const legacyId = 'c'.repeat(64);
      seeded.sessions.push(
        {
          id: modernId,
          status: 'running',
          endpoint: buildkitdEndpoint('org-a'),
        },
        {
          id: legacyId,
          status: 'running',
          endpoint: 'tcp://tale-buildkitd:1234',
        },
      );
      // The retained prefix is valid and safe-looking. Only the discarded
      // suffix reveals an active session's dependency on the legacy helper.
      seeded.oversizedStdout = {
        observation,
        prefix:
          observation === 'inventory'
            ? `${modernId}\trunning\n`
            : `TALE_BUILDKITD_ENDPOINT=${buildkitdEndpoint('org-a')}\n`,
        suffix:
          observation === 'inventory'
            ? `${legacyId}\trunning\n`
            : 'TALE_BUILDKITD_ENDPOINT=tcp://tale-buildkitd:1234\n',
      };
      await save(seeded);

      expect((await rejection(retireLegacyBuildkitd()))?.message).toMatch(
        /truncated/,
      );

      expect(await state()).toEqual(seeded);
      const commands = await calls();
      expect(commands).toHaveLength(observation === 'inventory' ? 6 : 7);
      expect(commands.some((args) => args[0] === 'stop')).toBe(false);
    },
  );

  test('refuses truncated helper ownership metadata even when its prefix is valid JSON', async () => {
    const seeded = legacyState();
    seeded.oversizedStdout = {
      observation: 'resource',
      prefix: JSON.stringify(seeded.containers['tale-buildkitd']),
      suffix: '',
    };
    await save(seeded);

    expect((await rejection(retireLegacyBuildkitd()))?.message).toMatch(
      /truncated/,
    );

    expect(await state()).toEqual(seeded);
    expect((await calls()).some((args) => args[0] === 'stop')).toBe(false);
  });

  test.each(['running', 'paused', 'restarting', 'created'])(
    'defers while an old session could still depend on global buildkit (%s)',
    async (status) => {
      const seeded = legacyState();
      seeded.sessions.push({
        id: 'c'.repeat(64),
        status,
        endpoint: 'tcp://tale-buildkitd:1234',
      });
      await save(seeded);

      expect(await retireLegacyBuildkitd()).toEqual({
        stopped: 0,
        deferred: true,
      });

      expect(await state()).toEqual(seeded);
      expect((await calls()).some((a) => a[0] === 'stop')).toBe(false);
    },
  );

  test('stops only exact legacy helpers after old sessions exit and preserves all cached data', async () => {
    const seeded = legacyState();
    seeded.sessions.push(
      {
        id: 'c'.repeat(64),
        status: 'exited',
        endpoint: 'tcp://tale-buildkitd:1234',
      },
      {
        id: 'd'.repeat(64),
        status: 'running',
        endpoint: buildkitdEndpoint('org-a'),
      },
    );
    seeded.containers['tale-buildkitd-custom'] = {
      labels: { 'tale.buildkitd': '1' },
      networks: {},
      ports: null,
      running: true,
    };
    await save(seeded);

    expect(await retireLegacyBuildkitd()).toEqual({
      stopped: 2,
      deferred: false,
    });

    const final = await state();
    expect(final.volumes).toEqual(seeded.volumes);
    expect(final.containers['tale-buildkitd']?.running).toBe(false);
    expect(final.containers['tale-buildkitd-mirror-docker-io']?.running).toBe(
      false,
    );
    expect(final.containers['tale-buildkitd-custom']).toEqual(
      seeded.containers['tale-buildkitd-custom'],
    );
    expect(
      (await calls()).filter((a) => a[0] !== 'inspect' && a[0] !== 'ps'),
    ).toEqual([
      [
        'stop',
        '--time',
        '30',
        new Bun.CryptoHasher('sha256')
          .update('container:tale-buildkitd')
          .digest('hex'),
      ],
      [
        'stop',
        '--time',
        '30',
        new Bun.CryptoHasher('sha256')
          .update('container:tale-buildkitd-mirror-docker-io')
          .digest('hex'),
      ],
    ]);
  });

  test('never stops a foreign same-name replacement during the session scan', async () => {
    const seeded = legacyState();
    seeded.legacyReplacement = { name: 'tale-buildkitd', id: 'f'.repeat(64) };
    seeded.sessions.push({
      id: 'd'.repeat(64),
      status: 'running',
      endpoint: buildkitdEndpoint('org-a'),
    });
    await save(seeded);

    expect((await rejection(retireLegacyBuildkitd()))?.message).toMatch(
      /failed to stop drained legacy helper/,
    );
    expect((await state()).containers['tale-buildkitd']).toMatchObject({
      legacyId: 'f'.repeat(64),
      labels: {},
      running: true,
    });
    expect((await calls()).filter((args) => args[0] === 'stop')).toEqual([
      [
        'stop',
        '--time',
        '30',
        new Bun.CryptoHasher('sha256')
          .update('container:tale-buildkitd')
          .digest('hex'),
      ],
    ]);
    // A failed retirement must be retried, without adopting the replacement.
    expect((await retireLegacyBuildkitd()).deferred).toBe(true);
    expect((await state()).containers['tale-buildkitd']?.running).toBe(true);
  });

  test.each(['', 'a'.repeat(12), 'invalid'])(
    'rejects an unverifiable legacy container ID (%s)',
    async (legacyId) => {
      const seeded = legacyState();
      seeded.containers['tale-buildkitd']!.legacyId = legacyId;
      await save(seeded);
      expect((await rejection(retireLegacyBuildkitd()))?.message).toMatch(
        /invalid legacy container identity/,
      );
      expect(
        (await calls()).some((args) => args[0] === 'stop' || args[0] === 'ps'),
      ).toBe(false);
    },
  );

  const foreignLabels: Array<Record<string, string>> = [
    {},
    { 'tale.buildkitd': '0' },
    { 'tale.buildkitd': '1', 'tale.org': 'org-a' },
  ];
  test.each(foreignLabels)(
    'never stops a same-name helper with foreign/missing ownership (%j)',
    async (labels) => {
      const seeded = initialState();
      seeded.containers['tale-buildkitd'] = {
        labels,
        networks: {},
        ports: null,
        running: true,
      };
      await save(seeded);

      expect(await retireLegacyBuildkitd()).toEqual({
        stopped: 0,
        deferred: true,
      });

      expect(await state()).toEqual(seeded);
      expect((await calls()).some((a) => a[0] === 'stop')).toBe(false);
    },
  );
});
