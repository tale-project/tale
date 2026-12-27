import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  parseRuntimeEnvironment,
  prepareRuntimeEnvironment,
  readBootstrapPassword,
} from './runtime-env';
import { prepareRuntime } from './runtime-prepare';
import { SANDBOX_OWNED_VARIABLES, type SandboxShape } from './runtime-sandbox';
import {
  installLegacy,
  RuntimeDockerFixture,
  runtimeFixture,
  type RuntimeFixture,
} from './runtime-test-helper';

// Tests here build the git runtime fixture (four git spawns per build);
// Windows CI runners stall on git for seconds at a time, and the 5 s
// default killed a passing test mid-commit.
setDefaultTimeout(30_000);

const fixtures: RuntimeFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0))
    rmSync(fixture.directory, { recursive: true, force: true });
});
async function create() {
  const fixture = runtimeFixture();
  fixtures.push(fixture);
  const docker = new RuntimeDockerFixture(fixture);
  await prepareRuntime(
    {
      repoRoot: fixture.repoRoot,
      revision: fixture.revision,
      output: fixture.options.bundleDirectory,
      platform: 'linux/amd64',
    },
    docker.dependencies(),
  );
  const legacy = installLegacy(fixture, docker);
  return { fixture, legacy };
}

describe('managed runtime credential adoption', () => {
  test('refuses a scheduled future organization-session fence before runtime input returns', async () => {
    const { fixture } = await create();
    let refused = false;
    try {
      prepareRuntimeEnvironment(
        {
          ...fixture.options,
          environment: {
            TALE_ORG_SESSION_CUTOVER_AT: new Date(
              Date.now() + 60_000,
            ).toISOString(),
          },
        },
        fixture.revision,
        true,
      );
    } catch (error) {
      refused =
        error instanceof Error && error.message.includes('already-reached UTC');
    }
    // A refusal failure must not print the returned fixture credentials.
    expect(refused).toBe(true);
  });

  test('carries an exact reached organization-session fence without changing runtime credentials', async () => {
    const { fixture } = await create();
    const before = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    const cutoff = '2026-01-01T00:00:00.000Z';
    const after = prepareRuntimeEnvironment(
      {
        ...fixture.options,
        environment: { TALE_ORG_SESSION_CUTOVER_AT: cutoff },
      },
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(after.environment, 'compose')
        .TALE_ORG_SESSION_CUTOVER_AT,
    ).toBe(cutoff);
    expect(after.secrets === before.secrets).toBe(true);
    expect(after.regeneratedSecrets).toEqual(before.regeneratedSecrets);
  });
  test('declared reporting environment changes no persistent runtime identity or secret', async () => {
    const { fixture, legacy } = await create();
    const identity = {
      name: fixture.options.name,
      composeProject: fixture.options.composeProject,
      stateDirectory: fixture.options.stateDirectory,
    };
    const result = prepareRuntimeEnvironment(
      { ...fixture.options, environment: { SENTRY_ENVIRONMENT: 'example-pr' } },
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(result.environment, 'compose').SENTRY_ENVIRONMENT,
    ).toBe('example-pr');
    expect(result.secrets).toBe(legacy.secrets);
    expect(result.regeneratedSecrets).toEqual([]);
    expect({
      name: fixture.options.name,
      composeProject: fixture.options.composeProject,
      stateDirectory: fixture.options.stateDirectory,
    }).toEqual(identity);
    const fallback = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(fallback.environment, 'compose')
        .SENTRY_ENVIRONMENT,
    ).toBe(identity.name);
  });

  test('invalid explicit reporting environments are refused before rendering', async () => {
    const { fixture } = await create();
    for (const value of [
      '',
      'production label',
      'UPPER',
      'sample/pr',
      'x'.repeat(65),
      'sample-pr\n',
    ]) {
      expect(() =>
        prepareRuntimeEnvironment(
          { ...fixture.options, environment: { SENTRY_ENVIRONMENT: value } },
          fixture.revision,
          true,
        ),
      ).toThrow('reporting environment');
    }
  });

  test('fresh gateway passwords satisfy every required class even when entropy encodes without them', async () => {
    const fixture = runtimeFixture();
    fixtures.push(fixture);
    // Isolate the deterministic entropy source from Bun's process-wide module
    // mocks. The actual managed generator runs; only safe predicates leave it.
    const program = `
      import { mock } from 'bun:test';
      import * as crypto from 'node:crypto';
      mock.module('node:crypto', () => ({ ...crypto, randomBytes: size => Buffer.alloc(size) }));
      const { prepareRuntimeEnvironment, parseRuntimeEnvironment } = await import(${JSON.stringify(new URL('./runtime-env.ts', import.meta.url).href)});
      const result = prepareRuntimeEnvironment(${JSON.stringify(fixture.options)}, ${JSON.stringify(fixture.revision)}, false);
      const password = parseRuntimeEnvironment(result.secrets, 'secrets').SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD;
      console.log(JSON.stringify({
        upper: /[A-Z]/.test(password), lower: /[a-z]/.test(password),
        digit: /[0-9]/.test(password), special: /[^A-Za-z0-9]/.test(password),
        entropyPreserved: password.startsWith(Buffer.alloc(32).toString('base64url')),
        composeRoundTrip: parseRuntimeEnvironment(result.environment, 'compose').SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD === password,
      }));
    `;
    const child = Bun.spawn([process.execPath, '--eval', program], {
      cwd: fixture.directory,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
      upper: true,
      lower: true,
      digit: true,
      special: true,
      entropyPreserved: true,
      composeRoundTrip: true,
    });
  });

  test('preserves the exact stable secret file and every secret value', async () => {
    const { fixture, legacy } = await create();
    const result = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(result.secrets).toBe(legacy.secrets);
    expect(result.regeneratedSecrets).toEqual([]);
    const runtime = parseRuntimeEnvironment(result.environment, 'compose');
    for (const [key, value] of Object.entries(legacy.values)) {
      if (key !== 'TALE_BOOTSTRAP_PASSWORD') expect(runtime[key]).toBe(value);
    }
    expect(runtime.TALE_BOOTSTRAP_PASSWORD).toBeUndefined();
    expect(readBootstrapPassword(fixture.options.stateDirectory)).toBe(
      legacy.values.TALE_BOOTSTRAP_PASSWORD,
    );
  });

  test('retains an existing gateway password below the new bootstrap policy on every replay', async () => {
    const { fixture, legacy } = await create();
    const retained = 'LEGACYONLY';
    const secrets = legacy.secrets.replace(
      /^SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD=.*$/m,
      `SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD=${retained}`,
    );
    const environment = legacy.environment.replace(
      /^SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD=.*$/m,
      `SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD=${retained}`,
    );
    writeFileSync(join(fixture.options.stateDirectory, 'secrets.env'), secrets);
    writeFileSync(
      join(fixture.options.stateDirectory, 'src/.env'),
      environment,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = prepareRuntimeEnvironment(
        fixture.options,
        fixture.revision,
        true,
      );
      expect(result.secrets).toBe(secrets);
      expect(result.regeneratedSecrets).toEqual([]);
      expect(
        parseRuntimeEnvironment(result.environment, 'compose')
          .SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD,
      ).toBe(retained);
    }
  });

  test('allows only supported missing-key top-ups and never silently rotates core secrets', async () => {
    const { fixture, legacy } = await create();
    const secretPath = join(fixture.options.stateDirectory, 'secrets.env');
    const envPath = join(fixture.options.stateDirectory, 'src/.env');
    const removed = legacy.secrets.replace(/^SANDBOX_TOKEN=.*\n/m, '');
    writeFileSync(secretPath, removed);
    writeFileSync(
      envPath,
      legacy.environment.replace(/^SANDBOX_TOKEN=.*\n/m, ''),
    );
    const result = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(result.regeneratedSecrets).toEqual(['SANDBOX_TOKEN']);
    expect(result.secrets.startsWith(removed)).toBe(true);
    expect(parseRuntimeEnvironment(result.secrets, 'secrets').DB_PASSWORD).toBe(
      legacy.values.DB_PASSWORD,
    );
    writeFileSync(secretPath, removed.replace(/^DB_PASSWORD=.*\n/m, ''));
    writeFileSync(
      envPath,
      readFileSync(envPath, 'utf8').replace(/^DB_PASSWORD=.*\n/m, ''),
    );
    expect(() =>
      prepareRuntimeEnvironment(fixture.options, fixture.revision, true),
    ).toThrow('non-recoverable');
  });

  test('refuses conflicting stores and missing existing environment', async () => {
    const { fixture, legacy } = await create();
    const file = join(fixture.options.stateDirectory, 'src/.env');
    writeFileSync(
      file,
      legacy.environment.replace(/^DB_PASSWORD=.*$/m, 'DB_PASSWORD=changed'),
    );
    expect(() =>
      prepareRuntimeEnvironment(fixture.options, fixture.revision, true),
    ).toThrow('stores disagree');
    rmSync(file);
    expect(() =>
      prepareRuntimeEnvironment(fixture.options, fixture.revision, true),
    ).toThrow('missing');
  });

  test('round-trips literal monitoring values without interpolation or shell execution', async () => {
    const { fixture } = await create();
    const sentinel = join(fixture.directory, 'should-not-exist');
    const literal = `https://example.invalid/a?x=$HOME&y="quote"\n$(touch ${sentinel})`;
    const result = prepareRuntimeEnvironment(
      { ...fixture.options, environment: { SENTRY_DSN: literal } },
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(result.environment, 'compose').SENTRY_DSN,
    ).toBe(literal);
    expect(existsSync(sentinel)).toBe(false);
    expect(
      parseRuntimeEnvironment(
        "TEST='literal $HOME $(not-run)'\nQUOTE='a'\\''b'\n",
        'secrets',
      ),
    ).toEqual({ TEST: 'literal $HOME $(not-run)', QUOTE: "a'b" });
  });

  test('writes declared additional origins and removes them once the declaration is gone', async () => {
    const { fixture, legacy } = await create();
    const envPath = join(fixture.options.stateDirectory, 'src/.env');
    const declared = {
      ...fixture.options,
      additionalOrigins: [
        'https://desk.partner.example',
        'https://old.native.example',
      ],
    };
    const written = prepareRuntimeEnvironment(declared, fixture.revision, true);
    expect(
      parseRuntimeEnvironment(written.environment, 'compose')
        .ADDITIONAL_SITE_URLS,
    ).toBe('https://desk.partner.example,https://old.native.example');
    writeFileSync(envPath, written.environment);
    expect(
      prepareRuntimeEnvironment(declared, fixture.revision, true).environment,
    ).toBe(written.environment);
    const removed = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(removed.environment, 'compose')
        .ADDITIONAL_SITE_URLS,
    ).toBeUndefined();
    expect(removed.secrets).toBe(legacy.secrets);
  });

  test('an environment an older CLI wrote stays byte-for-byte without a declaration', async () => {
    const { fixture } = await create();
    const envPath = join(fixture.options.stateDirectory, 'src/.env');
    const first = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(first.environment).not.toContain('ADDITIONAL_SITE_URLS');
    writeFileSync(envPath, first.environment);
    expect(
      prepareRuntimeEnvironment(fixture.options, fixture.revision, true)
        .environment,
    ).toBe(first.environment);
    // An empty assignment already means none: neither refused nor rewritten.
    const empty = `${first.environment}ADDITIONAL_SITE_URLS=""\n`;
    writeFileSync(envPath, empty);
    expect(
      prepareRuntimeEnvironment(fixture.options, fixture.revision, true)
        .environment,
    ).toBe(empty);
  });

  test('writes declared organization creators and removes them once the declaration is gone', async () => {
    const { fixture } = await create();
    const envPath = join(fixture.options.stateDirectory, 'src/.env');
    const declared = {
      ...fixture.options,
      organizationCreators: [
        'ops@north-labs.example',
        'sam@north-labs.example',
      ],
    };
    const written = prepareRuntimeEnvironment(declared, fixture.revision, true);
    expect(
      parseRuntimeEnvironment(written.environment, 'compose')
        .TALE_ORGANIZATION_CREATORS,
    ).toBe('ops@north-labs.example,sam@north-labs.example');
    writeFileSync(envPath, written.environment);
    expect(
      prepareRuntimeEnvironment(declared, fixture.revision, true).environment,
    ).toBe(written.environment);
    const removed = prepareRuntimeEnvironment(
      fixture.options,
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(removed.environment, 'compose')
        .TALE_ORGANIZATION_CREATORS,
    ).toBeUndefined();
    // The declaration is the variable's only source: an `environment` entry
    // cannot set it behind the declaration's back.
    expect(() =>
      prepareRuntimeEnvironment(
        {
          ...fixture.options,
          environment: { TALE_ORGANIZATION_CREATORS: 'x@example.test' },
        },
        fixture.revision,
        true,
      ),
    ).toThrow('not permitted');
  });

  test('carries declared optional analytics configuration through the runtime environment', async () => {
    const { fixture } = await create();
    const analytics = {
      UMAMI_URL: 'https://metrics.example',
      UMAMI_WEBSITE_ID: '11111111-1111-4111-8111-111111111111',
      UMAMI_PROXY_TOKEN: 'synthetic-collector-token',
    };
    const result = prepareRuntimeEnvironment(
      { ...fixture.options, environment: analytics },
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(result.environment, 'compose'),
    ).toMatchObject(analytics);
    const disabled = prepareRuntimeEnvironment(
      { ...fixture.options, environment: { UMAMI_WEBSITE_ID: '' } },
      fixture.revision,
      true,
    );
    expect(
      parseRuntimeEnvironment(disabled.environment, 'compose').UMAMI_WEBSITE_ID,
    ).toBe('');
  });

  test.each([
    'A=first\nA=second\n',
    'A=$(false)\n',
    'A=`false`\n',
    'export A=value\n',
  ])('refuses unsafe or ambiguous legacy syntax: %s', (text) => {
    expect(() => parseRuntimeEnvironment(text, 'secrets')).toThrow();
  });

  test.each(['SAFE\n', 'SAFE\r', 'SAFE\0', 'SAFE\u2028'])(
    'rejects control characters in environment names',
    async (key) => {
      const { fixture } = await create();
      expect(() =>
        prepareRuntimeEnvironment(
          { ...fixture.options, environment: { [key]: 'literal' } },
          fixture.revision,
          true,
        ),
      ).toThrow('override');
    },
  );

  test.each([
    'VERSION',
    'COMPOSE_PROJECT_NAME',
    'DATABASE_URL',
    'PLATFORM_SHARED_CONFIG',
    'SANDBOX_RUNTIME_IMAGE',
    'DB_PASSWORD',
    'ADDITIONAL_SITE_URLS',
  ])('does not accept %s through runtime overrides', async (key) => {
    const { fixture } = await create();
    expect(() =>
      prepareRuntimeEnvironment(
        { ...fixture.options, environment: { [key]: 'wrong' } },
        fixture.revision,
        true,
      ),
    ).toThrow('override');
  });
});

