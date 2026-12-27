#!/usr/bin/env bun
// =============================================================================
// Tale — Container Image Validation Tests
// =============================================================================
// Validates built Docker images for security, compliance, and size budgets.
// Inspects images and exercises baked document tools in isolated offline containers.
//
// Usage:
//   bun tests/container-image-test.ts
//   bun run docker:test:image
//
// Prerequisites:
//   Images must be built first:
//     docker compose -f compose.yml -f compose.test.yml --env-file .env.test -p tale-test build
// =============================================================================
import {
  Compose,
  composeArgs,
  imageExists,
  imageMetadata,
  imageUnpackedSizeBytes,
  nonRootImageUser,
  type ImageMetadata,
} from './lib/docker';
import { checkDocumentTools } from './lib/document-tools';
import { capture, projectRoot, stream } from './lib/exec';
import { BOLD, GREEN, header, NC, RED, Results, YELLOW } from './lib/log';
import { checkSshTools } from './lib/ssh-tools';

const PROJECT_ROOT = projectRoot();
const compose = new Compose(
  composeArgs({
    files: ['compose.yml', 'compose.test.yml'],
    envFile: '.env.test',
    project: 'tale-test',
  }),
  PROJECT_ROOT,
);

const r = new Results();

// Image size budgets (in MB) — based on optimized sizes + 10% headroom.
const SIZE_BUDGETS: Record<string, number> = {
  platform: 2900,
  db: 1200,
  proxy: 100,
  // The layers of the pinned Bifrost v2.8.0 base unpack to 351 MiB on amd64
  // (v2.2.4: 256 MiB, where Docker .Size measured 255); ~17% headroom. Its
  // gzip layers in the registry are 124 MiB, a different metric from this guard.
  'sandbox-llm-gateway': 410,
  sandbox: 320,
  'sandbox-egress': 80,
  // Debian-slim + the verbatim BuildKit static binaries + redsocks/iptables —
  // a lean, deterministic image (~335 MB amd64), ~13% headroom.
  'sandbox-buildkitd': 380,
  // Runtime disk budget uses exact unpacked layer bytes from Docker history.
  // inspect.Size can count compressed OCI content on containerd and would
  // accept a ~5.8 GB runtime as ~1.9 GB. Retained bytes in lower layers count
  // even when a later layer deletes them. Includes every managed harness,
  // Chromium, document libraries, Office/PDF tools, XeTeX and inner Docker.
  'sandbox-runtime': 6000,
};

const SERVICES = [
  'platform',
  'db',
  'proxy',
  'sandbox-llm-gateway',
  'sandbox',
  'sandbox-egress',
  'sandbox-buildkitd',
  'sandbox-runtime',
];

const SECRET_KEYS = [
  'OPENAI_API_KEY',
  'DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'ENCRYPTION_SECRET_HEX',
  'INSTANCE_SECRET',
];

const SAFE_SECRET_VALUES = new Set([
  'test-key-not-real',
  'test-secret-do-not-use-in-production-1234567890',
]);

// Spawner-managed images that are NOT compose services — the sandbox spawner
// `docker run`s them, so they're tagged `:latest` locally (or pulled from ghcr
// in CI) rather than declared in compose.
const SPAWNER_IMAGES = new Set(['sandbox-runtime', 'sandbox-buildkitd']);

/** Resolve a service's image ref, with the spawner-image fallbacks. */
async function getImage(
  service: string,
  composeImages: string[],
): Promise<string> {
  const fromCompose = composeImages.find((image) =>
    image.includes(`/tale-${service}:`),
  );
  if (fromCompose) return fromCompose;
  if (SPAWNER_IMAGES.has(service)) {
    const local = `tale-${service}:latest`;
    if (await imageExists(local)) return local;
    const ghcr = `ghcr.io/tale-project/tale/tale-${service}:latest`;
    if (await imageExists(ghcr)) return ghcr;
  }
  return '';
}

