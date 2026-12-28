/**
 * The issue labeler (.forgejo/workflows/issue-labeler.yml) runs on issues anyone
 * may open, so its token reads by default and only the job that labels an issue
 * may write, to issues alone.
 */

import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

type Workflow = {
  permissions?: unknown;
  jobs: Record<string, { permissions?: unknown }>;
};

const workflow = parse(
  await readFile(
    fileURLToPath(
      new URL('../../../.forgejo/workflows/issue-labeler.yml', import.meta.url),
    ),
    'utf8',
  ),
) as Workflow;

test('reads by default, so a job added later inherits no write', () => {
  expect(workflow.permissions).toEqual({ contents: 'read' });
});

test('only the label job writes, and only to issues', () => {
  expect(
    Object.fromEntries(
      Object.entries(workflow.jobs).map(([id, job]) => [id, job.permissions]),
    ),
  ).toEqual({ label: { issues: 'write' } });
});
