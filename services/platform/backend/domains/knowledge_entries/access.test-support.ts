/**
 * An in-memory `app.knowledge_entries` / `app.documents` pair behind a tagged
 * SQL double, for the tests of who may read an entry. Unlike a scripted
 * double it APPLIES the access rule a statement carries: the rule's fragment
 * is recognised by its exact text and judged with the values bound to it, so
 * a statement that forgets the rule answers every row, and a changed rule is
 * refused here until this model follows it. The same rule runs on real
 * Postgres in `access.integration.ts`.
 */

import type { Sql } from 'postgres';

export interface StoredDocument {
  id: string;
  orgId: string;
  teamTags: string[];
  projectId: string | null;
  folderId: string | null;
  lifecycleStatus: string | null;
  fileRef: string;
}

export interface StoredEntry {
  id: string;
  seq: number;
  orgId: string;
  topic: string;
  topicKey: string;
  content: string;
  status: string;
  source: string;
  documentId: string | null;
  createdBy: string;
  createdAt: number;
  supersededBy: string | null;
  supersededAt: number | null;
  deletedAt: number | null;
}

interface Fragment {
  fragment: string;
  values: unknown[];
}

const ACCESS_RULE =
  '(ke.document_id IS NULL OR ? OR EXISTS ( SELECT 1 FROM app.documents d WHERE d.id = ke.document_id AND d.org_id = ke.org_id AND d.project_id IS NULL AND ? ))';
const AUDIENCE_RULE =
  '(? OR cardinality(d.team_tags) = 0 OR d.team_tags && ?::text[])';

const isFragment = (value: unknown): value is Fragment =>
  typeof value === 'object' && value !== null && 'fragment' in value;

/** A stored row with the columns a statement adds to it. */
const withColumns = <Row extends object, Columns extends object>(
  row: Row,
  columns: Columns,
) => ({ ...row, ...columns });

