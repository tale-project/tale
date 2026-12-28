// @vitest-environment node

import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { alignQueuePolicies } from './boss.ts';
import { TASK_QUEUE_OPTIONS } from './tasks.ts';

describe('alignQueuePolicies', () => {
  it('sets org.scaffold to short when the row still says otherwise', async () => {
    const seen: string[] = [];
    const sql = ((strings: TemplateStringsArray) => {
      seen.push(strings.join(''));
      return Promise.resolve([]);
    }) as unknown as Sql;

    await alignQueuePolicies(sql);
    expect(seen[0]).toContain('org.scaffold');
    expect(seen[0]).toContain("'short'");
  });

  it('does the same for the WebDAV sync queue of a build that made it before it had a policy', async () => {
    const seen: string[] = [];
    const sql = ((strings: TemplateStringsArray) => {
      seen.push(strings.join(''));
      return Promise.resolve([]);
    }) as unknown as Sql;

    await alignQueuePolicies(sql);
    expect(seen.join('\n')).toContain('webdav.sync_config');
  });

  it('aligns the expiry and the heartbeat of the WebDAV sync queue to what the code declares, for the row a build made when its limit was half an hour', async () => {
    const seen: { text: string; values: unknown[] }[] = [];
    const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      seen.push({ text: strings.join('?'), values });
      return Promise.resolve([]);
    }) as unknown as Sql;

    await alignQueuePolicies(sql);

    // createQueue never changes a row that exists, and a job takes its expiry
    // from its queue's row when it is queued: the row an earlier build made
    // would cut every run at its old half hour.
    const aligning = seen.find((statement) =>
      statement.text.includes('expire_seconds'),
    );
    expect(aligning?.text).toContain('heartbeat_seconds');
    expect(aligning?.values).toContain('webdav.sync_config');
    expect(aligning?.values).toContain(
      TASK_QUEUE_OPTIONS['webdav.sync_config'].expireInSeconds,
    );
    expect(aligning?.values).toContain(
      TASK_QUEUE_OPTIONS['webdav.sync_config'].heartbeatSeconds,
    );
    // The six hours and the minute are what the guard of the options holds.
    expect(TASK_QUEUE_OPTIONS['webdav.sync_config']).toMatchObject({
      expireInSeconds: 21_600,
      heartbeatSeconds: 60,
    });
  });

  it('still aligns the time limit when aligning the policy fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seen: string[] = [];
    const sql = ((strings: TemplateStringsArray) => {
      seen.push(strings.join('?'));
      return seen.length === 1
        ? Promise.reject(new Error('permission denied'))
        : Promise.resolve([]);
    }) as unknown as Sql;

    await alignQueuePolicies(sql);

    expect(seen.some((text) => text.includes('expire_seconds'))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('swallows a missing pgboss schema instead of failing boot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sql = (() =>
      Promise.reject(
        new Error('relation "pgboss.queue" does not exist'),
      )) as unknown as Sql;

    await expect(alignQueuePolicies(sql)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
