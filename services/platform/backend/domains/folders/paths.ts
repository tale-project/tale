import type { Sql, TransactionSql } from 'postgres';

import { sanitizeUntrustedField } from '../../../lib/shared/sanitize-untrusted-field.ts';
import { canonicalExternalKey } from '../../../lib/shared/utils/external-key.ts';
import {
  FOLDER_NAME_MAX,
  folderNameReason,
  type FolderNameReason,
} from '../../../lib/shared/utils/folder-name.ts';
import { audienceMirror, normalizeTeamIds } from '../../core/lib/audience.ts';

/**
 * Hub folder-path plumbing shared by the sync engines (OneDrive today,
 * Google Drive next) — the 0.4 `folders/get_or_create_path.ts`,
 * `find_folder_by_path.ts` and `cleanup_empty_ancestors.ts` twins. Kept
 * apart from `service.ts` (the interactive RBAC surface) so domain services
 * that hook into folder deletion can be imported BY the service without a
 * cycle: paths.ts imports nothing from the folders service.
 *
 * Everything here is hub-exact: auto-vivification and path resolution are
 * Knowledge Hub concepts and must never match — or write into — a project
 * folder that shares (org, parent, name). The project twins
 * (`getOrCreateProjectFolderPath`, `findProjectChild`) are project-exact the
 * same way: they match and write only the folders of the project they are
 * given, never a hub folder and never another project's.
 */

export const MAX_FOLDER_DEPTH = 20;

/** The most a log line says of a folder name, and of a whole path. */
const LOG_NAME_CHARS = 200;
const LOG_PATH_CHARS = 400;

/**
 * The line a walk logs when it stops at a segment no folder can be named:
 * the names are a server's text (a synced folder is named by whoever may
 * write to the share), so the segment and the path are one short line
 * whatever they held, and cannot make lines of their own in the log.
 */
function invalidSegmentLine(
  walk: string,
  segment: string,
  pathSegments: readonly string[],
): string {
  return `[folders] ${walk} stopped at invalid segment "${sanitizeUntrustedField(segment, LOG_NAME_CHARS)}" in path [${sanitizeUntrustedField(pathSegments.join('/'), LOG_PATH_CHARS)}]`;
}

/** Why a folder name was refused — each reason has the one sentence a
 * refusal shows a person, so `FOLDER_NAME_INVALID` says what to fix. */
export type { FolderNameReason } from '../../../lib/shared/utils/folder-name.ts';

const FOLDER_NAME_RULES: Readonly<Record<FolderNameReason, string>> = {
  blank: 'must not be blank',
  too_long: `must be at most ${FOLDER_NAME_MAX} characters`,
  separator: 'must not contain a path separator ("/" or "\\")',
  control: 'must not contain a control character',
  dot: 'must not be "." or ".."',
};

export class FolderNameError extends Error {
  readonly reason: FolderNameReason;
  /** The rule broken, as the phrase a `data.issues` entry carries. */
  readonly rule: string;

  constructor(reason: FolderNameReason) {
    const rule = FOLDER_NAME_RULES[reason];
    super(`Folder name ${rule}`);
    this.name = 'FolderNameError';
    this.reason = reason;
    this.rule = rule;
  }
}

/**
 * A folder name is a name, never a path: canonical (NFC, trimmed — the
 * rule every caller-owned key and the REST file name follow, so `café`
 * decomposed and composed are one folder), bounded, not `.`/`..`, and free
 * of the shared class (`/`, `\`, the control characters) the REST file
 * name and the WebDAV segment refuse — a folder used to take a backslash
 * or a tab a file beside it could not carry. The refusal names the rule
 * it broke: "Invalid folder name" alone told nobody what to fix.
 */
export function validateFolderName(name: string): string {
  const canonical = canonicalExternalKey(name);
  const reason = folderNameReason(canonical);
  if (reason !== undefined) throw new FolderNameError(reason);
  return canonical;
}

async function findHubChild(
  db: Sql | TransactionSql,
  organizationId: string,
  parentId: string | undefined,
  name: string,
): Promise<string | undefined> {
  const rows = await db<{ id: string }[]>`
    SELECT id FROM app.folders
    WHERE org_id = ${organizationId} AND project_id IS NULL
      AND parent_id IS NOT DISTINCT FROM ${parentId ?? null}
      AND name = ${name}
    LIMIT 1
  `;
  return rows[0]?.id;
}

/**
 * GET-OR-CREATE a hub folder chain for a path. Stops (with a warn) at the
 * first invalid segment rather than throwing — sync callers rely on partial
 * path creation with their own per-item error handling. Throws only on a
 * depth-cap breach (the same cap the interactive create enforces).
 */
