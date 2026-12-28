import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runWebdavSyncConfigJob, shutdown } = vi.hoisted(() => ({
  runWebdavSyncConfigJob: vi.fn(),
  shutdown: { controller: new AbortController() },
}));

vi.mock('../domains/webdav_source/service.ts', async (original) => ({
  ...(await original<typeof import('../domains/webdav_source/service.ts')>()),
  runWebdavSyncConfigJob,
}));
vi.mock('../lib/shutdown.ts', async (original) => ({
  ...(await original<typeof import('../lib/shutdown.ts')>()),
  processShutdown: {
    get signal() {
      return shutdown.controller.signal;
    },
  },
}));

import { createTaskList } from './task-list.ts';

const SQL = {} as Sql;
const PAYLOAD = { organizationId: 'org-1', configId: 'cfg-1' };

/** The signal the run was handed, as the sync engine would read it. */
function signalOfTheRun(): AbortSignal | undefined {
  return runWebdavSyncConfigJob.mock.calls[0]?.[2]?.signal;
}

describe('webdav.sync_config [ODRIVE-R21]', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    shutdown.controller = new AbortController();
    runWebdavSyncConfigJob.mockResolvedValue(undefined);
  });

  it('hands the run a signal that ends when the job’s does, which pg-boss aborts at the queue’s time limit', async () => {
    const job = new AbortController();

    await createTaskList({ sql: SQL })['webdav.sync_config']?.(PAYLOAD, {
      signal: job.signal,
      jobId: 'job-1',
    });

    expect(runWebdavSyncConfigJob).toHaveBeenCalledWith(
      SQL,
      PAYLOAD,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(signalOfTheRun()?.aborted).toBe(false);
    job.abort();
    expect(signalOfTheRun()?.aborted).toBe(true);
  });

  it('ends the run’s signal when the worker begins to shut down, long before pg-boss aborts the job’s', async () => {
    // pg-boss aborts the job's signal only after the whole drain, when the
    // process is about to exit: a run that waited for it would start files
    // until then and be cut in the middle of one.
    const job = new AbortController();

    await createTaskList({ sql: SQL })['webdav.sync_config']?.(PAYLOAD, {
      signal: job.signal,
      jobId: 'job-1',
    });
    expect(signalOfTheRun()?.aborted).toBe(false);

    shutdown.controller.abort();

    expect(signalOfTheRun()?.aborted).toBe(true);
    expect(job.signal.aborted).toBe(false);
  });

  it('ends the signal of a run that has no job context with the shutdown, and a run that starts during one is told at once', async () => {
    await createTaskList({ sql: SQL })['webdav.sync_config']?.(PAYLOAD);
    expect(signalOfTheRun()?.aborted).toBe(false);
    shutdown.controller.abort();
    expect(signalOfTheRun()?.aborted).toBe(true);

    runWebdavSyncConfigJob.mockClear();
    await createTaskList({ sql: SQL })['webdav.sync_config']?.(PAYLOAD, {
      signal: new AbortController().signal,
      jobId: 'job-2',
    });
    expect(signalOfTheRun()?.aborted).toBe(true);
  });

  it('refuses a payload that names no configuration, and runs nothing', async () => {
    await expect(
      createTaskList({ sql: SQL })['webdav.sync_config']?.({
        organizationId: 'org-1',
      }),
    ).rejects.toThrow();
    expect(runWebdavSyncConfigJob).not.toHaveBeenCalled();
  });
});
