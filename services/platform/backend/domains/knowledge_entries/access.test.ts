// @vitest-environment node

/**
 * Who may read and change a knowledge entry, through both doors people use:
 * the app's routes and the REST API, over the real service. An entry follows
 * the teams of its document — for the lists, the count, the single read, the
 * history and every write — and one the caller may not read answers exactly
 * as one that does not exist.
 */

import { Hono } from 'hono';
import type { TransactionSql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import type { RestEnv } from '../../rest/shared.ts';
import {
  entryStore,
  type StoredDocument,
  type StoredEntry,
} from './access.test-support.ts';

const caller = vi.hoisted(() => ({ role: 'member', teamIds: [] as string[] }));

vi.mock('../../auth/session.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/session.ts')>()),
  requireSession:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('sessionBundle', { user: { id: 'u1', email: 'u@example.test' } });
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('orgId', 'org-1');
      c.set('orgMember', { role: caller.role });
      await next();
    },
}));
vi.mock('../../auth/membership.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/membership.ts')>()),
  getUserTeamIds: vi.fn(() => Promise.resolve(caller.teamIds)),
}));
vi.mock('../../jobs/enqueue.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/enqueue.ts')>()),
  addJobInTx: vi.fn(() => Promise.resolve()),
}));
vi.mock('../knowledge/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/service.ts')>()),
  markRagQueued: vi.fn(() => Promise.resolve()),
  syncRagRefHolderScopes: vi.fn(() => Promise.resolve()),
}));
vi.mock('../knowledge/release.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/release.ts')>()),
  releaseCorpusRefs: vi.fn(() =>
    Promise.resolve({ released: [], kept: [], failures: [] }),
  ),
}));
vi.mock('../../lib/org-config.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/org-config.ts')>()),
  resolveOrgSlug: vi.fn(() => Promise.resolve('acme')),
}));
vi.mock('../../lib/object-store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/object-store.ts')>()),
  resolveObjectStore: vi.fn(() => Promise.resolve({ bucket: 'b' })),
  buildObjectKey: vi.fn(() => 'acme/new-blob'),
  s3PresignPutUrl: vi.fn(() => Promise.resolve('https://store.test/put')),
}));
vi.mock('../audit_logs/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../audit_logs/service.ts')>()),
  createAuditLog: vi.fn(() => Promise.resolve()),
}));
vi.mock('../documents/hints.ts', () => ({
  emitDocumentChangeHints: vi.fn(() => Promise.resolve()),
}));

const { createKnowledgeEntryRoutes } = await import('./routes.ts');
const { createCoreRoutes } = await import('../../rest/v1-core.ts');
const { updateDocument } = await import('../documents/service.ts');
const { listEntriesForAgent, upsertKnowledgeEntryByTopic } =
  await import('./service.ts');

const document = (
  id: string,
  teamTags: string[],
  over: Partial<StoredDocument> = {},
): StoredDocument => ({
  id,
  orgId: 'org-1',
  teamTags,
  projectId: null,
  folderId: null,
  lifecycleStatus: null,
  fileRef: `s3:acme/${id}`,
  ...over,
});
const entry = (
  seq: number,
  id: string,
  topic: string,
  documentId: string | null,
  over: Partial<StoredEntry> = {},
): StoredEntry => ({
  id,
  seq,
  orgId: 'org-1',
  topic,
  topicKey: topic.toLowerCase(),
  content: `Text of ${id}`,
  status: 'active',
  source: 'manual',
  documentId,
  createdBy: 'writer',
  createdAt: 1_700_000_000_000 + seq,
  supersededBy: null,
  supersededAt: null,
  deletedAt: null,
  ...over,
});

/** Restricted rows sit between the open ones, so a page that filtered after
 * the query would come back short. */
