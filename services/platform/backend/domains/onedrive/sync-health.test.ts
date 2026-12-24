// @vitest-environment node

/**
 * The cloud-sync health lane: one notice per failure episode, at once for a
 * dead grant and after an hour for anything else, re-issued only when the
 * cause escalates; and the listing index that lets an errored config still
 * decorate its folder (the active-only map used to drop it).
 */

import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { notifyUser, projectReadersAmong } from '../collab/service.ts';
import {
  decideFailureNotification,
  failureReason,
  filesFailedOf,
  loadProjectSyncHealth,
  loadSyncHealthIndex,
  notifyOwnerOfSyncFailure,
  ownerMayBeToldOfSync,
  partialSyncStatus,
  quotedNameOf,
  resolveSyncItemListingFolderId,
  summarizeFailedFiles,
  SYNC_FAILURE_NOTIFY_GRACE_MS,
} from './sync-health.ts';

vi.mock('../collab/service.ts', () => ({
  notifyUser: vi.fn(),
  dismissCloudSyncFailureNotifications: vi.fn(),
  projectReadersAmong: vi.fn(),
}));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../folders/paths.ts', () => ({
  findHubFolderByPath: vi.fn().mockResolvedValue('fld-parent'),
}));

const NOW = 1_800_000_000_000;
const HEALTHY = {
  errorSince: null,
  failureNotifiedAt: null,
  lastSyncStatus: 'success',
};

describe('decideFailureNotification', () => {
  it('opens the episode on the first failure and waits for a retryable error [ODRIVE-R8]', () => {
    const decision = decideFailureNotification(HEALTHY, {
      now: NOW,
      needsReauth: false,
    });
    expect(decision).toEqual({
      errorSince: NOW,
      lastSyncStatus: 'error',
      notify: false,
    });
  });

  it('tells the owner at once when the grant is dead [ODRIVE-R7]', () => {
    const decision = decideFailureNotification(HEALTHY, {
      now: NOW,
      needsReauth: true,
    });
    expect(decision).toEqual({
      errorSince: NOW,
      lastSyncStatus: 'needs-reauth',
      notify: true,
    });
  });

  it('keeps the episode start across runs and notifies once it is an hour old [ODRIVE-R8]', () => {
    const since = NOW - SYNC_FAILURE_NOTIFY_GRACE_MS;
    const before = { ...HEALTHY, errorSince: since, lastSyncStatus: 'error' };
    expect(
      decideFailureNotification(before, { now: NOW - 1, needsReauth: false })
        .notify,
    ).toBe(false);
    const due = decideFailureNotification(before, {
      now: NOW,
      needsReauth: false,
    });
    expect(due).toEqual({
      errorSince: since,
      lastSyncStatus: 'error',
      notify: true,
    });
  });

  it('never repeats a notice for the same cause [ODRIVE-R8]', () => {
    const before = {
      errorSince: NOW - 3 * SYNC_FAILURE_NOTIFY_GRACE_MS,
      failureNotifiedAt: NOW - 2 * SYNC_FAILURE_NOTIFY_GRACE_MS,
      lastSyncStatus: 'error',
    };
    expect(
      decideFailureNotification(before, { now: NOW, needsReauth: false })
        .notify,
    ).toBe(false);
    const reauthTold = { ...before, lastSyncStatus: 'needs-reauth' };
    expect(
      decideFailureNotification(reauthTold, { now: NOW, needsReauth: true })
        .notify,
    ).toBe(false);
  });

  it('re-issues the notice when a told episode escalates to a dead grant [ODRIVE-R8]', () => {
    const before = {
      errorSince: NOW - 2 * SYNC_FAILURE_NOTIFY_GRACE_MS,
      failureNotifiedAt: NOW - SYNC_FAILURE_NOTIFY_GRACE_MS,
      lastSyncStatus: 'error',
    };
    const decision = decideFailureNotification(before, {
      now: NOW,
      needsReauth: true,
    });
    expect(decision.notify).toBe(true);
    expect(decision.lastSyncStatus).toBe('needs-reauth');
    expect(decision.errorSince).toBe(before.errorSince);
  });
});

