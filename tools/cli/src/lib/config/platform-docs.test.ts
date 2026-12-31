import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import picomatch from 'picomatch';
import ts from 'typescript';
import { parse } from 'yaml';
import { z } from 'zod';

import { resolveSignIn } from '../deployment/identity-selection';
import {
  deploymentSpecSchema,
  resolveDeploymentSpec,
} from '../deployment/model';
import {
  REPOSITORY_RUNTIME_SOURCE,
  SPAWNER_CONFIG_SOURCE,
} from '../deployment/runtime-test-helper';
import { parsePlatformConfiguration } from './platform-model';

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const CLI_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const LOCALES = ['en', 'de', 'fr'];
/** Outside files read by the CI, cache, candidate and performance suites. */
const CHECKED_CI_FILES = [
  '.gitattributes',
  '.github/release-candidate-contract.json',
  'services/platform/tests/integration/container-image-test.ts',
  'services/platform/tests/integration/lib/docker.ts',
  'services/platform/tests/integration/lib/exec.ts',
  'services/platform/tests/integration/lib/log.ts',
  'services/platform/tests/integration/static-site-test.ts',
  'turbo.json',
  'package.json',
  'services/web/turbo.json',
  'services/docs/turbo.json',
  'services/ui-docs/turbo.json',
  'services/web/playwright.config.ts',
  'services/docs/playwright.config.ts',
  'services/session-manager/playwright.config.ts',
  'services/platform/vitest.ui.config.ts',
  '.github/actions/setup-turbo/action.yml',
  'services/platform/vitest.config.ts',
  'services/platform/postcss.config.mjs',
  'packages/ui/src/testing/shared-workers.ts',
  'packages/ui/src/testing/worker-heap.ts',
  'packages/ui/src/vite/yaml.ts',
  'packages/ui/src/testing/reloaded-packages.ts',
  'packages/ui/vitest.config.ts',
  // `isolated-tests.test.ts` holds the nightly run to every configuration.
  'services/web/vitest.config.ts',
  'services/session-manager/vitest.ui.config.ts',
  '.forgejo/workflows/isolated-tests.yml',
  'services/platform/playwright.config.ts',
  'packages/e2e/src/config.ts',
  ...readdirSync(resolve(REPO_ROOT, 'services'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `services/${entry.name}/Dockerfile`)
    .filter((file) => existsSync(resolve(REPO_ROOT, file))),
  '.github/workflows/build.yml',
  '.github/workflows/checks.yml',
  '.github/workflows/commitlint.yml',
  '.github/workflows/e2e.yml',
  '.github/workflows/release-candidate-receipt.yml',
  '.github/workflows/release-candidate-source.yml',
  '.github/workflows/sandbox-incus-e2e.yml',
  '.github/workflows/sast.yml',
  '.github/workflows/security.yml',
  '.github/workflows/release-tag.yml',
  '.github/actions/setup-cli/action.yml',
  '.github/scripts/pull-ci-images.sh',
  'renovate.json',
  'tools/plop/templates/service/docker/Dockerfile.hbs',
  'tools/plop/templates/service/react/Dockerfile.hbs',
  '.dockerignore',
  'services/platform/tests/integration/container-web-test.ts',
  'services/platform/tests/integration/container-docs-test.ts',
  'services/platform/tests/integration/container-ui-docs-test.ts',
  'services/platform/tests/integration/container-session-manager-test.ts',
  'services/platform/turbo.json',
  // `deployment-ci.test.ts` runs the job that takes its checksum.
  'services/platform/backend/integration-check.ts',
  // `ci-ready-workflows.test.ts` follows the imports of the Incus client.
  'packages/incus/src/client.ts',
  // `cli-workflow.test.ts` reads the command suites as text.
  'tools/cli/tests/deployment.test.ts',
];
/**
 * The files `compose/services/compose-parity.test.ts` holds the CLI's
 * generators against, from the repo root: the runtime source, the images'
 * entrypoints and Dockerfiles, and the workflows that build and release them.
 */
const PARITY_FILES = [
  'services/platform/tests/integration/lib/document-tools.ts',
  'services/platform/tests/integration/fixtures/document-tools/workbook.xls',
  'services/platform/tests/integration/fixtures/document-tools/workbook.xlsx',
  'services/sandbox-runtime/document-python-requirements.txt',
  'services/sandbox-runtime/document-node/package.json',
  'services/sandbox-runtime/document-node/package-lock.json',
  '.github/scripts/pull-ci-images.sh',
  '.github/workflows/build.yml',
  '.github/workflows/cli.yml',
  '.github/workflows/release.yml',
  'compose.yml',
  'compose.web.yml',
  'compose.docs.yml',
  'compose.ui-docs.yml',
  'compose.session-manager.yml',
  'services/proxy/Caddyfile',
  'services/proxy/docker-entrypoint.sh',
  'services/platform/Dockerfile',
  'services/platform/docker-entrypoint.sh',
  'services/platform/env.sh',
  'services/db/Dockerfile',
  'services/sandbox-egress/Dockerfile',
  'services/sandbox-egress/docker-entrypoint.sh',
  'services/proxy/Caddyfile.switch',
];

/** Read by `scripts/oci-image-metadata.test.ts` beside every Dockerfile. */
const IMAGE_METADATA_FILES = ['patches/dumb-init/maxsig-64.patch'];

/** Read by `runtime/incus/contract/contract.test.ts`: the sandbox zone an
 * operator makes, which the node contract's zone rules must match. */
const OPERATOR_BLOCK_FILES = [
  'services/sandbox/e2e/incus/operator-block.ts',
  'services/sandbox/docs/incus.md',
];

/** Read by publish-package.test.ts: publication inputs and both workflows. */
const PACKAGE_PUBLICATION_FILES = [
  'scripts/publish-package.ts',
  'LICENSE',
  'packages/ui/package.json',
  'packages/ui/README.md',
  'packages/marketing-ui/package.json',
  'packages/marketing-ui/README.md',
  '.github/workflows/publish-packages.yml',
  '.github/workflows/release.yml',
];

/** The slice of `turbo run --dry=json` this suite reads. */
const dryRunSchema = z.object({
  tasks: z.array(
    z.object({
      taskId: z.string(),
      directory: z.string(),
      dependencies: z.array(z.string()),
      inputs: z.record(z.string(), z.string()),
      resolvedTaskDefinition: z.object({
        cache: z.boolean(),
        outputs: z.array(z.string()),
      }),
    }),
  ),
});
type DryRun = z.infer<typeof dryRunSchema>;
let dryRun: DryRun | undefined;

function cliDryRun(): DryRun {
  if (dryRun) return dryRun;
  // `bun x`, not a `bunx` shim: the CLI workflow runs this suite on Windows.
  const run = Bun.spawnSync(
    [
      process.execPath,
      'x',
      'turbo',
      'run',
      'lint',
      'typecheck',
      'test',
      'test:ci',
      'build',
      'generate',
      '--filter=@tale/cli',
      '--dry=json',
      '--cache=local:,remote:',
    ],
    { cwd: REPO_ROOT },
  );
  if (run.exitCode !== 0) {
    throw new Error(
      `turbo --dry=json exited ${run.exitCode}: ${run.stderr.toString()}`,
    );
  }
  const stdout = run.stdout.toString();
  const start = stdout.indexOf('{');
  if (start === -1) {
    throw new Error(`turbo --dry=json printed no JSON: ${stdout}`);
  }
  dryRun = dryRunSchema.parse(JSON.parse(stdout.slice(start)));
  return dryRun;
}

/** Modules reached by the compiler from every CLI source, including tests.
 * Use the same parser/resolver as the integration-scope guard; the ignored
 * generated module is checked through the generator's source trees below. */
function cliModuleGraph(): { files: Set<string>; unresolved: string[] } {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    resolve(CLI_ROOT, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        );
      },
    },
  );
  if (!parsed) throw new Error('tools/cli/tsconfig.json did not parse');
  const files = new Set<string>();
  const unresolved: string[] = [];
  const queue = parsed.fileNames.map((file) => resolve(file));
  while (queue.length > 0) {
    const file = queue.pop();
    if (
      file === undefined ||
      files.has(file) ||
      file.startsWith(resolve(CLI_ROOT, 'src/generated') + sep)
    )
      continue;
    files.add(file);
    if (file.endsWith('.json')) continue;
    for (const { fileName } of ts.preProcessFile(
      readFileSync(file, 'utf8'),
      true,
      true,
    ).importedFiles) {
      const resolved = ts.resolveModuleName(
        fileName,
        file,
        parsed.options,
        ts.sys,
      ).resolvedModule?.resolvedFileName;
      if (resolved === undefined) {
        if (
          fileName.startsWith('.') ||
          fileName.startsWith('@/') ||
          fileName.startsWith('@tale/')
        )
          unresolved.push(`${relative(REPO_ROOT, file)}: ${fileName}`);
        continue;
      }
      // TypeScript normalizes paths to `/` even on Windows. Compare every
      // module with the native paths used by Turbo inputs and repo roots.
      const nativeResolved = resolve(resolved);
      if (
        nativeResolved.split(sep).includes('node_modules') ||
        /\.d\.[cm]?ts$/.test(nativeResolved) ||
        !nativeResolved.startsWith(resolve(REPO_ROOT) + sep)
      )
        continue;
      queue.push(nativeResolved);
    }
  }
  return { files, unresolved };
}