/** How deep a folder already sits: 1 for a top-level folder. */
async function hubFolderDepth(
  db: Sql | TransactionSql,
  folderId: string,
): Promise<number> {
  const rows = await db<{ depth: number | null }[]>`
    WITH RECURSIVE chain AS (
      SELECT id, parent_id, 1 AS depth FROM app.folders WHERE id = ${folderId}
      UNION ALL
      SELECT f.id, f.parent_id, chain.depth + 1
      FROM app.folders f JOIN chain ON f.id = chain.parent_id
      WHERE chain.depth < ${MAX_FOLDER_DEPTH + 2}
    )
    SELECT max(depth) AS depth FROM chain
  `;
  return rows[0]?.depth ?? 0;
}

/**
 * `parentId` roots the walk, so an import into a chosen folder mirrors the
 * provider's path UNDER it instead of at the hub root. The cap then counts
 * the depth that folder already sits at — measuring the new segments alone
 * would let a deep destination push the tree past `MAX_FOLDER_DEPTH`.
 */
export async function getOrCreateHubFolderPath(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    pathSegments: string[];
    createdBy?: string;
    /** @deprecated The single-team spelling of `teamIds`; still accepted. */
    teamId?: string;
    /**
     * The audience a ROOT-level chain is created with. Under a `parentId`
     * the parent's own audience wins: a team folder owns everything inside
     * it, so a synced path never lands org-wide children in a team tree.
     */
    teamIds?: readonly string[];
    parentId?: string;
  },
): Promise<string | undefined> {
  const segments = args.pathSegments.filter((s) => s.trim().length > 0);
  if (segments.length === 0) {
    return undefined;
  }
  const baseDepth =
    args.parentId === undefined ? 0 : await hubFolderDepth(db, args.parentId);
  const inherited =
    args.parentId === undefined
      ? []
      : ((
          await db<{ teamTags: string[] }[]>`
            SELECT team_tags AS "teamTags" FROM app.folders
            WHERE id = ${args.parentId} LIMIT 1
          `
        )[0]?.teamTags ?? []);
  const audience =
    inherited.length > 0
      ? inherited
      : normalizeTeamIds([
          ...(args.teamIds ?? []),
          ...(args.teamId ? [args.teamId] : []),
        ]);
  const mirror = audienceMirror(audience);
  if (baseDepth + segments.length > MAX_FOLDER_DEPTH) {
    throw new Error(
      `Folder path exceeds the depth cap (${MAX_FOLDER_DEPTH}): ${segments.join('/')}`,
    );
  }

  let parentId: string | undefined = args.parentId;
  for (const segment of segments) {
    let validName: string;
    try {
      validName = validateFolderName(segment);
    } catch (error) {
      if (!(error instanceof FolderNameError)) throw error;
      console.warn(
        invalidSegmentLine(
          'getOrCreateHubFolderPath',
          segment,
          args.pathSegments,
        ),
      );
      break;
    }

    const existing = await findHubChild(
      db,
      args.organizationId,
      parentId,
      validName,
    );
    if (existing !== undefined) {
      parentId = existing;
      continue;
    }
    const inserted = await db<{ id: string }[]>`
      INSERT INTO app.folders (
        org_id, name, parent_id, team_id, team_tags, created_by, created_at_ms
      ) VALUES (
        ${args.organizationId}, ${validName}, ${parentId ?? null},
        ${mirror.teamId}, ${audience},
        ${args.createdBy ?? null}, ${Date.now()}
      )
      RETURNING id
    `;
    const id = inserted[0]?.id;
    if (!id) throw new Error('Folder insert failed');
    parentId = id;
  }
  return parentId;
}

/** Resolve a hub folder by its path; null when any segment is missing. */
export async function findHubFolderByPath(
  db: Sql | TransactionSql,
  organizationId: string,
  pathSegments: string[],
): Promise<string | null> {
  const segments = pathSegments.filter((s) => s.trim().length > 0);
  if (segments.length === 0) return null;

  let parentId: string | undefined;
  for (const segment of segments) {
    let validName: string;
    try {
      validName = validateFolderName(segment);
    } catch (error) {
      if (!(error instanceof FolderNameError)) throw error;
      return null;
    }
    const existing = await findHubChild(
      db,
      organizationId,
      parentId,
      validName,
    );
    if (existing === undefined) return null;
    parentId = existing;
  }
  return parentId ?? null;
}

