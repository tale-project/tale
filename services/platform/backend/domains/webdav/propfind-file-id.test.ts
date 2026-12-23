// @vitest-environment node

/**
 * The id Tale's own WebDAV door serves (`oc:fileid`) — a request that names it
 * is answered with the id of the folder or document, which stays what it was
 * through a rename and a move, and which is given only for what the asker may
 * already see. The protocol layer (`lib/webdav`) is the real one, and so are
 * the tree queries behind it; only the rows come from an in-memory database
 * that answers the statements those queries send, by their text.
 */

import type { Sql } from 'postgres';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { dispatch } from '../../../lib/webdav/handler.ts';
import {
  bodyToText,
  makeRequest,
  makeStubCtx,
  setupHmacEnv,
  TEST_ORG_ID,
  xmlParser,
} from '../../../lib/webdav/test-helpers.ts';

const caller = vi.hoisted(() => ({
  role: 'member',
  teamIds: [] as string[],
}));

vi.mock('../../auth/membership.ts', () => ({
  findOrganizationMember: vi.fn(() => Promise.resolve({ role: caller.role })),
  getUserTeamIds: vi.fn(() => Promise.resolve(caller.teamIds)),
}));

const { webdavHandlers } = await import('./handlers.ts');

const OTHER_ORG = 'org_other_456';

interface Folder {
  id: string;
  orgId: string;
  name: string;
  parentId: string | null;
  projectId: string | null;
  teamTags: string[];
}

interface Doc {
  id: string;
  orgId: string;
  title: string;
  folderId: string | null;
  projectId: string | null;
  teamTags: string[];
}

const folder = (
  id: string,
  name: string,
  over: Partial<Folder> = {},
): Folder => ({
  id,
  orgId: TEST_ORG_ID,
  name,
  parentId: null,
  projectId: null,
  teamTags: [],
  ...over,
});

const doc = (id: string, title: string, over: Partial<Doc> = {}): Doc => ({
  id,
  orgId: TEST_ORG_ID,
  title,
  folderId: null,
  projectId: null,
  teamTags: [],
  ...over,
});

/** The rows of the world: what the asker's organization holds, and what
 * another organization holds beside it. */
function world() {
  return {
    folders: [
      folder('f-public', 'Public'),
      folder('f-legal', 'Legal', { teamTags: ['team-legal'] }),
      folder('f-inner', 'Inner', { parentId: 'f-public' }),
      folder('f-project', 'Project room', { projectId: 'p-1' }),
      folder('f-foreign', 'Foreign', { orgId: OTHER_ORG }),
    ],
    docs: [
      doc('d-readme', 'readme.pdf'),
      doc('d-plan', 'plan.pdf', { folderId: 'f-public' }),
      doc('d-brief', 'brief.pdf', {
        folderId: 'f-legal',
        teamTags: ['team-legal'],
      }),
      doc('d-secret', 'secret.pdf', { projectId: 'p-1' }),
      doc('d-foreign', 'foreign.pdf', { orgId: OTHER_ORG }),
    ],
  };
}

/** The database the tree queries ask: rows by organization, parent, name and
 * id, the audience left to the queries' own check of what comes back. */
