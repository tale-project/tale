import type { Sql, TransactionSql } from 'postgres';

import { AppError } from '../../../lib/shared/errors/app-error';
import {
  FALLBACK_MIME_TYPE,
  resolveFileType,
} from '../../../lib/shared/file-types.ts';
import { isTextBasedFile } from '../../../lib/utils/text-file-types.ts';
import {
  findOrganizationMember,
  getUserTeamIds,
} from '../../auth/membership.ts';
import {
  assertGenericDocumentContentWritable,
  assertRecordTrashable,
} from '../../core/documents/access.ts';
import { extractExtension } from '../../core/documents/extract_extension.ts';
import {
  audienceClause,
  audienceMirror,
  canSeeAudience,
  isAudienceAdmin,
  type AudienceGrant,
} from '../../core/lib/audience.ts';
import { canonicalResourcePath } from '../../core/webdav/helpers.ts';
import { isUniqueViolation } from '../../db/sql.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import {
  buildObjectKey,
  deleteOrgObject,
  locateOrgObject,
  resolveObjectStore,
  s3PresignGetUrl,
  s3PresignPutUrl,
} from '../../lib/object-store.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import {
  checkIpRateLimit,
  checkOrganizationRateLimit,
  RateLimitExceededError,
} from '../../lib/rate-limit.ts';
import {
  auditDocumentCreated,
  auditDocumentRemoved,
  auditDocumentUpdated,
  auditFolderDeleted,
  type DocumentAuditActor,
} from '../documents/audit.ts';
import { registerUploadedBytes } from '../files/service.ts';
import { MAX_FOLDER_DEPTH } from '../folders/service.ts';
import {
  markRagQueued,
  syncRagDocumentScope,
  syncRagFolderSubtree,
  syncRagRefHolderScopes,
} from '../knowledge/service.ts';
import { markEntryChainDeletedForDocument } from '../knowledge_entries/service.ts';
import {
  assertNotHeld,
  LegalHoldError,
  loadActiveHolds,
} from '../legal_holds/service.ts';

/**
 * The WebDAV backing handlers — the 0.5 twins of `backend/core/webdav/*` (tree,
 * locks, app passwords, org resolve) plus the blob-upload handoff, keyed by
 * the SAME function names the REUSED `lib/webdav` protocol layer addresses
 * through its ConvexHttpClient. `client-shim.ts` maps those names here, so
 * PROPFIND/GET/PUT/MKCOL/DELETE/MOVE/COPY/LOCK/UNLOCK run the 0.4 method
 * handlers verbatim.
 *
 * Semantics carried over whole: hub-only visibility (#2545 — a
 * project-scoped document or folder never lists, never resolves, never
 * collides), bounded subtree walks with the reused read-budget contract
 * (SUBTREE_TOO_LARGE → 507), the legal-hold gates on every destructive
 * branch, controlled-record guards, lock RFC rules (ancestor
 * depth-infinity, subtree pre-check, per-password cap), and the
 * PUT-overwrite blob refcount rule (a COPY shares bytes).
 *
 * 0.5-only simplifications (each the 0.4 S3 branch made total): every blob
 * ref is `s3:<key>` so `contentHash` stays undefined (change detection uses
 * size/mtime); blob deletes run inline (no scheduler hop); the RAG
 * folder-path denormalization sync is a no-op until the 0.5 corpus rows
 * carry `folder_path` (ledger).
 */

const MAX_CHILDREN_PER_PROPFIND = 1000;
const MAX_LOCK_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_LOCKS_PER_APP_PASSWORD = 200;
const MAX_WEBDAV_BULK_NODES = 5_000;
const WEBDAV_SOURCE_PROVIDER = 'webdav';
const SYNC_SOURCE_PROVIDERS = new Set([
  'onedrive',
  'sharepoint',
  'google_drive',
  'gdrive',
  'google-drive',
  'webdav_remote',
]);

function nfc(s: string): string {
  return s.normalize('NFC');
}

interface ReadBudget {
  remaining: number;
}
function newReadBudget(): ReadBudget {
  return { remaining: MAX_WEBDAV_BULK_NODES };
}
function chargeReadBudget(budget: ReadBudget, rowsRead: number): void {
  budget.remaining -= rowsRead;
  if (budget.remaining < 0) {
    throw new AppError({ code: 'SUBTREE_TOO_LARGE' });
  }
}

// ------------------------------------------------------------------ rows

interface FolderRow {
  id: string;
  name: string;
  parentId: string | null;
  projectId: string | null;
  /** The audience (`core/lib/audience.ts`); empty = organization-wide. */
  teamTags: string[];
  createdAt: number;
}

const FOLDER_COLUMNS = `
  id, name, parent_id AS "parentId", project_id AS "projectId",
  team_tags AS "teamTags", created_at_ms::float8 AS "createdAt"
`;

interface DocRow {
  id: string;
  title: string | null;
  fileRef: string | null;
  mimeType: string | null;
  extension: string | null;
  contentHash: string | null;
  sourceProvider: string | null;
  sourceModifiedAt: number | null;
  folderId: string | null;
  projectId: string | null;
  /** The audience (`core/lib/audience.ts`); empty = organization-wide. */
  teamTags: string[];
  lifecycleStatus: string | null;
  record: unknown;
  createdBy: string | null;
  createdAt: number;
}

const DOC_COLUMNS = `
  id, title, file_ref AS "fileRef", mime_type AS "mimeType", extension,
  content_hash AS "contentHash", source_provider AS "sourceProvider",
  source_modified_at_ms::float8 AS "sourceModifiedAt",
  folder_id AS "folderId", project_id AS "projectId", team_tags AS "teamTags",
  lifecycle_status AS "lifecycleStatus", record, created_by AS "createdBy",
  created_at_ms::float8 AS "createdAt"
`;

/**
 * Who is asking, for the audience rule (`core/lib/audience.ts`): the app
 * password's owner as an organization member — an owner/admin sees every
 * team library, a member the org-wide rows plus their teams'. A call the
 * protocol layer makes without an identity fails CLOSED to the org-wide
 * rows, and so does a caller who is no longer a member.
 */
async function grantFor(
  db: Sql | TransactionSql,
  organizationId: string,
  userId: string | undefined,
): Promise<AudienceGrant> {
  if (userId === undefined || userId.length === 0) {
    return { isAdmin: false, teamIds: [] };
  }
  const [member, teamIds] = await Promise.all([
    findOrganizationMember(db, organizationId, userId),
    getUserTeamIds(db, organizationId, userId),
  ]);
  if (member === null || member.role === 'disabled') {
    return { isAdmin: false, teamIds: [] };
  }
  return { isAdmin: isAudienceAdmin(member.role), teamIds };
}

/** The physical view — every hub row, whoever asks. Collision checks and
 * legal-hold pre-walks are about what EXISTS, not what the caller sees. */
const ANY_VIEWER: AudienceGrant = { isAdmin: true, teamIds: [] };

/**
 * Who a WebDAV write is recorded under: the app-password's owner (every
 * method handler passes the authenticated `userId`), with `door: 'webdav'`
 * on the row so the trail tells a sync client's write from the UI's. A call
 * that somehow carries no user is the door's own.
 */
function webdavActor(
  organizationId: string,
  userId: string | undefined,
): DocumentAuditActor {
  return userId !== undefined && userId.length > 0
    ? { organizationId, userId, type: 'user' }
    : { organizationId, userId: 'webdav', type: 'system' };
}

const WEBDAV_DOOR = { door: 'webdav' } as const;

/** A hub row (never a project file), active, within the viewer's audience. */
function isVisibleDoc(doc: DocRow, viewer: AudienceGrant): boolean {
  return (
    (doc.lifecycleStatus ?? 'active') === 'active' &&
    doc.projectId === null &&
    canSeeAudience({ teamIds: doc.teamTags }, viewer)
  );
}

/** A hub folder within the viewer's audience. */
function isVisibleFolder(
  folder: Pick<FolderRow, 'projectId' | 'teamTags'>,
  viewer: AudienceGrant,
): boolean {
  return (
    folder.projectId === null &&
    canSeeAudience({ teamIds: folder.teamTags }, viewer)
  );
}

