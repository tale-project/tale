// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FILE_LINK_LIFETIME_SEC } from '@/lib/shared/constants/file-links';

import { documentReadAdapters, documentWriteAdapters } from './documents';

/**
 * A document write is also a TASK fact: the task DTO stamps `hasFiles` /
 * `folderExists` from the project's documents, and an automation-owned
 * task's Start gate reads that stamp. Regression: uploading into a task's
 * bound folder from the task modal refreshed the Files zone (the `document`
 * family) while the panel beside it kept the pre-upload task DTO — "waiting
 * for input files", Start inert — until a reload.
 */

function invalidatedKeys(name: string): unknown[] {
  const adapter = documentWriteAdapters[name];
  if (adapter?.invalidate === undefined) {
    throw new Error(`${name} declares no invalidation`);
  }
  const invalidateQueries = vi.fn();
  adapter.invalidate(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only invalidateQueries is exercised
    { invalidateQueries } as never,
    { organizationId: 'org-1' },
    { organizationId: 'org-1' },
  );
  return invalidateQueries.mock.calls.map(
    (call) => (call[0] as { queryKey: unknown }).queryKey,
  );
}

describe('document write invalidations', () => {
  it.each([
    'documents/mutations:createDocumentFromUpload',
    'documents/mutations:deleteDocument',
    'documents/mutations:updateDocument',
  ])('%s refreshes the document AND task families', (name) => {
    const keys = invalidatedKeys(name);
    expect(keys).toContainEqual(['backend', 'org-1', 'document']);
    expect(keys).toContainEqual(['backend', 'org-1', 'task']);
  });

  it('a folder write refreshes folders, documents and the task facts', () => {
    const keys = invalidatedKeys('folders/mutations:deleteFolder');
    expect(keys).toContainEqual(['backend', 'org-1', 'folder']);
    expect(keys).toContainEqual(['backend', 'org-1', 'document']);
    expect(keys).toContainEqual(['backend', 'org-1', 'task']);
  });
});

/**
 * The replacement upload's begin door holds `lastModified` to the epoch
 * bound. A browser reports whatever the file system says — a pre-1970 or
 * far-future mtime is a number no `Date` holds or the door refuses — so the
 * adapter leaves such a stamp out, and the upload is dated when it lands
 * instead of failing on a 400 the person cannot act on.
 */
describe('the replacement upload begin', () => {
  const begin = async (lastModified: number) => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ intentId: 'i1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    window.__ENV__ = { BASE_PATH: '' };
    await documentWriteAdapters[
      'documents/record_actions:beginControlledDocumentReplacementUpload'
    ]?.run(
      {
        organizationId: 'org-1',
        documentId: 'doc-1',
        expectedRecordState: 'draft',
        expectedVersion: 1,
        expectedFileId: 's3:blob-1',
        fileName: 'policy.pdf',
        lastModified,
      },
      { organizationId: 'org-1' },
    );
    const init = fetchSpy.mock.calls[0]?.[1];
    fetchSpy.mockRestore();
    delete window.__ENV__;
    const body = init?.body;
    return (typeof body === 'string' ? JSON.parse(body) : {}) as Record<
      string,
      unknown
    >;
  };

  it('sends a file date a Date can hold', async () => {
    expect(await begin(1_790_400_000_000)).toMatchObject({
      lastModified: 1_790_400_000_000,
    });
  });

  it.each([9e15, -1])('leaves out a file date of %s', async (lastModified) => {
    expect(await begin(lastModified)).not.toHaveProperty('lastModified');
  });
});

describe('the batch of file links', () => {
  it('goes stale while its links still have time, and renews on focus', () => {
    const row = documentReadAdapters['files/queries:getFileUrls']?.(
      { fileIds: ['file-b', 'file-a'] },
      { organizationId: 'org-1' },
    );
    const lifetimeMs = FILE_LINK_LIFETIME_SEC * 1000;
    // Fresh only while every link it holds has five minutes or more left: a
    // picture loaded from a fresh answer never gets a link about to run out.
    expect(row?.staleTime).toBeLessThanOrEqual(lifetimeMs - 5 * 60 * 1000);
    expect(row?.staleTime).toBeGreaterThan(0);
    expect(row?.refetchOnWindowFocus).toBe(true);
  });
});

/**
 * A project's synced files sit at the project's root, with no folder of their
 * own to say how the sync is doing, so the project is asked. The folder list
 * keeps only the mark that a folder is the sync's.
 */
describe('the reads of a project that is filled from a server folder', () => {
  // The spies are restored after each test, never after its expectations: one
  // that fails must not leave `window.fetch` answering for the next.
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const answer = (body: unknown, status = 200) =>
    vi.spyOn(window, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  const read = async (name: string) => {
    window.__ENV__ = { BASE_PATH: '' };
    const query = documentReadAdapters[name]?.(
      { organizationId: 'org-1', projectId: 'proj-1' },
      { organizationId: 'org-1' },
    );
    try {
      return await query?.queryFn();
    } finally {
      delete window.__ENV__;
    }
  };
  const SYNC = {
    configId: 'cfg-1',
    provider: 'webdav_remote',
    status: 'failed',
    needsReauth: true,
    ownerUserId: 'user-1',
  };

  it('asks the project how its sync is doing, under the folder family so a run refreshes it [FOLDER-R11]', async () => {
    const fetchSpy = answer({ sync: SYNC });

    expect(await read('projects/queries:getProjectSync')).toEqual(SYNC);

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/folders/project-sync?projectId=proj-1'),
      expect.anything(),
    );
    const query = documentReadAdapters['projects/queries:getProjectSync']?.(
      { organizationId: 'org-1', projectId: 'proj-1' },
      { organizationId: 'org-1' },
    );
    expect(query?.queryKey).toEqual([
      'backend',
      'org-1',
      'folder',
      'project-sync',
      'proj-1',
    ]);
  });

  it('reads a project with no sync, or one the caller cannot read, as having none [FOLDER-R11]', async () => {
    answer({ sync: null });
    expect(await read('projects/queries:getProjectSync')).toBeNull();

    answer({ error: 'PROJECT_FORBIDDEN' }, 403);
    expect(await read('projects/queries:getProjectSync')).toBeNull();
  });

  it('lists a project’s folders with the mark of the ones its sync fills, and nothing else of the sync [FOLDER-R10]', async () => {
    answer({
      folders: [
        {
          id: 'f-1',
          organizationId: 'org-1',
          name: '2026',
          parentId: null,
          teamId: null,
          teamTags: [],
          projectId: 'proj-1',
          createdBy: null,
          createdAt: 1,
          inSyncedTree: true,
          // A server that still said so must not reach a folder row.
          sync: SYNC,
          syncConfigId: 'cfg-1',
        },
        {
          id: 'f-2',
          organizationId: 'org-1',
          name: 'Notes',
          parentId: null,
          teamId: null,
          teamTags: [],
          projectId: 'proj-1',
          createdBy: null,
          createdAt: 2,
        },
      ],
    });

    const folders = await read('projects/queries:listProjectFolders');

    expect(folders).toEqual([
      { _id: 'f-1', name: '2026', inSyncedTree: true },
      { _id: 'f-2', name: 'Notes' },
    ]);
  });
});
