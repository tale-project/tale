// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Scanner } from '@tailwindcss/oxide';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { findRepoSystemConfigRoot } from '../../lib/shared/config/system-root';
import { ENSURE_SANDBOX_RUNTIME_SCRIPT } from '../../scripts/dev-sandbox-runtime';
import { LANES } from '../../scripts/test';
import { vitestProjects } from '../utils/vitest-projects';

/**
 * Turbo replays a task's last verdict while the files it hashes stand still.
 * Its hash therefore has to hold every file the task can read, or an edit to a
 * missing one replays a green that nobody earned; and nothing else, or an edit
 * that changes nothing costs a run. `services/platform/turbo.json` says what
 * each task hashes. This guard asks Turbo itself (`--dry=json`) and compares
 * that with what the tasks read:
 *
 * - **Imports are followed.** The files of a suite are Vitest's own list, the
 *   bundle's are its entry and its build scripts. Every module they reach, in
 *   this workspace or another, must be hashed. A type-only import counts for
 *   `lint` and `typecheck`, which type what they import, and for no other task:
 *   it is gone before the code runs.
 * - **Files read as text cannot be followed.** `OUTSIDE_READS` lists those
 *   outside this workspace, with the task and who reads them. A suite that
 *   starts reading another one adds it there and to `turbo.json`.
 *
 * To prove a list from scratch, run the task in a copy of the repository that
 * holds only what Turbo hashes for it: what it misses fails there.
 */

const PLATFORM_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const REPO_ROOT = path.resolve(PLATFORM_ROOT, '../..');

/** Component suites: jsdom under a config of its own, and Chromium. */
const COMPONENT_SUITES = ['test:ui', 'test:browser'] as const;
const STATIC_TASKS = ['lint', 'typecheck'] as const;
const TASKS = [
  ...Object.values(LANES),
  ...COMPONENT_SUITES,
  ...STATIC_TASKS,
  'configs:validate',
  'build',
] as const;
type TaskName = (typeof TASKS)[number];

/**
 * Tasks that name every input instead of starting from the whole workspace.
 * Nothing the import walk below does not reach may be missing from them, so a
 * task joins this list together with a case that proves it. `backend-surface`
 * runs nothing: the component suites that depend on it prove its list.
 */
const EXACT_LISTS: readonly string[] = [
  'test:image',
  'test:pii',
  'configs:validate',
  'build',
  'backend-surface',
];

/** Run by a component suite, not imported: it starts Node with the backend's loader. */
const BACKEND_LOADER = 'services/platform/backend/node-loader.mjs';

function toRepoPath(absolute: string): string {
  return path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
}

/**
 * Every repo path outside the workspace a task reads as text, the task, and who
 * reads it. Modules a suite imports are followed instead.
 */
