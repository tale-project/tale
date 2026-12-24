// @vitest-environment node

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDocumentFromUpload,
  DocumentError,
  type RagRetryOutcome,
} from '../domains/documents/service.ts';
import {
  createRestUploadHandoff,
  FileError,
  openFileContent,
  registerUpload,
  statOrgBlob,
} from '../domains/files/service.ts';
import {
  archiveProject,
  createProject,
  deleteProject,
  getProjectByExternalItemId,
  listProjectsPage,
  ProjectError,
  restoreProject,
  updateProjectExternalItemId,
  updateProjectIdentity,
  updateProjectSharing,
} from '../domains/projects/service.ts';
import { PurgeIncompleteError } from '../domains/retention/service.ts';
import { clearOrgConfigCaches } from '../lib/org-config.ts';
import { RateLimitExceededError } from '../lib/rate-limit.ts';
import { formatKeysetCursor, mintCursorFor, type RestEnv } from './shared.ts';
import { createProjectRestRoutes } from './v1-projects.ts';

// The blob store is out of reach here: `statOrgBlob` stands in for the HEAD
// (its size is what the policy gate must see), `registerUpload` for the row
// write a refusal must never reach, and the document create for the step
// after it. The policy gate itself (`validateDocumentUploadForOrg`) runs for
// real against a seeded config tree.
vi.mock('../domains/files/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../domains/files/service.ts')>()),
  statOrgBlob: vi.fn(() => Promise.resolve({ size: 1234 })),
  registerUpload: vi.fn(() => Promise.resolve({ fileId: 'f-1', size: 1234 })),
  openFileContent: vi.fn(() =>
    Promise.resolve({
      status: 200,
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-length': '11',
        etag: '"abc"',
      }),
      body: new Blob(['hello world']).stream(),
    }),
  ),
  createRestUploadHandoff: vi.fn(() =>
    Promise.resolve({
      storageRef: 's3:acme/blob-new',
      uploadUrl: 'https://blobs.example.com/put',
    }),
  ),
}));
vi.mock('../domains/documents/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../domains/documents/service.ts')>()),
  deleteDocumentHard: vi.fn(() => Promise.resolve()),
  deleteFolderCascade: vi.fn(() => Promise.resolve()),
  createDocumentFromUpload: vi.fn(() => Promise.resolve('d-1')),
  queueRagIndexingRetry: vi.fn(() =>
    Promise.resolve({ kind: 'queued' as const }),
  ),
}));
// The lifecycle cores run for real elsewhere; here only what the door hands
// them — and how it answers the cores' refusals — is under test.
vi.mock('../domains/projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../domains/projects/service.ts')>()),
  createProject: vi.fn(() => Promise.resolve('p-1')),
  getProjectByExternalItemId: vi.fn(() => Promise.resolve(null)),
  listProjectsPage: vi.fn(() =>
    Promise.resolve({ projects: [], hasMore: false }),
  ),
  archiveProject: vi.fn(() => Promise.resolve()),
  restoreProject: vi.fn(() => Promise.resolve()),
  updateProjectIdentity: vi.fn(() => Promise.resolve()),
  updateProjectExternalItemId: vi.fn(() => Promise.resolve()),
  updateProjectSharing: vi.fn(() => Promise.resolve()),
  deleteProject: vi.fn(() =>
    Promise.resolve({
      detachedDocCount: 0,
      detachedThreadCount: 0,
      cascadedDocCount: 0,
      cascadedThreadCount: 0,
      detachedDocIds: [],
    }),
  ),
}));

interface Captured {
  text: string;
  values: unknown[];
}

const project = {
  id: 'p-1',
  organizationId: 'org-1',
  name: 'Ledger',
  description: null,
  icon: null,
  color: null,
  key: null,
  externalItemId: null,
  taskCounter: 0,
  openTaskCount: 0,
  doneTaskCount: 0,
  projectAgentCount: 0,
  defaultTaskReviewerAgentId: null,
  teamId: null,
  sharedWithTeamIds: [],
  teamIds: [],
  instructions: null,
  createdBy: 'user-1',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  archivedAt: null,
  pinnedAt: null,
};

const document = {
  id: 'd-1',
  organizationId: 'org-1',
  title: 'ledger-2026-q1.pdf',
  fileRef: 'acme/blob-1',
  mimeType: 'application/pdf',
  extension: 'pdf',
  sourceProvider: null,
  externalItemId: null,
  contentHash: null,
  historyFiles: [],
  teamId: null,
  teamTags: [],
  projectId: 'p-1',
  createdBy: 'user-1',
  folderId: 'fold-1',
  metadata: null,
  lifecycleStatus: 'active',
  record: null,
  scannedPagesDetected: null,
  ocrApplied: null,
  sourceCreatedAt: null,
  sourceModifiedAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

/** Tagged-template Sql double for the bind lane: the visible project, a
 * consumable intent, the org slug for the config tree, the rate limiter's
 * UPSERT (spent or not), and the policy's volume read (`usedBytes` answers
 * the sum at the moment it is read). `begin` runs the callback on the same
 * tag. */
function fakeSql(
  opts: {
    spent?: boolean;
    usedBytes?: () => number;
    projectError?: Error;
    documentError?: Error;
    /** How the document the load finds differs from `document`; null for
     * no row at all. */
    document?: Record<string, unknown> | null;
    /** The folder the folder service's load finds; absent for none. */
    folder?: Record<string, unknown>;
    /** The same-name sibling the get-or-create's lookup finds; absent for none. */
    sibling?: { id: string; name: string };
    project?: () => Record<string, unknown>;
    /** The upload intent the bind finds; null for none. */
    intent?: Record<string, unknown> | null;
  } = {},
): {
  sql: Sql;
  queries: Captured[];
} {
  const queries: Captured[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (text.includes('FROM "teamMember"')) return Promise.resolve([]);
    if (text.includes('FROM app.projects WHERE id')) {
      if (opts.projectError) return Promise.reject(opts.projectError);
      return Promise.resolve([{ ...project, ...opts.project?.() }]);
    }
    if (text.includes('FROM app.documents WHERE id')) {
      if (opts.documentError) return Promise.reject(opts.documentError);
      if (opts.document === null) return Promise.resolve([]);
      return Promise.resolve([{ ...document, ...opts.document }]);
    }
    // The folder service's own load (columns unsafe-spliced); the files
    // listing's `SELECT id FROM app.folders …` keeps falling through.
    if (text.startsWith('SELECT $? FROM app.folders WHERE id')) {
      return Promise.resolve(
        opts.folder === undefined
          ? []
          : [
              {
                id: 'fold-1',
                organizationId: 'org-1',
                projectId: 'p-1',
                parentId: null,
                name: '2026-Q1',
                teamId: null,
                teamTags: [],
                ...opts.folder,
              },
            ],
      );
    }
    if (text.startsWith('SELECT id, name FROM app.folders')) {
      return Promise.resolve(opts.sibling === undefined ? [] : [opts.sibling]);
    }
    if (text.includes('FROM app.rest_upload_intents')) {
      if (opts.intent === null) return Promise.resolve([]);
      return Promise.resolve([
        {
          id: 'u-1',
          s3Ref: 's3:acme/blob-1',
          consumedAt: null,
          expiresAt: Date.now() + 60_000,
          ...opts.intent,
        },
      ]);
    }
    if (text.startsWith('UPDATE app.rest_upload_intents')) {
      return Promise.resolve([{ id: 'u-1' }]);
    }
    if (text.includes('FROM "organization" WHERE "id"')) {
      return Promise.resolve([{ slug: 'acme' }]);
    }
    if (text.includes('INSERT INTO app.rate_limits')) {
      return Promise.resolve(opts.spent ? [] : [{ value: '1' }]);
    }
    if (text.includes('FROM app.rate_limits')) {
      return Promise.resolve([{ value: '0', ts: String(Date.now()) }]);
    }
    if (text.includes('sum(size)')) {
      return Promise.resolve([{ total: String(opts.usedBytes?.() ?? 0) }]);
    }
    return Promise.resolve([]);
  };
  const unsafe = (text: string) => ({ unsafe: text });
  // `begin(fn)` and `begin('isolation level serializable', fn)` alike.
  const begin = (
    optionsOrFn: string | ((tx: unknown) => Promise<unknown>),
    fn?: (tx: unknown) => Promise<unknown>,
  ) => {
    const run = typeof optionsOrFn === 'function' ? optionsOrFn : fn;
    if (run === undefined) throw new Error('Missing transaction callback');
    return run(sql);
  };
  const sql = Object.assign(tag, { unsafe, begin });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: sql as unknown as Sql, queries };
}

function mount(sql: Sql, role = 'admin') {
  const app = new Hono<RestEnv>();
  app.use(async (c, next) => {
    c.set('userId', 'user-1');
    c.set('userEmail', 'user@example.com');
    c.set('organizationId', 'org-1');
    c.set('orgSlug', 'acme');
    c.set('role', role);
    c.set('orgExplicit', true);
    c.set('clientIp', '203.0.113.9');
    return next();
  });
  app.route('/', createProjectRestRoutes({ sql }));
  return app;
}

const bind = (sql: Sql, body: Record<string, unknown>) =>
  mount(sql).request('http://localhost/projects/p-1/files', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      uploadId: 'u-1',
      fileId: 's3:acme/blob-1',
      folderId: 'fold-1',
      fileName: 'ledger.csv',
      ...body,
    }),
  });

