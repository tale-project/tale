/**
 * How long Node waits for an address, in every workflow of the forge
 * (`.forgejo/workflows/`). The runner VMs have no IPv6 route, and Node gives
 * each address 250 ms to connect before it tries the next. On a busy link
 * every attempt can run out, and a job fails with ETIMEDOUT although its work
 * is done. A workflow that lacks the setting is green until such a day.
 */

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { z } from 'zod';

const WORKFLOWS = fileURLToPath(
  new URL('../../../.forgejo/workflows', import.meta.url),
);
const SETTING = '--network-family-autoselection-attempt-timeout=5000';

const env = z.object({ NODE_OPTIONS: z.string().optional() }).default({});
const workflowSchema = z.object({
  env,
  jobs: z.record(
    z.string(),
    z.object({ env, steps: z.array(z.object({ env })).default([]) }),
  ),
});

test('every workflow gives Node five seconds for an address', () => {
  const files = [
    ...new Bun.Glob('*.{yml,yaml}').scanSync({ cwd: WORKFLOWS }),
  ].sort();
  expect(files).toContain('checks.yml');

  const lacking: string[] = [];
  for (const file of files) {
    const workflow = workflowSchema.parse(
      parse(readFileSync(join(WORKFLOWS, file), 'utf8')),
    );
    // One that only calls another starts nothing itself, and its `env` does
    // not reach the jobs it calls.
    if (Object.values(workflow.jobs).every(({ steps }) => steps.length === 0))
      continue;
    if (!workflow.env.NODE_OPTIONS?.includes(SETTING)) lacking.push(file);
    for (const [job, own] of Object.entries(workflow.jobs)) {
      // NODE_OPTIONS of a job or a step replace the workflow's, so they need
      // the setting as well.
      for (const place of [own, ...own.steps]) {
        const options = place.env.NODE_OPTIONS ?? SETTING;
        if (!options.includes(SETTING))
          lacking.push(`${file}#${job}: ${options}`);
      }
    }
  }
  expect(lacking, `these lack NODE_OPTIONS: ${SETTING}`).toEqual([]);
});
