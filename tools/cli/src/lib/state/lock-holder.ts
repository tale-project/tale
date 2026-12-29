import type { LockInfo } from './get-lock-info';

/** Whether a process with this pid still runs; EPERM means it runs under another user. */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The lock's holder as status reports it; `stale` when its process no longer runs. */
export interface LockHolderReport {
  pid: number;
  startedAt: string;
  stale: boolean;
}

export function lockHolderReport(
  info: Pick<LockInfo, 'pid' | 'startedAt'>,
): LockHolderReport {
  return {
    pid: info.pid,
    startedAt: info.startedAt,
    stale: !isProcessRunning(info.pid),
  };
}