/**
 * A name-only create never fails on a key the caller did not choose. The
 * regression under test: the door never asked the create core for its
 * derive-on-collision mode, so a derived key that was taken (`Tale Eval
 * 2026` → `TE2`, already held by an unrelated project) answered 409 for
 * an `externalItemId` nobody had — and the documented lookup-else-create
 * worker looped forever on it. The race two concurrent creates can lose
 * (both pass the SELECT-then-INSERT checks, one hits the unique index) is
 * answered as the documented 409, or retried onto the next free suffix.
 */
describe('POST /projects', () => {
  const create = (sql: Sql, body: Record<string, unknown>) =>
    mount(sql).request('http://localhost/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const unique = (constraint: string) =>
    Object.assign(new Error('duplicate key value'), {
      code: '23505',
      constraint_name: constraint,
    });

  beforeEach(() => {
    vi.mocked(createProject).mockReset();
    vi.mocked(createProject).mockResolvedValue('p-1');
  });

  it('asks the core to suffix a derived key that is taken', async () => {
    const { sql } = fakeSql();
    const res = await create(sql, {
      name: 'Tale Eval 2026',
      externalItemId: 'crm-4711',
    });
    expect(res.status).toBe(201);
    expect(vi.mocked(createProject).mock.calls[0]?.[2]).toEqual({
      name: 'Tale Eval 2026',
      externalItemId: 'crm-4711',
      deriveKeyOnCollision: true,
    });
  });

  it('retries a derived-key race onto the next free suffix', async () => {
    vi.mocked(createProject)
      .mockRejectedValueOnce(unique('projects_org_key'))
      .mockResolvedValueOnce('p-1');
    const { sql } = fakeSql();
    const res = await create(sql, { name: 'Tale Eval 2026' });
    expect(res.status).toBe(201);
    expect(vi.mocked(createProject)).toHaveBeenCalledTimes(2);
  });

  it('answers 409 PROJECT_KEY_TAKEN for an explicit key that loses the race', async () => {
    vi.mocked(createProject).mockRejectedValueOnce(unique('projects_org_key'));
    const { sql } = fakeSql();
    const res = await create(sql, { name: 'Tale Eval 2026', key: 'te2' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'PROJECT_KEY_TAKEN',
      error: expect.stringContaining('TE2'),
    });
    expect(vi.mocked(createProject)).toHaveBeenCalledTimes(1);
  });

  it('answers 409 for an externalItemId that loses the race', async () => {
    vi.mocked(createProject).mockRejectedValueOnce(
      unique('projects_org_external_item'),
    );
    const { sql } = fakeSql();
    const res = await create(sql, {
      name: 'Tale Eval 2026',
      externalItemId: 'crm-4711',
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'PROJECT_DUPLICATE_EXTERNAL_ID',
    });
  });

  it('trims the name and canonicalizes the external key it hands to the core', async () => {
    const { sql } = fakeSql();
    const nfd = 'acme-café'.normalize('NFD');
    const res = await create(sql, {
      name: '  Tale Eval 2026  ',
      externalItemId: `  ${nfd} `,
    });
    expect(res.status).toBe(201);
    expect(vi.mocked(createProject).mock.calls[0]?.[2]).toMatchObject({
      name: 'Tale Eval 2026',
      externalItemId: 'acme-café',
    });
  });

  it.each([
    ['name', { name: '   ' }, undefined],
    [
      'externalItemId',
      { name: 'Ledger', externalItemId: ' \n ' },
      'must not be blank',
    ],
    ['key', { name: 'Ledger', key: 'TOOLONG' }, undefined],
    // A blank key used to read as an omitted one (derived from the name)
    // while the reference promised the 400 `name` and `externalItemId` get.
    ['key', { name: 'Ledger', key: '   ' }, 'must not be blank'],
  ])(
    'refuses %s at the door with 400 INVALID_BODY, before the core',
    async (field, body, message) => {
      const { sql } = fakeSql();
      const res = await create(sql, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'INVALID_BODY',
        data: {
          issues: [
            expect.objectContaining({
              path: field,
              ...(message === undefined ? {} : { message }),
            }),
          ],
        },
      });
      expect(vi.mocked(createProject)).not.toHaveBeenCalled();
    },
  );
});

/**
 * `GET /projects` is two doors: the lookup (the key canonical — NFC,
 * trimmed — before the domain compares it) and, without a key, the LIST
 * that used to be a 400 — keyset-paged like the files listing, archived
 * projects excluded unless asked for. The lifecycle verbs the workspace
 * never had: PATCH archives/restores, DELETE runs the app's own delete
 * (admin, the cascade budget, the door's own confirmation phrase, the
 * state refusals as 409s with their data).
 */
describe('GET /projects — lookup and list', () => {
  const listed = {
    ...project,
    id: 'p-2',
    createdAt: 1_700_000_000_500,
    updatedAt: 1_700_000_000_600,
  };

  beforeEach(() => {
    vi.mocked(getProjectByExternalItemId).mockReset();
    vi.mocked(getProjectByExternalItemId).mockResolvedValue(null);
    vi.mocked(listProjectsPage).mockReset();
    vi.mocked(listProjectsPage).mockResolvedValue({
      projects: [],
      hasMore: false,
    });
  });

  it('looks up by the canonical key and answers the row with its stamps', async () => {
    vi.mocked(getProjectByExternalItemId).mockResolvedValueOnce({
      ...project,
      externalItemId: 'acme-café',
    });
    const { sql } = fakeSql();
    const key = encodeURIComponent(`  ${'acme-café'.normalize('NFD')} `);
    const res = await mount(sql).request(
      `http://localhost/projects?externalItemId=${key}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      projects: [
        {
          id: 'p-1',
          name: 'Ledger',
          externalItemId: 'acme-café',
          teamIds: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      ],
      // A lookup is one whole page and says so in the list's own words.
      isDone: true,
      continueCursor: '',
    });
    expect(vi.mocked(getProjectByExternalItemId)).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'acme-café',
    );
    expect(vi.mocked(listProjectsPage)).not.toHaveBeenCalled();
  });

  it.each([
    ['?externalItemId=%20%20', 'externalItemId'],
    ['?externalItemId=crm-1&limit=5', 'limit'],
    ['?externalItemId=crm-1&archived=only', 'archived'],
    ['?archived=nope', 'archived'],
  ])('refuses %s with INVALID_QUERY naming %s', async (query, field) => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(`http://localhost/projects${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_QUERY',
      data: { issues: [expect.objectContaining({ path: field })] },
    });
    expect(vi.mocked(getProjectByExternalItemId)).not.toHaveBeenCalled();
    expect(vi.mocked(listProjectsPage)).not.toHaveBeenCalled();
  });

  it('lists the visible projects without a key, active ones by default', async () => {
    vi.mocked(listProjectsPage).mockResolvedValueOnce({
      projects: [listed],
      hasMore: false,
    });
    const { sql } = fakeSql();
    const res = await mount(sql).request('http://localhost/projects');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      projects: [
        {
          id: 'p-2',
          name: 'Ledger',
          teamIds: [],
          createdAt: listed.createdAt,
          updatedAt: listed.updatedAt,
        },
      ],
      isDone: true,
      continueCursor: '',
    });
    expect(vi.mocked(listProjectsPage)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1' }),
      { archived: 'exclude', limit: 25, cursor: null },
    );
  });

  it('pages with a signed keyset cursor and honours the archived filter', async () => {
    vi.mocked(listProjectsPage).mockResolvedValueOnce({
      projects: [listed],
      hasMore: true,
    });
    const { sql } = fakeSql();
    const first = await mount(sql).request(
      'http://localhost/projects?archived=only&limit=1',
    );
    expect(first.status).toBe(200);
    const cursor = mintCursorFor(
      'org-1',
      'projects',
      formatKeysetCursor(listed.createdAt, listed.id),
    );
    // `continueCursor` is the one pager's name for the token; `cursor` is
    // the same token under its pre-1.5.0 name, kept while more remain.
    expect(await first.json()).toMatchObject({
      isDone: false,
      continueCursor: cursor,
      cursor,
    });
    expect(vi.mocked(listProjectsPage).mock.calls[0]?.[2]).toEqual({
      archived: 'only',
      limit: 1,
      cursor: null,
    });
    const next = await mount(sql).request(
      `http://localhost/projects?archived=only&limit=1&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(next.status).toBe(200);
    expect(vi.mocked(listProjectsPage).mock.calls[1]?.[2]).toEqual({
      archived: 'only',
      limit: 1,
      cursor: { at: listed.createdAt, id: listed.id },
    });
    const forged = await mount(sql).request(
      'http://localhost/projects?cursor=1700000000500:p-2',
    );
    expect(forged.status).toBe(400);
    expect(await forged.json()).toMatchObject({ code: 'INVALID_CURSOR' });
  });
});

/**
 * The file listing speaks the one pager: `continueCursor` (empty once the
 * listing is complete) beside `cursor`, the same token under its pre-1.5.0
 * name, present only while more pages remain — a pager written for the
 * other lists and one written for this one both reach the last page.
 */
describe('GET /projects/{id}/files pagination', () => {
  /** What the listing SQL answers: the document beside its blob's metadata
   * row (`d-2`, bound with the default opt-out) — or beside none (`d-1`, a
   * blob the platform does not track). */
  const rows = [
    {
      id: 'd-2',
      fileName: 'b.pdf',
      folderId: null,
      mimeType: 'application/pdf',
      createdAt: 1_700_000_000_002,
      size: 2048,
      tracked: true,
      skipRagIndexing: true,
      ragStatus: null,
      ragIndexedAt: null,
      ragError: null,
      ragErrorCode: null,
    },
    {
      id: 'd-1',
      fileName: 'a.pdf',
      folderId: null,
      mimeType: 'application/pdf',
      createdAt: 1_700_000_000_001,
      size: null,
      tracked: false,
      skipRagIndexing: null,
      ragStatus: null,
      ragIndexedAt: null,
      ragError: null,
      ragErrorCode: null,
    },
  ];
  /** The rows as the door answers them: `size` always, `indexing` (the
   * `Document.indexing` vocabulary) only where a metadata row exists. */
  const files = [
    {
      id: 'd-2',
      fileName: 'b.pdf',
      folderId: null,
      mimeType: 'application/pdf',
      createdAt: 1_700_000_000_002,
      size: 2048,
      indexing: { status: 'skipped' },
    },
    {
      id: 'd-1',
      fileName: 'a.pdf',
      folderId: null,
      mimeType: 'application/pdf',
      createdAt: 1_700_000_000_001,
      size: null,
    },
  ];
  /** The listing query answers `rows`; everything else falls through to
   * the base double. */
  const listingSql = () => {
    const { sql: base, queries } = fakeSql();
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('$?').replace(/\s+/g, ' ').trim();
      if (text.includes('FROM app.documents d LEFT JOIN LATERAL')) {
        queries.push({ text, values });
        return Promise.resolve(rows);
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the base double is a tagged template
      return (base as unknown as (...a: unknown[]) => Promise<unknown[]>)(
        strings,
        ...values,
      );
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    return { sql: Object.assign(tag, base) as unknown as Sql, queries };
  };

  it('answers continueCursor beside the deprecated cursor twin while more remain, and neither token once done', async () => {
    const { sql, queries } = listingSql();
    const first = await mount(sql).request(
      'http://localhost/projects/p-1/files?limit=1',
    );
    expect(first.status).toBe(200);
    const token = mintCursorFor(
      'org-1',
      'files:p-1',
      formatKeysetCursor(1_700_000_000_002, 'd-2'),
    );
    expect(await first.json()).toEqual({
      files: [files[0]],
      isDone: false,
      continueCursor: token,
      cursor: token,
    });
    const next = await mount(sql).request(
      `http://localhost/projects/p-1/files?limit=5&cursor=${encodeURIComponent(token)}`,
    );
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual({
      files,
      isDone: true,
      continueCursor: '',
    });
    const listing = queries.filter((q) =>
      q.text.includes('FROM app.documents d LEFT JOIN LATERAL'),
    );
    expect(listing.at(-1)?.values).toEqual(
      expect.arrayContaining([1_700_000_000_002, 'd-2']),
    );
  });
});

