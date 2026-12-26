/**
 * What the Release workflow's token may do (.github/workflows/release.yml).
 * The workflow reads by default, so a job added without a `permissions` block
 * cannot write, and each job that writes says so itself. A job's own block
 * replaces the default whole: a scope it leaves out is none, not read.
 */

import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

import { parse } from 'yaml';

type Workflow = {
  permissions?: unknown;
  jobs: Record<string, { permissions?: unknown }>;
};

const release = parse(
  await readFile(
    new URL('../../../.github/workflows/release.yml', import.meta.url),
    'utf8',
  ),
) as Workflow;

test('the release token only reads the repository by default', () => {
  expect(release.permissions).toEqual({ contents: 'read' });
});

test('each release job declares its own permissions, and none beyond these', () => {
  expect(
    Object.fromEntries(
      Object.entries(release.jobs).map(([id, job]) => [id, job.permissions]),
    ),
  ).toEqual({
    prepare: { contents: 'read' },
    // Pushes the per-architecture images and their build cache to GHCR.
    build: { contents: 'read', packages: 'write' },
    // Pulls the images it tests from GHCR.
    'container-test': { contents: 'read', packages: 'read' },
    // Writes the image indexes and moves `latest` in GHCR.
    manifest: { contents: 'read', packages: 'write' },
    // Creates the GitHub release, and its tag when a dispatch named a new one.
    'create-release': { contents: 'write' },
    // Dispatch cli.yml and publish-packages.yml.
    'trigger-cli': { actions: 'write', contents: 'read' },
    'publish-packages': { actions: 'write', contents: 'read' },
    summary: { contents: 'read' },
  });
});
