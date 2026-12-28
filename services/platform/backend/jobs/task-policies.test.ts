// @vitest-environment node

/**
 * The at-most-once posture of the lanes that WALK or SPEND: pg-boss fails an
 * ACTIVE job whose handler is still running once its expiry lapses and, with
 * retries left, re-queues it while the first handler keeps going. For the
 * run walker that once meant a second live walker on the same run whenever
 * a node body outlasted the 30-minute expiry — double LLM spend, the first
 * walker's whole sub-run discarded as stale at its next commit. Recovery of
 * a lost walker is the liveness sweep's job; recovery of a lost agent turn
 * the watchdog's. Pinned so a "helpful" retry never comes back on these
 * lanes.
 */

import { describe, expect, it } from 'vitest';

import {
  NATIVE_RUNS_PER_ORG,
  queueGroupConcurrency,
  READS_PER_ORG,
  slotQueueSlots,
  TASK_JOB_GROUP,
  TASK_QUEUE_OPTIONS,
  TASK_WORKER_SLOT_QUEUES,
  WEBDAV_SYNCS_PER_ORG,
} from './tasks.ts';

describe('run-walker and turn lanes never retry through pg-boss', () => {
  it.each([
    'automation.step',
    'automation.agent_turn',
    'automation.agent_drive',
    'task.agent_turn',
  ] as const)('%s', (lane) => {
    expect(TASK_QUEUE_OPTIONS[lane].retryLimit).toBe(0);
  });

  it('gives the walker an expiry that outlasts any single node body', () => {
    // An inline subautomation under repeatUntil can legitimately run for
    // hours; the expiry must never lapse under a walker that is still
    // heartbeating its run.
    expect(
      TASK_QUEUE_OPTIONS['automation.step'].expireInSeconds,
    ).toBeGreaterThanOrEqual(6 * 3600);
  });
});

describe('agent turn drive windows', () => {
  it.each(['automation.agent_drive', 'task.agent_drive'] as const)(
    '%s carries a heartbeat, so a killed worker drive is re-attached within minutes, not after its expiry',
    (lane) => {
      const { heartbeatSeconds, expireInSeconds } = TASK_QUEUE_OPTIONS[lane];
      expect(heartbeatSeconds).toBe(60);
      expect(expireInSeconds).toBeGreaterThan(heartbeatSeconds ?? 0);
    },
  );
});

describe('automation steps', () => {
  // An organization's walking steps are counted from the ACTIVE jobs of its
  // group: a killed worker's step must stop counting within a minute or two,
  // not hold its organization's share until the six-hour expiry.
  it('carries a heartbeat well inside its expiry', () => {
    const { heartbeatSeconds, expireInSeconds } =
      TASK_QUEUE_OPTIONS['automation.step'];
    expect(heartbeatSeconds).toBe(30);
    expect(expireInSeconds).toBeGreaterThan(heartbeatSeconds ?? 0);
  });

  it('works in slots, one per job, so one long step holds no other run', () => {
    expect(TASK_WORKER_SLOT_QUEUES.has('automation.step')).toBe(true);
  });

  it('counts each step against the organization that owns its run', () => {
    expect(
      TASK_JOB_GROUP['automation.step']?.({
        organizationId: 'org-1',
        runId: 'run-1',
      }),
    ).toBe('org-1');
  });

  it('is limited per organization with the operator’s limit, only while the limit is on', () => {
    expect(
      queueGroupConcurrency('automation.step', { automationOrgConcurrency: 8 }),
    ).toBe(8);
    expect(
      queueGroupConcurrency('automation.step', { automationOrgConcurrency: 0 }),
    ).toBeUndefined();
    expect(queueGroupConcurrency('automation.step', {})).toBeUndefined();
    for (const name of Object.keys(TASK_QUEUE_OPTIONS)) {
      if (
        name === 'automation.step' ||
        name === 'task.agent_native' ||
        name === 'rag.read_file' ||
        name === 'webdav.sync_config'
      ) {
        continue;
      }
      expect(
        queueGroupConcurrency(name, { automationOrgConcurrency: 8 }),
      ).toBeUndefined();
    }
  });

  // Every enqueue of a grouped queue derives its group in `addJobInTx`, so
  // a queue with a group rule must also be one the worker limits — a rule
  // nothing reads would tag jobs for no reason.
  it('has a group rule exactly where the worker sets a limit', () => {
    const grouped = Object.keys(TASK_JOB_GROUP).sort();
    const limited = Object.keys(TASK_QUEUE_OPTIONS)
      .filter(
        (name) =>
          queueGroupConcurrency(name, { automationOrgConcurrency: 1 }) !==
          undefined,
      )
      .sort();
    expect(grouped).toEqual(limited);
  });
});

describe('native task runs [TASK-R38]', () => {
  // A native run's turn waits on the model for up to fifty minutes in one of
  // the worker's slots, which every organization shares: its share is counted
  // from the organization's active jobs, so a killed worker's run must stop
  // counting within a minute or two, not hold its share until the expiry.
  it('carry a heartbeat well inside their expiry', () => {
    const { heartbeatSeconds, expireInSeconds } =
      TASK_QUEUE_OPTIONS['task.agent_native'];
    expect(heartbeatSeconds).toBe(60);
    expect(expireInSeconds).toBeGreaterThan(heartbeatSeconds ?? 0);
  });

  it('count each run against the organization that owns it', () => {
    expect(
      TASK_JOB_GROUP['task.agent_native']?.({
        organizationId: 'org-1',
        runId: 'run-1',
        execId: 'exec-1',
      }),
    ).toBe('org-1');
  });

  it('hold an organization to its share of runs at once, whatever the operator set for automation steps', () => {
    expect(NATIVE_RUNS_PER_ORG).toBe(4);
    for (const automationOrgConcurrency of [undefined, 0, 8]) {
      expect(
        queueGroupConcurrency('task.agent_native', {
          automationOrgConcurrency,
        }),
      ).toBe(NATIVE_RUNS_PER_ORG);
    }
  });
});