const freshStore = () =>
  entryStore({
    documents: [
      document('doc-open', []),
      document('doc-legal', ['legal']),
      document('doc-shared', ['hr', 'finance']),
      document('doc-project', [], { projectId: 'project-1' }),
    ],
    folders: [{ id: 'folder-legal', orgId: 'org-1', teamTags: ['legal'] }],
    entries: [
      entry(1, 'legacy', 'Opening hours', null),
      entry(2, 'legal-old', 'Contract terms', 'doc-legal', {
        status: 'superseded',
        supersededBy: 'legal',
        supersededAt: 1_700_000_000_003,
      }),
      entry(3, 'legal', 'Contract terms', 'doc-legal'),
      entry(4, 'open', 'Refund policy', 'doc-open'),
      entry(5, 'shared', 'Salary bands', 'doc-shared'),
      entry(6, 'project', 'Project note', 'doc-project'),
      entry(7, 'orphan', 'Lost note', 'doc-missing'),
      entry(8, 'foreign', 'Foreign note', null, { orgId: 'org-2' }),
    ],
  });
type Store = ReturnType<typeof freshStore>;

const EVERYTHING = ['orphan', 'project', 'shared', 'open', 'legal', 'legacy'];
const READERS = [
  ['a member of the team', 'member', ['legal'], ['open', 'legal', 'legacy']],
  [
    'a member of one of several teams',
    'member',
    ['finance'],
    ['shared', 'open', 'legacy'],
  ],
  ['a member of another team', 'editor', ['sales'], ['open', 'legacy']],
  ['a member without a team', 'developer', [], ['open', 'legacy']],
  ['an Owner', 'owner', [], EVERYTHING],
  ['an Admin', 'admin', [], EVERYTHING],
] as const;

function appDoor(store: Store) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the session middleware is replaced above
  const routes = createKnowledgeEntryRoutes({
    sql: store.sql,
    auth: {} as Auth,
  });
  return (path: string, init?: RequestInit) =>
    routes.request(`http://localhost${path || '/'}`, init);
}
function restDoor(store: Store) {
  const app = new Hono<RestEnv>();
  app.use(async (c, next) => {
    c.set('userId', 'u1');
    c.set('userEmail', 'u@example.test');
    c.set('organizationId', 'org-1');
    c.set('orgSlug', 'acme');
    c.set('role', caller.role);
    c.set('orgExplicit', false);
    c.set('clientIp', '203.0.113.9');
    c.set('apiKeyId', 'key-1');
    c.set('apiKeyOwner', null);
    return next();
  });
  app.route('/', createCoreRoutes({ sql: store.sql }));
  return (path: string, init?: RequestInit) =>
    app.request(`http://localhost/knowledge-entries${path}`, init);
}
const DOORS = [
  { door: 'app', open: appDoor, editMethod: 'POST' },
  { door: 'REST', open: restDoor, editMethod: 'PATCH' },
];

const as = (role: string, teamIds: readonly string[]) => {
  caller.role = role;
  caller.teamIds = [...teamIds];
};
const body = (method: string, value: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});
const answerOf = async (res: Response) => ({
  status: res.status,
  text: await res.text(),
});
interface Listing {
  rows?: { id: string }[];
  page?: { id: string }[];
  nextCursor?: number | null;
  continueCursor?: string;
}
const idsOf = (answer: Listing) =>
  (answer.rows ?? answer.page ?? []).map((row) => row.id);