function database(rows: ReturnType<typeof world>): Sql {
  const folderRow = (f: Folder) => ({ createdAt: 1, ...f });
  const docRow = (d: Doc) => ({
    fileRef: null,
    mimeType: 'application/pdf',
    extension: 'pdf',
    contentHash: null,
    sourceProvider: 'webdav',
    sourceModifiedAt: null,
    lifecycleStatus: null,
    record: null,
    createdBy: 'u1',
    createdAt: 1,
    ...d,
  });
  const answer = (text: string, bound: unknown[]): unknown[] => {
    const has = (part: string) => text.includes(part);
    // `SELECT ${sql.unsafe(COLUMNS)} …` carries the column list as its first
    // value; what the queries filter by follows it.
    const values = text.startsWith('SELECT ? FROM') ? bound.slice(1) : bound;
    if (has('FROM app.folders WHERE id = ? AND org_id = ?')) {
      return rows.folders
        .filter((f) => f.id === values[0] && f.orgId === values[1])
        .map(folderRow);
    }
    if (has('FROM app.folders WHERE org_id = ? AND project_id IS NULL AND')) {
      const [orgId, parentId, third] = values;
      const byName = has('AND name = ?');
      return rows.folders
        .filter(
          (f) =>
            f.orgId === orgId &&
            f.projectId === null &&
            f.parentId === parentId &&
            (!byName || f.name === third),
        )
        .sort((a, b) =>
          // The listing's own `ORDER BY name ASC`.
          has('ORDER BY name ASC') ? a.name.localeCompare(b.name) : 0,
        )
        .map(folderRow);
    }
    if (has('FROM app.documents WHERE id = ? AND org_id = ?')) {
      return rows.docs
        .filter((d) => d.id === values[0] && d.orgId === values[1])
        .map(docRow);
    }
    if (has('FROM app.documents WHERE org_id = ?')) {
      const [orgId, third, fourth] = values;
      const byTitle = has('AND title = ?');
      const folderId = byTitle ? fourth : third;
      return rows.docs
        .filter(
          (d) =>
            d.orgId === orgId &&
            d.folderId === folderId &&
            (!byTitle || d.title === third),
        )
        .map(docRow);
    }
    return [];
  };
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) =>
    Promise.resolve(
      answer(strings.join('?').replace(/\s+/g, ' ').trim(), values),
    );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for postgres.js
  return Object.assign(tag, { unsafe: (raw: string) => raw }) as unknown as Sql;
}

let rows: ReturnType<typeof world>;

beforeAll(() => {
  setupHmacEnv();
});

beforeEach(() => {
  rows = world();
  caller.role = 'member';
  caller.teamIds = [];
});

interface Response207 {
  href: string;
  propstat: {
    status: string;
    prop: { fileid?: string | { '#text': string } };
  }[];
}

const NAMES_THE_ID = `<?xml version="1.0"?><D:propfind xmlns:D="DAV:" xmlns:oc="http://owncloud.org/ns"><D:prop><D:displayname/><oc:fileid/></D:prop></D:propfind>`;

/** One PROPFIND through the protocol layer and the real tree queries. */
async function propfind(pathname: string, depth: '0' | '1' = '1') {
  const handlers = webdavHandlers(database(rows));
  const queries = Object.fromEntries(
    [
      'webdav/tree_queries:resolvePath',
      'webdav/tree_queries:listCollection',
      'webdav/tree_queries:getDocumentProps',
    ].map((name) => [name, (args: unknown) => handlers[name]?.(args)]),
  );
  const res = await dispatch(
    makeRequest({
      method: 'PROPFIND',
      pathname,
      headers: { Depth: depth },
      authenticated: true,
      body: NAMES_THE_ID,
    }),
    makeStubCtx({
      queries: {
        ...queries,
        'webdav/lock_queries:findLockForPath': () => ({ lock: null }),
      },
    }),
  );
  const text = await bodyToText(res.body);
  if (res.status !== 207) return { status: res.status, text, ids: [] };
  const responses = (
    xmlParser.parse(text) as { multistatus: { response: Response207[] } }
  ).multistatus.response;
  const ids = responses.map((response): [string, string | null] => {
    const group = response.propstat.find(
      (propstat) => propstat.prop.fileid !== undefined,
    );
    const id = group?.prop.fileid;
    const served =
      group?.status.includes('200') === true
        ? typeof id === 'object'
          ? id['#text']
          : (id ?? null)
        : null;
    return [response.href, served];
  });
  return { status: res.status, text, ids };
}