/** Source trees read as strings by generate-embedded.ts, rather than imports,
 * without what it skips: it embeds no test, so an edit to one changes nothing.
 * Read their actual string literals so a newly embedded tree joins this proof. */
function generatedSourceFiles(): string[] {
  const generator = resolve(CLI_ROOT, 'scripts/generate-embedded.ts');
  const source = ts.createSourceFile(
    generator,
    readFileSync(generator, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const roots: string[] = [];
  const skipped: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) && /^(?:services|configs)\//.test(node.text))
      roots.push(node.text);
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'SKIP_EXTENSIONS' &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    )
      for (const element of node.initializer.elements)
        if (ts.isStringLiteral(element)) skipped.push(element.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(roots).toHaveLength(4);
  expect(skipped).toContain('.test.ts');
  const result = Bun.spawnSync(['git', 'ls-files', '-z', '--', ...roots], {
    cwd: REPO_ROOT,
  });
  if (result.exitCode !== 0)
    throw new Error(`git ls-files exited ${result.exitCode}`);
  return result.stdout
    .toString()
    .split('\0')
    .filter(Boolean)
    .filter((file) => !skipped.some((extension) => file.endsWith(extension)))
    .map((file) => resolve(REPO_ROOT, file));
}

/** A consumer hashes both its own files and every dependency's inputs. */
function effectiveInputs(taskId: string): Set<string> {
  const tasks = new Map(cliDryRun().tasks.map((task) => [task.taskId, task]));
  const files = new Set<string>();
  const visited = new Set<string>();
  const queue = [taskId];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || visited.has(id)) continue;
    visited.add(id);
    const task = tasks.get(id);
    if (!task) throw new Error(`Turbo did not describe ${id}`);
    for (const input of Object.keys(task.inputs))
      files.add(resolve(REPO_ROOT, task.directory, input));
    queue.push(...task.dependencies);
  }
  return files;
}