describe('PATCH /projects/{id}', () => {
  const patch = (sql: Sql, body: unknown, role?: string) =>
    mount(sql, role).request('http://localhost/projects/p-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.mocked(archiveProject).mockClear();
    vi.mocked(restoreProject).mockClear();
    vi.mocked(updateProjectIdentity).mockClear();
    vi.mocked(updateProjectExternalItemId).mockClear();
  });

  it('archives and restores through the app cores and answers the project', async () => {
    const { sql } = fakeSql();
    const archived = await patch(sql, { archived: true });
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ project: { id: 'p-1' } });
    expect(vi.mocked(archiveProject)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1' }),
      'p-1',
    );
    const restored = await patch(sql, { archived: false });
    expect(restored.status).toBe(200);
    expect(vi.mocked(restoreProject)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'p-1',
    );
  });

  it('refuses an editor’s archive with 403 ROLE_FORBIDDEN and a body outside the schema with 400', async () => {
    const { sql } = fakeSql();
    const forbidden = await patch(sql, { archived: true }, 'editor');
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });
    expect((await patch(sql, { archived: 'yes' })).status).toBe(400);
    expect((await patch(sql, { colour: 'red' })).status).toBe(400);
    expect((await patch(sql, { name: '   ' })).status).toBe(400);
    expect((await patch(sql, { externalItemId: ' ' })).status).toBe(400);
    const empty = await patch(sql, {});
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({
      code: 'INVALID_BODY',
      error: expect.stringContaining('at least one of'),
    });
    expect(vi.mocked(archiveProject)).not.toHaveBeenCalled();
    expect(vi.mocked(updateProjectIdentity)).not.toHaveBeenCalled();
  });

  /**
   * D-06: the PATCH was archive-only, so a project's `name`, `description`
   * and `externalItemId` were immutable for its life — a rename in the CRM
   * left the mirror's only move as delete-and-recreate. The identity goes
   * through the app's own cores, for editors with edit access.
   */
  it('renames, re-describes and re-keys through the app cores as an editor', async () => {
    const { sql } = fakeSql();
    const res = await patch(
      sql,
      {
        name: '  ACME Group ',
        description: null,
        externalItemId: ' crm-77\u0301 ',
      },
      'editor',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ project: { id: 'p-1' } });
    expect(vi.mocked(updateProjectIdentity)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1', role: 'editor' }),
      { projectId: 'p-1', name: 'ACME Group', description: null },
    );
    // The key reaches the domain canonical: NFC-composed, trimmed.
    expect(vi.mocked(updateProjectExternalItemId)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { projectId: 'p-1', externalItemId: 'crm-77\u0301'.normalize('NFC') },
    );
    expect(vi.mocked(archiveProject)).not.toHaveBeenCalled();
    expect(vi.mocked(restoreProject)).not.toHaveBeenCalled();
  });

  it('releases the key with null and leaves the identity alone', async () => {
    const { sql } = fakeSql();
    const res = await patch(sql, { externalItemId: null });
    expect(res.status).toBe(200);
    expect(vi.mocked(updateProjectExternalItemId)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { projectId: 'p-1', externalItemId: null },
    );
    expect(vi.mocked(updateProjectIdentity)).not.toHaveBeenCalled();
  });

  it('refuses an identity edit on an archived project the body does not restore, and orders restore → edit → archive', async () => {
    const archivedProject = fakeSql({
      project: () => ({ archivedAt: 1_700_000_000_500 }),
    });
    const refused = await patch(archivedProject.sql, { name: 'Renamed' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    expect(vi.mocked(updateProjectIdentity)).not.toHaveBeenCalled();

    const order: string[] = [];
    vi.mocked(restoreProject).mockImplementationOnce(() => {
      order.push('restore');
      return Promise.resolve();
    });
    vi.mocked(updateProjectIdentity).mockImplementationOnce(() => {
      order.push('identity');
      return Promise.resolve();
    });
    const restoredAndRenamed = await patch(archivedProject.sql, {
      archived: false,
      name: 'Renamed',
    });
    expect(restoredAndRenamed.status).toBe(200);
    expect(order).toEqual(['restore', 'identity']);
  });

  /**
   * The audience is a write like every other: an archived project refuses
   * it (403 `PROJECT_ARCHIVED`) unless the same body restores it — it was
   * the one field that stayed writable on a frozen project (2026-09-19
   * evaluation, K4-6).
   */
  it('refuses teamIds on an archived project the body does not restore, and orders restore → audience', async () => {
    const archivedProject = fakeSql({
      project: () => ({ archivedAt: 1_700_000_000_500 }),
    });
    const refused = await patch(archivedProject.sql, { teamIds: ['t-1'] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    expect(vi.mocked(updateProjectSharing)).not.toHaveBeenCalled();

    const order: string[] = [];
    vi.mocked(restoreProject).mockImplementationOnce(() => {
      order.push('restore');
      return Promise.resolve();
    });
    vi.mocked(updateProjectSharing).mockImplementationOnce(() => {
      order.push('sharing');
      return Promise.resolve();
    });
    const restoredAndScoped = await patch(archivedProject.sql, {
      archived: false,
      teamIds: ['t-1'],
    });
    expect(restoredAndScoped.status).toBe(200);
    expect(order).toEqual(['restore', 'sharing']);
    expect(vi.mocked(updateProjectSharing)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { projectId: 'p-1', teamIds: ['t-1'] },
    );

    order.length = 0;
    vi.mocked(updateProjectIdentity).mockImplementationOnce(() => {
      order.push('identity');
      return Promise.resolve();
    });
    vi.mocked(archiveProject).mockImplementationOnce(() => {
      order.push('archive');
      return Promise.resolve();
    });
    const { sql } = fakeSql();
    const renamedAndArchived = await patch(sql, {
      name: 'Renamed',
      archived: true,
    });
    expect(renamedAndArchived.status).toBe(200);
    expect(order).toEqual(['identity', 'archive']);
  });

  it('answers the domain’s duplicate key as 409 with the key, and a member’s edit as 403', async () => {
    vi.mocked(updateProjectExternalItemId).mockRejectedValueOnce(
      new ProjectError(
        'PROJECT_DUPLICATE_EXTERNAL_ID',
        'A project with externalItemId "crm-1" already exists in this organization',
        409,
        { externalItemId: 'crm-1' },
      ),
    );
    const { sql } = fakeSql();
    const taken = await patch(sql, { externalItemId: 'crm-1' });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      code: 'PROJECT_DUPLICATE_EXTERNAL_ID',
      data: { externalItemId: 'crm-1' },
    });
    const member = await patch(sql, { name: 'Renamed' }, 'member');
    expect(member.status).toBe(403);
    expect(await member.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });
  });

  it('answers the opaque 404 for a project of another organization', async () => {
    const { sql } = fakeSql({ project: () => ({ organizationId: 'other' }) });
    const res = await patch(sql, { archived: true });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });
});