describe('the id Tale’s own WebDAV door serves', () => {
  it('is the folder’s or document’s own id, for a request that names it [WEBDAV-R5]', async () => {
    caller.role = 'admin';
    const root = await propfind('/dav/myorg/documents/');
    expect(root.status).toBe(207);
    expect(root.ids).toEqual([
      ['/dav/myorg/documents/', null],
      ['/dav/myorg/documents/Legal/', 'f-legal'],
      ['/dav/myorg/documents/Public/', 'f-public'],
      ['/dav/myorg/documents/readme.pdf', 'd-readme'],
    ]);
    const inner = await propfind('/dav/myorg/documents/Public/');
    expect(inner.ids).toEqual([
      ['/dav/myorg/documents/Public/', 'f-public'],
      ['/dav/myorg/documents/Public/Inner/', 'f-inner'],
      ['/dav/myorg/documents/Public/plan.pdf', 'd-plan'],
    ]);
    const single = await propfind('/dav/myorg/documents/Public/plan.pdf', '0');
    expect(single.ids).toEqual([
      ['/dav/myorg/documents/Public/plan.pdf', 'd-plan'],
    ]);
  });

  it('stays what it was when the folder is renamed or moved, and the document too [WEBDAV-R6]', async () => {
    const before = await propfind('/dav/myorg/documents/Public/');
    expect(before.ids).toContainEqual([
      '/dav/myorg/documents/Public/Inner/',
      'f-inner',
    ]);

    // Rename `Inner` and move it under `Legal`'s sibling at the root.
    const inner = rows.folders.find((f) => f.id === 'f-inner');
    const plan = rows.docs.find((d) => d.id === 'd-plan');
    if (inner === undefined || plan === undefined) throw new Error('fixture');
    inner.name = 'Inner 2027';
    inner.parentId = null;
    plan.title = 'plan v2.pdf';
    plan.folderId = 'f-inner';

    const moved = await propfind('/dav/myorg/documents/');
    expect(moved.ids).toContainEqual([
      '/dav/myorg/documents/Inner%202027/',
      'f-inner',
    ]);
    const within = await propfind('/dav/myorg/documents/Inner%202027/');
    expect(within.ids).toEqual([
      ['/dav/myorg/documents/Inner%202027/', 'f-inner'],
      ['/dav/myorg/documents/Inner%202027/plan%20v2.pdf', 'd-plan'],
    ]);
    // The old address no longer answers: a client finds the folder by its id.
    expect((await propfind('/dav/myorg/documents/Public/Inner/')).status).toBe(
      404,
    );
  });

  it('is given only for what the asker may already see: not for another team’s folder or document [WEBDAV-R7]', async () => {
    caller.role = 'member';
    caller.teamIds = [];
    const listed = await propfind('/dav/myorg/documents/');
    expect(listed.ids.map(([href]) => href)).toEqual([
      '/dav/myorg/documents/',
      '/dav/myorg/documents/Public/',
      '/dav/myorg/documents/readme.pdf',
    ]);
    expect(listed.text).not.toContain('f-legal');
    // Asked for by name, it does not exist for them: no id, no hint.
    for (const hidden of [
      '/dav/myorg/documents/Legal/',
      '/dav/myorg/documents/Legal/brief.pdf',
    ]) {
      const refused = await propfind(hidden);
      expect(refused.status).toBe(404);
      expect(refused.text).not.toContain('f-legal');
      expect(refused.text).not.toContain('d-brief');
    }

    // The same rows, a member of the team: now they see and are told the id.
    caller.teamIds = ['team-legal'];
    const team = await propfind('/dav/myorg/documents/Legal/');
    expect(team.ids).toEqual([
      ['/dav/myorg/documents/Legal/', 'f-legal'],
      ['/dav/myorg/documents/Legal/brief.pdf', 'd-brief'],
    ]);
  });

  it('is never given for another organization’s rows, nor for a project’s files [WEBDAV-R7]', async () => {
    caller.role = 'admin';
    const listed = await propfind('/dav/myorg/documents/');
    for (const secret of ['f-foreign', 'd-foreign', 'f-project', 'd-secret']) {
      expect(listed.text).not.toContain(secret);
    }
    for (const missing of [
      '/dav/myorg/documents/Foreign/',
      '/dav/myorg/documents/foreign.pdf',
      '/dav/myorg/documents/Project%20room/',
      '/dav/myorg/documents/secret.pdf',
    ]) {
      const refused = await propfind(missing);
      expect(refused.status).toBe(404);
      expect(refused.text).not.toMatch(
        /f-foreign|d-foreign|f-project|d-secret/,
      );
    }
  });
});