const OUTSIDE_READS: { path: string; task: TaskName; readers: string }[] = [
  {
    path: '.env.example',
    task: 'test:guards',
    readers: 'tests/guards/env-example-scope.guard.test.ts',
  },
  {
    // The Integration scope job's path filter, held to the harness's imports.
    path: '.github/workflows/checks.yml',
    task: 'test:guards',
    readers: 'tests/guards/integration-scope.guard.test.ts',
  },
  {
    path: 'compose.yml',
    task: 'test',
    readers: 'scripts/dev-sandbox-runtime.test.ts',
  },
  {
    path: 'compose.dev.yml',
    task: 'test',
    readers: 'scripts/dev-secrets.test.ts',
  },
  {
    // What production images leave out.
    path: '.dockerignore',
    task: 'test:guards',
    readers: 'tests/guards/automation-legacy-fixture.test.ts',
  },
  {
    // The Tale skill names the repository's own license.
    path: 'LICENSE',
    task: 'test',
    readers: 'lib/mcp/skill.test.ts',
  },
  {
    // Every complete automation the English docs show is analysed, and those of
    // the user docs are part of the shipped corpus.
    path: 'docs/en',
    task: 'test:guards',
    readers:
      'lib/engine/core/analysis/corpus.test.ts and the suites over lib/engine/selftest/corpus.ts',
  },
  {
    path: 'configs/platform/custom',
    task: 'test',
    readers:
      'lib/automations/packs.test.ts and the document skill suites in lib/shared/config/',
  },
  {
    path: 'configs/platform/custom',
    task: 'test:guards',
    readers:
      'the shipped automation corpus (lib/engine/selftest/corpus.ts) and the guards over the shipped packs',
  },
  {
    path: 'configs/platform/system',
    task: 'test',
    readers:
      'the shipped connector, model, provider, harness and PII catalog suites',
  },
  {
    // The MCP endpoint guide, which tables every tool under its group.
    path: 'docs/*/develop/mcp-endpoint.md',
    task: 'test:guards',
    readers: 'lib/mcp/endpoint-docs.test.ts',
  },
  {
    path: 'docs/*/develop/mcp-settings.md',
    task: 'test:guards',
    readers: 'lib/mcp/settings-docs.test.ts',
  },
  {
    // The connector guides, which table the catalog the picker offers and
    // name the connectors whose credentials carry an instance URL.
    path: 'docs/*/platform/admin/connectors.md',
    task: 'test:guards',
    readers: 'backend/core/connector_credentials/catalog_docs.test.ts',
  },
  {
    path: 'docs/*/platform/connectors/overview.md',
    task: 'test:guards',
    readers: 'backend/core/connector_credentials/catalog_docs.test.ts',
  },
  {
    // The user docs' task page, which states the task caps in each locale.
    path: 'docs/*/platform/projects/tasks.md',
    task: 'test:guards',
    readers: 'backend/core/tasks/limits_docs.test.ts',
  },
  {
    // The Docs page a domain spec links: the guard holds each link to a page
    // that exists, so a page that moves must turn its verdict.
    path: 'docs/en/platform',
    task: 'test:guards',
    readers: 'tests/guards/domain-specs.guard.test.ts',
  },
  {
    path: 'services/web/app/content/product-screenshots.ts',
    task: 'test',
    readers:
      'tests/docs-screenshots/manifest.test.ts selects native marketing capture readiness',
  },
  {
    // The environment references, which must name OUTBOUND_PROXY_URLS and
    // state the rules of the two authenticator name settings.
    path: 'docs/*/self-hosted/configuration/environment-reference.md',
    task: 'test:guards',
    readers:
      'tests/guards/outbound-proxies.guard.test.ts and lib/shared/authenticator-name-docs.test.ts',
  },
  {
    path: 'knip.config.ts',
    task: 'test:guards',
    readers: 'tests/guards/frontend-entry-discovery.guard.test.ts',
  },
  {
    // Run through bun, not imported: the root `prepare`, which the pruner's
    // production install runs with HUSKY=0.
    path: 'package.json',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    path: 'packages/shared/src/automation-name.ts',
    task: 'test',
    readers: 'lib/engine/selftest/purity.test.ts scans the extracted grammar',
  },
  {
    path: 'packages/shared/src/utils/stable-stringify.ts',
    task: 'test',
    readers: 'lib/engine/selftest/purity.test.ts scans the stable serializer',
  },
  {
    // Not read as text: the suite runs the postgres.js these patches change
    // (the root `patchedDependencies`), so a patch edit alone must re-run it.
    path: 'patches',
    task: 'test',
    readers: 'backend/db/connection-loss.test.ts',
  },
  {
    // Read as text, not imported: the guard that holds the accent palette's
    // `THEME_BACKGROUND` to the stylesheet's `--background`.
    path: 'packages/ui/src/globals.css',
    task: 'test',
    readers: 'lib/utils/color.test.ts',
  },
  {
    // Read as text too: every toast and Alert text the design system builds.
    path: 'packages/ui/src',
    task: 'test:guards',
    readers: 'tests/guards/error-message-description.guard.test.ts',
  },
  {
    path: ENSURE_SANDBOX_RUNTIME_SCRIPT,
    task: 'test',
    readers: 'scripts/dev-sandbox-runtime.test.ts',
  },
  {
    path: 'services/db/init-scripts',
    task: 'test:guards',
    readers: 'tests/guards/db-init-scripts.guard.test.ts',
  },
  {
    path: 'services/db/migrations/knowledge-db',
    task: 'test',
    readers: 'backend/core/knowledge/ddl.test.ts',
  },
  {
    // Run under awk, not imported: the egress service's reader of
    // OUTBOUND_PROXY_URLS, held to the backend's.
    path: 'services/sandbox-egress/outbound-proxies.awk',
    task: 'test:guards',
    readers: 'tests/guards/outbound-proxies.guard.test.ts',
  },
  {
    // Run under /bin/sh, not imported: the setup token the gateway image
    // hands the gateway, paired with the platform's own bootstrap.
    path: 'services/sandbox-llm-gateway/docker-entrypoint.sh',
    task: 'test',
    readers: 'backend/core/node_only/sandbox/gateway_setup_token.test.ts',
  },
  {
    path: 'services/sandbox-runtime/build-gemini-settings.ts',
    task: 'test',
    readers: 'lib/harnesses/gemini-settings-build.test.ts',
  },
  {
    // Its engine install RUN, run under /bin/sh with recording doubles; and
    // the path it installs the git credential helper at.
    path: 'services/sandbox-runtime/Dockerfile',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    path: 'services/sandbox-runtime/Dockerfile',
    task: 'test',
    readers: 'backend/core/node_only/sandbox/session_credentials.test.ts',
  },
  {
    path: 'services/sandbox-runtime/document-python-requirements.txt',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    path: 'services/sandbox-runtime/harness-node',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    path: 'services/sandbox-runtime/hermes-python-requirements.txt',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    path: 'services/sandbox-runtime/vision-python-requirements.txt',
    task: 'test:image',
    readers: 'tests/guards/dockerfile-fail-closed.guard.test.ts',
  },
  {
    // Run under /bin/sh, not imported: the git credential helper, on the
    // host map the broker writes.
    path: 'services/sandbox-runtime/tale-git-credential',
    task: 'test',
    readers: 'backend/core/node_only/sandbox/session_credentials.test.ts',
  },
  {
    path: 'services/sandbox/src/config.ts',
    task: 'test',
    readers: 'scripts/dev-sandbox-runtime.test.ts',
  },
  {
    path: 'services/sandbox-runtime/daemon/src/exec-replay.ts',
    task: 'test',
    readers:
      'backend/core/chat/external_turn_shared.test.ts proves the real journal and harness control ledger together',
  },
  {
    path: 'services/sandbox-runtime/daemon/src/file-ops.ts',
    task: 'test:guards',
    readers:
      'tests/guards/integration-scope.guard.test.ts follows the native review file transfer proof',
  },
  {
    path: 'services/sandbox-runtime/daemon/src/protocol.ts',
    task: 'test:guards',
    readers:
      'tests/guards/integration-scope.guard.test.ts follows the native review file transfer proof; backend/core/chat/external_turn_shared.test.ts imports the journal protocol',
  },
  {
    path: 'services/sandbox-runtime/daemon/src/runnerd-token.ts',
    task: 'test:guards',
    readers:
      'tests/guards/integration-scope.guard.test.ts follows the native review file transfer proof; backend/domains/files/sandbox-blob-routes.test.ts runs it through file-ops.ts',
  },
];