describe('DELETE /projects/{id}', () => {
  const remove = (sql: Sql, body?: unknown, role?: string) =>
    mount(sql, role).request('http://localhost/projects/p-1', {
      method: 'DELETE',
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });

  beforeEach(() => {
    vi.mocked(deleteProject).mockClear();
  });

  it('cascades by default, on the per-user cascade budget, with the project name as the phrase', async () => {
    const { sql, queries } = fakeSql();
    const res = await remove(sql);
    expect(res.status).toBe(204);
    expect(vi.mocked(deleteProject)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1', userId: 'user-1' }),
      { projectId: 'p-1', mode: 'cascade', confirmPhrase: 'Ledger' },
    );
    const charge = queries.find((q) =>
      q.text.includes('INSERT INTO app.rate_limits'),
    );
    expect(charge?.values).toContain('project:delete-cascade');
    expect(charge?.values).toContain('user:user-1');
  });

  it('detaches on request without charging the cascade budget', async () => {
    const { sql, queries } = fakeSql();
    const res = await remove(sql, { mode: 'detach' });
    expect(res.status).toBe(204);
    expect(vi.mocked(deleteProject).mock.calls[0]?.[2]).toEqual({
      projectId: 'p-1',
      mode: 'detach',
    });
    expect(
      queries.some((q) => q.text.includes('INSERT INTO app.rate_limits')),
    ).toBe(false);
  });

  it('refuses an editor with 403 ROLE_FORBIDDEN before any budget or core', async () => {
    const { sql, queries } = fakeSql();
    const res = await remove(sql, undefined, 'editor');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
    expect(
      queries.some((q) => q.text.includes('INSERT INTO app.rate_limits')),
    ).toBe(false);
  });

  it('answers the standard 429 when the cascade budget is spent', async () => {
    const { sql } = fakeSql({ spent: true });
    const res = await remove(sql);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
  });

  it.each([
    ['PROJECT_HAS_BOUND_AUTOMATIONS', { automations: ['ops/door'] }],
    ['PROJECT_HAS_PROTECTED_RECORDS', { documents: ['SOP-7.pdf'] }],
    ['PROJECT_LEGAL_HOLD', undefined],
  ])('forwards the core’s %s as a 409 with its data', async (code, data) => {
    vi.mocked(deleteProject).mockRejectedValueOnce(
      new ProjectError(code, 'refused', 409, data),
    );
    const { sql } = fakeSql();
    const res = await remove(sql);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code,
      ...(data === undefined ? {} : { data }),
    });
  });

  it('refuses an unknown mode and a query string never reaches the core', async () => {
    const { sql } = fakeSql();
    const res = await remove(sql, { mode: 'purge' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_BODY',
      data: { issues: [expect.objectContaining({ path: 'mode' })] },
    });
    expect(vi.mocked(deleteProject)).not.toHaveBeenCalled();
  });
});

/**
 * The upload handoff is one deadline: the signed PUT lives exactly as long
 * as the intent it is handed out with. The regression under test: the URL
 * was signed for the store's 15-minute default beside a 30-minute
 * `expiresAt`, so a PUT inside the advertised window answered 403 from
 * the bucket. A file name is checked at the mint too, so a bad one fails
 * before the bytes are uploaded.
 */
describe('POST /projects/{id}/uploads', () => {
  const mint = (sql: Sql, body?: Record<string, unknown>) =>
    mount(sql).request('http://localhost/projects/p-1/uploads', {
      method: 'POST',
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });

  it('signs the PUT for the intent lifetime and answers the same deadline', async () => {
    vi.mocked(createRestUploadHandoff).mockClear();
    const { sql } = fakeSql();
    const before = Date.now();
    const res = await mint(sql, { contentType: 'text/csv' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { expiresAt: number; url: string };
    expect(body.expiresAt - before).toBeGreaterThanOrEqual(30 * 60_000 - 50);
    expect(body.expiresAt - before).toBeLessThanOrEqual(30 * 60_000 + 5000);
    expect(vi.mocked(createRestUploadHandoff)).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1' },
      { contentType: 'text/csv', expiresInSec: 1800 },
      // The origin the request arrived on, which the PUT is signed for.
      expect.any(String),
    );
  });

  /** A body the schema refuses spends nothing: the upload budget used to
   * be charged before the parse, so a malformed mint or bind paid for
   * its own 400 (round e, missed #8). */
  it('refuses a malformed body before charging the upload budget, on the mint and the bind', async () => {
    const { sql, queries } = fakeSql();
    const malformed = await mount(sql).request(
      'http://localhost/projects/p-1/uploads',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"fileName": ',
      },
    );
    expect(malformed.status).toBe(400);
    const unknownKey = await mint(sql, { fileNam: 'ledger.csv' });
    expect(unknownKey.status).toBe(400);
    const bound = await bind(sql, { folderId: '' });
    expect(bound.status).toBe(400);
    expect(
      queries.some((q) => q.text.includes('INSERT INTO app.rate_limits')),
    ).toBe(false);
  });

  it.each(['../secret.csv', 'dir/ledger.csv', 'a b.csv', '..'])(
    'refuses the file name %j at the mint with INVALID_BODY',
    async (fileName) => {
      vi.mocked(createRestUploadHandoff).mockClear();
      const { sql } = fakeSql();
      const res = await mint(sql, { fileName });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'INVALID_BODY',
        data: { issues: [expect.objectContaining({ path: 'fileName' })] },
      });
      expect(vi.mocked(createRestUploadHandoff)).not.toHaveBeenCalled();
    },
  );
});

/**
 * The bind tells the caller which half of the handshake failed: an intent
 * that is unknown, consumed or expired needs a new handoff; a `fileId`
 * other than the one the intent was minted for is the caller's plumbing.
 * One UPDATE used to fold every case into one sentence.
 */
describe('POST /projects/{id}/files intent consume', () => {
  beforeEach(() => {
    vi.mocked(registerUpload).mockClear();
  });

  it.each([
    ['unknown', { intent: null }, 'Unknown uploadId'],
    ['consumed', { intent: { consumedAt: 1 } }, 'already used'],
    ['expired', { intent: { expiresAt: 1 } }, 'expired'],
  ])(
    'answers 409 UPLOAD_INTENT_INVALID for a %s intent',
    async (_case, opts, reason) => {
      const { sql } = fakeSql(opts);
      const res = await bind(sql, {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'UPLOAD_INTENT_INVALID',
        error: expect.stringContaining(reason),
      });
      expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
    },
  );

  it('answers 409 UPLOAD_FILE_MISMATCH when fileId is another blob', async () => {
    const { sql } = fakeSql();
    const res = await bind(sql, { fileId: 's3:acme/other' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'UPLOAD_FILE_MISMATCH' });
    expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
  });

  it('refuses a path as the file name before consuming anything', async () => {
    const { sql, queries } = fakeSql();
    const res = await bind(sql, { fileName: '../../etc/passwd' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_BODY' });
    expect(
      queries.some((q) => q.text.includes('app.rest_upload_intents')),
    ).toBe(false);
  });
});

describe('project REST resource boundaries', () => {
  it.each([
    ['/projects/p-1', { projectError: new Error('database unavailable') }],
    [
      '/projects/p-1/files/d-1/content',
      { documentError: new Error('database unavailable') },
    ],
  ])('preserves outages as 500 on %s', async (route, options) => {
    const res = await mount(fakeSql(options).sql).request(
      `http://localhost${route}`,
    );
    expect(res.status).toBe(500);
  });

  it.each([
    { projectId: 'other-project' },
    { organizationId: 'other-org' },
    { lifecycleStatus: 'expired' },
    { lifecycleStatus: 'trashed' },
  ])(
    'does not serve a file outside this live resource: %s',
    async (overrides) => {
      vi.mocked(openFileContent).mockClear();
      const res = await mount(fakeSql({ document: overrides }).sql).request(
        'http://localhost/projects/p-1/files/d-1/content',
      );
      expect(res.status).toBe(404);
      expect(openFileContent).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/projects', { name: 'Ledger' }],
    ['/projects/p-1/folders', { name: 'Invoices' }],
    ['/projects/p-1/uploads', {}],
    [
      '/projects/p-1/files',
      {
        uploadId: 'u-1',
        fileId: 's3:acme/blob-1',
        folderId: 'fold-1',
        fileName: 'ledger.csv',
      },
    ],
  ])('refuses a payload projectId on %s', async (route, body) => {
    const { sql, queries } = fakeSql();
    const res = await mount(sql).request(`http://localhost${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, projectId: 'other-project' }),
    });
    expect(res.status).toBe(400);
    expect(
      queries.some((q) =>
        /^(INSERT|UPDATE) (INTO )?app\.(projects|folders|documents|rest_upload_intents)\b/.test(
          q.text,
        ),
      ),
    ).toBe(false);
  });

  it.each(['folders', 'uploads', 'files'])(
    'rechecks archival inside %s before writing',
    async (resource) => {
      let reads = 0;
      const { sql, queries } = fakeSql({
        project: () => ({ archivedAt: ++reads > 1 ? 123 : null }),
      });
      const res =
        resource === 'files'
          ? await bind(sql, {})
          : await mount(sql).request(
              `http://localhost/projects/p-1/${resource}`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(
                  resource === 'folders' ? { name: 'Invoices' } : {},
                ),
              },
            );
      expect(res.status).toBe(403);
      expect(
        queries.some((q) =>
          /^(INSERT|UPDATE) (INTO )?app\.(folders|documents|rest_upload_intents)\b/.test(
            q.text,
          ),
        ),
      ).toBe(false);
    },
  );
});