async function listing(res: Response): Promise<Listing> {
  expect(res.status).toBe(200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the listing's own shape
  return (await res.json()) as Listing;
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(new Response(null, { status: 200 })),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(DOORS)(
  'reading entries through the $door door [KENTRY-R14]',
  ({ door, open }) => {
    it.each(READERS)('lists for %s', async (_who, role, teams, visible) => {
      as(role, teams);
      expect(idsOf(await listing(await open(freshStore())('')))).toEqual(
        visible,
      );
    });

    it.each(READERS)(
      'pages for %s without a short page or a trace of hidden rows',
      async (_who, role, teams, visible) => {
        as(role, teams);
        const request = open(freshStore());
        const seen: string[] = [];
        let cursor = '';
        do {
          const page = await listing(
            await request(
              `?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
            ),
          );
          expect(idsOf(page)).toHaveLength(1);
          seen.push(...idsOf(page));
          cursor = String(page.nextCursor ?? page.continueCursor ?? '');
        } while (cursor !== '' && seen.length < 20);
        expect(seen).toEqual(visible);
      },
    );

    it('finds a restricted topic for its team alone', async () => {
      const request = open(freshStore());
      as('member', ['legal']);
      expect(
        idsOf(await listing(await request('?topic=contract%20terms'))),
      ).toEqual(['legal']);
      as('member', ['sales']);
      expect(
        idsOf(await listing(await request('?topic=contract%20terms'))),
      ).toEqual([]);
    });

    it('shows the history, replaced versions too, to the team and administrators alone', async () => {
      const request = open(freshStore());
      const unknown = await answerOf(await request('/nowhere/versions'));
      for (const id of ['legal', 'legal-old']) {
        for (const [role, teams] of [
          ['member', ['legal']],
          ['admin', []],
        ] as const) {
          as(role, teams);
          const res = await request(`/${id}/versions`);
          expect(res.status).toBe(200);
          const { versions } = (await res.json()) as {
            versions: { id: string }[];
          };
          expect(versions.map((v) => v.id)).toEqual(['legal', 'legal-old']);
        }
        as('editor', ['sales']);
        expect(await answerOf(await request(`/${id}/versions`))).toEqual(
          unknown,
        );
      }
      const openChain = await request('/open/versions');
      expect(await openChain.text()).toContain('Text of open');
    });

    it('follows a move into a team folder at once, without rewriting the entry', async () => {
      const store = freshStore();
      const request = open(store);
      as('member', ['sales']);
      expect(idsOf(await listing(await request('')))).toContain('open');
      await updateDocument(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the double is the transaction
        store.sql as unknown as TransactionSql,
        {
          organizationId: 'org-1',
          userId: 'u-admin',
          email: 'a@example.test',
          role: 'admin',
          teamIds: [],
        },
        { documentId: 'doc-open', folderId: 'folder-legal' },
      );
      expect(idsOf(await listing(await request('')))).toEqual(['legacy']);
      as('member', ['legal']);
      expect(idsOf(await listing(await request('')))).toContain('open');
    });

    if (door === 'app') {
      it.each(READERS)('counts for %s', async (_who, role, teams, visible) => {
        as(role, teams);
        const res = await open(freshStore())('/count');
        expect(await res.json()).toEqual({ count: visible.length });
      });
    } else {
      it('reads one entry, a replaced version too, as the team or not at all', async () => {
        const request = open(freshStore());
        for (const id of ['legal', 'legal-old']) {
          as('member', ['legal']);
          expect((await request(`/${id}`)).status).toBe(200);
          as('owner', []);
          expect((await request(`/${id}`)).status).toBe(200);
          as('editor', ['sales']);
          const hidden = await answerOf(await request(`/${id}`));
          expect(hidden.status).toBe(404);
          expect(hidden).toEqual(await answerOf(await request('/nowhere')));
        }
        expect((await request('/open')).status).toBe(200);
        expect((await request('/legacy')).status).toBe(200);
      });

      it('lists replaced versions for the team alone', async () => {
        const request = open(freshStore());
        as('member', ['legal']);
        expect(
          idsOf(await listing(await request('?status=superseded'))),
        ).toEqual(['legal-old']);
        as('member', ['sales']);
        expect(
          idsOf(await listing(await request('?status=superseded'))),
        ).toEqual([]);
      });
    }
  },
);

describe.each(DOORS)(
  'changing entries through the $door door [KENTRY-R14]',
  ({ open, editMethod }) => {
    const draft = { topic: 'Contract terms', content: 'Rewritten' };

    it('answers an edit and a delete of a hidden entry as of a missing one', async () => {
      const store = freshStore();
      const request = open(store);
      const before = structuredClone(store.entries);
      as('editor', ['sales']);
      for (const id of ['legal', 'legal-old']) {
        const edit = await answerOf(
          await request(`/${id}`, body(editMethod, draft)),
        );
        expect(edit.status).toBe(404);
        expect(edit).toEqual(
          await answerOf(await request('/nowhere', body(editMethod, draft))),
        );
        const removal = await answerOf(
          await request(`/${id}`, { method: 'DELETE' }),
        );
        expect(removal.status).toBe(404);
        expect(removal).toEqual(
          await answerOf(await request('/nowhere', { method: 'DELETE' })),
        );
      }
      expect(store.entries).toEqual(before);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('says a topic is taken and nothing of the entry, to everyone alike', async () => {
      const store = freshStore();
      const request = open(store);
      const before = structuredClone(store.entries);
      const create = body('POST', { ...draft, topic: 'CONTRACT terms' });
      const rename = body(editMethod, { ...draft, topic: 'CONTRACT terms' });
      as('editor', ['legal']);
      const inTeam = await answerOf(await request('', create));
      as('editor', ['sales']);
      const outside = await answerOf(await request('', create));
      expect(outside.status).toBe(409);
      expect(outside).toEqual(inTeam);
      const renamed = await answerOf(await request('/open', rename));
      expect(renamed.status).toBe(409);
      for (const { text } of [outside, renamed]) {
        expect(text).toContain('CONTRACT terms');
        expect(text).not.toMatch(/Contract terms|Text of|legal/);
      }
      expect(store.entries).toEqual(before);
    });

    it('keeps the teams of the document on a new version', async () => {
      const store = freshStore();
      const request = open(store);
      as('editor', ['legal']);
      const res = await request('/legal', body(editMethod, draft));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ documentId: 'doc-legal' });
      expect(
        store.documents.find((d) => d.id === 'doc-legal')?.teamTags,
      ).toEqual(['legal']);
      expect(idsOf(await listing(await request('')))).toHaveLength(3);
      as('editor', ['sales']);
      expect(idsOf(await listing(await request('')))).toEqual([
        'open',
        'legacy',
      ]);
    });

    it.each([
      ['a member of the team', 'editor', ['legal'], 'legal'],
      ['an Admin', 'admin', [], 'legal'],
      ['anyone who may write, when no team is set', 'editor', [], 'open'],
      ['anyone who may write, without a document', 'editor', [], 'legacy'],
    ])('lets %s delete', async (_who, role, teams, id) => {
      const store = freshStore();
      as(role, teams);
      const res = await open(store)(`/${id}`, { method: 'DELETE' });
      expect(res.ok).toBe(true);
      expect(store.entries.find((e) => e.id === id)?.deletedAt).not.toBeNull();
    });
  },
);

describe('agents within their reach over documents [KENTRY-R14]', () => {
  const write = (store: Store, teamIds: string[], expectedVersionId?: string) =>
    upsertKnowledgeEntryByTopic(store.sql, {
      organizationId: 'org-1',
      actorId: 'agent-7',
      reader: { isAdmin: false, teamIds },
      topic: 'contract terms',
      content: 'Text of legal',
      ...(expectedVersionId !== undefined ? { expectedVersionId } : {}),
    });

  it('lists only what the reach includes', async () => {
    for (const [teamIds, visible] of [
      [['legal'], ['open', 'legal', 'legacy']],
      [[], ['open', 'legacy']],
    ]) {
      const { page } = await listEntriesForAgent(freshStore().sql, {
        organizationId: 'org-1',
        reader: { isAdmin: false, teamIds: teamIds ?? [] },
        numItems: 10,
        cursor: null,
      });
      expect(page.map((row) => row.id)).toEqual(visible);
    }
  });

  it('refuses a write outside the reach the same way whatever it says, and writes nothing', async () => {
    const store = freshStore();
    const before = structuredClone(store.entries);
    // The same text as stored, a right version and a wrong one: no answer
    // may tell them apart.
    for (const version of [undefined, 'legal', 'legal-old']) {
      expect(await write(store, ['sales'], version)).toEqual({
        outcome: 'refused',
        reason: 'topic_taken',
        current: null,
      });
    }
    expect(store.entries).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('hands back the current text inside the reach', async () => {
    const refused = await upsertKnowledgeEntryByTopic(freshStore().sql, {
      organizationId: 'org-1',
      actorId: 'agent-7',
      reader: { isAdmin: false, teamIds: ['legal'] },
      topic: 'Contract terms',
      content: 'Other text',
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      reason: 'version_required',
      current: { versionId: 'legal', content: 'Text of legal' },
    });
  });
});