/**
 * A direct child of a PROJECT folder (or of the project's root) by name, with
 * the spelling it is stored under. A project's sibling names are unique
 * case-folded, in the schema (`folders_project_sibling_name`), so the match
 * folds too: `Invoices` is the folder a sync that names `invoices` means. The
 * fold is Postgres's, on both sides, because it is the index's: a name folded
 * in JavaScript differs from it for `İstanbul` and for a capital final
 * sigma, finds nothing where the index holds the folder, and the insert that
 * follows writes nothing. The sync's folder walk and the REST get-or-create's
 * lookup read the rule here. `createFolder`, `renameFolder` and the setup
 * folder lookup of a task intake read it in statements of their own and fold
 * the same way, `lower(name) = lower($)`: a reader that folded in JavaScript
 * would find a folder the others cannot, or miss one the index holds.
 */
export async function findProjectChild(
  db: Sql | TransactionSql,
  organizationId: string,
  projectId: string,
  parentId: string | undefined,
  name: string,
): Promise<{ id: string; name: string } | undefined> {
  const rows = await db<{ id: string; name: string }[]>`
    SELECT id, name FROM app.folders
    WHERE org_id = ${organizationId} AND project_id = ${projectId}
      AND parent_id IS NOT DISTINCT FROM ${parentId ?? null}
      AND lower(name) = lower(${name})
    LIMIT 1
  `;
  return rows[0];
}

/**
 * GET-OR-CREATE a folder chain inside one PROJECT's tree — the project twin of
 * {@link getOrCreateHubFolderPath}, with the same contract: a sync's
 * per-item error handling relies on partial creation, so it stops (with a
 * warn) at the first invalid segment and throws only on a depth-cap breach.
 * A project folder carries no team (the project decides who sees it), and
 * two writers creating the same folder end up with one: the insert arbitrates
 * on the sibling index and the loser reads the winner's row.
 */
export async function getOrCreateProjectFolderPath(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    projectId: string;
    pathSegments: string[];
    createdBy?: string;
    /** Roots the walk, so the chain sits under this project folder. */
    parentId?: string;
  },
): Promise<string | undefined> {
  const segments = args.pathSegments.filter((s) => s.trim().length > 0);
  if (segments.length === 0) return undefined;
  const baseDepth =
    args.parentId === undefined ? 0 : await hubFolderDepth(db, args.parentId);
  if (baseDepth + segments.length > MAX_FOLDER_DEPTH) {
    throw new Error(
      `Folder path exceeds the depth cap (${MAX_FOLDER_DEPTH}): ${segments.join('/')}`,
    );
  }

  let parentId: string | undefined = args.parentId;
  for (const segment of segments) {
    let validName: string;
    try {
      validName = validateFolderName(segment);
    } catch (error) {
      if (!(error instanceof FolderNameError)) throw error;
      console.warn(
        invalidSegmentLine(
          'getOrCreateProjectFolderPath',
          segment,
          args.pathSegments,
        ),
      );
      break;
    }

    let id = (
      await findProjectChild(
        db,
        args.organizationId,
        args.projectId,
        parentId,
        validName,
      )
    )?.id;
    if (id === undefined) {
      const inserted = await db<{ id: string }[]>`
        INSERT INTO app.folders (
          org_id, name, parent_id, project_id, created_by, created_at_ms
        ) VALUES (
          ${args.organizationId}, ${validName}, ${parentId ?? null},
          ${args.projectId}, ${args.createdBy ?? null}, ${Date.now()}
        )
        ON CONFLICT (org_id, project_id, (coalesce(parent_id, '')), (lower(name)))
          WHERE project_id IS NOT NULL
          DO NOTHING
        RETURNING id
      `;
      id =
        inserted[0]?.id ??
        (
          await findProjectChild(
            db,
            args.organizationId,
            args.projectId,
            parentId,
            validName,
          )
        )?.id;
    }
    if (id === undefined) throw new Error('Folder insert failed');
    parentId = id;
  }
  return parentId;
}

interface ReapStep {
  organizationId: string;
  parentId: string | null;
  projectId: string | null;
}

/**
 * Walk up from `startFolderId` and delete folders with no remaining
 * documents and no child folders, stopping at (and never deleting)
 * `stopAtFolderId` — the sync-reconcile reap for a subtree emptied by a
 * prune. Aborts safely (warn, no delete) when the walk would escape the
 * sync subtree: an org mismatch, or reaching the hub root without hitting
 * the stop boundary.
 *
 * A PROJECT's sync has no folder of its own to stop at: its folders hang
 * from the project's root, so without a `stopAtFolderId` the walk goes up to
 * and including the folder at the top, and ends there. It stops, as ever, at
 * the first folder that still holds a document or another folder — a
 * person's file or folder in the tree is never reaped. Given the `projectId`,
 * it also stops, with a warn, at the first folder that is not that project's
 * (the library's, or another project's): a project's sync reaps inside its own
 * tree and nowhere else.
 */
