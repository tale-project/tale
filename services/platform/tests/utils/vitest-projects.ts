import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

const PLATFORM_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

/** Starts the probe's report line: the Storybook plugin writes to stdout too. */
const MARKER = 'vitest-projects ';

/** Prints every project of each config: its name, environment and files. */
const PROBE = `
import path from 'node:path';
import { createVitest } from 'vitest/node';

const report = {};
for (const config of ['vitest.config.ts', 'vitest.ui.config.ts']) {
  const vitest = await createVitest('test', {
    root: process.cwd(),
    config,
    watch: false,
  });
  try {
    const specifications = await vitest.globTestSpecifications();
    report[config] = vitest.projects.map((project) => ({
      name: project.name,
      environment: project.config.environment,
      setupFiles: project.config.setupFiles.map((file) =>
        path.relative(process.cwd(), file),
      ),
      files: specifications
        .filter((specification) => specification.project === project)
        .map((specification) =>
          path.relative(process.cwd(), specification.moduleId),
        ),
    }));
  } finally {
    await vitest.close();
  }
}
console.log(${JSON.stringify(MARKER)} + JSON.stringify(report));
`;

const projectsSchema = z.array(
  z.object({
    name: z.string(),
    environment: z.string(),
    setupFiles: z.array(z.string()),
    files: z.array(z.string()),
  }),
);
const reportSchema = z.object({
  'vitest.config.ts': projectsSchema,
  'vitest.ui.config.ts': projectsSchema,
});

/**
 * The projects of both Vitest configs, asked of Vitest itself: globbed as
 * `vitest list --filesOnly` globs them, so a guard that holds the suites to
 * something cannot drift from what a run would execute. Paths are relative to
 * `services/platform`.
 */
export function vitestProjects(): z.infer<typeof reportSchema> {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', PROBE],
    {
      cwd: PLATFORM_ROOT,
      encoding: 'utf8',
      // What the Vitest CLI sets before it loads a config. The Storybook
      // plugin reads `VITEST`: without it, its project claims every test.
      env: {
        ...process.env,
        TEST: 'true',
        VITEST: 'true',
        NODE_ENV: process.env.NODE_ENV ?? 'test',
      },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 90_000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`The probe exited ${result.status}:\n${result.stderr}`);
  }
  const line = result.stdout
    .split('\n')
    .find((candidate) => candidate.startsWith(MARKER));
  if (line === undefined) {
    throw new Error(`The probe printed no report:\n${result.stdout}`);
  }
  return reportSchema.parse(JSON.parse(line.slice(MARKER.length)));
}