/** The install page this suite parses, in the repo-root docs tree. */
function installPage(locale: string): string {
  return resolve(
    REPO_ROOT,
    'docs',
    locale,
    'self-hosted/install/cli-install.md',
  );
}

/** Published operator examples are executable declarations, including files
 * checked out with Windows line endings. No target credentials are needed. */
describe('documented general platform configuration', () => {
  test('CLI README tools example names one native agent and valid grants', () => {
    const source = readFileSync(resolve(CLI_ROOT, 'README.md'), 'utf8');
    const example = [
      ...source.matchAll(/```json[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g),
    ]
      .map((match) => JSON.parse(match[1]))
      .find((value) =>
        value.resources?.some(
          (resource: { kind?: string }) => resource.kind === 'agent-tools',
        ),
      );
    const parsed = parsePlatformConfiguration(example);
    expect(parsed.resources).toEqual([
      {
        kind: 'agent-tools',
        config: {
          projectId: '11111111-1111-4111-8111-111111111111',
          agentId: '22222222-2222-4222-8222-222222222222',
          tools: ['task_find', 'task_get', 'task_review'],
        },
      },
    ]);
  });
  for (const locale of LOCALES) {
    for (const newline of ['\n', '\r\n']) {
      test(`${locale} JSON examples with ${JSON.stringify(newline)}`, () => {
        const source = readFileSync(installPage(locale), 'utf8').replace(
          /\r?\n/g,
          newline,
        );
        const examples = [
          ...source.matchAll(/```json[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g),
        ].map((match) => JSON.parse(match[1]));
        const ordinary = examples.find((example) => example.resources);
        const managed = examples.find((example) => example.configuration);
        expect(parsePlatformConfiguration(ordinary).resources).toHaveLength(2);
        const spec = deploymentSpecSchema.parse({
          schemaVersion: 1,
          name: 'example',
          stateDirectory: resolve(tmpdir(), 'tale-example'),
          composeProject: 'tale',
          runtime: { revision: 'a'.repeat(40) },
          origin: 'https://native.example.invalid',
          tlsMode: 'external',
          identity: {
            email: 'operator@example.invalid',
            slug: 'example',
            name: 'Example',
            ssoEnabled: false,
          },
          ...managed,
        });
        expect(
          spec.configuration?.resources.map((resource) => resource.kind),
        ).toEqual(['provider', 'provider-credential']);
        // The Incus sandbox example is a declaration this CLI resolves.
        expect(
          resolveDeploymentSpec(
            {
              schemaVersion: 1,
              name: 'example',
              stateDirectory: resolve(tmpdir(), 'tale-example'),
              composeProject: 'tale',
              runtime: { revision: 'a'.repeat(40) },
              origin: 'https://native.example.invalid',
              tlsMode: 'external',
              ...examples.find((example) => example.sandbox),
            },
            { TALE_SANDBOX_EGRESS_PROXY: 'http://10.200.40.10:3128' },
          ).sandbox,
        ).toEqual({
          backend: 'incus',
          address: '10.200.50.2',
          egressProxy: 'http://10.200.40.10:3128',
        });
        // The fleet example parses as the declaration it teaches: a created
        // project, secret, agent with its model, and standing task.
        const fleet = examples.find((example) =>
          example.resources?.some(
            (resource: { kind?: string }) => resource.kind === 'project-agent',
          ),
        );
        expect(
          parsePlatformConfiguration(fleet).resources.map(
            (resource) => resource.kind,
          ),
        ).toEqual([
          'project',
          'agent-secret',
          'project-agent',
          'agent-model',
          'task',
        ]);
      });
    }
  }
});