export async function reapEmptyAncestorFolders(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    startFolderId: string;
    stopAtFolderId?: string;
    projectId?: string;
  },
): Promise<void> {
  let currentId: string | undefined = args.startFolderId;
  let depth = 0;

  while (currentId !== undefined && depth < MAX_FOLDER_DEPTH) {
    if (currentId === args.stopAtFolderId) return;

    const rows: ReapStep[] = await db<ReapStep[]>`
      SELECT org_id AS "organizationId", parent_id AS "parentId",
             project_id AS "projectId"
      FROM app.folders WHERE id = ${currentId} LIMIT 1
    `;
    const folder: ReapStep | undefined = rows[0];
    if (!folder) return;
    if (folder.organizationId !== args.organizationId) {
      console.warn(
        `[folders] reapEmptyAncestorFolders org mismatch at ${currentId}; aborting`,
      );
      return;
    }
    if (args.projectId !== undefined && folder.projectId !== args.projectId) {
      console.warn(
        `[folders] reapEmptyAncestorFolders reached ${currentId}, which is not in project ${args.projectId}; aborting`,
      );
      return;
    }
    if (folder.parentId === null && args.stopAtFolderId !== undefined) {
      console.warn(
        `[folders] reapEmptyAncestorFolders reached root ${currentId} without hitting stopAt=${args.stopAtFolderId}; aborting`,
      );
      return;
    }

    const children = await db<{ exists: boolean }[]>`
      SELECT true AS exists FROM app.folders
      WHERE org_id = ${args.organizationId} AND parent_id = ${currentId}
      LIMIT 1
    `;
    if (children.length > 0) return;
    const docs = await db<{ exists: boolean }[]>`
      SELECT true AS exists FROM app.documents
      WHERE org_id = ${args.organizationId} AND folder_id = ${currentId}
      LIMIT 1
    `;
    if (docs.length > 0) return;

    await db`DELETE FROM app.folders WHERE id = ${currentId}`;
    currentId = folder.parentId ?? undefined;
    depth++;
  }

  if (
    depth >= MAX_FOLDER_DEPTH &&
    currentId !== undefined &&
    currentId !== args.stopAtFolderId
  ) {
    console.warn(
      `[folders] reapEmptyAncestorFolders depth cap hit before stopAt=${args.stopAtFolderId}; remaining=${currentId}`,
    );
  }
}

/**
 * The canonical spelling of a document's folder path — segment names joined
 * by `/`, no leading or trailing slash, `null` for the root. Two spellings
 * reach the database today: the WebDAV lane stores the 0.4 `'/A/B'`, the
 * folder tree and the sync engines produce `'A/B'`. Everything that COMPARES
 * paths (the knowledge folder filter and the corpus stamp it matches against)
 * normalizes through here first, so spelling can never decide whether a
 * document is found.
 */
export function normalizeFolderPath(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const segments = raw
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments.join('/') : null;
}

/**
 * Whether two hub paths share a subtree: the same folder, or one inside the
 * other. A sync rebuilds its whole tree by name, so a folder at, inside or
 * above a synced path is one the sync decides the name of.
 */
export function hubPathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Root-to-leaf paths for a set of folders in ONE recursive read, keyed by
 * folder id. The tree is the truth for where a folder sits — a rename or a
 * move anywhere above is reflected immediately, which no denormalized copy
 * can promise. Any folder of the organization, hub or project; a missing or
 * foreign id has no entry.
 */
export async function folderTreePaths(
  db: Sql | TransactionSql,
  organizationId: string,
  folderIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(folderIds)];
  if (unique.length === 0) return new Map();
  const rows = await db<{ folderId: string; path: string }[]>`
    WITH RECURSIVE chain AS (
      SELECT f.id AS start_id, f.parent_id, f.name, 1 AS depth
      FROM app.folders f
      WHERE f.org_id = ${organizationId} AND f.id = ANY(${unique})
      UNION ALL
      SELECT chain.start_id, f.parent_id, f.name, chain.depth + 1
      FROM app.folders f
      JOIN chain ON f.id = chain.parent_id
      WHERE f.org_id = ${organizationId}
        AND chain.depth < ${MAX_FOLDER_DEPTH + 2}
    )
    SELECT start_id AS "folderId",
           string_agg(name, '/' ORDER BY depth DESC) AS path
    FROM chain
    GROUP BY start_id
  `;
  return new Map(rows.map((row) => [row.folderId, row.path]));
}