/**
 * The REST bind runs the organization's upload policy. The regression under
 * test: `POST …/files` went intent → registerUpload → createDocument with
 * nothing but the global 512 MiB ceiling in between, while the spec and the
 * API reference told integrators the bind refuses on the org's MIME /
 * extension allowlist, size caps and per-user quota — any editor-role key
 * bypassed a configured policy silently. The gate now runs inside the bind
 * transaction with the HEAD-attested size and BEFORE the metadata row is
 * written (HEAD → policy → row, as the session bind lane goes), so a
 * refusal rolls the intent consume back, the per-user volume sum never
 * sees the file it is admitting, and the row is written with the type the
 * gate resolved.
 */
describe('POST /projects/{id}/files upload policy', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    vi.mocked(createDocumentFromUpload).mockClear();
    vi.mocked(registerUpload).mockClear();
    vi.mocked(statOrgBlob).mockClear();
    clearOrgConfigCaches();
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-rest-bind-'));
    process.env.TALE_CONFIG_DIR = configRoot;
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) {
      delete process.env.TALE_CONFIG_DIR;
    } else {
      process.env.TALE_CONFIG_DIR = savedConfigDir;
    }
    await rm(configRoot, { recursive: true, force: true });
  });

  async function seedUploadPolicy(yaml: string): Promise<void> {
    const dir = path.join(configRoot, 'acme', 'governance');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'upload-policy.yml'), yaml, 'utf-8');
    // A read before the seed cached "no policy" for the org.
    clearOrgConfigCaches();
  }

  it('refuses a MIME type outside the org allowlist with 400 and creates nothing', async () => {
    await seedUploadPolicy(
      'enabled: true\nallowedMimeTypes:\n  - application/pdf\n',
    );
    const { sql, queries } = fakeSql();
    const res = await bind(sql, { contentType: 'text/csv' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'UPLOAD_POLICY_REJECTED' });
    // The gate saw the landed size (the HEAD), not a caller-declared one —
    // and refused before any row existed.
    expect(vi.mocked(statOrgBlob)).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      's3:acme/blob-1',
    );
    expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
    expect(vi.mocked(createDocumentFromUpload)).not.toHaveBeenCalled();
    expect(
      queries.some((q) => q.text.startsWith('UPDATE app.file_metadata')),
    ).toBe(false);
  });

  it('answers 404 BLOB_NOT_FOUND and registers nothing when the blob never landed', async () => {
    vi.mocked(statOrgBlob).mockResolvedValueOnce(null);
    const { sql } = fakeSql();
    const res = await bind(sql, {});
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'BLOB_NOT_FOUND' });
    expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
    expect(vi.mocked(createDocumentFromUpload)).not.toHaveBeenCalled();
  });

  it('refuses over the per-user volume quota', async () => {
    await seedUploadPolicy('enabled: true\nmaxTotalVolumeBytesPerUser: 1000\n');
    const { sql } = fakeSql();
    const res = await bind(sql, {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'UPLOAD_POLICY_REJECTED' });
    expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
    expect(vi.mocked(createDocumentFromUpload)).not.toHaveBeenCalled();
  });

  it('counts the file it is admitting once against the per-user volume quota', async () => {
    // The regression under test: the row was INSERTed (size = HEAD) before
    // the policy read `sum(size)` on the same transaction, so the sum
    // already held the file and the gate added it again — a user with
    // headroom for exactly this file (1234 <= 2000 - 0 < 2 * 1234) was
    // refused with `volume_exceeded`. The double mirrors the real row: once
    // `registerUpload` ran, the sum includes the landed bytes.
    await seedUploadPolicy('enabled: true\nmaxTotalVolumeBytesPerUser: 2000\n');
    let landedBytes = 0;
    vi.mocked(registerUpload).mockImplementationOnce(() => {
      landedBytes = 1234;
      return Promise.resolve({ fileId: 'f-1', size: 1234 });
    });
    const { sql, queries } = fakeSql({ usedBytes: () => landedBytes });
    const res = await bind(sql, {});
    expect(res.status).toBe(201);
    expect(vi.mocked(registerUpload)).toHaveBeenCalledTimes(1);
    // The volume read ran before the row write: the sum it saw was 0.
    const volumeRead = queries.find((q) => q.text.includes('sum(size)'));
    expect(volumeRead).toBeDefined();
    expect(landedBytes).toBe(1234);
  });

  it('binds an allowed file and writes the row with the type the gate resolved from the name', async () => {
    await seedUploadPolicy('enabled: true\nallowedMimeTypes:\n  - text/*\n');
    const { sql, queries } = fakeSql();
    const res = await bind(sql, { contentType: 'application/octet-stream' });
    expect(res.status).toBe(201);
    // The 201 carries what the gate established about the landed bytes —
    // the HEAD's size and the type resolved from the name — beside the id.
    expect(await res.json()).toEqual({
      file: {
        id: 'd-1',
        fileName: 'ledger.csv',
        folderId: 'fold-1',
        projectId: 'p-1',
        size: 1234,
        mimeType: 'text/csv',
      },
    });
    expect(vi.mocked(registerUpload)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { organizationId: 'org-1', userId: 'user-1' },
      {
        storageRef: 's3:acme/blob-1',
        fileName: 'ledger.csv',
        contentType: 'text/csv',
        source: 'rest',
      },
      { kind: 'external' },
    );
    // No retype pass after the fact — the row is born with the resolved type.
    expect(
      queries.some((q) =>
        q.text.startsWith('UPDATE app.file_metadata SET content_type'),
      ),
    ).toBe(false);
    expect(vi.mocked(createDocumentFromUpload)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fileId: 'f-1', folderId: 'fold-1' }),
    );
  });

  it('answers the standard 429 with Retry-After when the org file:upload budget is spent', async () => {
    const { sql } = fakeSql({ spent: true });
    const res = await bind(sql, {});
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await res.json()).toMatchObject({
      code: 'RATE_LIMITED',
      error: expect.stringMatching(/^Too many requests — retry after \d+ ms$/),
    });
    expect(vi.mocked(createDocumentFromUpload)).not.toHaveBeenCalled();
  });

  it('answers 400 in the JSON envelope for a malformed body', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.any(String) });
    expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
  });

  /**
   * The mint runs the bind's TYPE rules on a declared file name, before
   * anything is presigned: a name the policy or the format allowlist would
   * refuse at the bind used to be minted, uploaded (300 KB of bytes), and
   * refused only then — the blob sat in the bucket until the sweep.
   */
  describe('the upload mint runs the type rules on a declared file name', () => {
    const mint = (sql: Sql, body: Record<string, unknown>) =>
      mount(sql).request('http://localhost/projects/p-1/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('refuses an extension the org policy does not allow, presigning nothing', async () => {
      await seedUploadPolicy('enabled: true\nallowedExtensions:\n  - pdf\n');
      vi.mocked(createRestUploadHandoff).mockClear();
      const { sql, queries } = fakeSql();
      const res = await mint(sql, { fileName: 'ledger.csv' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'UPLOAD_POLICY_REJECTED',
        data: { reasonCode: 'extension_not_allowed' },
      });
      expect(vi.mocked(createRestUploadHandoff)).not.toHaveBeenCalled();
      expect(
        queries.some((q) =>
          q.text.startsWith('INSERT INTO app.rest_upload_intents'),
        ),
      ).toBe(false);
      // The type gate charges no upload budget and reads no size.
      expect(queries.some((q) => q.text.includes('sum(size)'))).toBe(false);
    });

    /** D-03: the 100 MiB ceiling — and an organization's lower cap — were
     * discoverable only by uploading past them and reading the bind's
     * refusal. The mint names `maxBytes`, and judges a declared `size`. */
    it('names the effective cap as maxBytes — the platform ceiling, or the organization’s lower cap for the type', async () => {
      vi.mocked(createRestUploadHandoff).mockClear();
      const { sql } = fakeSql();
      const ceiling = await mint(sql, { fileName: 'ledger.csv' });
      expect(ceiling.status).toBe(200);
      expect(await ceiling.json()).toMatchObject({
        maxBytes: 100 * 1024 * 1024,
      });

      await seedUploadPolicy(
        'enabled: true\nmaxFileSizeBytes: 5000000\nmaxFileSizeLimits:\n  - mimeTypePrefix: text/\n    maxBytes: 4096\n',
      );
      const capped = await mint(sql, { fileName: 'ledger.csv' });
      expect(await capped.json()).toMatchObject({ maxBytes: 4096 });
      const pdf = await mint(sql, {
        fileName: 'ledger.pdf',
        contentType: 'application/pdf',
      });
      expect(await pdf.json()).toMatchObject({ maxBytes: 5_000_000 });
      const bare = await mint(sql, {});
      expect(await bare.json()).toMatchObject({ maxBytes: 5_000_000 });
    });

    it('refuses a declared size the bind would refuse, presigning nothing', async () => {
      vi.mocked(createRestUploadHandoff).mockClear();
      const { sql, queries } = fakeSql();
      const overCeiling = await mint(sql, {
        fileName: 'big.csv',
        size: 100 * 1024 * 1024 + 1,
      });
      expect(overCeiling.status).toBe(400);
      expect(await overCeiling.json()).toMatchObject({
        code: 'FILE_TOO_LARGE',
        error: expect.stringContaining('100 MiB'),
        data: { reasonCode: 'file_too_large', limitBytes: 100 * 1024 * 1024 },
      });

      await seedUploadPolicy(
        'enabled: true\nmaxFileSizeBytes: 4096\nmaxTotalVolumeBytesPerUser: 10000\n',
      );
      const overCap = await mint(sql, { fileName: 'big.csv', size: 4097 });
      expect(overCap.status).toBe(400);
      expect(await overCap.json()).toMatchObject({
        code: 'UPLOAD_POLICY_REJECTED',
        data: { reasonCode: 'file_too_large', limitBytes: 4096 },
      });
      const { sql: nearlyFull } = fakeSql({ usedBytes: () => 9000 });
      const overVolume = await mint(nearlyFull, {
        fileName: 'big.csv',
        size: 2000,
      });
      expect(overVolume.status).toBe(400);
      expect(await overVolume.json()).toMatchObject({
        code: 'UPLOAD_POLICY_REJECTED',
        data: {
          reasonCode: 'volume_exceeded',
          usedBytes: 9000,
          limitBytes: 10000,
        },
      });
      expect(vi.mocked(createRestUploadHandoff)).not.toHaveBeenCalled();
      expect(
        queries.some((q) =>
          q.text.startsWith('INSERT INTO app.rest_upload_intents'),
        ),
      ).toBe(false);

      const fits = await mint(sql, { fileName: 'small.csv', size: 4096 });
      expect(fits.status).toBe(200);
      expect(await fits.json()).toMatchObject({ maxBytes: 4096 });
      expect(vi.mocked(createRestUploadHandoff)).toHaveBeenCalledTimes(1);
      expect((await mint(sql, { size: -1 })).status).toBe(400);
      expect((await mint(sql, { size: 1.5 })).status).toBe(400);
    });

    it('refuses a format outside the platform allowlist, and mints an allowed name', async () => {
      vi.mocked(createRestUploadHandoff).mockClear();
      const { sql } = fakeSql();
      const refused = await mint(sql, { fileName: 'blob.bin' });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        code: 'UNSUPPORTED_FILE_TYPE',
      });
      expect(vi.mocked(createRestUploadHandoff)).not.toHaveBeenCalled();
      const minted = await mint(sql, {
        fileName: 'ledger.pdf',
        contentType: 'application/pdf',
      });
      expect(minted.status).toBe(200);
      expect(vi.mocked(createRestUploadHandoff)).toHaveBeenCalledTimes(1);
    });

    /**
     * The allowlist keys on the extension the name carries, so a name
     * without one is refused at the mint whatever type is declared
     * (2026-09-13 evaluation, E2-01): `CON` and `attachment-4711` with
     * `text/plain` used to mint, the bytes travelled, and only the bind —
     * resolving the type from the name — refused them; the same MIME let
     * `program.exe` in.
     */
    it.each([
      ['CON', 'text/plain'],
      ['attachment-4711', 'text/plain'],
      ['program.exe', 'text/plain'],
      ['notes.', 'text/plain'],
    ])(
      'refuses %s at the mint and the bind, whatever the declared type (%s)',
      async (fileName, contentType) => {
        vi.mocked(createRestUploadHandoff).mockClear();
        vi.mocked(registerUpload).mockClear();
        const { sql } = fakeSql();
        const refused = await mint(sql, { fileName, contentType });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({
          code: 'UNSUPPORTED_FILE_TYPE',
        });
        expect(vi.mocked(createRestUploadHandoff)).not.toHaveBeenCalled();
        const bound = await bind(sql, { fileName, contentType });
        expect(bound.status).toBe(400);
        expect(await bound.json()).toMatchObject({
          code: 'UNSUPPORTED_FILE_TYPE',
        });
        expect(vi.mocked(registerUpload)).not.toHaveBeenCalled();
      },
    );
  });

  /**
   * The name is stored in its one canonical form — NFC, trimmed — the rule
   * the folder name and every caller-owned key follow (2026-09-13
   * evaluation, E2-04): a leading space used to survive into the stored
   * title and the download disposition, and `café.csv` decomposed sat
   * beside `café.csv` composed as two files of one folder.
   */
  it('stores the file name trimmed and NFC-normalized, and answers it so', async () => {
    const { sql } = fakeSql();
    const res = await bind(sql, { fileName: ' cafe\u0301-ledger.csv ' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      file: { fileName: 'café-ledger.csv' },
    });
    expect(vi.mocked(createDocumentFromUpload)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fileName: 'café-ledger.csv' }),
    );
    expect(vi.mocked(registerUpload)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fileName: 'café-ledger.csv' }),
      expect.anything(),
    );
  });
});

