// @vitest-environment node

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { vitestProjects } from '../utils/vitest-projects';

/**
 * The platform's jsdom suite is `vitest.ui.config.ts`, the one `test:ui` runs
 * and CI shards. `vitest.config.ts` held a second one, a `client` project no
 * script named but every bare `bunx vitest --run` ran: it ran the component
 * tests without `css: true`, so the date picker in the API key dialog stayed
 * unclickable there while CI passed it, and it left the route tests out.
 *
 * This asks Vitest which files each config runs, globbed as `vitest list
 * --filesOnly` globs them, so a project of `vitest.config.ts` that runs in
 * jsdom, or runs a file of the suite again, fails here. A file elsewhere that
 * needs a DOM opts in to jsdom with a `@vitest-environment` comment in its own
 * project.
 */

const PLATFORM_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SELF = path.relative(PLATFORM_ROOT, fileURLToPath(import.meta.url));

describe('the platform jsdom suite', () => {
  let report: ReturnType<typeof vitestProjects>;

  beforeAll(() => {
    report = vitestProjects();
  }, 120_000);

  it('is vitest.ui.config.ts, jsdom over the component, feature, hook and route tests', () => {
    const [suite, ...others] = report['vitest.ui.config.ts'];
    expect(others).toEqual([]);
    expect(suite?.environment).toBe('jsdom');
    for (const directory of ['components', 'features', 'hooks', 'routes']) {
      expect(
        suite?.files.some((file) => file.startsWith(`app/${directory}/`)),
        directory,
      ).toBe(true);
    }
  });

  it('has no jsdom project in vitest.config.ts, which a bare run runs whole', () => {
    const projects = report['vitest.config.ts'];
    expect(projects.flatMap((project) => project.files)).toContain(SELF);
    expect(
      projects
        .filter((project) => project.environment === 'jsdom')
        .map((project) => project.name),
    ).toEqual([]);
  });

  it('runs none of its files again under vitest.config.ts', () => {
    const suite = new Set(
      report['vitest.ui.config.ts'].flatMap((project) => project.files),
    );
    expect(
      report['vitest.config.ts'].flatMap((project) => {
        const again = project.files.filter((file) => suite.has(file));
        return again.length === 0
          ? []
          : [`${project.name}: ${again.length} files, ${again[0]} first`];
      }),
    ).toEqual([]);
  });
});