/**
 * Where a document is filed, in canonical spelling, from an already-loaded
 * tree lookup: the folder tree when the document sits in a folder (fresh
 * across renames and moves), else the denormalized `documents.folder_path` a
 * connector stamped on a document without a hub folder, else `null` (root,
 * or unfiled). The ONE rule every path-comparing surface applies.
 */
export function documentFolderPathFrom(
  doc: { folderId: string | null; folderPath: string | null },
  treePaths: ReadonlyMap<string, string>,
): string | null {
  const treePath =
    doc.folderId !== null ? treePaths.get(doc.folderId) : undefined;
  return normalizeFolderPath(treePath ?? doc.folderPath);
}

/** {@link documentFolderPathFrom} for one document, reading the tree. */
export async function resolveDocumentFolderPath(
  db: Sql | TransactionSql,
  organizationId: string,
  doc: { folderId: string | null; folderPath: string | null },
): Promise<string | null> {
  const treePaths =
    doc.folderId !== null
      ? await folderTreePaths(db, organizationId, [doc.folderId])
      : new Map<string, string>();
  return documentFolderPathFrom(doc, treePaths);
}

/**
 * Every live, file-backed document under a folder (the folder itself
 * included) with its canonical folder path — what a rename or a move of that
 * folder has to re-stamp wherever the path is copied (the knowledge corpus
 * row the folder filter matches on). That row is the ref's, and carries its
 * holder's path, so a document sharing its ref with a lower-id active one
 * (a WebDAV COPY's twin) is left out, as the corpus scope passes leave it
 * (`activeDocumentHoldingRef` in `knowledge/service.ts`).
 */
export async function subtreeDocumentFolderPaths(
  db: Sql | TransactionSql,
  organizationId: string,
  folderId: string,
): Promise<Array<{ fileRef: string; folderPath: string | null }>> {
  const docs = await db<
    {
      fileRef: string;
      folderId: string | null;
      folderPath: string | null;
    }[]
  >`
    WITH RECURSIVE subtree AS (
      SELECT f.id, 1 AS depth
      FROM app.folders f
      WHERE f.org_id = ${organizationId} AND f.id = ${folderId}
      UNION ALL
      SELECT f.id, subtree.depth + 1
      FROM app.folders f
      JOIN subtree ON f.parent_id = subtree.id
      WHERE f.org_id = ${organizationId}
        AND subtree.depth < ${MAX_FOLDER_DEPTH + 2}
    )
    SELECT d.file_ref AS "fileRef", d.folder_id AS "folderId",
           d.folder_path AS "folderPath"
    FROM app.documents d
    JOIN subtree s ON s.id = d.folder_id
    WHERE d.org_id = ${organizationId}
      AND d.file_ref IS NOT NULL
      AND (d.lifecycle_status IS NULL OR d.lifecycle_status = 'active')
      AND NOT EXISTS (
        SELECT 1 FROM app.documents o
        WHERE o.org_id = d.org_id AND o.file_ref = d.file_ref
          AND (o.lifecycle_status IS NULL OR o.lifecycle_status = 'active')
          AND o.id < d.id
      )
  `;
  const treePaths = await folderTreePaths(
    db,
    organizationId,
    docs.flatMap((doc) => (doc.folderId !== null ? [doc.folderId] : [])),
  );
  return docs.map((doc) => ({
    fileRef: doc.fileRef,
    folderPath: documentFolderPathFrom(doc, treePaths),
  }));
}

/** Root-to-leaf hub path (segment names) for a folder id; used to match
 *  sync-config `item_path` values when a hub folder is deleted. */
export async function buildHubFolderPath(
  db: Sql | TransactionSql,
  organizationId: string,
  folderId: string,
): Promise<string | null> {
  const rows = await db<{ name: string; projectId: string | null }[]>`
    WITH RECURSIVE chain AS (
      SELECT f.id, f.name, f.parent_id, f.project_id, 1 AS depth
      FROM app.folders f
      WHERE f.id = ${folderId} AND f.org_id = ${organizationId}
      UNION ALL
      SELECT f.id, f.name, f.parent_id, f.project_id, chain.depth + 1
      FROM app.folders f JOIN chain ON f.id = chain.parent_id
      WHERE chain.depth < ${MAX_FOLDER_DEPTH + 2}
    )
    SELECT name, project_id AS "projectId" FROM chain ORDER BY depth DESC
  `;
  if (rows.length === 0 || rows.some((row) => row.projectId !== null)) {
    return null;
  }
  return rows.map((row) => row.name).join('/');
}