describe('WebDAV syncs [ODRIVE-R21]', () => {
  // A sync reads a server somebody else runs: a share of thousands of files
  // takes hours, and a server that is away makes each run wait out its dial.
  // Batched, one slow sync held its batch-mates' slots and every job queued
  // after it, for every organization of the deployment.
  it('run one sync per slot, so a slow one holds no other', () => {
    expect(TASK_WORKER_SLOT_QUEUES.has('webdav.sync_config')).toBe(true);
  });

  it('count each against its organization, a few at a time across workers', () => {
    expect(
      TASK_JOB_GROUP['webdav.sync_config']?.({
        organizationId: 'org-1',
        configId: 'cfg-1',
      }),
    ).toBe('org-1');
    for (const automationOrgConcurrency of [undefined, 0, 8]) {
      expect(
        queueGroupConcurrency('webdav.sync_config', {
          automationOrgConcurrency,
        }),
      ).toBe(WEBDAV_SYNCS_PER_ORG);
    }
    expect(WEBDAV_SYNCS_PER_ORG).toBe(4);
  });

  it('are given a time limit that outlasts a long first fill, and a heartbeat that frees a killed worker’s share', () => {
    const { retryLimit, expireInSeconds, heartbeatSeconds } =
      TASK_QUEUE_OPTIONS['webdav.sync_config'];
    // The scan is the retry: a lost run is queued again by the next one.
    expect(retryLimit).toBe(0);
    expect(expireInSeconds).toBeGreaterThanOrEqual(6 * 3600);
    expect(heartbeatSeconds).toBe(60);
  });

  // The scan offers every sync a job every quarter of an hour, and a sync
  // may now wait for hours behind its organization's four slots. Under the
  // default policy the sync's key alone dedups nothing, so each scan stacked
  // one more job per sync behind the running ones, every one a whole walk of
  // the server once it came up. `short` keeps one QUEUED job per key.
  it('keep one queued job per sync, however many scans come by', () => {
    expect(TASK_QUEUE_OPTIONS['webdav.sync_config'].policy).toBe('short');
  });

  it('leave the drives’ syncs as they were', () => {
    for (const lane of ['onedrive.sync_config', 'google_drive.sync_config']) {
      expect(TASK_WORKER_SLOT_QUEUES.has(lane)).toBe(false);
      expect(queueGroupConcurrency(lane, {})).toBeUndefined();
      expect(TASK_QUEUE_OPTIONS[lane as 'onedrive.sync_config']).toMatchObject({
        retryLimit: 0,
        expireInSeconds: 1800,
      });
    }
  });
});

describe('renewals of a place in a sandbox host line', () => {
  // A renewal re-queues itself under its key; a host refusal that names the
  // place again must join that chain, not start a second one beside it. And
  // it runs off the start slots, which the start that asks again waits for.
  it.each(['task.agent_keep_place', 'automation.agent_keep_place'] as const)(
    '%s keeps one queued renewal per key, off the start slots',
    (lane) => {
      expect(TASK_QUEUE_OPTIONS[lane].policy).toBe('short');
      expect(TASK_WORKER_SLOT_QUEUES.has(lane)).toBe(false);
    },
  );
});

describe('document reads', () => {
  // The read a message waits for: seconds on a worker, never behind an
  // embedding server, never behind another person's long document.
  it('runs one file per slot, a few per worker [KNOW-R21]', () => {
    expect(TASK_WORKER_SLOT_QUEUES.has('rag.read_file')).toBe(true);
    expect(slotQueueSlots('rag.read_file', { concurrency: 1 })).toBe(1);
    expect(slotQueueSlots('rag.read_file', { concurrency: 5 })).toBe(3);
    expect(slotQueueSlots('rag.read_file', { concurrency: 64 })).toBe(3);
  });

  it('counts each read against its organization, two at a time across workers', () => {
    expect(
      TASK_JOB_GROUP['rag.read_file']?.({
        fileId: 'file-1',
        organizationId: 'org-1',
        thenIndex: true,
      }),
    ).toBe('org-1');
    expect(queueGroupConcurrency('rag.read_file', {})).toBe(READS_PER_ORG);
    expect(READS_PER_ORG).toBe(2);
  });

  it('retries only a run lost with its worker, briefly', () => {
    const { retryLimit, expireInSeconds } = TASK_QUEUE_OPTIONS['rag.read_file'];
    expect(retryLimit).toBe(2);
    expect(expireInSeconds).toBeLessThanOrEqual(600);
  });
});

describe('file indexing', () => {
  // A document embeds for as long as the organization's embedding server
  // takes. Batched, the worker waited for every file of a batch before it
  // fetched again, so one slow document held an attachment queued after it.
  it('runs one file per slot, so a slow document never holds the next [KNOW-R21]', () => {
    expect(TASK_WORKER_SLOT_QUEUES.has('rag.index_file')).toBe(true);
  });
});