/**
 * GET …/files/{documentId}/content serves the bytes ITSELF, named by the
 * document's title (RFC 6266). The regression under test: the route
 * answered a 302 to a presigned URL on the platform's own origin, so every
 * conforming client re-sent its bearer across the hop, the store refused
 * the two authentications, and the documented `curl -sSL -o` wrote that
 * refusal into the file with exit status 0.
 */
describe('GET /projects/{id}/files/{documentId}/content', () => {
  beforeEach(() => {
    vi.mocked(openFileContent).mockClear();
  });

  it('streams the bytes with the document title as the download name, never a redirect', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-length')).toBe('11');
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="ledger-2026-q1.pdf"; filename*=UTF-8''ledger-2026-q1.pdf`,
    );
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('hello world');
    expect(vi.mocked(openFileContent)).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1' },
      'acme/blob-1',
      expect.objectContaining({ head: false }),
    );
  });

  it('forwards a Range and answers the store’s partial content', async () => {
    vi.mocked(openFileContent).mockResolvedValueOnce({
      status: 206,
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-range': 'bytes 0-4/11',
        'content-length': '5',
      }),
      body: new Blob(['hello']).stream(),
    });
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
      { headers: { range: 'bytes=0-4' } },
    );
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-4/11');
    expect(await res.text()).toBe('hello');
    expect(vi.mocked(openFileContent)).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1' },
      'acme/blob-1',
      expect.objectContaining({ range: 'bytes=0-4' }),
    );
  });

  it('lets the client keep the bytes it must revalidate', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
    );
    expect(res.status).toBe(200);
    // `no-store` used to tell a mirror to discard the very body the ETag
    // would have let it keep; `private` still keeps shared caches out.
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
  });

  it('hands the client’s preconditions to the store with the Range', async () => {
    const { sql } = fakeSql();
    await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
      {
        headers: {
          'if-none-match': '"abc"',
          'if-modified-since': 'Thu, 10 Sep 2026 06:58:33 GMT',
          'if-range': '"abc"',
          range: 'bytes=0-4',
        },
      },
    );
    expect(vi.mocked(openFileContent)).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1' },
      'acme/blob-1',
      expect.objectContaining({
        range: 'bytes=0-4',
        conditions: {
          ifNoneMatch: '"abc"',
          ifModifiedSince: 'Thu, 10 Sep 2026 06:58:33 GMT',
          ifRange: '"abc"',
        },
      }),
    );
  });

  it('answers the store’s 304 bodiless, with the validators and nothing about a body', async () => {
    vi.mocked(openFileContent).mockResolvedValueOnce({
      status: 304,
      headers: new Headers({
        etag: '"abc"',
        'last-modified': 'Thu, 10 Sep 2026 06:58:33 GMT',
      }),
      body: null,
    });
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
      { headers: { 'if-none-match': '"abc"' } },
    );
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('last-modified')).toBe(
      'Thu, 10 Sep 2026 06:58:33 GMT',
    );
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
    expect(res.headers.get('content-type')).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-disposition')).toBeNull();
  });

  /** D-01: the store's 416 used to reach the wire with the type and
   * length of its XML error document on a body the answer did not have —
   * the edge aborted the stream and a resumed download got no status at
   * all. The lane's 416 is empty and sized. */
  it('answers a bodiless 416 naming the size for a range the file cannot satisfy', async () => {
    vi.mocked(openFileContent).mockResolvedValueOnce({
      status: 416,
      headers: new Headers({
        'content-range': 'bytes */11',
        'accept-ranges': 'bytes',
        'content-length': '0',
        etag: '"abc"',
      }),
      body: null,
    });
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
      { headers: { range: 'bytes=11-' } },
    );
    expect(res.status).toBe(416);
    expect(await res.text()).toBe('');
    expect(res.headers.get('content-range')).toBe('bytes */11');
    expect(res.headers.get('content-length')).toBe('0');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('content-type')).toBeNull();
    expect(res.headers.get('content-disposition')).toBeNull();
  });

  /** D-08: HEAD answered the length and type alone, so a poller had to
   * GET the whole file to learn whether it had changed. */
  it('answers a HEAD with the validators a GET carries and no body', async () => {
    vi.mocked(openFileContent).mockResolvedValueOnce({
      status: 200,
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-length': '11',
        etag: '"abc"',
        'last-modified': 'Thu, 10 Sep 2026 06:58:33 GMT',
        'accept-ranges': 'bytes',
      }),
      body: null,
    });
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
      { method: 'HEAD', headers: { range: 'bytes=0-4' } },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('last-modified')).toBe(
      'Thu, 10 Sep 2026 06:58:33 GMT',
    );
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe('11');
    expect(res.headers.get('content-disposition')).toContain(
      'filename="ledger-2026-q1.pdf"',
    );
    expect(vi.mocked(openFileContent)).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-1' },
      'acme/blob-1',
      expect.objectContaining({ head: true, range: 'bytes=0-4' }),
    );
  });

  it('answers 404 for a blob the store no longer holds, and 503 with Retry-After for a store that fails', async () => {
    vi.mocked(openFileContent).mockResolvedValueOnce(null);
    const { sql } = fakeSql();
    const gone = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
    );
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });

    vi.mocked(openFileContent).mockRejectedValueOnce(
      new FileError('OBJECT_STORE_UNAVAILABLE', 'the store answered 500', 503),
    );
    const failed = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1/content',
    );
    expect(failed.status).toBe(503);
    expect(failed.headers.get('retry-after')).toBe('5');
    expect(await failed.json()).toMatchObject({
      code: 'OBJECT_STORE_UNAVAILABLE',
    });
  });
});

/**
 * D-05: subfolders were write-only — `POST …/folders` took a `parentId`,
 * but `GET …/folders` listed the roots only, no read resolved a folder id,
 * and `ProjectFolder` carried no `parentId`, so the `folderId` on every
 * file was a dead end and a second worker could not discover the tree. The
 * listing takes `?parentId=`, a folder reads back by id, and every folder
 * carries its `parentId`.
 */
describe('GET /projects/{id}/folders — the tree, one level at a time', () => {
  const child = {
    id: 'fold-2',
    organizationId: 'org-1',
    projectId: 'p-1',
    parentId: 'fold-1',
    name: '2026-Q1 invoices',
    teamId: null,
    teamTags: [],
  };
  /** The folder listing (columns unsafe-spliced, `parent_id IS NOT
   * DISTINCT FROM`) answers `rows`; the by-id load its fixture. */
  const treeSql = (rows: object[], folder?: Record<string, unknown>) => {
    const { sql: base, queries } = fakeSql(
      folder === undefined ? {} : { folder },
    );
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('$?').replace(/\s+/g, ' ').trim();
      if (text.includes('parent_id IS NOT DISTINCT FROM')) {
        queries.push({ text, values });
        return Promise.resolve(rows);
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the base double is a tagged template
      return (base as unknown as (...a: unknown[]) => Promise<unknown[]>)(
        strings,
        ...values,
      );
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    return { sql: Object.assign(tag, base) as unknown as Sql, queries };
  };

  it('lists the root folders with a null parentId, and a folder’s children with theirs', async () => {
    const roots = treeSql([
      { ...child, id: 'fold-1', parentId: null, name: '2026-Q1' },
    ]);
    const rootRes = await mount(roots.sql).request(
      'http://localhost/projects/p-1/folders',
    );
    expect(rootRes.status).toBe(200);
    expect(await rootRes.json()).toEqual({
      folders: [{ id: 'fold-1', name: '2026-Q1', parentId: null }],
    });
    const rootListing = roots.queries.find((q) =>
      q.text.includes('parent_id IS NOT DISTINCT FROM'),
    );
    expect(rootListing?.values).toContain(null);

    const children = treeSql([child], { id: 'fold-1' });
    const childRes = await mount(children.sql).request(
      'http://localhost/projects/p-1/folders?parentId=fold-1',
    );
    expect(childRes.status).toBe(200);
    expect(await childRes.json()).toEqual({
      folders: [{ id: 'fold-2', name: '2026-Q1 invoices', parentId: 'fold-1' }],
    });
    const childListing = children.queries.find((q) =>
      q.text.includes('parent_id IS NOT DISTINCT FROM'),
    );
    expect(childListing?.values).toContain('fold-1');
  });

  it('answers the opaque 404 for a parentId of another project, and 400 for a blank or unknown query', async () => {
    const foreign = treeSql([], { id: 'fold-9', projectId: 'p-2' });
    const res = await mount(foreign.sql).request(
      'http://localhost/projects/p-1/folders?parentId=fold-9',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    expect(
      foreign.queries.some((q) =>
        q.text.includes('parent_id IS NOT DISTINCT FROM'),
      ),
    ).toBe(false);
    const { sql } = fakeSql();
    expect(
      (
        await mount(sql).request(
          'http://localhost/projects/p-1/folders?parentId=',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await mount(sql).request(
          'http://localhost/projects/p-1/folders?depth=2',
        )
      ).status,
    ).toBe(400);
  });

  it('resolves one folder by id with its parentId, and hides a foreign one behind the same 404', async () => {
    const { sql } = fakeSql({ folder: { ...child } });
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/folders/fold-2',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folder: { id: 'fold-2', name: '2026-Q1 invoices', parentId: 'fold-1' },
    });
    const foreign = fakeSql({ folder: { ...child, projectId: 'p-2' } });
    const hidden = await mount(foreign.sql).request(
      'http://localhost/projects/p-1/folders/fold-2',
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    const absent = fakeSql();
    expect(
      (
        await mount(absent.sql).request(
          'http://localhost/projects/p-1/folders/fold-404',
        )
      ).status,
    ).toBe(404);
  });
});

/**
 * POST …/folders passes the per-organization `folder:mutate` budget its
 * in-app twin passes — the spec and the rate-limits page promised it while
 * the route charged only the general lane.
 */
/**
 * The folder door's rules before the domain: `parentId` is present with a
 * value or omitted (a blank id used to walk to the opaque 404 instead of
 * the blank-field 400 every other optional text field answers), and a name
 * carrying a separator or a control character is the domain's
 * `FOLDER_NAME_INVALID` — the character class a file name beside the
 * folder always refused. A NUL never reaches the schema: the door's body
 * guard refuses it as `INVALID_BODY` first.
 */
describe('POST /projects/{id}/folders — the name and parent rules', () => {
  const post = (sql: Sql, body: unknown) =>
    mount(sql).request('http://localhost/projects/p-1/folders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('refuses a blank parentId by name, never as a missing folder', async () => {
    const { sql, queries } = fakeSql();
    const res = await post(sql, { name: 'Invoices', parentId: '  ' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_BODY',
      data: { issues: [{ path: 'parentId', message: 'must not be blank' }] },
    });
    expect(queries.some((q) => q.text.includes('app.folders'))).toBe(false);
  });

  it.each([
    [
      'a backslash',
      'quarter\\one',
      'must not contain a path separator ("/" or "\\")',
    ],
    ['a tab', 'quarter\tone', 'must not contain a control character'],
    ['an escape', 'quarter\u001bone', 'must not contain a control character'],
    ['a slash', 'a/b', 'must not contain a path separator ("/" or "\\")'],
    ['only dots', '..', 'must not be "." or ".."'],
  ])(
    'refuses a name carrying %s with FOLDER_NAME_INVALID naming the rule, before any folder query',
    async (_what, name, rule) => {
      const { sql, queries } = fakeSql();
      const res = await post(sql, { name });
      expect(res.status).toBe(400);
      // The sentence says what to fix and `data.issues` names the field —
      // "Invalid folder name" was the one refusal in the family that said
      // neither (2026-09-13 evaluation, E2-07).
      expect(await res.json()).toEqual({
        error: `Folder name ${rule}`,
        code: 'FOLDER_NAME_INVALID',
        data: { issues: [{ path: 'name', message: rule }] },
      });
      expect(queries.some((q) => q.text.includes('app.folders'))).toBe(false);
    },
  );

  it('hands the domain the name trimmed and NFC-normalized', async () => {
    const { sql, queries } = fakeSql({
      sibling: { id: 'fold-cafe', name: 'Café' },
    });
    const res = await post(sql, { name: ' Cafe\u0301 ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      folder: { id: 'fold-cafe', name: 'Café' },
      created: false,
    });
    // The sibling is matched by Postgres's own fold of both sides, so the name
    // goes to the lookup as it was given, composed and trimmed, capital and
    // all: a name folded before it is bound would read `café` here.
    const lookup = queries.find((q) =>
      q.text.includes('lower(name) = lower($?)'),
    );
    expect(lookup?.values).toContain('Café');
    expect(lookup?.values).not.toContain('café');
  });
});

describe('POST /projects/{id}/folders folder:mutate budget', () => {
  it('answers the standard 429 with Retry-After when the org budget is spent', async () => {
    const { sql, queries } = fakeSql({ spent: true });
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/folders',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Invoices' }),
      },
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await res.json()).toMatchObject({
      code: 'RATE_LIMITED',
      error: expect.stringMatching(/^Too many requests — retry after \d+ ms$/),
    });
    const charge = queries.find((q) =>
      q.text.includes('INSERT INTO app.rate_limits'),
    );
    expect(charge?.values).toContain('folder:mutate');
    expect(charge?.values).toContain('org:org-1');
    expect(queries.some((q) => q.text.includes('app.folders'))).toBe(false);
  });
});

/**
 * The workspace is no longer create-only: a project file and a project
 * folder can be deleted through the same door that created them. The
 * regression under test: an integrator's mistakes accumulated permanently —
 * nothing this family created could be removed through the API.
 */
/**
 * The single-file read the listing used to be the only route to: a poller
 * waiting for one upload's `indexing` walked the whole project listing
 * (2026-09-14 evaluation, g3-5). The row is the listing's row; the absences
 * are the delete's opaque 404.
 */
describe('GET /projects/{id}/files/{documentId}', () => {
  it('answers the file row of a live file of this project', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ file: { id: 'd-1' } });
  });

  it('refuses a query parameter like every lookup', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1?limit=5',
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_QUERY' });
  });

  it.each([
    { projectId: 'other-project' },
    { organizationId: 'other-org' },
    { fileRef: null },
    { lifecycleStatus: 'trashed' },
  ])(
    'answers the opaque 404 for a document outside the live project file set: %j',
    async (shape) => {
      const { sql } = fakeSql({ document: shape });
      const res = await mount(sql).request(
        'http://localhost/projects/p-1/files/d-1',
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });
    },
  );
});

describe('DELETE /projects/{id}/files/{documentId}', () => {
  it('purges a file of this project and answers 204', async () => {
    const { deleteDocumentHard } =
      await import('../domains/documents/service.ts');
    vi.mocked(deleteDocumentHard).mockClear();
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1',
      { method: 'DELETE' },
    );
    expect(res.status).toBe(204);
    expect(deleteDocumentHard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1' }),
      'd-1',
    );
  });

  it.each([
    { projectId: 'other-project' },
    { organizationId: 'other-org' },
    { fileRef: null },
    { lifecycleStatus: 'trashed' },
  ])(
    'answers the opaque 404 for a document outside the live project file set: %j',
    async (shape) => {
      const { deleteDocumentHard } =
        await import('../domains/documents/service.ts');
      vi.mocked(deleteDocumentHard).mockClear();
      const { sql } = fakeSql({ document: shape });
      const res = await mount(sql).request(
        'http://localhost/projects/p-1/files/d-1',
        { method: 'DELETE' },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });
      expect(deleteDocumentHard).not.toHaveBeenCalled();
    },
  );

  it('answers the purge refusals in the shared envelope', async () => {
    const { deleteDocumentHard } =
      await import('../domains/documents/service.ts');
    vi.mocked(deleteDocumentHard).mockRejectedValueOnce(
      new PurgeIncompleteError('d-1', [
        { ref: 'acme/blob-1', stage: 'corpus', message: 'corpus down' },
      ]),
    );
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files/d-1',
      { method: 'DELETE' },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'PURGE_INCOMPLETE' });
  });
});

/**
 * The REST twin of the project Knowledge tab's "Index now" (round e,
 * E5-01): a file bound with the default `skipRagIndexing: true` had no
 * path into the corpus from REST — the Hub door answers its opaque 404 for
 * a project file — short of deleting and re-binding it. The door runs the
 * core the Hub door runs (`queueRagIndexingRetry`: the write role, the
 * budget, the skips, the opt-out lifted) and answers its `{status,
 * reason}`; the gate and the opaque 404 are the delete sibling's.
 */
describe('POST /projects/{id}/files/{documentId}/retry-indexing', () => {
  const retry = (sql: Sql, role?: string) =>
    mount(sql, role).request(
      'http://localhost/projects/p-1/files/d-1/retry-indexing',
      { method: 'POST' },
    );
  const core = async () => {
    const { queueRagIndexingRetry } =
      await import('../domains/documents/service.ts');
    return vi.mocked(queueRagIndexingRetry);
  };

  beforeEach(async () => {
    (await core()).mockClear();
  });

  it('hands the live file of this project to the shared core and answers indexing', async () => {
    const { sql } = fakeSql();
    const res = await retry(sql);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'indexing' });
    expect(await core()).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1', userId: 'user-1' }),
      expect.objectContaining({ id: 'd-1', fileRef: 'acme/blob-1' }),
    );
  });

  const skips: { outcome: RagRetryOutcome; reason: string }[] = [
    { outcome: { kind: 'untracked-blob' }, reason: 'untracked-blob' },
    {
      outcome: { kind: 'unsupported', error: 'No extractor for .xyz' },
      reason: 'unsupported',
    },
    { outcome: { kind: 'in-progress' }, reason: 'in-progress' },
  ];
  it.each(skips)(
    'answers the core’s $reason skip as {status: skipped, reason}',
    async ({ outcome, reason }) => {
      (await core()).mockResolvedValueOnce(outcome);
      const { sql } = fakeSql();
      const res = await retry(sql);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'skipped', reason });
    },
  );

  it.each([
    { projectId: 'other-project' },
    { organizationId: 'other-org' },
    { fileRef: null },
    { lifecycleStatus: 'trashed' },
    null,
  ])(
    'answers the opaque 404 for a document outside the live project file set, the core never asked: %j',
    async (shape) => {
      const { sql } = fakeSql({ document: shape });
      const res = await retry(sql);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'FILE_NOT_FOUND' });
      expect(await core()).not.toHaveBeenCalled();
    },
  );

  it('refuses a member and an archived project like the delete sibling, the core never asked', async () => {
    const member = await retry(fakeSql().sql, 'member');
    expect(member.status).toBe(403);
    expect(await member.json()).toMatchObject({ code: 'RBAC_FORBIDDEN' });
    const archived = await retry(
      fakeSql({ project: () => ({ archivedAt: 1_700_000_000_500 }) }).sql,
    );
    expect(archived.status).toBe(403);
    expect(await archived.json()).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    expect(await core()).not.toHaveBeenCalled();
  });

  it('answers the core’s own refusals in the shared envelope: the write role and the retry budget', async () => {
    (await core()).mockRejectedValueOnce(
      new DocumentError('RBAC_FORBIDDEN', 'Insufficient role', 403),
    );
    const forbidden = await retry(fakeSql().sql);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'RBAC_FORBIDDEN' });
    (await core()).mockRejectedValueOnce(
      new RateLimitExceededError('Rate limit exceeded', 3_542),
    );
    const limited = await retry(fakeSql().sql);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('4');
    expect(await limited.json()).toMatchObject({
      code: 'RATE_LIMITED',
      data: { retryAfterMs: 3_542 },
    });
  });
});

describe('DELETE /projects/{id}/folders/{folderId}', () => {
  it('cascades over the folder on the folder:mutate budget and answers 204', async () => {
    const { deleteFolderCascade } =
      await import('../domains/documents/service.ts');
    vi.mocked(deleteFolderCascade).mockClear();
    const { sql, queries } = fakeSql({ folder: {} });
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/folders/fold-1',
      { method: 'DELETE' },
    );
    expect(res.status).toBe(204);
    expect(deleteFolderCascade).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-1' }),
      'fold-1',
    );
    const charge = queries.find((q) =>
      q.text.includes('INSERT INTO app.rate_limits'),
    );
    expect(charge?.values).toContain('folder:mutate');
  });

  it.each([{ projectId: 'other-project' }, { organizationId: 'other-org' }])(
    'answers the opaque 404 for a folder of another project or organization: %j',
    async (shape) => {
      const { deleteFolderCascade } =
        await import('../domains/documents/service.ts');
      vi.mocked(deleteFolderCascade).mockClear();
      const { sql } = fakeSql({ folder: shape });
      const res = await mount(sql).request(
        'http://localhost/projects/p-1/folders/fold-1',
        { method: 'DELETE' },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'FOLDER_NOT_FOUND' });
      expect(deleteFolderCascade).not.toHaveBeenCalled();
    },
  );

  it('answers 404 for a folder nobody has', async () => {
    const { sql } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/folders/fold-9',
      { method: 'DELETE' },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'FOLDER_NOT_FOUND' });
  });
});

/**
 * `folderId` on the files listing is three-valued at the door: absent lists
 * every file of the project, `root` the files in no folder (the project
 * root — a root no folder id could name, so until 1.10.0 REST had no way to
 * ask for it), any other value one folder of THIS project, else the opaque
 * 404. The SQL speaks `skip` / `IS NOT DISTINCT FROM` for the three.
 */
describe('GET /projects/:id/files folder filter', () => {
  const FOLDER_CLAUSE = 'OR d.folder_id IS NOT DISTINCT FROM $?';
  const filesQuery = (queries: Captured[]): Captured => {
    const hit = queries.find((q) => q.text.includes(FOLDER_CLAUSE));
    if (!hit) throw new Error('no files listing query');
    return hit;
  };
  /** The `(skip OR d.folder_id IS NOT DISTINCT FROM folder)` pair as bound. */
  const boundFolder = (query: Captured): { skip: unknown; folder: unknown } => {
    const at = query.text.indexOf(FOLDER_CLAUSE);
    const placeholders = query.text.slice(0, at).split('$?').length - 1;
    return {
      skip: query.values[placeholders - 1],
      folder: query.values[placeholders],
    };
  };
  const folderLookup = (queries: Captured[]): boolean =>
    queries.some((q) =>
      q.text.startsWith('SELECT id FROM app.folders WHERE id'),
    );

  it('lists every file of the project when no folderId is given', async () => {
    const { sql, queries } = fakeSql();
    const res = await mount(sql).request('http://localhost/projects/p-1/files');
    expect(res.status).toBe(200);
    expect(folderLookup(queries)).toBe(false);
    expect(boundFolder(filesQuery(queries))).toEqual({
      skip: true,
      folder: null,
    });
  });

  it('reads folderId=root as the files in no folder, without a folder lookup', async () => {
    const { sql, queries } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files?folderId=root',
    );
    expect(res.status).toBe(200);
    expect(folderLookup(queries)).toBe(false);
    expect(boundFolder(filesQuery(queries))).toEqual({
      skip: false,
      folder: null,
    });
  });

  it('still answers the opaque 404 for a folder id that is not this project’s', async () => {
    const { sql, queries } = fakeSql();
    const res = await mount(sql).request(
      'http://localhost/projects/p-1/files?folderId=fold-9',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    expect(folderLookup(queries)).toBe(true);
  });
});