export function entryStore(seed: {
  documents: StoredDocument[];
  entries: StoredEntry[];
  folders?: { id: string; orgId: string; teamTags: string[] }[];
}) {
  const documents = structuredClone(seed.documents);
  const entries = structuredClone(seed.entries);
  const folders = seed.folders ?? [];
  let minted = 0;

  /** The rule of one statement as a predicate; no rule admits every row. */
  const ruleOf = (values: unknown[]): ((entry: StoredEntry) => boolean) => {
    const rule = values.find(isFragment);
    if (rule === undefined) return () => true;
    const audience = rule.values[1];
    if (
      rule.fragment !== ACCESS_RULE ||
      !isFragment(audience) ||
      audience.fragment !== AUDIENCE_RULE
    ) {
      throw new Error(`unknown access rule: ${rule.fragment}`);
    }
    const teams = audience.values[1];
    if (!Array.isArray(teams)) throw new Error('the rule binds no team list');
    return (entry) => {
      if (entry.documentId === null || rule.values[0] === true) return true;
      const document = documents.find(
        (d) => d.id === entry.documentId && d.orgId === entry.orgId,
      );
      if (document === undefined || document.projectId !== null) return false;
      return (
        audience.values[0] === true ||
        document.teamTags.length === 0 ||
        document.teamTags.some((team) => teams.includes(team))
      );
    };
  };

  const newestFirst = (a: StoredEntry, b: StoredEntry) => b.seq - a.seq;
  const chain = (org: unknown, documentId: unknown, topicKey: unknown) =>
    entries.filter(
      (e) =>
        e.orgId === org &&
        e.deletedAt === null &&
        (documentId === null
          ? e.documentId === null && e.topicKey === topicKey
          : e.documentId === documentId),
    );

  const answer = (text: string, all: unknown[]): object[] => {
    const readable = ruleOf(all);
    const v = all.filter((value) => !isFragment(value));
    const live = entries.filter((e) => e.deletedAt === null);

    // The two listings and the count.
    if (text.startsWith('SELECT ke.id, ke.topic, ke.content')) {
      const [org, topic] = v;
      const cursor = v.at(-2);
      return live
        .filter((e) => e.orgId === org && e.status === 'active')
        .filter(readable)
        .filter(
          (e) =>
            typeof topic !== 'string' || e.topic.toLowerCase().includes(topic),
        )
        .filter((e) => typeof cursor !== 'number' || e.seq < cursor)
        .sort(newestFirst)
        .slice(0, Number(v.at(-1)))
        .map((e) =>
          withColumns(e, {
            ragStatus: null,
            ragIndexedAt: null,
            ragError: null,
            ragErrorCode: null,
          }),
        );
    }
    if (text.startsWith('SELECT count(*)::text AS count')) {
      const rows = live
        .filter((e) => e.orgId === v[0] && e.status === 'active')
        .filter(readable);
      return [{ count: String(rows.length) }];
    }
    if (
      text.startsWith('SELECT ? FROM app.knowledge_entries ke WHERE org_id')
    ) {
      const [, org, status, topicKey, , cursor] = v;
      return live
        .filter((e) => e.orgId === org && e.status === status)
        .filter(readable)
        .filter((e) => topicKey === null || e.topicKey === topicKey)
        .filter((e) => cursor === null || e.seq < Number(cursor))
        .sort(newestFirst)
        .slice(0, Number(v.at(-1)));
    }

    // One row, by its id.
    if (text.startsWith('SELECT ? FROM app.knowledge_entries ke WHERE id')) {
      return live
        .filter((e) => e.id === v[1] && e.orgId === v[2])
        .filter(readable);
    }
    if (
      text.startsWith('SELECT topic_key AS "topicKey", document_id') ||
      text.startsWith('SELECT ke.id, ke.status') ||
      text.startsWith('SELECT ke.status, ke.topic_key')
    ) {
      return (text.includes('deleted_at_ms IS NULL') ? live : entries)
        .filter((e) => e.id === v[0] && e.orgId === v[1])
        .filter(readable)
        .map((e) =>
          withColumns(e, {
            fileRef:
              documents.find((d) => d.id === e.documentId)?.fileRef ?? null,
          }),
        );
    }

    // A chain, and a topic's current row.
    if (text.startsWith('SELECT id, topic, content, status')) {
      return chain(v[0], v[2], v.at(-1)).sort(newestFirst);
    }
    if (text.startsWith('SELECT id FROM app.knowledge_entries')) {
      return chain(v[0], v[2], v.at(-1)).filter((e) => e.status === 'active');
    }
    if (text.startsWith('SELECT document_id AS "documentId", min(')) return [];
    if (text.startsWith('SELECT id, topic, document_id')) {
      return live
        .filter(
          (e) =>
            e.orgId === v[0] && e.topicKey === v[1] && e.status === 'active',
        )
        .map((e) =>
          withColumns(e, { documentActive: true, readable: readable(e) }),
        );
    }

    // Writes.
    if (text.startsWith('INSERT INTO app.knowledge_entries')) {
      const id = `version-${++minted}`;
      entries.push({
        id,
        seq: 1000 + minted,
        orgId: String(v[0]),
        topic: String(v[1]),
        topicKey: String(v[2]),
        content: String(v[3]),
        status: 'active',
        source: 'manual',
        documentId:
          text.includes('status, document_id') && typeof v[4] === 'string'
            ? v[4]
            : null,
        createdBy: 'writer',
        createdAt: 1,
        supersededBy: null,
        supersededAt: null,
        deletedAt: null,
      });
      return [{ id }];
    }
    if (text.startsWith("UPDATE app.knowledge_entries SET status = 'supers")) {
      const row = entries.find((e) => e.id === v[2]);
      if (row) {
        row.status = 'superseded';
        row.supersededBy = String(v[0]);
        row.supersededAt = Number(v[1]);
      }
      return [];
    }
    if (text.startsWith('UPDATE app.knowledge_entries SET document_id')) {
      const row = entries.find((e) => e.id === v[1]);
      if (row) row.documentId = String(v[0]);
      return [];
    }
    if (text.startsWith('UPDATE app.knowledge_entries SET deleted_at_ms')) {
      const gone = text.includes('WHERE id = ?')
        ? entries.filter((e) => e.id === v[1])
        : text.includes('topic_key = ?')
          ? chain(v[1], null, v[2])
          : chain(v[1], v[2], null);
      for (const row of gone) row.deletedAt = Number(v[0]);
      return [];
    }
    if (text.startsWith('INSERT INTO app.documents')) {
      const id = `document-${++minted}`;
      documents.push({
        id,
        orgId: String(v[0]),
        teamTags: [],
        projectId: null,
        folderId: null,
        lifecycleStatus: null,
        fileRef: String(v[2]),
      });
      return [{ id }];
    }
    if (text.startsWith('UPDATE app.documents SET lifecycle_status')) {
      const row = documents.find((d) => d.id === v[2]);
      if (row) row.lifecycleStatus = 'trashed';
      return [];
    }
    if (text.startsWith('UPDATE app.documents SET title = ?, folder_id = ?')) {
      const row = documents.find((d) => d.id === v.at(-1));
      if (row && Array.isArray(v[3])) {
        row.folderId = typeof v[1] === 'string' ? v[1] : null;
        row.teamTags = v[3].map(String);
      }
      return [];
    }
    if (text.startsWith('UPDATE app.documents SET title = ?, file_ref = ?')) {
      // A rotation names every column it writes; the teams must not be one.
      if (text.includes('team_')) throw new Error('a new version moved teams');
      const row = documents.find((d) => d.id === v.at(-1));
      if (row) row.fileRef = String(v[1]);
      return [];
    }
    if (text.includes('app.file_metadata')) return [{ id: 'file-1' }];

    // The documents service moving the entry's document.
    if (text.includes('FROM app.documents WHERE id = ? LIMIT 1 FOR UPDATE')) {
      return documents
        .filter((d) => d.id === v.at(-1))
        .map((d) =>
          withColumns(d, {
            organizationId: d.orgId,
            title: 'entry.md',
            mimeType: 'text/markdown',
            extension: 'md',
            sourceProvider: 'knowledge',
            teamId: d.teamTags[0] ?? null,
            historyFiles: [],
            metadata: null,
            record: null,
            createdBy: 'writer',
          }),
        );
    }
    if (text.includes('FROM app.folders')) {
      return folders
        .filter((f) => v.includes(f.id))
        .map((f) =>
          withColumns(f, {
            organizationId: f.orgId,
            projectId: null,
            name: 'Team folder',
            teamId: f.teamTags[0] ?? null,
          }),
        );
    }
    if (text.includes('INSERT INTO app.rate_limits')) return [{ value: '9' }];
    if (text.startsWith('SELECT pg_advisory_xact_lock')) return [];
    throw new Error(`the entry store does not know: ${text}`);
  };

  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (text.startsWith('(')) return { fragment: text, values };
    return Promise.resolve().then(() => answer(text, values));
  };
  const sql = Object.assign(tag, {
    unsafe: (raw: string) => ({ raw }),
    json: (value: unknown) => value,
    begin: (run: (tx: unknown) => Promise<unknown>) => run(tag),
  });
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: sql as unknown as Sql,
    documents,
    entries,
  };
}