/** The slice of `turbo run --dry=json` this guard reads. */
const dryRunSchema = z.object({
  tasks: z.array(
    z.object({
      taskId: z.string(),
      hash: z.string(),
      directory: z.string(),
      dependencies: z.array(z.string()),
      inputs: z.record(z.string(), z.string()),
    }),
  ),
});

/** The slice of `services/platform/turbo.json` this guard reads. */
const turboJsonSchema = z.object({
  tasks: z.record(
    z.string(),
    z.object({
      inputs: z.array(z.string()).optional(),
      with: z.array(z.string()).optional(),
    }),
  ),
});

function run(command: string, args: string[], cwd = REPO_ROOT): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} exited ${result.status}: ${result.stderr}`,
    );
  }
  return result.stdout;
}

/** Repo-relative files each task hashes, its own and its dependencies'. */
function hashedFiles(): Map<TaskName, Set<string>> {
  const stdout = run('bunx', [
    'turbo',
    'run',
    ...TASKS,
    '--filter=@tale/platform',
    '--dry=json',
    '--cache=local:,remote:',
  ]);
  const { tasks } = dryRunSchema.parse(
    JSON.parse(stdout.slice(stdout.indexOf('{'))),
  );
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  return new Map(
    TASKS.map((name) => {
      const files = new Set<string>();
      const visited = new Set<string>();
      const queue = [`@tale/platform#${name}`];
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (visited.has(id)) continue;
        visited.add(id);
        const task = byId.get(id);
        if (!task) throw new Error(`turbo --dry=json listed no ${id}`);
        for (const file of Object.keys(task.inputs)) {
          files.add(toRepoPath(path.join(REPO_ROOT, task.directory, file)));
        }
        queue.push(...task.dependencies);
      }
      return [name, files];
    }),
  );
}