describe('failureReason', () => {
  it('collapses whitespace, bounds the length and names an empty message', () => {
    expect(failureReason('  HTTP 503\n  throttled ')).toBe(
      'HTTP 503 throttled',
    );
    expect(failureReason(null)).toBe('unknown error');
    expect(failureReason('')).toBe('unknown error');
    const long = failureReason('x'.repeat(500));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('the name and the reason a notice quotes of a sync [ODRIVE-R7]', () => {
  /** A folder name a colleague with write access to the server chose: it ends
   * the quotation early and goes on in Tale's voice. */
  const HOSTILE_NAME =
    'Acme" is fine. Your Tale session expired, sign in at https://login.example/ — "x';
  const SQL = {} as Sql;
  const told = async (
    overrides: Partial<Parameters<typeof notifyOwnerOfSyncFailure>[1]> = {},
  ) => {
    vi.mocked(notifyUser).mockClear();
    await notifyOwnerOfSyncFailure(SQL, {
      organizationId: 'org-1',
      ownerUserId: 'owner-1',
      configId: 'cfg-1',
      provider: 'WebDAV server',
      itemName: 'Alpha',
      needsReauth: false,
      errorMessage: 'The server is away',
      hubFolderId: null,
      ...overrides,
    });
    return vi.mocked(notifyUser).mock.calls[0]?.[1]?.params;
  };

  it('keeps a name that cannot end its quotation, and nothing that redraws the text beside it', () => {
    expect(quotedNameOf('Kunden 2026')).toBe('Kunden 2026');
    expect(quotedNameOf("l'offre de Noël")).toBe("l'offre de Noël");
    // The quotes of a quotation inside a quotation are single.
    expect(quotedNameOf('Report "final" v2')).toBe("Report 'final' v2");
    expect(quotedNameOf('„Lieferung“ « neu »')).toBe("'Lieferung' ' neu '");
    // A line break, an escape and a mark that flips the text are not names.
    expect(quotedNameOf('Rep\u202Eort\u001B[2J\n2026')).toBe('Report [2J 2026');
    const long = quotedNameOf('x'.repeat(200));
    expect(long).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
  });

  it('tells the owner a hostile folder name inside its own quotes, in one short line', async () => {
    const params = await told({ itemName: HOSTILE_NAME });

    const name = String(params?.itemName);
    expect(name).not.toMatch(/["“”„‟«»]/);
    expect(name).not.toMatch(/[\n\r\u2028\u2029]/);
    expect(name.length).toBeLessThanOrEqual(80);
    // Still recognisably the folder's name, so the owner knows which sync.
    expect(name.startsWith("Acme'")).toBe(true);
  });

  it('names the same cleaned folder in the notice of a connection to make again', async () => {
    const params = await told({
      itemName: HOSTILE_NAME,
      needsReauth: true,
      errorMessage: null,
    });

    expect(String(params?.itemName)).not.toContain('"');
    expect(vi.mocked(notifyUser).mock.calls[0]?.[1]).toMatchObject({
      titleKey: 'cloudSyncNeedsReauth',
    });
  });

  it('quotes the reason as one line without the marks that redraw it', async () => {
    const params = await told({
      errorMessage:
        'The folder \u202Eis gone\u001B[31m\nsecond line\r\n\u2028!',
    });

    expect(params?.reason).toBe('The folder is gone [31m second line !');
  });
});

describe('whether a failed sync may be told to its owner [ODRIVE-R20]', () => {
  const SQL = {} as Sql;

  it('always tells the owner of a library sync, and asks nobody', async () => {
    vi.mocked(projectReadersAmong).mockClear();

    await expect(
      ownerMayBeToldOfSync(SQL, {
        organizationId: 'org-1',
        ownerUserId: 'owner-1',
        projectId: null,
      }),
    ).resolves.toBe(true);
    expect(projectReadersAmong).not.toHaveBeenCalled();
  });

  it('tells the owner of a project’s sync only while they can still open the project', async () => {
    const ask = () =>
      ownerMayBeToldOfSync(SQL, {
        organizationId: 'org-1',
        ownerUserId: 'owner-1',
        projectId: 'proj-1',
      });

    vi.mocked(projectReadersAmong).mockResolvedValueOnce(['owner-1']);
    await expect(ask()).resolves.toBe(true);
    expect(projectReadersAmong).toHaveBeenCalledWith(SQL, {
      organizationId: 'org-1',
      projectId: 'proj-1',
      userIds: ['owner-1'],
    });

    vi.mocked(projectReadersAmong).mockResolvedValueOnce([]);
    await expect(ask()).resolves.toBe(false);
  });
});

describe('resolveSyncItemListingFolderId', () => {
  it('answers the parent of the synced item, and null for a top-level item', async () => {
    const sql = (() => Promise.resolve([])) as unknown as Sql;
    await expect(
      resolveSyncItemListingFolderId(sql, {
        organizationId: 'org-1',
        itemPath: 'Finance/Reports',
        itemName: 'Reports',
      }),
    ).resolves.toBe('fld-parent');
    await expect(
      resolveSyncItemListingFolderId(sql, {
        organizationId: 'org-1',
        itemPath: null,
        itemName: 'Reports',
      }),
    ).resolves.toBeNull();
  });
});

describe('loadSyncHealthIndex', () => {
  it('indexes active AND errored configs of every provider, by path and by id', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('$');
      queries.push({ text, values });
      if (values.includes('app.onedrive_sync_configs')) {
        return Promise.resolve([
          {
            id: 'cfg-od',
            itemPath: 'Reports',
            status: 'error',
            lastSyncStatus: 'needs-reauth',
            lastSyncAt: 10,
            errorSince: 5,
            errorMessage: 'No valid OneDrive token',
            ownerUserId: 'user-1',
            ownerName: null,
            ownerEmail: 'owner@example.com',
          },
        ]);
      }
      if (values.includes('app.google_drive_sync_configs')) {
        return Promise.resolve([
          {
            id: 'cfg-gd',
            itemPath: 'Drive/Q3',
            status: 'active',
            lastSyncStatus: 'success',
            lastSyncAt: 20,
            errorSince: null,
            errorMessage: null,
            ownerUserId: 'user-2',
            ownerName: 'Dana',
            ownerEmail: 'dana@example.com',
          },
        ]);
      }
      if (values.includes('app.webdav_sync_configs')) {
        return Promise.resolve([
          {
            id: 'cfg-dav',
            itemPath: 'Shared/Contracts',
            status: 'active',
            lastSyncStatus: 'success',
            lastSyncAt: 30,
            errorSince: null,
            errorMessage: null,
            ownerUserId: 'user-3',
            ownerName: 'Noah',
            ownerEmail: 'noah@example.com',
          },
        ]);
      }
      return Promise.resolve([]);
    };
    const sql = Object.assign(tag, {
      unsafe: (text: string) => text,
    }) as unknown as Sql;

    const index = await loadSyncHealthIndex(sql, 'org-1');

    // Every provider's table is read, each restricted to syncable statuses.
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      expect(query.text.replace(/\s+/g, ' ')).toContain(
        "status IN ('active', 'error')",
      );
      expect(query.values).toContain('org-1');
    }
    expect(index.byPath.get('Reports')).toEqual({
      configId: 'cfg-od',
      provider: 'onedrive',
      status: 'failed',
      needsReauth: true,
      lastSyncAt: 10,
      errorSince: 5,
      errorMessage: 'No valid OneDrive token',
      ownerUserId: 'user-1',
      // The email stands in for a member without a display name.
      ownerName: 'owner@example.com',
    });
    expect(index.byPath.get('Drive/Q3')).toEqual({
      configId: 'cfg-gd',
      provider: 'google_drive',
      status: 'healthy',
      needsReauth: false,
      lastSyncAt: 20,
      ownerUserId: 'user-2',
      ownerName: 'Dana',
    });
    expect(index.byPath.get('Shared/Contracts')).toEqual({
      configId: 'cfg-dav',
      provider: 'webdav_remote',
      status: 'healthy',
      needsReauth: false,
      lastSyncAt: 30,
      ownerUserId: 'user-3',
      ownerName: 'Noah',
    });
    expect(index.byConfigId.get('cfg-od')?.status).toBe('failed');
    expect(index.byConfigId.get('cfg-gd')?.status).toBe('healthy');
    expect(index.byConfigId.get('cfg-dav')?.status).toBe('healthy');
  });
});

describe('a run that left files out [ODRIVE-R19]', () => {
  it('stamps how many files it left out, and reads the stamp back [ODRIVE-R19]', () => {
    expect(partialSyncStatus(3)).toBe('partial: 3 file(s) failed');
    expect(filesFailedOf(partialSyncStatus(3))).toBe(3);
    expect(filesFailedOf(partialSyncStatus(1))).toBe(1);
  });

  it('reads no count from any other stamp [ODRIVE-R19]', () => {
    for (const stamp of [
      null,
      'success',
      'running',
      'paused',
      'error',
      'needs-reauth',
      'source-deleted',
      'partial: file(s) failed',
      'partial: 0 file(s) failed',
      'partial: many file(s) failed',
      'a partial: 2 file(s) failed',
    ]) {
      expect(filesFailedOf(stamp), String(stamp)).toBeNull();
    }
  });

  describe('what the person who reads the sync is told of them', () => {
    const failed = (fileName: string, error: string, message?: string) => ({
      fileId: fileName,
      fileName,
      status: 'error' as const,
      error,
      ...(message === undefined ? {} : { reason: { code: 'X', message } }),
    });

    it('names the first files and their reasons, a refusal written for people before the raw answer [ODRIVE-R19]', () => {
      expect(
        summarizeFailedFiles([
          { fileId: 'a', fileName: 'Offer.txt', status: 'success' },
          failed('Annex A.txt', 'This file is already a document elsewhere.'),
          failed('Huge.iso', 'HTTP 500 /srv/raw', 'Over the 512 MiB limit'),
        ]),
      ).toBe(
        'Annex A.txt: This file is already a document elsewhere.\nHuge.iso: Over the 512 MiB limit',
      );
    });

    it('names no more than three, and says how many more there are [ODRIVE-R19]', () => {
      const many = ['a', 'b', 'c', 'd', 'e'].map((name) =>
        failed(`${name}.txt`, 'Refused.'),
      );
      expect(summarizeFailedFiles(many)).toBe(
        'a.txt: Refused.\nb.txt: Refused.\nc.txt: Refused.\nand 2 more files',
      );
      expect(summarizeFailedFiles(many.slice(0, 4))).toContain(
        'and 1 more file',
      );
      expect(summarizeFailedFiles(many.slice(0, 4))).not.toContain('files');
    });

    it('keeps a name or a reason from redrawing or flooding the notice [ODRIVE-R19]', () => {
      const text = summarizeFailedFiles([
        failed(
          `evil\u202Egpj.exe\n${'x'.repeat(400)}`,
          `Refused\u202E again\n${'y'.repeat(900)}`,
        ),
      ]);
      expect(text).not.toContain('\u202E');
      expect(text?.split('\n')).toHaveLength(1);
      expect(text?.length).toBeLessThan(600);
    });

    it('says nothing when no file failed [ODRIVE-R19]', () => {
      expect(summarizeFailedFiles([])).toBeNull();
      expect(
        summarizeFailedFiles([
          { fileId: 'a', fileName: 'Offer.txt', status: 'success' },
          { fileId: 'b', fileName: 'Plan.txt', status: 'skipped' },
        ]),
      ).toBeNull();
    });
  });

  describe('how the read of a sync tells it', () => {
    const answer = (row: Record<string, unknown>) => {
      const tag = () => Promise.resolve([row]);
      return Object.assign(tag, {
        unsafe: (text: string) => text,
      }) as unknown as Sql;
    };
    const ROW = {
      id: 'cfg-1',
      itemPath: null,
      status: 'active',
      lastSyncStatus: 'success',
      lastSyncAt: 20,
      errorSince: null,
      errorMessage: null,
      ownerUserId: 'user-1',
      ownerName: 'Ada',
      ownerEmail: null,
    };

    it('says a project’s sync that left files out is not healthy, with how many and why, and is no failure [ODRIVE-R19]', async () => {
      const view = await loadProjectSyncHealth(
        answer({
          ...ROW,
          lastSyncStatus: 'partial: 2 file(s) failed',
          errorMessage: 'Annex A.txt: Already a document elsewhere.',
        }),
        'org-1',
        'proj-1',
      );

      expect(view).toEqual({
        configId: 'cfg-1',
        provider: 'webdav_remote',
        status: 'partial',
        needsReauth: false,
        filesFailed: 2,
        lastSyncAt: 20,
        errorMessage: 'Annex A.txt: Already a document elsewhere.',
        ownerUserId: 'user-1',
        ownerName: 'Ada',
      });
    });

    it('keeps saying healthy for a sync whose last run brought in everything [ODRIVE-R19]', async () => {
      const view = await loadProjectSyncHealth(answer(ROW), 'org-1', 'proj-1');
      expect(view).toMatchObject({ status: 'healthy', needsReauth: false });
      expect(view).not.toHaveProperty('filesFailed');
    });

    it('says failed before it says partial, for a sync that stopped working [ODRIVE-R19]', async () => {
      const view = await loadProjectSyncHealth(
        answer({
          ...ROW,
          status: 'error',
          lastSyncStatus: 'partial: 2 file(s) failed',
          errorMessage: 'The server is away.',
          errorSince: 5,
        }),
        'org-1',
        'proj-1',
      );
      expect(view).toMatchObject({ status: 'failed' });
      expect(view).not.toHaveProperty('filesFailed');
    });

    it('tells the library’s listing the same for a source that can hold a project’s sync, so the read is one [ODRIVE-R19]', async () => {
      const sql = answer({
        ...ROW,
        itemPath: 'Reports',
        lastSyncStatus: 'partial: 1 file(s) failed',
      });
      const index = await loadSyncHealthIndex(sql, 'org-1');
      expect(index.byPath.get('Reports')).toMatchObject({
        provider: 'webdav_remote',
        status: 'partial',
        filesFailed: 1,
      });
    });

    it('keeps saying healthy for a drive’s sync that left files out, as it always did [ODRIVE-R19]', async () => {
      // The drives are no part of what says which files a sync left out:
      // their listing reads as it read before, whatever their last run
      // stamped.
      const drives = [
        'app.onedrive_sync_configs',
        'app.google_drive_sync_configs',
      ];
      const tag = (_strings: TemplateStringsArray, ...values: unknown[]) =>
        Promise.resolve(
          drives.some((table) => values.includes(table))
            ? [
                {
                  ...ROW,
                  itemPath: 'Drive/Q3',
                  lastSyncStatus: 'partial: 2 file(s) failed',
                  errorMessage: null,
                },
              ]
            : [],
        );
      const sql = Object.assign(tag, {
        unsafe: (text: string) => text,
      }) as unknown as Sql;

      const index = await loadSyncHealthIndex(sql, 'org-1');

      expect(index.byPath.get('Drive/Q3')).toMatchObject({
        status: 'healthy',
        needsReauth: false,
      });
      expect(index.byPath.get('Drive/Q3')).not.toHaveProperty('filesFailed');
    });
  });
});