async function loadFolder(
  db: Sql | TransactionSql,
  organizationId: string,
  folderId: string,
): Promise<FolderRow | null> {
  const rows = await db<FolderRow[]>`
    SELECT ${db.unsafe(FOLDER_COLUMNS)} FROM app.folders
    WHERE id = ${folderId} AND org_id = ${organizationId} LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * The audience a row created under `folderId` takes — the folder's own (a
 * team folder owns the scope of everything inside it); `[]` at the root.
 */
async function folderAudience(
  db: Sql | TransactionSql,
  organizationId: string,
  folderId: string | null,
): Promise<string[]> {
  if (folderId === null) return [];
  const folder = await loadFolder(db, organizationId, folderId);
  return folder?.teamTags ?? [];
}

/** The 0.4 wire shape PROPFIND consumes: absent-not-null. */
function docMeta(doc: DocRow) {
  return {
    _id: doc.id,
    title: doc.title ?? '(untitled)',
    ...(doc.mimeType !== null ? { mimeType: doc.mimeType } : {}),
    ...(doc.extension !== null ? { extension: doc.extension } : {}),
    ...(doc.fileRef !== null ? { fileId: doc.fileRef } : {}),
    ...(doc.contentHash !== null ? { contentHash: doc.contentHash } : {}),
    creationTime: doc.createdAt,
    ...(doc.sourceModifiedAt !== null
      ? { sourceModifiedAt: doc.sourceModifiedAt }
      : {}),
    ...(doc.folderId !== null ? { folderId: doc.folderId } : {}),
    ...(doc.lifecycleStatus !== null
      ? { lifecycleStatus: doc.lifecycleStatus }
      : {}),
  };
}

async function joinDocumentMetadata(sql: Sql, doc: DocRow) {
  let size: number | null = null;
  let contentType: string | null = doc.mimeType;
  if (doc.fileRef !== null) {
    const rows = await sql<{ size: number; contentType: string }[]>`
      SELECT size::float8 AS size, content_type AS "contentType"
      FROM app.file_metadata
      WHERE storage_ref = ${doc.fileRef} LIMIT 1
    `;
    if (rows[0]) {
      size = rows[0].size;
      contentType = rows[0].contentType;
    }
  }
  return { ...docMeta(doc), size, contentType };
}

/** The record guards are pure over the record jsonb — shape it. */
function recordFields(doc: DocRow): never {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reused guards read only `record` (validated jsonb written by the records flow)
  return { record: doc.record ?? undefined } as never;
}

// ------------------------------------------------------------ tree reads

/** Hub-exact folder-by-(parent, name) lookup: project folders never match. */
async function hubFolder(
  db: Sql | TransactionSql,
  organizationId: string,
  parentId: string | null,
  name: string,
): Promise<FolderRow | null> {
  const rows = await db<FolderRow[]>`
    SELECT ${db.unsafe(FOLDER_COLUMNS)} FROM app.folders
    WHERE org_id = ${organizationId} AND project_id IS NULL
      AND parent_id IS NOT DISTINCT FROM ${parentId} AND name = ${name}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/** Walk hub folder segments to a folder id (the 0.4 findFolderByPath). */
async function findFolderByPath(
  db: Sql | TransactionSql,
  organizationId: string,
  segments: string[],
): Promise<string | null> {
  let parentId: string | null = null;
  for (const segment of segments) {
    const folder: FolderRow | null = await hubFolder(
      db,
      organizationId,
      parentId,
      segment,
    );
    if (!folder) return null;
    parentId = folder.id;
  }
  return parentId;
}

/** Absolute hub path of a folder ('/A/B'), the 0.4 buildFolderPath. */
async function buildFolderPath(
  db: Sql | TransactionSql,
  folderId: string,
): Promise<string | undefined> {
  const names: string[] = [];
  let cursor: string | null = folderId;
  for (let i = 0; i <= MAX_FOLDER_DEPTH; i++) {
    if (cursor === null) break;
    const rows: { name: string; parentId: string | null }[] = await db<
      { name: string; parentId: string | null }[]
    >`
      SELECT name, parent_id AS "parentId" FROM app.folders
      WHERE id = ${cursor} LIMIT 1
    `;
    const row = rows[0];
    if (!row) break;
    names.unshift(row.name);
    cursor = row.parentId;
  }
  return names.length > 0 ? '/' + names.join('/') : undefined;
}

async function resolveLeafDocument(
  sql: Sql,
  organizationId: string,
  folderId: string | null,
  leafName: string,
  viewer: AudienceGrant,
): Promise<string | null> {
  const matches = await sql<DocRow[]>`
    SELECT ${sql.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE org_id = ${organizationId} AND title = ${leafName}
      AND folder_id IS NOT DISTINCT FROM ${folderId}
  `;
  const exact = matches.find((d) => isVisibleDoc(d, viewer));
  if (exact) return exact.id;

  // `<title>_<docId>` disambiguation for same-title siblings (see
  // methods/propfind.ts) — split on the LAST underscore, verify both halves.
  const underscore = leafName.lastIndexOf('_');
  if (underscore > 0) {
    const titlePrefix = leafName.slice(0, underscore);
    const idPart = leafName.slice(underscore + 1);
    const rows = await sql<DocRow[]>`
      SELECT ${sql.unsafe(DOC_COLUMNS)} FROM app.documents
      WHERE id = ${idPart} AND org_id = ${organizationId} LIMIT 1
    `;
    const doc = rows[0];
    if (
      doc &&
      (doc.folderId ?? null) === folderId &&
      isVisibleDoc(doc, viewer) &&
      (doc.title ?? '') === titlePrefix
    ) {
      return doc.id;
    }
  }
  return null;
}

async function findCollision(
  db: Sql | TransactionSql,
  organizationId: string,
  parentFolderId: string | null,
  name: string,
  viewer: AudienceGrant,
): Promise<
  { kind: 'document'; id: string } | { kind: 'folder'; id: string } | null
> {
  // The PHYSICAL name space decides whether the name is taken; a taken name
  // the caller cannot see refuses outright — neither "exists" (which would
  // disclose the hidden row) nor "free" (a second row under the same name).
  const folder = await hubFolder(db, organizationId, parentFolderId, name);
  if (folder) {
    if (!isVisibleFolder(folder, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    return { kind: 'folder', id: folder.id };
  }
  const matches = await db<DocRow[]>`
    SELECT ${db.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE org_id = ${organizationId} AND title = ${name}
      AND folder_id IS NOT DISTINCT FROM ${parentFolderId}
  `;
  const doc = matches.find((d) => isVisibleDoc(d, ANY_VIEWER));
  if (doc) {
    if (!canSeeAudience({ teamIds: doc.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    return { kind: 'document', id: doc.id };
  }
  return null;
}

async function loadDoc(
  db: Sql | TransactionSql,
  organizationId: string,
  documentId: string,
): Promise<DocRow | null> {
  const rows = await db<DocRow[]>`
    SELECT ${db.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE id = ${documentId} AND org_id = ${organizationId} LIMIT 1
  `;
  return rows[0] ?? null;
}

// ------------------------------------------------------- destructive core

/** The 0.5 hold guard throws its own LegalHoldError class; the REUSED DAV
 * method handlers branch on AppError codes (403 for LEGAL_HOLD_ACTIVE) —
 * translate so a held delete never reads as a 500. */
async function translateHoldError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LegalHoldError) {
      throw new AppError({ code: 'LEGAL_HOLD_ACTIVE' });
    }
    throw error;
  }
}

async function assertWebdavDocNotHeld(
  db: Sql | TransactionSql,
  organizationId: string,
  doc: DocRow,
): Promise<void> {
  await translateHoldError(() =>
    assertNotHeld(
      db,
      organizationId,
      'document',
      doc.id,
      undefined,
      doc.createdBy ?? undefined,
    ),
  );
}

/**
 * The refs whose set of ACTIVE holders a WebDAV write moved: a copy
 * inserted beside its source, a document trashed (by a folder cascade, and
 * as an overwritten destination, too), a PUT that moved a document off its
 * old bytes. A shared ref's corpus row carries its holder's scope — the
 * lowest-id active document holding it — and none of these writes edits a
 * document's scope, so no per-edit sync follows them: the handler that ran
 * the write re-stamps these refs' holders once its transaction commits
 * (`syncRagRefHolderScopes`), rather than leaving the row to the nightly
 * reconcile.
 */
type HolderRefs = Set<string>;

async function softDeleteDocumentInner(
  tx: TransactionSql,
  organizationId: string,
  documentId: string,
  viewer: AudienceGrant,
  actor: DocumentAuditActor,
  holderRefs: HolderRefs,
): Promise<void> {
  const doc = await loadDoc(tx, organizationId, documentId);
  // A project-scoped doc is not a WebDAV resource (#2545), and neither is a
  // row outside the caller's audience — behave exactly as if the path
  // never resolved.
  if (
    !doc ||
    doc.projectId !== null ||
    !canSeeAudience({ teamIds: doc.teamTags }, viewer)
  ) {
    throw new AppError({ code: 'NOT_FOUND' });
  }
  if ((doc.lifecycleStatus ?? 'active') !== 'active') return;
  await assertWebdavDocNotHeld(tx, organizationId, doc);
  assertRecordTrashable(recordFields(doc));
  await tx`
    UPDATE app.documents SET
      lifecycle_status = 'trashed', status_changed_at_ms = ${Date.now()},
      updated_at_ms = ${Date.now()}
    WHERE id = ${documentId}
  `;
  if (doc.fileRef !== null) holderRefs.add(doc.fileRef);
  // A knowledge entry's backing document is an ordinary hub row here; the
  // entry must not outlive it (listed, counted, served, while its corpus
  // rows are dark).
  await markEntryChainDeletedForDocument(tx, organizationId, documentId);
  // Trashed, not purged: the row is in the Trash for a restore.
  await auditDocumentRemoved(tx, actor, {
    documentId,
    title: doc.title,
    mode: 'trashed',
    metadata: WEBDAV_DOOR,
  });
}

async function assertFolderTreeNotHeld(
  tx: TransactionSql,
  organizationId: string,
  folderId: string,
): Promise<void> {
  const holds = await loadActiveHolds(tx, organizationId);
  await translateHoldError(() =>
    assertNotHeld(tx, organizationId, 'folder', folderId, holds),
  );
  const budget = newReadBudget();
  const walk = async (id: string, depth: number): Promise<void> => {
    if (depth > MAX_FOLDER_DEPTH) throw new AppError({ code: 'CONFLICT' });
    const docs = await tx<DocRow[]>`
      SELECT ${tx.unsafe(DOC_COLUMNS)} FROM app.documents
      WHERE org_id = ${organizationId} AND folder_id = ${id}
      LIMIT ${budget.remaining + 1}
    `;
    chargeReadBudget(budget, docs.length);
    for (const d of docs) {
      if (!isVisibleDoc(d, ANY_VIEWER)) continue;
      await translateHoldError(() =>
        assertNotHeld(
          tx,
          organizationId,
          'document',
          d.id,
          holds,
          d.createdBy ?? undefined,
        ),
      );
    }
    const children = await tx<{ id: string }[]>`
      SELECT id FROM app.folders
      WHERE org_id = ${organizationId} AND parent_id = ${id}
      LIMIT ${budget.remaining + 1}
    `;
    chargeReadBudget(budget, children.length);
    for (const c of children) await walk(c.id, depth + 1);
  };
  await walk(folderId, 0);
}

/**
 * Trash every document under the folder and drop the folder rows, bottom
 * up. Answers how many documents it trashed; the root of the cascade
 * records ONE `folder.deleted` row carrying that count — the UI's folder
 * delete idiom — rather than a row per document.
 */
async function cascadeDeleteFolderRecursive(
  tx: TransactionSql,
  organizationId: string,
  folderId: string,
  viewer: AudienceGrant,
  actor: DocumentAuditActor,
  holderRefs: HolderRefs,
  depth = 0,
  budget: ReadBudget = newReadBudget(),
): Promise<number> {
  // Legal-hold pre-walk once at the root: never half-delete a tree. The
  // root's name is read here too — the row that names it goes last.
  let root: FolderRow | null = null;
  if (depth === 0) {
    await assertFolderTreeNotHeld(tx, organizationId, folderId);
    root = await loadFolder(tx, organizationId, folderId);
  }
  if (depth > MAX_FOLDER_DEPTH) throw new AppError({ code: 'CONFLICT' });
  let trashed = 0;
  const children = await tx<{ id: string; teamTags: string[] }[]>`
    SELECT id, team_tags AS "teamTags" FROM app.folders
    WHERE org_id = ${organizationId} AND parent_id = ${folderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, children.length);
  for (const c of children) {
    // A team folder nested in what the caller can see refuses the WHOLE
    // cascade rather than vanish unseen — the throw rolls it back.
    if (!canSeeAudience({ teamIds: c.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    trashed += await cascadeDeleteFolderRecursive(
      tx,
      organizationId,
      c.id,
      viewer,
      actor,
      holderRefs,
      depth + 1,
      budget,
    );
  }
  const docs = await tx<DocRow[]>`
    SELECT ${tx.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE org_id = ${organizationId} AND folder_id = ${folderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, docs.length);
  for (const d of docs) {
    // A WebDAV folder delete must never trash a project file (#2545), and
    // a row already out of the active lifecycle has nothing to trash.
    if (d.projectId !== null || (d.lifecycleStatus ?? 'active') !== 'active') {
      continue;
    }
    // A document outside the caller's audience refuses the whole cascade.
    if (!canSeeAudience({ teamIds: d.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    // A frozen controlled record anywhere refuses the WHOLE cascade —
    // the throw rolls the transaction back.
    assertRecordTrashable(recordFields(d));
    await tx`
      UPDATE app.documents SET
        lifecycle_status = 'trashed', status_changed_at_ms = ${Date.now()},
        updated_at_ms = ${Date.now()}
      WHERE id = ${d.id}
    `;
    if (d.fileRef !== null) holderRefs.add(d.fileRef);
    await markEntryChainDeletedForDocument(tx, organizationId, d.id);
    trashed += 1;
  }
  await tx`DELETE FROM app.folders WHERE id = ${folderId}`;
  if (depth === 0) {
    await auditFolderDeleted(tx, actor, {
      folderId,
      name: root?.name ?? '',
      metadata: { trashedDocumentCount: trashed, ...WEBDAV_DOOR },
    });
  }
  return trashed;
}

/** A hub folder the caller may see, else the opaque 404. */
async function assertVisibleFolderSrc(
  db: Sql | TransactionSql,
  organizationId: string,
  folderId: string,
  viewer: AudienceGrant,
): Promise<void> {
  const folder = await loadFolder(db, organizationId, folderId);
  if (folder === null || !isVisibleFolder(folder, viewer)) {
    throw new AppError({ code: 'NOT_FOUND' });
  }
}

async function assertNotDescendantOf(
  db: Sql | TransactionSql,
  descendantId: string,
  ancestorId: string,
): Promise<void> {
  let cursor: string | null = descendantId;
  for (let i = 0; i < MAX_FOLDER_DEPTH; i++) {
    if (cursor === null) return;
    if (cursor === ancestorId) {
      throw new AppError({ code: 'DEST_IS_DESCENDANT' });
    }
    const rows: { parentId: string | null }[] = await db<
      { parentId: string | null }[]
    >`
      SELECT parent_id AS "parentId" FROM app.folders
      WHERE id = ${cursor} LIMIT 1
    `;
    if (!rows[0]) return;
    cursor = rows[0].parentId;
  }
  throw new AppError({ code: 'CONFLICT' });
}

function lockKeyForSegments(segments: string[]): string {
  if (segments.length === 0) return '/documents';
  return '/documents/' + segments.map((s) => encodeURIComponent(s)).join('/');
}

/** Escaped `LIKE` pattern matching every lock path strictly below
 * `resourcePath`. A `>= path || '/' AND < path || '/' || U+FFFF` range is
 * NOT a prefix test on `text`: under the shipped `en_US.utf8` (libc)
 * collation punctuation is weighed after letters and U+FFFF has no usable
 * weight — on the shipped image a true descendant falls OUTSIDE that range,
 * so no member lock ever guarded its collection. Every subtree scan goes
 * through this pattern instead. */
function descendantPathPattern(resourcePath: string): string {
  const prefix = resourcePath.endsWith('/') ? resourcePath : resourcePath + '/';
  return (
    prefix
      .replaceAll('\\', '\\\\')
      .replaceAll('%', '\\%')
      .replaceAll('_', '\\_') + '%'
  );
}

async function purgeLocksAtAndBelow(
  tx: TransactionSql,
  organizationId: string,
  resourcePath: string,
  alsoDescendants: boolean,
): Promise<void> {
  await tx`
    DELETE FROM app.webdav_locks
    WHERE org_id = ${organizationId} AND resource_path = ${resourcePath}
  `;
  if (!alsoDescendants) return;
  await tx`
    DELETE FROM app.webdav_locks
    WHERE org_id = ${organizationId}
      AND resource_path LIKE ${descendantPathPattern(resourcePath)}
  `;
}

/** PUT-overwrite blob reclaim with the COPY refcount rule: while any ACTIVE
 * document still exposes the ref, everything stays. Otherwise the file rows
 * are marked trashed and the physical release rides the durable
 * `knowledge.release_refs` job — the shared refcounted seam de-indexes the
 * old ref's corpus rows (a PUT-overwrite used to strand them retrievable
 * forever) and deletes the bytes ONLY when no document holds the ref in any
 * lifecycle (a trashed twin is restorable, so its bytes now survive an
 * overwrite of the live copy), with network I/O out of this transaction. */
async function purgeOldBlob(
  tx: TransactionSql,
  organizationId: string,
  oldFileRef: string,
): Promise<void> {
  const refs = await tx<{ lifecycleStatus: string | null }[]>`
    SELECT lifecycle_status AS "lifecycleStatus" FROM app.documents
    WHERE org_id = ${organizationId} AND file_ref = ${oldFileRef}
  `;
  if (refs.some((d) => (d.lifecycleStatus ?? 'active') === 'active')) {
    return;
  }
  await tx`
    UPDATE app.file_metadata SET
      lifecycle_status = 'trashed', status_changed_at_ms = ${Date.now()},
      document_id = NULL
    WHERE storage_ref = ${oldFileRef}
      AND (lifecycle_status IS NULL OR lifecycle_status = 'active')
  `;
  await addJobInTx(tx, 'knowledge.release_refs', {
    organizationId,
    refs: [oldFileRef],
  });
}

async function deleteOrgBlobRef(
  db: Sql | TransactionSql,
  organizationId: string,
  ref: string,
): Promise<void> {
  try {
    const orgSlug = await resolveOrgSlug(db, organizationId);
    if (!orgSlug) return;
    const key = ref.startsWith('s3:') ? ref.slice(3) : ref;
    await deleteOrgObject(orgSlug, key);
  } catch (error) {
    console.warn('[webdav] blob delete failed', error);
  }
}

async function copyFolderRecursive(
  tx: TransactionSql,
  organizationId: string,
  srcFolderId: string,
  /** The source folder's own audience — kept under an org-wide destination. */
  srcTeamTags: string[],
  destParentId: string | null,
  destName: string,
  userId: string,
  viewer: AudienceGrant,
  /**
   * The audience the copy takes when the destination is a team folder (a
   * team folder owns the scope of everything inside it); `null` = the
   * destination is org-wide and every row keeps its own — the MOVE rule.
   */
  audience: string[] | null,
  holderRefs: HolderRefs,
  depth: number,
  budget: ReadBudget = newReadBudget(),
): Promise<string> {
  if (depth > MAX_FOLDER_DEPTH) throw new AppError({ code: 'CONFLICT' });
  const folderAudienceTags = audience ?? srcTeamTags;
  const mirror = audienceMirror(folderAudienceTags);
  const inserted = await tx<{ id: string }[]>`
    INSERT INTO app.folders (org_id, name, parent_id, team_id, team_tags,
                             created_by, created_at_ms)
    VALUES (${organizationId}, ${nfc(destName)}, ${destParentId},
            ${mirror.teamId}, ${folderAudienceTags}, ${userId}, ${Date.now()})
    RETURNING id
  `;
  const newFolderId = inserted[0]?.id;
  if (!newFolderId) throw new Error('folder insert failed');

  const childFolders = await tx<
    { id: string; name: string; teamTags: string[] }[]
  >`
    SELECT id, name, team_tags AS "teamTags" FROM app.folders
    WHERE org_id = ${organizationId} AND parent_id = ${srcFolderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, childFolders.length);
  for (const cf of childFolders) {
    // A team folder nested in what the caller can see refuses the WHOLE
    // copy rather than land as a twin under a wider audience — the throw
    // rolls it back (the delete cascade's rule).
    if (!canSeeAudience({ teamIds: cf.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    await copyFolderRecursive(
      tx,
      organizationId,
      cf.id,
      cf.teamTags,
      newFolderId,
      cf.name,
      userId,
      viewer,
      audience,
      holderRefs,
      depth + 1,
      budget,
    );
  }
  const childDocs = await tx<DocRow[]>`
    SELECT ${tx.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE org_id = ${organizationId} AND folder_id = ${srcFolderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, childDocs.length);
  const now = Date.now();
  const actor = webdavActor(organizationId, userId);
  for (const d of childDocs) {
    if (!isVisibleDoc(d, ANY_VIEWER)) continue;
    // A document outside the caller's audience refuses the whole copy.
    if (!canSeeAudience({ teamIds: d.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    const docTags = audience ?? d.teamTags;
    const docMirror = audienceMirror(docTags);
    const title = nfc(d.title ?? '(untitled)');
    // Same blob ref — the destination is another reference to the bytes,
    // filed under the audience the copy takes.
    const copied = await tx<{ id: string }[]>`
      INSERT INTO app.documents (
        org_id, title, file_ref, mime_type, extension, content_hash,
        source_provider, source_created_at_ms, source_modified_at_ms,
        created_by, folder_id, team_id, team_tags, created_at_ms,
        updated_at_ms
      ) VALUES (
        ${organizationId}, ${title}, ${d.fileRef},
        ${d.mimeType}, ${d.extension}, ${d.contentHash},
        ${WEBDAV_SOURCE_PROVIDER}, ${now}, ${now},
        ${userId}, ${newFolderId}, ${docMirror.teamId}, ${docTags}, ${now},
        ${now}
      )
      RETURNING id
    `;
    const copiedId = copied[0]?.id;
    if (!copiedId) throw new Error('document copy failed');
    if (d.fileRef !== null) holderRefs.add(d.fileRef);
    await auditDocumentCreated(tx, actor, {
      documentId: copiedId,
      title,
      sourceProvider: WEBDAV_SOURCE_PROVIDER,
      projectId: null,
      teamIds: docTags,
      folderId: newFolderId,
      metadata: { ...WEBDAV_DOOR, copiedFromDocumentId: d.id },
    });
  }
  return newFolderId;
}

async function fixupMovedFolderDescendants(
  tx: TransactionSql,
  organizationId: string,
  folderId: string,
  depth: number,
  budget: ReadBudget,
  /**
   * The audience the moved tree takes when its destination is a team
   * folder (a team folder owns the scope of everything inside it); `null`
   * = the destination is org-wide and every row keeps its own.
   */
  audience: string[] | null,
  viewer: AudienceGrant,
): Promise<void> {
  if (depth > MAX_FOLDER_DEPTH) throw new AppError({ code: 'CONFLICT' });
  const folderPath = await buildFolderPath(tx, folderId);
  const mirror = audience === null ? null : audienceMirror(audience);
  const docs = await tx<DocRow[]>`
    SELECT ${tx.unsafe(DOC_COLUMNS)} FROM app.documents
    WHERE org_id = ${organizationId} AND folder_id = ${folderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, docs.length);
  for (const d of docs) {
    if (!isVisibleDoc(d, ANY_VIEWER)) continue;
    // A document outside the caller's audience refuses the whole move —
    // it must never be re-homed, or re-stamped, by someone who cannot see it.
    if (!canSeeAudience({ teamIds: d.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    const detachSync =
      d.sourceProvider !== null && SYNC_SOURCE_PROVIDERS.has(d.sourceProvider);
    await tx`
      UPDATE app.documents SET
        folder_path = ${folderPath ?? null},
        team_id = ${mirror === null ? tx.unsafe('team_id') : mirror.teamId},
        team_tags = ${audience === null ? tx.unsafe('team_tags') : audience},
        source_provider = ${detachSync ? null : tx.unsafe('source_provider')},
        external_item_id = ${detachSync ? null : tx.unsafe('external_item_id')},
        drive_id = ${detachSync ? null : tx.unsafe('drive_id')},
        updated_at_ms = ${Date.now()}
      WHERE id = ${d.id}
    `;
  }
  const childFolders = await tx<{ id: string; teamTags: string[] }[]>`
    SELECT id, team_tags AS "teamTags" FROM app.folders
    WHERE org_id = ${organizationId} AND parent_id = ${folderId}
    LIMIT ${budget.remaining + 1}
  `;
  chargeReadBudget(budget, childFolders.length);
  for (const cf of childFolders) {
    // A team folder nested in the moved tree that the caller cannot see
    // refuses the whole move (the delete cascade's rule).
    if (!canSeeAudience({ teamIds: cf.teamTags }, viewer)) {
      throw new AppError({ code: 'FORBIDDEN' });
    }
    if (audience !== null && mirror !== null) {
      await tx`
        UPDATE app.folders SET team_id = ${mirror.teamId}, team_tags = ${audience}
        WHERE id = ${cf.id}
      `;
    }
    await fixupMovedFolderDescendants(
      tx,
      organizationId,
      cf.id,
      depth + 1,
      budget,
      audience,
      viewer,
    );
  }
}

// -------------------------------------------------------------- handlers

export function webdavHandlers(
  sql: Sql,
): Record<string, (raw: unknown) => Promise<unknown>> {
  const asArgs = <T>(raw: unknown): T =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shim boundary: the reused protocol layer passes exactly the 0.4 validator shapes
    raw as T;

  return {
    // ------------------------------------------------------ org resolve
    'webdav/org_queries:resolveOrgAndCheckMembership': async (raw) => {
      const args = asArgs<{ orgSlug: string; userId: string }>(raw);
      const orgs = await sql<{ id: string }[]>`
        SELECT "id" FROM "organization" WHERE "slug" = ${args.orgSlug} LIMIT 1
      `;
      const organizationId = orgs[0]?.id;
      if (organizationId === undefined) return null;
      if (args.userId.length === 0) return { organizationId };
      const members = await sql<{ role: string }[]>`
        SELECT "role" FROM "member"
        WHERE "organizationId" = ${organizationId}
          AND "userId" = ${args.userId}
        LIMIT 1
      `;
      const role = members[0]?.role;
      if (role === undefined || role === 'disabled') return null;
      return { organizationId };
    },

    // ---------------------------------------------------- app passwords
    'webdav/app_password_queries:findCandidatesByPrefix': async (raw) => {
      const args = asArgs<{ organizationId: string; prefix: string }>(raw);
      if (args.prefix.length < 4) return [];
      const rows = await sql<
        { _id: string; userId: string; passwordHashed: string }[]
      >`
        SELECT p.id AS "_id", p.user_id AS "userId",
               p.password_hashed AS "passwordHashed"
        FROM app.webdav_app_passwords p
        WHERE p.org_id = ${args.organizationId}
          AND p.password_prefix = ${args.prefix.slice(0, 4)}
          AND p.revoked_at_ms IS NULL
          -- Made with a password an admin set and the person has not replaced
          -- yet: refused until then, revoked at the change
          -- (auth/pending-credentials.ts).
          AND NOT EXISTS (
            SELECT 1 FROM app.user_password_metadata m
            WHERE m.user_id = p.user_id AND m.force_change_on_next_login
              AND p.created_at_ms >= m.password_changed_at
          )
      `;
      return rows;
    },
    'webdav/app_password_queries:chargeWebdavAuthFailure': async (raw) => {
      const args = asArgs<{ organizationId: string; clientIp: string }>(raw);
      try {
        await checkIpRateLimit(sql, 'webdav:auth-fail-ip', args.clientIp, 1);
        if (args.organizationId.length > 0) {
          await checkOrganizationRateLimit(
            sql,
            'webdav:auth-fail-org',
            args.organizationId,
            1,
          );
        }
      } catch (error) {
        if (error instanceof RateLimitExceededError) {
          throw new AppError({ code: 'RATE_LIMITED' });
        }
        throw error;
      }
      return null;
    },
    'webdav/app_password_mutations:recordAppPasswordUse': async (raw) => {
      const args = asArgs<{ id: string; at: number }>(raw);
      await sql`
        UPDATE app.webdav_app_passwords
        SET last_used_at_ms = ${args.at}
        WHERE id = ${args.id} AND revoked_at_ms IS NULL
      `;
      return null;
    },

    // ------------------------------------------------------- tree reads
    'webdav/tree_queries:resolvePath': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        userId?: string;
        namespace: 'documents' | '.trash';
        segments: string[];
      }>(raw);
      if (args.segments.length === 0) {
        return { kind: 'root', exists: true, creationTime: null };
      }
      // A path outside the caller's audience does not exist for them —
      // the same opaque 404 a project file answers.
      const viewer = await grantFor(sql, args.organizationId, args.userId);
      if (args.namespace === '.trash') {
        if (args.segments.length !== 1) {
          return { kind: 'not_found', exists: false };
        }
        const matches = await sql<DocRow[]>`
          SELECT ${sql.unsafe(DOC_COLUMNS)} FROM app.documents
          WHERE org_id = ${args.organizationId}
            AND lifecycle_status = 'trashed' AND title = ${args.segments[0]}
        `;
        const match = matches.find(
          (d) =>
            d.projectId === null &&
            canSeeAudience({ teamIds: d.teamTags }, viewer),
        );
        if (match) {
          return { kind: 'document', documentId: match.id, exists: true };
        }
        return { kind: 'not_found', exists: false };
      }
      const parentSegments = args.segments.slice(0, -1);
      const leafName = args.segments[args.segments.length - 1];
      let parentFolderId: string | null = null;
      if (parentSegments.length > 0) {
        parentFolderId = await findFolderByPath(
          sql,
          args.organizationId,
          parentSegments,
        );
        if (parentFolderId === null) {
          return { kind: 'not_found', exists: false };
        }
        const parent = await loadFolder(
          sql,
          args.organizationId,
          parentFolderId,
        );
        if (parent === null || !isVisibleFolder(parent, viewer)) {
          return { kind: 'not_found', exists: false };
        }
      }
      const childFolder = await hubFolder(
        sql,
        args.organizationId,
        parentFolderId,
        leafName,
      );
      if (childFolder) {
        if (!isVisibleFolder(childFolder, viewer)) {
          return { kind: 'not_found', exists: false };
        }
        return {
          kind: 'folder',
          folderId: childFolder.id,
          exists: true,
          creationTime: childFolder.createdAt,
        };
      }
      const docId = await resolveLeafDocument(
        sql,
        args.organizationId,
        parentFolderId,
        leafName,
        viewer,
      );
      if (docId) return { kind: 'document', documentId: docId, exists: true };
      return { kind: 'not_found', exists: false };
    },

    'webdav/tree_queries:listCollection': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        userId?: string;
        namespace: 'documents' | '.trash';
        folderId: string | null;
      }>(raw);
      const viewer = await grantFor(sql, args.organizationId, args.userId);
      if (args.namespace === '.trash') {
        const taken = await sql<DocRow[]>`
          SELECT ${sql.unsafe(DOC_COLUMNS)} FROM app.documents
          WHERE org_id = ${args.organizationId}
            AND lifecycle_status = 'trashed'
            AND ${audienceClause(sql, 'team_tags', viewer)}
          ORDER BY created_at_ms ASC
          LIMIT ${MAX_CHILDREN_PER_PROPFIND + 1}
        `;
        const truncated = taken.length > MAX_CHILDREN_PER_PROPFIND;
        const slice = (
          truncated ? taken.slice(0, MAX_CHILDREN_PER_PROPFIND) : taken
        ).filter(
          (d) =>
            d.projectId === null &&
            canSeeAudience({ teamIds: d.teamTags }, viewer),
        );
        return {
          folders: [],
          documents: await Promise.all(
            slice.map((d) => joinDocumentMetadata(sql, d)),
          ),
          truncated,
        };
      }
      const rawFolders = await sql<FolderRow[]>`
        SELECT ${sql.unsafe(FOLDER_COLUMNS)} FROM app.folders
        WHERE org_id = ${args.organizationId} AND project_id IS NULL
          AND parent_id IS NOT DISTINCT FROM ${args.folderId}
          AND ${audienceClause(sql, 'team_tags', viewer)}
        ORDER BY name ASC
        LIMIT ${MAX_CHILDREN_PER_PROPFIND + 1}
      `;
      const foldersHitReadCap = rawFolders.length > MAX_CHILDREN_PER_PROPFIND;
      // Only what the caller may see is listed — a team folder or document
      // outside their audience is not a child for them.
      const folders = rawFolders.filter((f) => isVisibleFolder(f, viewer));
      const rawDocs = await sql<DocRow[]>`
        SELECT ${sql.unsafe(DOC_COLUMNS)} FROM app.documents
        WHERE org_id = ${args.organizationId}
          AND folder_id IS NOT DISTINCT FROM ${args.folderId}
          AND ${audienceClause(sql, 'team_tags', viewer)}
        ORDER BY created_at_ms ASC
        LIMIT ${MAX_CHILDREN_PER_PROPFIND + 1}
      `;
      const docsHitReadCap = rawDocs.length > MAX_CHILDREN_PER_PROPFIND;
      const docs = rawDocs.filter((d) => isVisibleDoc(d, viewer));
      const total = folders.length + docs.length;
      const truncated =
        total > MAX_CHILDREN_PER_PROPFIND ||
        docsHitReadCap ||
        foldersHitReadCap;
      let folderSlice: FolderRow[] = [...folders];
      let docSlice: DocRow[] = docs;
      if (truncated) {
        if (folders.length >= MAX_CHILDREN_PER_PROPFIND) {
          folderSlice = folderSlice.slice(0, MAX_CHILDREN_PER_PROPFIND);
          docSlice = [];
        } else {
          docSlice = docs.slice(0, MAX_CHILDREN_PER_PROPFIND - folders.length);
        }
      }
      return {
        folders: folderSlice.map((f) => ({
          _id: f.id,
          name: f.name,
          creationTime: f.createdAt,
        })),
        documents: await Promise.all(
          docSlice.map((d) => joinDocumentMetadata(sql, d)),
        ),
        truncated,
      };
    },

    'webdav/tree_queries:getDocumentProps': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        userId?: string;
        documentId: string;
      }>(raw);
      const doc = await loadDoc(sql, args.organizationId, args.documentId);
      if (!doc || doc.projectId !== null) return null;
      const viewer = await grantFor(sql, args.organizationId, args.userId);
      if (!canSeeAudience({ teamIds: doc.teamTags }, viewer)) return null;
      return joinDocumentMetadata(sql, doc);
    },

    'webdav/tree_queries:getWebdavBlobUrl': async (raw) => {
      const args = asArgs<{ storageId: string }>(raw);
      // Presigned S3 GET — streams and supports Range. Null when the object
      // is gone (the 0.4 contract).
      const rows = await sql<{ orgId: string }[]>`
        SELECT org_id AS "orgId" FROM app.file_metadata
        WHERE storage_ref = ${args.storageId} LIMIT 1
      `;
      const orgId = rows[0]?.orgId;
      if (orgId === undefined) return null;
      try {
        const orgSlug = await resolveOrgSlug(sql, orgId);
        if (!orgSlug) return null;
        const key = args.storageId.startsWith('s3:')
          ? args.storageId.slice(3)
          : args.storageId;
        const located = await locateOrgObject(orgSlug, key);
        if (located === null) return null;
        return s3PresignGetUrl(located.store, key);
      } catch (error) {
        console.warn('[webdav] getWebdavBlobUrl failed', error);
        return null;
      }
    },

    // --------------------------------------------------------- blob I/O
    'files/blob_actions:generateWebdavBlobUpload': async (raw) => {
      const args = asArgs<{ organizationId: string; contentType: string }>(raw);
      const orgSlug = await resolveOrgSlug(sql, args.organizationId);
      if (!orgSlug) throw new AppError({ code: 'NOT_FOUND' });
      const store = await resolveObjectStore(orgSlug);
      const key = buildObjectKey(store, orgSlug);
      const url = await s3PresignPutUrl(store, key, {
        contentType: args.contentType,
      });
      return { url, method: 'PUT', s3Ref: `s3:${key}` };
    },
    'webdav/tree_mutations:deleteWebdavBlob': async (raw) => {
      const args = asArgs<{ storageId: string; organizationId?: string }>(raw);
      if (args.organizationId === undefined) {
        console.warn(
          '[webdav] deleteWebdavBlob: ref without organizationId; cannot reclaim',
          args.storageId,
        );
        return null;
      }
      await deleteOrgBlobRef(sql, args.organizationId, args.storageId);
      return null;
    },

    // ------------------------------------------------------ tree writes
    'webdav/tree_mutations:ingestPutBlob': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        pathSegments: string[];
        storageId: string;
        contentType: string;
        size: number;
        userId: string;
        sourceModifiedAtMs?: number;
      }>(raw);
      if (args.pathSegments.length === 0) {
        throw new AppError({ code: 'INVALID_PATH' });
      }
      const parentSegments = args.pathSegments.slice(0, -1).map(nfc);
      const fileName = nfc(args.pathSegments[args.pathSegments.length - 1]);

      // Derive the real MIME from the filename exactly as the web upload
      // path does; classify generic text files as text/plain (WebDAV-only
      // widening — see the 0.4 comment).
      let resolvedContentType = resolveFileType(fileName, args.contentType);
      if (
        resolvedContentType === FALLBACK_MIME_TYPE &&
        isTextBasedFile(fileName)
      ) {
        resolvedContentType = 'text/plain';
      }

      const holderRefs: HolderRefs = new Set();
      const ingested = await sql.begin(async (tx) => {
        // RFC 4918 §9.7.1: a PUT may not auto-vivify intermediate
        // collections.
        let folderId: string | null = null;
        if (parentSegments.length > 0) {
          folderId = await findFolderByPath(
            tx,
            args.organizationId,
            parentSegments,
          );
          if (folderId === null) throw new AppError({ code: 'CONFLICT' });
        }
        // The landing folder must be within the caller's audience: a PUT
        // into a team folder one cannot see is refused like a PUT into a
        // folder that is not there.
        const viewer = await grantFor(tx, args.organizationId, args.userId);
        if (folderId !== null) {
          const landing = await loadFolder(tx, args.organizationId, folderId);
          if (landing === null || !isVisibleFolder(landing, viewer)) {
            throw new AppError({ code: 'CONFLICT' });
          }
        }
        const matches = await tx<DocRow[]>`
          SELECT ${tx.unsafe(DOC_COLUMNS)} FROM app.documents
          WHERE org_id = ${args.organizationId} AND title = ${fileName}
            AND folder_id IS NOT DISTINCT FROM ${folderId}
        `;
        const existing = matches.find((d) => isVisibleDoc(d, viewer));
        if (existing) {
          await assertWebdavDocNotHeld(tx, args.organizationId, existing);
          assertGenericDocumentContentWritable(recordFields(existing));
        }

        // Register the blob + schedule RAG (the 0.4 saveFileMetadata twin).
        const { fileId } = await registerUploadedBytes(tx, {
          organizationId: args.organizationId,
          storageRef: args.storageId,
          fileName,
          contentType: resolvedContentType,
          size: args.size,
          source: WEBDAV_SOURCE_PROVIDER,
          uploadedBy: args.userId,
        });
        await markRagQueued(tx, fileId);
        await addJobInTx(tx, 'rag.index_file', { fileId });

        const sourceModifiedAt = args.sourceModifiedAtMs ?? Date.now();
        const actor = webdavActor(args.organizationId, args.userId);
        if (existing) {
          const oldFileRef = existing.fileRef;
          await tx`
            UPDATE app.documents SET
              file_ref = ${args.storageId},
              mime_type = ${resolvedContentType},
              extension = ${extractExtension(fileName) ?? null},
              source_modified_at_ms = ${sourceModifiedAt},
              updated_at_ms = ${Date.now()}
            WHERE id = ${existing.id}
          `;
          await tx`
            UPDATE app.file_metadata SET document_id = ${existing.id}
            WHERE id = ${fileId}
          `;
          if (oldFileRef && oldFileRef !== args.storageId) {
            holderRefs.add(oldFileRef);
            await purgeOldBlob(tx, args.organizationId, oldFileRef);
          }
          // The bytes were replaced in place — the row the UI's replace
          // lane and an agent's rewrite leave.
          await auditDocumentUpdated(tx, actor, {
            documentId: existing.id,
            title: fileName,
            changedFields: ['fileRef'],
            metadata: {
              ...WEBDAV_DOOR,
              sourceProvider: WEBDAV_SOURCE_PROVIDER,
            },
          });
          return { created: false, documentId: existing.id };
        }
        const now = Date.now();
        // A new document takes its folder's audience (org-wide at the root).
        const audience = await folderAudience(
          tx,
          args.organizationId,
          folderId,
        );
        const mirror = audienceMirror(audience);
        const inserted = await tx<{ id: string }[]>`
          INSERT INTO app.documents (
            org_id, title, file_ref, mime_type, extension, source_provider,
            source_created_at_ms, source_modified_at_ms, created_by,
            folder_id, team_id, team_tags, created_at_ms, updated_at_ms
          ) VALUES (
            ${args.organizationId}, ${fileName}, ${args.storageId},
            ${resolvedContentType}, ${extractExtension(fileName) ?? null},
            ${WEBDAV_SOURCE_PROVIDER}, ${now}, ${sourceModifiedAt},
            ${args.userId}, ${folderId}, ${mirror.teamId}, ${audience},
            ${now}, ${now}
          )
          RETURNING id
        `;
        const documentId = inserted[0]?.id;
        if (!documentId) throw new Error('document insert failed');
        await tx`
          UPDATE app.file_metadata SET document_id = ${documentId}
          WHERE id = ${fileId}
        `;
        await auditDocumentCreated(tx, actor, {
          documentId,
          title: fileName,
          sourceProvider: WEBDAV_SOURCE_PROVIDER,
          projectId: null,
          teamIds: audience,
          folderId,
          metadata: WEBDAV_DOOR,
        });
        return { created: true, documentId };
      });
      // An overwrite moved the document off its old bytes: a COPY twin
      // still holding them is their holder now.
      await syncRagRefHolderScopes(sql, args.organizationId, [...holderRefs]);
      return ingested;
    },

    'webdav/tree_mutations:softDeleteDocument': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        userId?: string;
        documentId: string;
      }>(raw);
      const holderRefs: HolderRefs = new Set();
      await sql.begin(async (tx) =>
        softDeleteDocumentInner(
          tx,
          args.organizationId,
          args.documentId,
          await grantFor(tx, args.organizationId, args.userId),
          webdavActor(args.organizationId, args.userId),
          holderRefs,
        ),
      );
      await syncRagRefHolderScopes(sql, args.organizationId, [...holderRefs]);
      return null;
    },

    'webdav/tree_mutations:deleteFolderCascade': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        userId?: string;
        folderId: string;
      }>(raw);
      const holderRefs: HolderRefs = new Set();
      await sql.begin(async (tx) => {
        const viewer = await grantFor(tx, args.organizationId, args.userId);
        await assertVisibleFolderSrc(
          tx,
          args.organizationId,
          args.folderId,
          viewer,
        );
        await cascadeDeleteFolderRecursive(
          tx,
          args.organizationId,
          args.folderId,
          viewer,
          webdavActor(args.organizationId, args.userId),
          holderRefs,
        );
      });
      await syncRagRefHolderScopes(sql, args.organizationId, [...holderRefs]);
      return null;
    },

    'webdav/tree_mutations:mkcol': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        parentSegments: string[];
        name: string;
        userId: string;
      }>(raw);
      const name = nfc(args.name);
      const parentSegments = args.parentSegments.map(nfc);
      if (parentSegments.length + 1 > MAX_FOLDER_DEPTH) {
        throw new AppError({ code: 'CONFLICT' });
      }
      return sql.begin(async (tx) => {
        let parentId: string | null = null;
        if (parentSegments.length > 0) {
          parentId = await findFolderByPath(
            tx,
            args.organizationId,
            parentSegments,
          );
          if (parentId === null) throw new AppError({ code: 'CONFLICT' });
        }
        // The parent must be within the caller's audience; the new folder
        // takes the parent's audience (org-wide at the root).
        const viewer = await grantFor(tx, args.organizationId, args.userId);
        if (parentId !== null) {
          const parent = await loadFolder(tx, args.organizationId, parentId);
          if (parent === null || !isVisibleFolder(parent, viewer)) {
            throw new AppError({ code: 'CONFLICT' });
          }
        }
        const existing = await findCollision(
          tx,
          args.organizationId,
          parentId,
          name,
          viewer,
        );
        if (existing) throw new AppError({ code: 'METHOD_NOT_ALLOWED' });
        const audience = await folderAudience(
          tx,
          args.organizationId,
          parentId,
        );
        const mirror = audienceMirror(audience);
        const inserted = await tx<{ id: string }[]>`
          INSERT INTO app.folders (org_id, name, parent_id, team_id, team_tags,
                                   created_by, created_at_ms)
          VALUES (${args.organizationId}, ${name}, ${parentId},
                  ${mirror.teamId}, ${audience}, ${args.userId}, ${Date.now()})
          RETURNING id
        `;
        return { folderId: inserted[0]?.id };
      });
    },

    'webdav/tree_mutations:moveResource': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        src: { kind: 'document'; id: string } | { kind: 'folder'; id: string };
        srcSegments: string[];
        destParentSegments: string[];
        destName: string;
        overwrite: boolean;
        userId: string;
      }>(raw);
      const destName = nfc(args.destName);
      const destParentSegments = args.destParentSegments.map(nfc);
      const srcSegments = args.srcSegments.map(nfc);
      const holderRefs: HolderRefs = new Set();
      const moved = await sql.begin(async (tx) => {
        const viewer = await grantFor(tx, args.organizationId, args.userId);
        if (args.src.kind === 'folder') {
          await assertVisibleFolderSrc(
            tx,
            args.organizationId,
            args.src.id,
            viewer,
          );
        }
        let destFolderId: string | null = null;
        if (destParentSegments.length > 0) {
          destFolderId = await findFolderByPath(
            tx,
            args.organizationId,
            destParentSegments,
          );
          if (destFolderId === null) {
            throw new AppError({ code: 'DEST_PARENT_MISSING' });
          }
          // A destination outside the caller's audience is, for them, a
          // collection that is not there.
          const destParent = await loadFolder(
            tx,
            args.organizationId,
            destFolderId,
          );
          if (destParent === null || !isVisibleFolder(destParent, viewer)) {
            throw new AppError({ code: 'DEST_PARENT_MISSING' });
          }
        }
        // A team folder owns the scope of everything inside it: what lands
        // in one takes its audience; under an org-wide destination a row
        // keeps its own.
        const destAudience = await folderAudience(
          tx,
          args.organizationId,
          destFolderId,
        );
        const restamp = destAudience.length > 0;
        const destMirror = audienceMirror(destAudience);
        const collision = await findCollision(
          tx,
          args.organizationId,
          destFolderId,
          destName,
          viewer,
        );
        if (
          collision !== null &&
          collision.kind === args.src.kind &&
          collision.id === args.src.id
        ) {
          throw new AppError({ code: 'SELF_DESTINATION' });
        }
        if (args.src.kind === 'folder' && destFolderId !== null) {
          await assertNotDescendantOf(tx, destFolderId, args.src.id);
        }
        if (collision && !args.overwrite) {
          throw new AppError({ code: 'DEST_EXISTS' });
        }
        if (collision && args.overwrite) {
          const actor = webdavActor(args.organizationId, args.userId);
          if (collision.kind === 'document') {
            await softDeleteDocumentInner(
              tx,
              args.organizationId,
              collision.id,
              viewer,
              actor,
              holderRefs,
            );
          } else {
            await cascadeDeleteFolderRecursive(
              tx,
              args.organizationId,
              collision.id,
              viewer,
              actor,
              holderRefs,
            );
          }
        }
        if (args.src.kind === 'document') {
          const existing = await loadDoc(tx, args.organizationId, args.src.id);
          if (
            !existing ||
            existing.projectId !== null ||
            !canSeeAudience({ teamIds: existing.teamTags }, viewer)
          ) {
            throw new AppError({ code: 'NOT_FOUND' });
          }
          const newFolderPath =
            destFolderId !== null
              ? await buildFolderPath(tx, destFolderId)
              : undefined;
          const detachSync =
            existing.sourceProvider !== null &&
            SYNC_SOURCE_PROVIDERS.has(existing.sourceProvider);
          await tx`
            UPDATE app.documents SET
              title = ${destName}, folder_id = ${destFolderId},
              folder_path = ${newFolderPath ?? null},
              team_id = ${restamp ? destMirror.teamId : tx.unsafe('team_id')},
              team_tags = ${restamp ? destAudience : tx.unsafe('team_tags')},
              source_modified_at_ms = ${Date.now()},
              source_provider = ${detachSync ? null : tx.unsafe('source_provider')},
              external_item_id = ${detachSync ? null : tx.unsafe('external_item_id')},
              drive_id = ${detachSync ? null : tx.unsafe('drive_id')},
              updated_at_ms = ${Date.now()}
            WHERE id = ${args.src.id}
          `;
        } else {
          await tx`
            UPDATE app.folders SET
              name = ${destName}, parent_id = ${destFolderId},
              team_id = ${restamp ? destMirror.teamId : tx.unsafe('team_id')},
              team_tags = ${restamp ? destAudience : tx.unsafe('team_tags')}
            WHERE id = ${args.src.id}
          `;
          await fixupMovedFolderDescendants(
            tx,
            args.organizationId,
            args.src.id,
            0,
            newReadBudget(),
            restamp ? destAudience : null,
            viewer,
          );
        }
        await purgeLocksAtAndBelow(
          tx,
          args.organizationId,
          lockKeyForSegments(srcSegments),
          args.src.kind === 'folder',
        );
        return { created: collision === null };
      });
      // The corpus copies each document's folder path (folder-scoped search
      // matches on it) — re-stamp what the MOVE re-filed, after commit, and
      // the holders of what an overwrite trashed.
      if (args.src.kind === 'document') {
        await syncRagDocumentScope(sql, args.organizationId, args.src.id);
      } else {
        await syncRagFolderSubtree(sql, args.organizationId, args.src.id);
      }
      await syncRagRefHolderScopes(sql, args.organizationId, [...holderRefs]);
      return moved;
    },

    'webdav/tree_mutations:copyResource': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        src: { kind: 'document'; id: string } | { kind: 'folder'; id: string };
        destParentSegments: string[];
        destName: string;
        overwrite: boolean;
        userId: string;
      }>(raw);
      const destName = nfc(args.destName);
      const destParentSegments = args.destParentSegments.map(nfc);
      const holderRefs: HolderRefs = new Set();
      const outcome = await sql.begin(async (tx) => {
        const viewer = await grantFor(tx, args.organizationId, args.userId);
        if (args.src.kind === 'folder') {
          await assertVisibleFolderSrc(
            tx,
            args.organizationId,
            args.src.id,
            viewer,
          );
        }
        let destFolderId: string | null = null;
        if (destParentSegments.length > 0) {
          destFolderId = await findFolderByPath(
            tx,
            args.organizationId,
            destParentSegments,
          );
          if (destFolderId === null) {
            throw new AppError({ code: 'DEST_PARENT_MISSING' });
          }
          const destParent = await loadFolder(
            tx,
            args.organizationId,
            destFolderId,
          );
          if (destParent === null || !isVisibleFolder(destParent, viewer)) {
            throw new AppError({ code: 'DEST_PARENT_MISSING' });
          }
        }
        // The copy lands with the destination's audience (org-wide at root).
        const destAudience = await folderAudience(
          tx,
          args.organizationId,
          destFolderId,
        );
        const destMirror = audienceMirror(destAudience);
        const collision = await findCollision(
          tx,
          args.organizationId,
          destFolderId,
          destName,
          viewer,
        );
        if (
          collision !== null &&
          collision.kind === args.src.kind &&
          collision.id === args.src.id
        ) {
          throw new AppError({ code: 'SELF_DESTINATION' });
        }
        if (args.src.kind === 'folder' && destFolderId !== null) {
          await assertNotDescendantOf(tx, destFolderId, args.src.id);
        }
        if (collision && !args.overwrite) {
          throw new AppError({ code: 'DEST_EXISTS' });
        }
        if (collision && args.overwrite) {
          const actor = webdavActor(args.organizationId, args.userId);
          if (collision.kind === 'document') {
            await softDeleteDocumentInner(
              tx,
              args.organizationId,
              collision.id,
              viewer,
              actor,
              holderRefs,
            );
          } else {
            await cascadeDeleteFolderRecursive(
              tx,
              args.organizationId,
              collision.id,
              viewer,
              actor,
              holderRefs,
            );
          }
        }
        if (args.src.kind === 'document') {
          const src = await loadDoc(tx, args.organizationId, args.src.id);
          if (
            !src ||
            src.projectId !== null ||
            !canSeeAudience({ teamIds: src.teamTags }, viewer)
          ) {
            throw new AppError({ code: 'NOT_FOUND' });
          }
          const now = Date.now();
          const copied = await tx<{ id: string }[]>`
            INSERT INTO app.documents (
              org_id, title, file_ref, mime_type, extension, content_hash,
              source_provider, source_created_at_ms, source_modified_at_ms,
              created_by, folder_id, team_id, team_tags, created_at_ms,
              updated_at_ms
            ) VALUES (
              ${args.organizationId}, ${destName}, ${src.fileRef},
              ${src.mimeType}, ${src.extension}, ${src.contentHash},
              ${WEBDAV_SOURCE_PROVIDER}, ${now}, ${now},
              ${args.userId}, ${destFolderId}, ${destMirror.teamId},
              ${destAudience}, ${now}, ${now}
            )
            RETURNING id
          `;
          const copiedId = copied[0]?.id;
          if (!copiedId) throw new Error('document copy failed');
          if (src.fileRef !== null) holderRefs.add(src.fileRef);
          await auditDocumentCreated(
            tx,
            webdavActor(args.organizationId, args.userId),
            {
              documentId: copiedId,
              title: destName,
              sourceProvider: WEBDAV_SOURCE_PROVIDER,
              projectId: null,
              teamIds: destAudience,
              folderId: destFolderId,
              metadata: { ...WEBDAV_DOOR, copiedFromDocumentId: src.id },
            },
          );
          return { created: collision === null };
        }
        const srcFolder = await loadFolder(
          tx,
          args.organizationId,
          args.src.id,
        );
        if (srcFolder === null || !isVisibleFolder(srcFolder, viewer)) {
          throw new AppError({ code: 'NOT_FOUND' });
        }
        await copyFolderRecursive(
          tx,
          args.organizationId,
          args.src.id,
          srcFolder.teamTags,
          destFolderId,
          destName,
          args.userId,
          viewer,
          destAudience.length > 0 ? destAudience : null,
          holderRefs,
          0,
        );
        return { created: collision === null };
      });
      // A copy shares its source's bytes, and its random id sorts below the
      // source's about half the time: the copy is then the ref's holder, and
      // the corpus row takes its scope now rather than at the nightly
      // reconcile. An overwrite's trashed destination moved holders too.
      await syncRagRefHolderScopes(sql, args.organizationId, [...holderRefs]);
      return outcome;
    },

    // ------------------------------------------------------------ locks
    'webdav/lock_queries:findLockForPath': async (raw) => {
      const args = asArgs<{ organizationId: string; resourcePath: string }>(
        raw,
      );
      const path = canonicalResourcePath(args.resourcePath);
      const rows = await sql<
        {
          _id: string;
          lockToken: string;
          ownerUserId: string;
          ownerXml: string;
          depth: '0' | 'infinity';
          scope: 'exclusive' | 'shared';
          expiresAt: number;
        }[]
      >`
        SELECT id AS "_id", lock_token AS "lockToken",
               owner_user_id AS "ownerUserId", owner_xml AS "ownerXml",
               depth, scope, expires_at_ms::float8 AS "expiresAt"
        FROM app.webdav_locks
        WHERE org_id = ${args.organizationId} AND resource_path = ${path}
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return { lock: null, expiredId: null };
      if (row.expiresAt <= Date.now()) {
        return { lock: null, expiredId: row._id };
      }
      return { lock: row, expiredId: null };
    },
    'webdav/lock_queries:findLocksUnderPath': async (raw) => {
      const args = asArgs<{ organizationId: string; resourcePath: string }>(
        raw,
      );
      const path = canonicalResourcePath(args.resourcePath);
      const rows = await sql<
        { resourcePath: string; lockToken: string; expiresAt: number }[]
      >`
        SELECT resource_path AS "resourcePath", lock_token AS "lockToken",
               expires_at_ms::float8 AS "expiresAt"
        FROM app.webdav_locks
        WHERE org_id = ${args.organizationId}
          AND resource_path LIKE ${descendantPathPattern(path)}
      `;
      const now = Date.now();
      return rows
        .filter((r) => r.expiresAt > now)
        .map((r) => ({ resourcePath: r.resourcePath, lockToken: r.lockToken }));
    },
    'webdav/lock_queries:findLockByToken': async (raw) => {
      const args = asArgs<{ token: string }>(raw);
      const rows = await sql<
        {
          _id: string;
          organizationId: string;
          resourcePath: string;
          lockToken: string;
          ownerUserId: string;
          ownerXml: string;
          depth: string;
          scope: string;
          expiresAt: number;
        }[]
      >`
        SELECT id AS "_id", org_id AS "organizationId",
               resource_path AS "resourcePath", lock_token AS "lockToken",
               owner_user_id AS "ownerUserId", owner_xml AS "ownerXml",
               depth, scope, expires_at_ms::float8 AS "expiresAt"
        FROM app.webdav_locks WHERE lock_token = ${args.token} LIMIT 1
      `;
      const row = rows[0];
      if (!row || row.expiresAt <= Date.now()) return null;
      return row;
    },
    'webdav/lock_mutations:createLock': async (raw) => {
      const args = asArgs<{
        organizationId: string;
        resourcePath: string;
        lockToken: string;
        ownerXml: string;
        depth: '0' | 'infinity';
        scope: 'exclusive' | 'shared';
        ownerUserId: string;
        appPasswordId: string;
        timeoutMs: number;
      }>(raw);
      const path = canonicalResourcePath(args.resourcePath);
      return sql.begin(async (tx) => {
        // One LOCK at a time per org: the exact-path, ancestor and
        // descendant scans below are check-then-act (a FOR UPDATE over an
        // empty result locks nothing), so two concurrent LOCKs on an
        // unlocked path both used to pass and hand out two "exclusive"
        // tokens. The unique (org_id, resource_path) index backstops the
        // exact-path case.
        await tx`
          SELECT pg_advisory_xact_lock(
            hashtext(${'webdav_locks:' + args.organizationId})
          )
        `;
        const now = Date.now();
        // Evict this password's expired rows, then cap live locks.
        await tx`
          DELETE FROM app.webdav_locks
          WHERE app_password_id = ${args.appPasswordId}
            AND expires_at_ms <= ${now}
        `;
        const live = await tx<{ count: string }[]>`
          SELECT count(*)::text AS count FROM app.webdav_locks
          WHERE app_password_id = ${args.appPasswordId}
        `;
        if (Number(live[0]?.count ?? '0') >= MAX_LOCKS_PER_APP_PASSWORD) {
          throw new AppError({ code: 'RATE_LIMITED' });
        }
        const existing = await tx<{ id: string; expiresAt: number }[]>`
          SELECT id, expires_at_ms::float8 AS "expiresAt"
          FROM app.webdav_locks
          WHERE org_id = ${args.organizationId} AND resource_path = ${path}
          LIMIT 1
          FOR UPDATE
        `;
        if (existing[0] && existing[0].expiresAt > now) {
          throw new AppError({ code: 'LOCKED' });
        }
        if (existing[0]) {
          await tx`DELETE FROM app.webdav_locks WHERE id = ${existing[0].id}`;
        }
        // RFC §6.1: a depth-infinity ANCESTOR lock covers the subtree.
        const parts = path.split('/');
        for (let i = parts.length - 1; i > 1; i--) {
          const ancestor = parts.slice(0, i).join('/');
          const anc = await tx<{ depth: string; expiresAt: number }[]>`
            SELECT depth, expires_at_ms::float8 AS "expiresAt"
            FROM app.webdav_locks
            WHERE org_id = ${args.organizationId}
              AND resource_path = ${ancestor}
            LIMIT 1
          `;
          if (anc[0] && anc[0].depth === 'infinity' && anc[0].expiresAt > now) {
            throw new AppError({ code: 'LOCKED' });
          }
        }
        // RFC §7.4: no new depth-infinity lock over a locked subtree.
        if (args.depth === 'infinity') {
          const descendants = await tx<{ expiresAt: number }[]>`
            SELECT expires_at_ms::float8 AS "expiresAt"
            FROM app.webdav_locks
            WHERE org_id = ${args.organizationId}
              AND resource_path LIKE ${descendantPathPattern(path)}
          `;
          if (descendants.some((d) => d.expiresAt > now)) {
            throw new AppError({ code: 'LOCKED' });
          }
        }
        const timeoutMs = Math.min(args.timeoutMs, MAX_LOCK_TIMEOUT_MS);
        const expiresAt = now + timeoutMs;
        let inserted: { id: string }[];
        try {
          inserted = await tx<{ id: string }[]>`
            INSERT INTO app.webdav_locks (
              org_id, resource_path, lock_token, owner_xml, depth, scope,
              owner_user_id, app_password_id, expires_at_ms
            ) VALUES (
              ${args.organizationId}, ${path}, ${args.lockToken},
              ${args.ownerXml}, ${args.depth}, ${args.scope},
              ${args.ownerUserId}, ${args.appPasswordId}, ${expiresAt}
            )
            RETURNING id
          `;
        } catch (error) {
          // The unique (org_id, resource_path) index arbitrates a race the
          // scans above did not see: the other writer holds the lock.
          if (isUniqueViolation(error)) throw new AppError({ code: 'LOCKED' });
          throw error;
        }
        return { _id: inserted[0]?.id, expiresAt };
      });
    },
    'webdav/lock_mutations:refreshLock': async (raw) => {
      const args = asArgs<{
        lockToken: string;
        ownerUserId: string;
        timeoutMs: number;
      }>(raw);
      return sql.begin(async (tx) => {
        const rows = await tx<
          {
            _id: string;
            organizationId: string;
            resourcePath: string;
            lockToken: string;
            ownerXml: string;
            depth: string;
            scope: string;
            ownerUserId: string;
            expiresAt: number;
          }[]
        >`
          SELECT id AS "_id", org_id AS "organizationId",
                 resource_path AS "resourcePath", lock_token AS "lockToken",
                 owner_xml AS "ownerXml", depth, scope,
                 owner_user_id AS "ownerUserId",
                 expires_at_ms::float8 AS "expiresAt"
          FROM app.webdav_locks WHERE lock_token = ${args.lockToken}
          LIMIT 1
          FOR UPDATE
        `;
        const row = rows[0];
        if (!row) throw new AppError({ code: 'NOT_FOUND' });
        if (row.expiresAt <= Date.now()) {
          await tx`DELETE FROM app.webdav_locks WHERE id = ${row._id}`;
          throw new AppError({ code: 'NOT_FOUND' });
        }
        if (row.ownerUserId !== args.ownerUserId) {
          throw new AppError({ code: 'FORBIDDEN' });
        }
        const timeoutMs = Math.min(args.timeoutMs, MAX_LOCK_TIMEOUT_MS);
        const newExpiresAt = Date.now() + timeoutMs;
        await tx`
          UPDATE app.webdav_locks SET expires_at_ms = ${newExpiresAt}
          WHERE id = ${row._id}
        `;
        return { ...row, expiresAt: newExpiresAt };
      });
    },
    'webdav/lock_mutations:releaseLock': async (raw) => {
      const args = asArgs<{
        lockToken: string;
        ownerUserId: string;
        organizationId: string;
        resourcePath?: string;
      }>(raw);
      return sql.begin(async (tx) => {
        const rows = await tx<
          {
            id: string;
            organizationId: string;
            resourcePath: string;
            ownerUserId: string;
          }[]
        >`
          SELECT id, org_id AS "organizationId",
                 resource_path AS "resourcePath",
                 owner_user_id AS "ownerUserId"
          FROM app.webdav_locks WHERE lock_token = ${args.lockToken}
          LIMIT 1
          FOR UPDATE
        `;
        const row = rows[0];
        if (!row) throw new AppError({ code: 'NOT_FOUND' });
        if (row.organizationId !== args.organizationId) {
          throw new AppError({ code: 'NOT_FOUND' });
        }
        if (args.resourcePath !== undefined) {
          const canonical = canonicalResourcePath(args.resourcePath);
          if (row.resourcePath !== canonical) {
            throw new AppError({ code: 'NOT_FOUND' });
          }
        }
        if (row.ownerUserId !== args.ownerUserId) {
          throw new AppError({ code: 'FORBIDDEN' });
        }
        await tx`DELETE FROM app.webdav_locks WHERE id = ${row.id}`;
        return null;
      });
    },
    'webdav/lock_mutations:deleteLocksUnderPath': async (raw) => {
      const args = asArgs<{ organizationId: string; resourcePath: string }>(
        raw,
      );
      const path = canonicalResourcePath(args.resourcePath);
      await sql.begin((tx) =>
        purgeLocksAtAndBelow(tx, args.organizationId, path, true),
      );
      return null;
    },
    'webdav/lock_mutations:deleteLockIfStale': async (raw) => {
      const args = asArgs<{ id: string }>(raw);
      await sql`
        DELETE FROM app.webdav_locks
        WHERE id = ${args.id} AND expires_at_ms <= ${Date.now()}
      `;
      return null;
    },
  };
}