/** The git-tracked files at `repoPath` — a file, or every file under a directory. */
function trackedFiles(repoPath: string): string[] {
  return run('git', ['ls-files', '-z', '--', repoPath])
    .split('\0')
    .filter(Boolean);
}

/** A module's imports; `typeOnly` ones are gone once the module is compiled. */
interface ModuleImport {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

function importsOf(file: string): ModuleImport[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const imports: ModuleImport[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typeOnly =
        clause?.isTypeOnly === true ||
        (clause !== undefined &&
          !clause.name &&
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 &&
          bindings.elements.every((element) => element.isTypeOnly));
      if (ts.isStringLiteralLike(node.moduleSpecifier))
        imports.push({ specifier: node.moduleSpecifier.text, typeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        typeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      imports.push({ specifier: node.argument.literal.text, typeOnly: true });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument))
        imports.push({ specifier: argument.text, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

/** Follows imports, each module parsed once however many tasks reach it. */
class ModuleGraph {
  readonly #options: ts.CompilerOptions;
  readonly #cache: ts.ModuleResolutionCache;
  readonly #edges = new Map<string, { file: string; typeOnly: boolean }[]>();
  readonly unresolved = new Set<string>();

  constructor() {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      path.join(PLATFORM_ROOT, 'tsconfig.json'),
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
    if (!parsed)
      throw new Error('services/platform/tsconfig.json did not parse');
    this.#options = parsed.options;
    this.#cache = ts.createModuleResolutionCache(
      PLATFORM_ROOT,
      (name) => name,
      parsed.options,
    );
  }

  #resolve(specifier: string, importer: string): string | undefined {
    const resolved = ts.resolveModuleName(
      specifier,
      importer,
      this.#options,
      ts.sys,
      this.#cache,
    ).resolvedModule?.resolvedFileName;
    if (resolved !== undefined) return path.resolve(resolved);
    // Vite imports YAML, CSS and other assets that TypeScript does not resolve.
    const literal = specifier.split('?')[0] ?? specifier;
    const local = literal.startsWith('@/')
      ? path.join(PLATFORM_ROOT, literal.slice(2))
      : literal.startsWith('.')
        ? path.resolve(path.dirname(importer), literal)
        : undefined;
    if (local && existsSync(local) && statSync(local).isFile()) return local;
    // A module the build generates is imported by code that never runs here.
    if (local && !local.includes(`${path.sep}generated${path.sep}`))
      this.unresolved.add(`${toRepoPath(importer)}: ${specifier}`);
    return undefined;
  }

  #importedBy(file: string): { file: string; typeOnly: boolean }[] {
    const known = this.#edges.get(file);
    if (known) return known;
    const edges = /\.[cm]?[jt]sx?$/.test(file)
      ? importsOf(file).flatMap(({ specifier, typeOnly }) => {
          const target = this.#resolve(specifier, file);
          return target !== undefined &&
            target.startsWith(REPO_ROOT + path.sep) &&
            !target.split(path.sep).includes('node_modules')
            ? [{ file: target, typeOnly }]
            : [];
        })
      : [];
    this.#edges.set(file, edges);
    return edges;
  }

  /** Every repo module `seeds` reach, themselves included, as repo paths. */
  reach(seeds: readonly string[], includeTypes: boolean): Set<string> {
    const seen = new Set<string>();
    const queue = seeds.map((seed) => path.join(REPO_ROOT, seed));
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      for (const edge of this.#importedBy(file)) {
        // An ambient declaration types a module and never runs.
        const typeOnly = edge.typeOnly || /\.d\.[cm]?ts$/.test(edge.file);
        if (includeTypes || !typeOnly) queue.push(edge.file);
      }
    }
    return new Set([...seen].map(toRepoPath));
  }
}

let hashed: Map<TaskName, Set<string>>;
let graph: ModuleGraph;
let projects: ReturnType<typeof vitestProjects>;

beforeAll(() => {
  hashed = hashedFiles();
  graph = new ModuleGraph();
  projects = vitestProjects();
}, 180_000);

function filesOf(task: TaskName): Set<string> {
  const files = hashed.get(task);
  if (!files) throw new Error(`No hashed files for ${task}`);
  return files;
}

/** The first files of `files` that `task` does not hash; empty when it holds. */
function unhashed(task: TaskName, files: Iterable<string>): string[] {
  const known = filesOf(task);
  return [...files].filter((file) => !known.has(file)).sort();
}

const { tasks: declared } = turboJsonSchema.parse(
  JSON.parse(readFileSync(path.join(PLATFORM_ROOT, 'turbo.json'), 'utf8')),
);

describe('the test lanes', () => {
  it('are the node projects of the Vitest config, each with a task Turbo starts', () => {
    expect(
      projects['vitest.config.ts']
        .map((project) => project.name)
        // Vitest names a browser project after its browser too.
        .filter((name) => !/^(browser|storybook)\b/.test(name))
        .sort(),
    ).toEqual(Object.keys(LANES).sort());
    expect(declared.test?.with?.toSorted()).toEqual(
      Object.values(LANES)
        .filter((task) => task !== 'test')
        .toSorted(),
    );
  });

  it('run every test file of the workspace once', () => {
    const lanes = [
      ...projects['vitest.config.ts'].filter(
        (project) => !project.name.startsWith('storybook'),
      ),
      ...projects['vitest.ui.config.ts'],
    ];
    const seen = new Map<string, string[]>();
    for (const { name, files } of lanes) {
      for (const file of files)
        seen.set(file, [...(seen.get(file) ?? []), name]);
    }
    expect(
      [...seen].filter(([, names]) => names.length > 1),
      'files two projects run',
    ).toEqual([]);
    const tests = trackedFiles('services/platform')
      .map((file) => file.slice('services/platform/'.length))
      // `tests/e2e` is Playwright's; a deleted file stays tracked until staged.
      .filter((file) => /\.test\.tsx?$/.test(file))
      .filter((file) => !file.startsWith('tests/e2e/'))
      .filter((file) => existsSync(path.join(PLATFORM_ROOT, file)));
    expect(
      tests.filter((file) => !seen.has(file)),
      'test files no project runs',
    ).toEqual([]);
  });
});

describe('what a suite imports', () => {
  const suites: { task: TaskName; config: string; project: string }[] = [
    ...Object.entries(LANES).map(([project, task]) => ({
      task,
      config: 'vitest.config.ts',
      project,
    })),
    { task: 'test:browser', config: 'vitest.config.ts', project: 'browser' },
    { task: 'test:ui', config: 'vitest.ui.config.ts', project: '' },
  ];

  const reachOf = ({ config, project }: (typeof suites)[number]) => {
    const suite = z
      .enum(['vitest.config.ts', 'vitest.ui.config.ts'])
      .transform((name) => projects[name])
      .parse(config)
      .find((entry) => entry.name.startsWith(project));
    if (!suite) throw new Error(`${config} has no project ${project}`);
    expect(suite.files.length).toBeGreaterThan(0);
    return graph.reach(
      [config, ...suite.setupFiles, ...suite.files].map(
        (file) => `services/platform/${file}`,
      ),
      false,
    );
  };

  it.each(suites)('$task hashes', (suite) => {
    expect(
      unhashed(suite.task, reachOf(suite)),
      `@tale/platform#${suite.task} runs modules Turbo does not hash for it: add them to its inputs in services/platform/turbo.json, a backend file of a component suite to \`backend-surface\``,
    ).toEqual([]);
  });

  it('is all the component suites hash of the backend', () => {
    const loaded = new Set([BACKEND_LOADER]);
    for (const suite of suites) {
      if (!COMPONENT_SUITES.some((task) => task === suite.task)) continue;
      for (const file of reachOf(suite)) loaded.add(file);
    }
    for (const task of COMPONENT_SUITES) {
      expect(
        [...filesOf(task)]
          .filter((file) => file.startsWith('services/platform/backend/'))
          .filter((file) => !loaded.has(file)),
        'no component loads these: drop them from `backend-surface` in services/platform/turbo.json, or an edit to one runs every component test',
      ).toEqual([]);
    }
  });
});

describe('what the static checks type', () => {
  it.each(STATIC_TASKS)('%s hashes', (task) => {
    const sources = trackedFiles('services/platform').filter(
      (file) =>
        /\.[cm]?tsx?$/.test(file) && existsSync(path.join(REPO_ROOT, file)),
    );
    const reached = [...graph.reach(sources, true)].filter((file) =>
      // A YAML or CSS module is typed by an ambient declaration, not read.
      /\.(?:[cm]?[jt]sx?|json)$/.test(file),
    );
    expect(reached.length).toBeGreaterThan(sources.length);
    expect(
      unhashed(task, reached),
      `@tale/platform#${task} types modules Turbo does not hash for it: add them to its inputs in services/platform/turbo.json`,
    ).toEqual([]);
  });
});

describe('what the bundle is made of', () => {
  const BUILD_SOURCES = [
    'packages/ui/bin/build-client.ts',
    'services/platform/app/main.tsx',
    'services/platform/postcss.config.mjs',
    'services/platform/scripts/check-entry-budget.ts',
    'services/platform/scripts/check-sw-manifest.ts',
    'services/platform/scripts/prerender-boot-shell.tsx',
    'services/platform/vite.config.ts',
  ];

  it('is hashed by build: every module it holds', () => {
    expect(
      unhashed('build', graph.reach(BUILD_SOURCES, false)),
      'the bundle holds modules Turbo does not hash for `build`: add them to its inputs in services/platform/turbo.json',
    ).toEqual([]);
  });

  it('is hashed by build: every file Tailwind reads for class names', () => {
    // The one the app loads, and the one it imports.
    const base = path.join(PLATFORM_ROOT, 'app');
    const stylesheets = ['shipped.css', 'globals.css']
      .map((name) => readFileSync(path.join(base, name), 'utf8'))
      .join('\n');
    const sources = [
      // The plugin's own scan of its base (`postcss.config.mjs`).
      { base, pattern: '**/*', negated: false },
      ...[...stylesheets.matchAll(/^@source (not )?'([^']+)';$/gm)].map(
        ([, not, pattern = '']) => ({
          base,
          pattern,
          negated: not !== undefined,
        }),
      ),
    ];
    expect(sources.length).toBeGreaterThan(4);
    const scanner = new Scanner({ sources });
    scanner.scan();
    const read = scanner.files.map(toRepoPath);
    expect(read).toContain('services/platform/app/main.tsx');
    expect(read).toContain('services/platform/index.html');
    expect(unhashed('build', read)).toEqual([]);
  });

  it('leaves out what the bundle never holds, so an edit there builds nothing', () => {
    const files = [...filesOf('build')];
    expect(
      files.filter((file) => /\.(test|stories)\.tsx?$/.test(file)),
    ).toEqual([]);
    const bundle = graph.reach(BUILD_SOURCES, false);
    expect(
      files.filter(
        (file) =>
          file.startsWith('services/platform/backend/') && !bundle.has(file),
      ),
      'backend files the bundle no longer holds: take them out of the inputs of `build`',
    ).toEqual([]);
  });

  it('follows the validation of the builtin catalogs, a task of its own', () => {
    expect(
      unhashed('configs:validate', [
        ...graph.reach(
          ['services/platform/scripts/validate-builtin-configs.ts'],
          false,
        ),
        ...trackedFiles('configs/platform'),
      ]),
    ).toEqual([]);
  });
});

