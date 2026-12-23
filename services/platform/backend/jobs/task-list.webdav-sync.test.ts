import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runWebdavSyncConfigJob } = vi.hoisted(() => ({
  runWebdavSyncConfigJob: vi.fn(),
}));

vi.mock('../domains/webdav_source/service.ts', async (original) => ({
  ...(await original<typeof import('../domains/webdav_source/service.ts')>()),
  runWebdavSyncConfigJob,
}));

import { createTaskList } from './task-list.ts';

const SQL = {} as Sql;
const PAYLOAD = { organizationId: 'org-1', configId: 'cfg-1' };

describe('webdav.sync_config [ODRIVE-R21]', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    runWebdavSyncConfigJob.mockResolvedValue(undefined);
  });

  it('hands the run the job’s signal, which pg-boss aborts at the queue’s time limit', async () => {
    const controller = new AbortController();

    await createTaskList({ sql: SQL })['webdav.sync_config']?.(PAYLOAD, {
      signal: controller.signal,
      jobId: 'job-1',
    });

    expect(runWebdavSyncConfigJob).toHaveBeenCalledWith(SQL, PAYLOAD, {
      signal: controller.signal,
    });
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