/** The OpenID Connect sign-in examples of the install guide, in every language,
 * are declarations this CLI accepts, and the one that serves two providers
 * selects the block its destination's environment resolves. */
describe('documented OpenID Connect sign-in', () => {
  const NAMES = [
    'EXAMPLE_ENTRA_TENANT_ID',
    'EXAMPLE_ENTRA_CLIENT_ID',
    'EXAMPLE_ENTRA_CLIENT_SECRET',
    'EXAMPLE_OIDC_ISSUER',
    'EXAMPLE_OIDC_CLIENT_ID',
    'EXAMPLE_OIDC_CLIENT_SECRET',
  ];
  const declaration = (identity: Record<string, unknown>) =>
    deploymentSpecSchema.parse({
      schemaVersion: 1,
      name: 'example',
      stateDirectory: resolve(tmpdir(), 'tale-example'),
      composeProject: 'tale',
      runtime: { revision: 'a'.repeat(40) },
      origin: 'https://native.example.invalid',
      tlsMode: 'external',
      identity: {
        email: 'operator@example.invalid',
        slug: 'example',
        name: 'Example',
        ...identity,
      },
    });
  for (const locale of LOCALES) {
    test(`${locale} examples parse and select a block by the environment`, () => {
      const examples = [
        ...readFileSync(installPage(locale), 'utf8').matchAll(
          /```json[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g,
        ),
      ].map((match) => JSON.parse(match[1]));
      const declared = examples.filter((example) => example.identity?.oidc);
      // One provider alone, then both for a declaration that serves two hosts.
      expect(declared).toHaveLength(2);
      const [single, both] = declared.map(
        (example) => declaration(example.identity).identity,
      );
      if (!single || !both) throw new Error('the examples declare no identity');
      expect(single.oidc?.issuer).toBe('https://id.example.org');
      expect(single.oidc?.trustEmail).toBe(true);
      expect(single.tenantId).toBeUndefined();
      const saved = Object.fromEntries(
        NAMES.map((name) => [name, process.env[name]]),
      );
      try {
        for (const name of NAMES) delete process.env[name];
        Object.assign(process.env, {
          EXAMPLE_OIDC_ISSUER: 'https://id.example.org',
          EXAMPLE_OIDC_CLIENT_ID: 'client',
          EXAMPLE_OIDC_CLIENT_SECRET: 'secret',
        });
        expect(Object.keys(resolveSignIn(both).oidc ?? {})).toContain('issuer');
        for (const name of NAMES) delete process.env[name];
        Object.assign(process.env, {
          EXAMPLE_ENTRA_TENANT_ID: '11111111-1111-4111-8111-111111111111',
          EXAMPLE_ENTRA_CLIENT_ID: 'client',
          EXAMPLE_ENTRA_CLIENT_SECRET: 'secret',
        });
        expect(resolveSignIn(both).tenantId).toBe(
          '11111111-1111-4111-8111-111111111111',
        );
      } finally {
        for (const name of NAMES)
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
      }
    });
  }
});
/** The pages sit outside this workspace, which is all turbo hashes by default:
 * without them as `test` inputs (`tools/cli/turbo.json`) a docs-only edit
 * replays this suite's cached verdict instead of parsing the new examples.
 * The CI files `scripts/deployment-ci.test.ts` and the candidate graph suite
 * check sit outside it too: an edit to a workflow or the setup action alone
 * must re-run those suites, the lane `test:ci`.
 * So do the files the compose parity suite reads and the release's own runtime
 * source the runtime suites prepare: an edit to `compose.yml` alone must not
 * replay a verdict that says this CLI accepts it. The spawner modules the
 * sandbox cross-check suite runs are inputs for the same reason. */
test('turbo re-runs the suites when an install page or another outside file they read changes', () => {
  const inputsOf = (task: string) =>
    new Set(
      Object.keys(
        cliDryRun().tasks.find((entry) => entry.taskId === `@tale/cli#${task}`)
          ?.inputs ?? {},
      ),
    );
  // Turbo keys inputs by `/`-separated paths relative to the workspace.
  const toKey = (file: string) => relative(CLI_ROOT, file).split(sep).join('/');
  // `$TURBO_DEFAULT$` stays in the list, or the suite's own sources drop out.
  // Probe this file: turbo hashes `package.json` and `turbo.json` either way.
  const self = toKey(fileURLToPath(import.meta.url));
  expect(
    inputsOf('test').has(self),
    `@tale/cli#test does not hash ${self}`,
  ).toBe(true);
  const read = {
    test: [
      ...LOCALES.map((locale) => installPage(locale)),
      ...PARITY_FILES,
      ...OPERATOR_BLOCK_FILES,
      ...REPOSITORY_RUNTIME_SOURCE,
      ...SPAWNER_CONFIG_SOURCE,
    ],
    'test:ci': [
      ...CHECKED_CI_FILES,
      'scripts/install-cli.sh',
      'scripts/install-cli.ps1',
      ...IMAGE_METADATA_FILES,
      ...PACKAGE_PUBLICATION_FILES,
    ],
  };
  const unhashed = Object.entries(read).flatMap(([task, files]) => {
    const inputs = inputsOf(task);
    return [...new Set(files)]
      .map((path) => toKey(resolve(REPO_ROOT, path)))
      .filter((file) => !inputs.has(file))
      .map((file) => `${task}: ${file}`);
  });
  expect(unhashed).toEqual([]);
});

test('native CLI scopes cover every imported platform backend module', () => {
  const graph = cliModuleGraph();
  expect(graph.unresolved).toEqual([]);
  const filters = z
    .object({ cli: z.array(z.string()).min(1) })
    .parse(
      parse(readFileSync(resolve(REPO_ROOT, '.github/ci-scope.yml'), 'utf8')),
    );
  const workflow = z
    .object({
      on: z.object({ push: z.object({ paths: z.array(z.string()).min(1) }) }),
    })
    .parse(
      parse(
        readFileSync(resolve(REPO_ROOT, '.github/workflows/cli.yml'), 'utf8'),
      ),
    );
  const backend = [...graph.files]
    .map((file) => relative(REPO_ROOT, file).split(sep).join('/'))
    .filter((file) => file.startsWith('services/platform/backend/'));
  expect(backend.length).toBeGreaterThan(20);
  for (const [name, patterns] of [
    ['PR', filters.cli],
    ['push', workflow.on.push.paths],
  ] as const) {
    const matches = picomatch(patterns, { dot: true });
    expect(
      backend.filter((file) => !matches(file)).sort(),
      `${name}: imported backend changes must run native CLI validation`,
    ).toEqual([]);
  }
});

test('cached CLI checks hash every imported module and generated source tree', () => {
  const graph = cliModuleGraph();
  expect(graph.unresolved).toEqual([]);
  expect(graph.files.size).toBeGreaterThan(400);
  for (const file of [
    '.github/release-candidate-contract.json',
    'tools/cli/scripts/release-candidate-contract.ts',
    'services/platform/backend/auth/oidc.ts',
    'services/platform/backend/domains/two_factor/service.ts',
    'services/platform/backend/core/automations/pack_zip.ts',
    'services/platform/lib/shared/schemas/password.ts',
    'packages/shared/src/schemas/skills.ts',
  ])
    expect(graph.files).toContain(resolve(REPO_ROOT, file));
  const generated = generatedSourceFiles();
  expect(generated.length).toBeGreaterThan(200);
  for (const name of ['lint', 'typecheck', 'test']) {
    const inputs = effectiveInputs(`@tale/cli#${name}`);
    // The suites run without the types: scripts/ci-cache-optimization.test.ts
    // holds their inputs to the modules they load.
    expect(
      [...(name === 'test' ? [] : graph.files), ...generated]
        .filter((file) => !inputs.has(file))
        .map((file) => relative(REPO_ROOT, file).split(sep).join('/'))
        .sort(),
      `@tale/cli#${name}: add uncovered source files to CLI transit inputs`,
    ).toEqual([]);
  }
});

test('Git-stamped CLI generation and builds always record the current checkout', () => {
  for (const [name, output] of [
    ['generate', 'src/generated/**'],
    ['build', 'dist/**'],
  ]) {
    const task = cliDryRun().tasks.find(
      (entry) => entry.taskId === `@tale/cli#${name}`,
    );
    expect(task?.resolvedTaskDefinition.cache, name).toBe(false);
    expect(task?.resolvedTaskDefinition.outputs, name).toContain(output);
  }
});

/** A workspace `inputs` list replaces the root task's instead of adding to it;
 * `$TURBO_EXTENDS$` keeps the root's, `$TURBO_DEFAULT$` the workspace's own. */
test('outside input lists keep the root inputs and the workspace sources', () => {
  const { tasks } = z
    .object({
      tasks: z.record(
        z.string(),
        z.object({ inputs: z.array(z.string()).optional() }),
      ),
    })
    .parse(JSON.parse(readFileSync(resolve(CLI_ROOT, 'turbo.json'), 'utf8')));
  for (const name of ['test', 'transit'])
    expect(tasks[name]?.inputs?.slice(0, 2), name).toEqual([
      '$TURBO_EXTENDS$',
      '$TURBO_DEFAULT$',
    ]);
});