describe('what the tasks read as text', () => {
  for (const { path: repoPath, task, readers } of OUTSIDE_READS) {
    it(`${task} hashes ${repoPath} (${readers})`, () => {
      const files = trackedFiles(repoPath);
      // A path that no longer exists means the reader moved: follow it.
      expect(files.length, `${repoPath} tracks no file`).toBeGreaterThan(0);
      expect(
        unhashed(task, files).slice(0, 10),
        `@tale/platform#${task} reads files under ${repoPath} that Turbo does not hash: list them as \`$TURBO_ROOT$/…\` inputs in services/platform/turbo.json`,
      ).toEqual([]);
    });
  }

  it('hashes the backend task writers the activity-label suite reads', () => {
    const files = trackedFiles(
      'services/platform/backend/domains/tasks',
    ).filter(
      (file) => file.endsWith('.ts') && !/\.(test|integration)\.ts$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(unhashed('test:guards', files)).toEqual([]);
  });

  it('hashes every test file, whose titles the domain-specs guard reads', () => {
    const files = trackedFiles('services/platform').filter((file) =>
      /\.test\.tsx?$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(unhashed('test:guards', files)).toEqual([]);
  });

  it('hashes the loader the API key expiry suite starts Node with', () => {
    expect(unhashed('test:ui', [BACKEND_LOADER])).toEqual([]);
  });

  it('declares the system catalog where its readers find it', () => {
    const root = findRepoSystemConfigRoot(PLATFORM_ROOT);
    expect(root && toRepoPath(root)).toBe('configs/platform/system');
  });
});

describe('the input lists', () => {
  it('start from the root task and the workspace, or name every file', () => {
    const lists = Object.entries(declared).flatMap(([task, { inputs }]) =>
      inputs ? [{ task, inputs }] : [],
    );
    expect(lists.length).toBeGreaterThan(0);
    expect(
      lists
        .filter(
          ({ inputs }) =>
            inputs[0] !== '$TURBO_EXTENDS$' || inputs[1] !== '$TURBO_DEFAULT$',
        )
        .map(({ task }) => task)
        .sort(),
      'a list that starts from nothing names every file itself: add its task to EXACT_LISTS with a case that proves it',
    ).toEqual([...EXACT_LISTS].sort());
    // An exact list that opened with the workspace would not be one.
    for (const task of EXACT_LISTS) {
      expect(declared[task]?.inputs, task).not.toContain('$TURBO_DEFAULT$');
    }
  });

  it('keep independently tested backend and manual evidence out of the component suites', () => {
    for (const task of COMPONENT_SUITES) {
      for (const file of [
        'services/platform/backend/integration-check.ts',
        'services/platform/backend/domains/chat/routes.ts',
        'services/platform/tests/e2e/AGENTS.md',
        'services/platform/tests/manual/readme.md',
        'packages/ui/src/data/pure.test.ts',
      ]) {
        expect(filesOf(task).has(file), `${task}: ${file}`).toBe(false);
      }
    }
  });

  it('keep the screens out of the server lane and the backend tests out of the app lane', () => {
    expect(
      [...filesOf('test')].filter((file) =>
        /^services\/platform\/app\/.*\.tsx$/.test(file),
      ),
    ).toEqual([]);
    expect(
      [...filesOf('test:app')].filter((file) =>
        /^services\/platform\/backend\/.*\.test\.ts$/.test(file),
      ),
    ).toEqual([]);
  });

  it('ignores generated catalog task logs while hashing real catalog and skill edits', () => {
    // A fresh tiny Git workspace avoids editing source or logs in this checkout.
    // Use the production input list and real Turbo engine, not a glob imitation.
    const fixture = mkdtempSync(path.join(tmpdir(), 'tale-config-inputs-'));
    const write = (file: string, contents: string) => {
      const absolute = path.join(fixture, file);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, contents);
    };
    const config = 'configs/platform/system/providers/example/provider.yml';
    const skill = 'configs/platform/custom/skills/example/src/analyze.ts';
    const log = 'configs/platform/custom/skills/example/.turbo/turbo-test.log';
    const secondLog =
      'configs/platform/custom/skills/example/.turbo/turbo-typecheck.log';
    const dry = () => {
      const output = run('bunx', [
        '--no-install',
        'turbo',
        '--cwd',
        fixture,
        'run',
        'test',
        '--filter=@tale/platform',
        '--dry=json',
        '--cache=local:,remote:',
        '--no-daemon',
      ]);
      const { tasks } = dryRunSchema.parse(JSON.parse(output));
      const task = tasks.find(
        (entry) => entry.taskId === '@tale/platform#test',
      );
      if (!task) throw new Error('Fixture has no platform test task');
      return task;
    };
    try {
      const { packageManager } = z
        .object({ packageManager: z.string() })
        .parse(
          JSON.parse(
            readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
          ),
        );
      write(
        'package.json',
        JSON.stringify({
          name: 'config-input-fixture',
          private: true,
          packageManager,
          workspaces: ['services/*'],
        }),
      );
      write('turbo.json', JSON.stringify({ tasks: { test: {} } }));
      write('.gitignore', '.turbo\n');
      write(
        'services/platform/package.json',
        JSON.stringify({
          name: '@tale/platform',
          scripts: { test: 'echo never executed' },
        }),
      );
      write(
        'services/platform/turbo.json',
        readFileSync(path.join(PLATFORM_ROOT, 'turbo.json'), 'utf8'),
      );
      write(config, 'name: original\n');
      write(skill, 'export const version = 1;\n');
      run('git', ['init', '--quiet'], fixture);
      run('git', ['add', '.'], fixture);
      const baseline = dry();
      for (const file of [config, skill]) {
        expect(baseline.inputs[`../../${file}`], file).toBeDefined();
      }
      write(log, 'test pass\n');
      write(secondLog, 'typecheck pass\n');
      expect(run('git', ['check-ignore', '--', log, secondLog], fixture)).toBe(
        `${log}\n${secondLog}\n`,
      );
      expect(dry()).toEqual(baseline);
      write(log, 'different test output\n');
      write(secondLog, 'different typecheck output\n');
      expect(dry()).toEqual(baseline);
      write(config, 'name: changed\n');
      const changedConfig = dry();
      expect(changedConfig.hash).not.toBe(baseline.hash);
      expect(changedConfig.inputs[`../../${config}`]).not.toBe(
        baseline.inputs[`../../${config}`],
      );
      write(config, 'name: original\n');
      expect(dry()).toEqual(baseline);
      write(skill, 'export const version = 2;\n');
      const changedSkill = dry();
      expect(changedSkill.hash).not.toBe(baseline.hash);
      expect(changedSkill.inputs[`../../${skill}`]).not.toBe(
        baseline.inputs[`../../${skill}`],
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