describe('the managed environment file keeps what no shape owns', () => {
  const absent = (text: string, name: string) =>
    expect(parseRuntimeEnvironment(text, 'compose')).not.toHaveProperty(name);
  async function environment(
    previous: Record<string, string>,
    declared: Record<string, string>,
    shape: SandboxShape,
  ) {
    const fixture = runtimeFixture();
    fixtures.push(fixture);
    const root = realpathSync(fixture.directory);
    const options = {
      ...fixture.options,
      stateDirectory: join(root, 'state'),
      environment: declared,
    };
    mkdirSync(join(options.stateDirectory, 'src'), { recursive: true });
    const first = prepareRuntimeEnvironment(
      { ...options, environment: previous },
      fixture.revision,
      false,
      true,
      'docker',
    );
    writeFileSync(join(options.stateDirectory, 'secrets.env'), first.secrets);
    writeFileSync(join(options.stateDirectory, 'src/.env'), first.environment);
    return {
      first,
      second: prepareRuntimeEnvironment(
        options,
        fixture.revision,
        true,
        true,
        shape,
      ),
    };
  }

  test('leaves the spawner address to the compose file, also after an apply that wrote one', async () => {
    const fixture = runtimeFixture();
    fixtures.push(fixture);
    const options = {
      ...fixture.options,
      stateDirectory: join(realpathSync(fixture.directory), 'state'),
    };
    mkdirSync(join(options.stateDirectory, 'src'), { recursive: true });
    const first = prepareRuntimeEnvironment(
      options,
      fixture.revision,
      false,
      true,
      'docker',
    );
    absent(first.environment, 'SANDBOX_URL');
    writeFileSync(join(options.stateDirectory, 'secrets.env'), first.secrets);
    writeFileSync(
      join(options.stateDirectory, 'src/.env'),
      `${first.environment}SANDBOX_URL='http://sandbox:8003'\n`,
    );
    const second = prepareRuntimeEnvironment(
      options,
      fixture.revision,
      true,
      true,
      'docker',
    );
    absent(second.environment, 'SANDBOX_URL');
  });

  test('keeps the Docker declarations byte for byte under the Docker shape', async () => {
    const declared = {
      SANDBOX_BACKEND: 'docker',
      SANDBOX_RUNTIME: 'sysbox',
      SANDBOX_INCUS_ENDPOINT: 'https://10.200.60.2:8443',
    };
    const { first, second } = await environment(declared, declared, 'docker');
    expect(second.environment).toBe(first.environment);
    expect(
      parseRuntimeEnvironment(second.environment, 'compose'),
    ).toMatchObject(declared);
  });

  test('drops the Incus variables an earlier declaration left once the Docker shape no longer declares them', async () => {
    const earlier = {
      SANDBOX_BACKEND: ' incus ',
      SANDBOX_INCUS_ENDPOINT: 'https://10.200.60.2:8443',
      SANDBOX_INCUS_IMAGE: 'tale-sandbox-runtime-0',
      SANDBOX_RUNTIME: 'sysbox',
    };
    const { second } = await environment(earlier, {}, 'docker');
    for (const name of [
      'SANDBOX_BACKEND',
      'SANDBOX_INCUS_ENDPOINT',
      'SANDBOX_INCUS_IMAGE',
    ])
      absent(second.environment, name);
    // Not an Incus name: the Docker shape keeps it.
    expect(
      parseRuntimeEnvironment(second.environment, 'compose'),
    ).toMatchObject({
      SANDBOX_RUNTIME: 'sysbox',
    });
  });

  test('keeps a Docker backend and a declared Incus variable under the Docker shape', async () => {
    const { second } = await environment(
      { SANDBOX_BACKEND: 'docker', SANDBOX_INCUS_ENDPOINT: 'https://10.0.0.1' },
      { SANDBOX_BACKEND: 'docker', SANDBOX_INCUS_ENDPOINT: 'https://10.0.0.2' },
      'docker',
    );
    expect(
      parseRuntimeEnvironment(second.environment, 'compose'),
    ).toMatchObject({
      SANDBOX_BACKEND: 'docker',
      SANDBOX_INCUS_ENDPOINT: 'https://10.0.0.2',
    });
  });

  test('drops the ten variables the Incus shape sets itself and keeps the other declarations', async () => {
    const earlier = Object.fromEntries(
      SANDBOX_OWNED_VARIABLES.map((name) => [name, 'earlier']),
    );
    const { second } = await environment(
      { ...earlier, SANDBOX_MAX_SESSIONS: '32' },
      { SANDBOX_MAX_SESSIONS: '64', SANDBOX_INCUS_PROJECT: 'example' },
      'incus',
    );
    for (const name of SANDBOX_OWNED_VARIABLES)
      absent(second.environment, name);
    expect(
      parseRuntimeEnvironment(second.environment, 'compose'),
    ).toMatchObject({
      SANDBOX_MAX_SESSIONS: '64',
      SANDBOX_INCUS_PROJECT: 'example',
    });
  });
});