async function main(): Promise<number> {
  // Build images explicitly to ensure we are testing the local codebase.
  header('Building all images locally');
  console.log(`  ${YELLOW}Building images using compose...${NC}`);

  if (process.env.SKIP_BUILD === 'true') {
    console.log(`  ${YELLOW}⚠ SKIP_BUILD=true — using pre-built images${NC}`);
  } else {
    if ((await compose.run(['build', '--parallel'])) !== 0) {
      console.error(`${RED}Build failed!${NC}`);
      return 1;
    }
    // The spawner-managed images are not compose services — build each
    // separately. Tags match the spawner defaults; build context is the repo
    // root. In CI these are already pulled + tagged `:latest`, so this is a
    // local-only fallback.
    for (const svc of SPAWNER_IMAGES) {
      const tag = `tale-${svc}:latest`;
      if (await imageExists(tag)) continue;
      console.log(`  ${YELLOW}Building ${tag}...${NC}`);
      const code = await stream(
        ['docker', 'build', '-t', tag, '-f', `services/${svc}/Dockerfile`, '.'],
        { cwd: PROJECT_ROOT },
      );
      if (code !== 0) {
        console.error(`${RED}${svc} build failed!${NC}`);
        return 1;
      }
    }
  }

  // Resolve Compose once and snapshot each immutable image once. All later
  // checks reuse these values instead of spawning Docker for every field.
  const composeImages = await compose.images();
  const images = new Map<string, string>();
  const metadata = new Map<string, ImageMetadata>();
  for (const svc of SERVICES) {
    const img = await getImage(svc, composeImages);
    images.set(svc, img);
    if (img) {
      metadata.set(svc, await imageMetadata(img));
      console.log(`  ${GREEN}✓${NC} ${svc}: ${img}`);
    } else {
      r.fail(`${svc}: required image not found`);
    }
  }

  if (r.failed > 0) return 1;

  const { packageManager } = await Bun.file(
    `${PROJECT_ROOT}/package.json`,
  ).json();
  const expectedBun = packageManager.replace('bun@', '');
  for (const svc of ['platform', 'sandbox', 'sandbox-runtime']) {
    const image = images.get(svc)!;
    const bun = await capture([
      'docker',
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      'timeout',
      image,
      '10',
      'bun',
      '--version',
    ]);
    if (bun.exitCode === 0 && bun.stdout.trim() === expectedBun)
      r.pass(`${svc}: Bun ${expectedBun} matches the workspace toolchain`);
    else r.fail(`${svc}: Bun runtime does not match ${expectedBun}`);
  }

  // 1. OCI label checks
  header('Checking OCI labels');
  for (const svc of SERVICES) {
    const img = images.get(svc);
    if (!img) continue;
    const labels = metadata.get(svc)!.labels;
    if ('org.opencontainers.image.source' in labels) {
      r.pass(`${svc}: OCI labels present`);
    } else {
      r.warn(`${svc}: OCI labels missing (acceptable for local builds)`);
    }
  }

  // 2. Non-root user (where applicable)
  header('Checking non-root user');
  for (const svc of SERVICES) {
    const img = images.get(svc);
    if (!img) continue;
    const user = metadata.get(svc)!.user;
    const nonRoot = nonRootImageUser(user);
    switch (svc) {
      case 'platform':
        r.pass(`${svc}: root (expected — gosu to app at runtime)`);
        break;
      case 'db':
        r.pass(`${svc}: root (expected — setpriv to postgres at runtime)`);
        break;
      case 'proxy':
        r.pass(`${svc}: base Caddy image (acceptable)`);
        break;
      case 'sandbox':
      case 'sandbox-egress':
        r.pass(
          `${svc}: root (expected — privilege drops to docker.sock owner / tinyproxy user)`,
        );
        break;
      case 'sandbox-buildkitd':
        r.pass(
          `${svc}: root (expected — buildkitd needs root + --privileged for build mount/namespace ops)`,
        );
        break;
      case 'sandbox-llm-gateway':
      case 'sandbox-runtime':
        if (nonRoot) r.pass(`${svc}: runs as user '${user}' (non-root)`);
        else r.fail(`${svc}: image must not run as root`);
        break;
    }
  }

  // The database image drops root with setpriv; the base's gosu must stay out.
  header('Checking database privilege drop');
  {
    const probe = await capture([
      'docker',
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint=',
      images.get('db')!,
      'sh',
      '-c',
      'if command -v gosu; then exit 1; fi; setpriv --reuid=postgres --regid=postgres --init-groups id -un',
    ]);
    if (probe.exitCode === 0 && probe.stdout.trim() === 'postgres')
      r.pass('db: setpriv drops to postgres and gosu is absent');
    else r.fail(`db: privilege drop check failed: ${probe.combined}`);
  }

  header('Checking offline document tools');
  const runtimeImage = images.get('sandbox-runtime');
  if (runtimeImage) {
    for (const uid of [65534, 10001] as const) {
      const ssh = await checkSshTools(runtimeImage, uid);
      if (ssh.exitCode === 0) {
        r.pass(
          `sandbox-runtime: SSH agent and HTTP CONNECT work as uid ${uid}`,
        );
      } else {
        r.fail(
          `sandbox-runtime: SSH tools failed as uid ${uid}: ${ssh.combined.slice(-1200)}`,
        );
      }
      const result = await checkDocumentTools(runtimeImage, uid);
      if (result.exitCode === 0) {
        r.pass(
          `sandbox-runtime: pinned document tools work offline as uid ${uid}`,
        );
      } else {
        r.fail(
          `sandbox-runtime: document tools failed as uid ${uid}: ${result.combined.slice(-1200)}`,
        );
      }
    }
  } else {
    r.fail('sandbox-runtime: image missing for document tool checks');
  }

  // 3. No secrets baked in
  header('Checking for baked-in secrets');
  for (const svc of SERVICES) {
    const img = images.get(svc);
    if (!img) continue;
    let foundSecret = false;

    // Preserve each complete ENV value; a space must not disguise a secret
    // whose prefix matches one of the explicitly permitted dummy values.
    const tokens = metadata.get(svc)!.env;
    for (const key of SECRET_KEYS) {
      for (const entry of tokens.filter((token) =>
        token.startsWith(`${key}=`),
      )) {
        const value = entry.slice(key.length + 1);
        if (value && !SAFE_SECRET_VALUES.has(value)) {
          r.fail(`${svc}: secret ${key} found in image env`);
          foundSecret = true;
        }
      }
    }

    // Check for .env files in the image filesystem.
    const find = await capture([
      'docker',
      'run',
      '--rm',
      '--entrypoint=',
      img,
      'find',
      '/',
      '-maxdepth',
      '3',
      '-name',
      '.env',
      '-o',
      '-name',
      '.env.local',
      '-o',
      '-name',
      '.env.production',
    ]);
    if (find.stdout.includes('.env')) {
      r.fail(`${svc}: .env file found in image filesystem`);
      foundSecret = true;
    }

    if (!foundSecret) r.pass(`${svc}: no secrets baked in`);
  }

  // 3b. Platform ships the config catalogs and an app-owned data mount point.
  // The retired convex image used to bake these; v0.5.0 shipped WITHOUT them:
  // every provider read 500'd on the missing /app/system, org scaffolding had
  // no /app/builtin seed catalog, and the backend roles (uid app) hit EACCES
  // writing the root-owned org-config volume at /app/data.
  header('Checking platform config catalogs');
  {
    const img = images.get('platform');
    if (img) {
      const probe = await capture([
        'docker',
        'run',
        '--rm',
        '--entrypoint=',
        img,
        'sh',
        '-c',
        'ls /app/system/providers | head -1; ls /app/builtin | head -1; stat -c %U /app/data',
      ]);
      const [firstProvider, firstBuiltin, dataOwner] = probe.stdout
        .trim()
        .split('\n')
        .map((line) => line.trim());
      if (firstProvider) r.pass(`platform: /app/system/providers is populated`);
      else r.fail(`platform: /app/system/providers missing or empty`);
      if (firstBuiltin) r.pass(`platform: /app/builtin seed catalog present`);
      else r.fail(`platform: /app/builtin missing or empty`);
      if (dataOwner === 'app') r.pass(`platform: /app/data owned by app`);
      else r.fail(`platform: /app/data owner is '${dataOwner}', expected app`);
    }
  }

  // 4. Health check defined
  header('Checking HEALTHCHECK instruction');
  for (const svc of SERVICES) {
    const img = images.get(svc);
    if (!img) continue;
    // Spawner-managed images carry no docker HEALTHCHECK: sandbox-runtime is an
    // exec'd ephemeral container, and sandbox-buildkitd is a daemon whose
    // readiness the spawner probes (services/sandbox/src/buildkitd.ts).
    if (SPAWNER_IMAGES.has(svc)) {
      r.pass(
        `${svc}: HEALTHCHECK skipped (spawner-managed, not docker-supervised)`,
      );
      continue;
    }
    if (metadata.get(svc)!.hasHealthcheck) {
      r.pass(`${svc}: HEALTHCHECK defined`);
    } else {
      r.fail(`${svc}: no HEALTHCHECK instruction`);
    }
  }

  // 5. Image size budget
  header('Checking image size budgets');
  console.log('');
  console.log(
    `  ${BOLD}${'SERVICE'.padEnd(12)}  ${'SIZE (MB)'.padEnd(10)}  ${'BUDGET'.padEnd(10)}  ${'STATUS'.padEnd(8)}${NC}`,
  );
  console.log('  ──────────  ─────────  ─────────  ────────');
  for (const svc of SERVICES) {
    const img = images.get(svc);
    if (!img) continue;
    const sizeMb =
      svc === 'sandbox-runtime'
        ? Math.ceil((await imageUnpackedSizeBytes(img)) / 1024 / 1024)
        : metadata.get(svc)!.sizeMb;
    const budget = SIZE_BUDGETS[svc] ?? 0;
    if (sizeMb <= budget) {
      console.log(
        `  ${GREEN}${svc.padEnd(12)}  ${`${sizeMb} MB`.padEnd(10)}  ${`${budget} MB`.padEnd(10)}  ✓ OK${NC}`,
      );
      r.pass(`${svc}: ${sizeMb} MB ≤ ${budget} MB budget`);
    } else {
      console.log(
        `  ${RED}${svc.padEnd(12)}  ${`${sizeMb} MB`.padEnd(10)}  ${`${budget} MB`.padEnd(10)}  ✗ OVER${NC}`,
      );
      r.fail(`${svc}: ${sizeMb} MB exceeds ${budget} MB budget`);
    }
  }

  return r.failed === 0 ? 0 : 1;
}

let exitCode = 0;
try {
  exitCode = await main();
} catch (err) {
  console.error(err);
  r.fail('Image validation could not complete');
  exitCode = 1;
}

r.printSummary({
  title: 'CONTAINER IMAGE TEST RESULTS',
  nameWidth: 50,
  showWarnings: true,
  successBanner: '🎉 ALL IMAGE VALIDATION TESTS PASSED',
});

process.exit(exitCode);
