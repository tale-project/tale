import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { TransactionSql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearOrgConfigCaches } from '../../lib/org-config.ts';
import {
  assertTaskAutomationEnabled,
  mentionAutomationEnabled,
  taskAutomationEnabled,
} from './run-start.ts';

let root: string;
let policy: string;
const tx = vi.fn(async () => [
  { slug: 'synthetic-org' },
]) as unknown as TransactionSql;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'task-start-policy-'));
  const directory = path.join(root, 'synthetic-org', 'governance');
  await mkdir(directory, { recursive: true });
  policy = path.join(directory, 'task-automation.yml');
  vi.stubEnv('TALE_CONFIG_DIR', root);
  clearOrgConfigCaches();
});

afterEach(async () => {
  clearOrgConfigCaches();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('task automation start policy', () => {
  it('allows an absent policy and observes disable and re-enable without a cached grace period', async () => {
    await expect(taskAutomationEnabled(tx, 'synthetic')).resolves.toBe(true);
    await writeFile(policy, 'enabled: false\n');
    await expect(taskAutomationEnabled(tx, 'synthetic')).resolves.toBe(false);
    await expect(
      assertTaskAutomationEnabled(tx, 'synthetic'),
    ).rejects.toMatchObject({ code: 'TASK_AUTOMATION_DISABLED', status: 403 });
    await writeFile(policy, 'enabled: true\n');
    await expect(
      assertTaskAutomationEnabled(tx, 'synthetic'),
    ).resolves.toBeUndefined();
  });

  it('refuses unreadable policy instead of silently starting paid work', async () => {
    await writeFile(policy, 'enabled: not-a-boolean\n');
    await expect(taskAutomationEnabled(tx, 'synthetic')).rejects.toMatchObject({
      code: 'TASK_AUTOMATION_UNAVAILABLE',
      status: 409,
    });
  });

  // Through the real policy reader: a refusal here would hide the SQLSTATE
  // `transactSerializable` reruns on, and refuse a start nothing forbids.
  it.each(['40001', '40P01'])(
    'hands a transaction conflict (%s) back to be rerun [#4921]',
    async (code) => {
      const conflict = Object.assign(new Error('could not serialize access'), {
        code,
      });
      const losing = vi
        .fn()
        .mockRejectedValue(conflict) as unknown as TransactionSql;
      await expect(taskAutomationEnabled(losing, 'synthetic')).rejects.toBe(
        conflict,
      );
      await expect(mentionAutomationEnabled(losing, 'synthetic')).rejects.toBe(
        conflict,
      );
    },
  );

  it('still refuses when the organization cannot be read for another reason', async () => {
    const failing = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: '42501' }),
      ) as unknown as TransactionSql;
    await expect(
      taskAutomationEnabled(failing, 'synthetic'),
    ).rejects.toMatchObject({
      code: 'TASK_AUTOMATION_UNAVAILABLE',
      status: 409,
    });
  });
});

describe('the switch an @mention reads', () => {
  it('follows the policy, and reads a broken one as off instead of failing the write', async () => {
    await expect(mentionAutomationEnabled(tx, 'synthetic')).resolves.toBe(true);
    await writeFile(policy, 'enabled: false\n');
    await expect(mentionAutomationEnabled(tx, 'synthetic')).resolves.toBe(
      false,
    );
    // The comment or description that named the agent still saves; only
    // the automatic start is withheld until the configuration is fixed.
    await writeFile(policy, 'enabled: not-a-boolean\n');
    await expect(mentionAutomationEnabled(tx, 'synthetic')).resolves.toBe(
      false,
    );
  });
});
