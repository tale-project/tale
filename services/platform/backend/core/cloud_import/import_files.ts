/**
 * Import files from a cloud drive into Knowledge Documents (one-time or
 * sync) — the pipeline Google Drive and the WebDAV file source share.
 *
 * Everything a source brings is dependency-injected (`ImportFilesDependencies`)
 * and everything that names the source is one {@link ImportSourceDescriptor}:
 * the `source_provider` the documents carry, the metadata key the vendor's own
 * item id is kept under, and the tag its log lines wear. A provider binds the
 * descriptor once and exports `importFiles`; there is one copy of the rules a
 * sync keeps (what counts as unchanged, where a file is filed, what a one-time
 * import leaves alone, how the grant ending part-way stops the run).
 */

import { resolveFileType } from '../../../lib/shared/file-types';
import { sanitizeUntrustedField } from '../../../lib/shared/sanitize-untrusted-field';
import type { Id } from '../lib/rows';
import type { BlobRef } from '../lib/storage/blob_ref';
import { deriveSyncTargets, type SyncTarget } from './derive_sync_targets';
import {
  ImportFileRefusal,
  ImportGrant,
  ProviderTokenRefusedError,
  type ImportFileReason,
  type ResolveImportToken,
} from './import_grant';
import { isSourceUnchanged, sourceFingerprint } from './source_fingerprint';

/** The most a log line says of a name or an answer the source supplied. */
const LOG_TEXT_CHARS = 200;

/** The most a log line says of one error's stack. */
const LOG_STACK_CHARS = 1000;

/** How many causes under an error a log line follows. */
const LOG_CAUSE_DEPTH = 3;

/** What a thrown value that is no error says of itself: its text, or, for a
 * plain object, what it holds. */
function thrownText(value: unknown): string {
  const text = String(value);
  if (text !== '[object Object]') return text;
  try {
    return JSON.stringify(value) ?? text;
  } catch {
    // A cycle or a bigint has no JSON text: its kind is what is left to say.
    return text;
  }
}

/**
 * What a failure says, as one line of text for the log. An error gives its
 * stack (the frames say which call threw, and a stack opens with the
 * message), or its message when it has no stack, and each cause under it that
 * is an error too; anything else that was thrown gives its own text. The
 * message may hold a name or a server's answer, which the source wrote, so
 * every part passes the sanitiser, which leaves no line break in it.
 *
 * Total: a value that cannot be turned into text (an object with no
 * prototype, a text that throws, a stack that is a throwing getter) says so
 * instead of becoming the failure of the whole run, which is one file's, or one
 * sync root's, to fail.
 */
function failureText(failure: unknown): string {
  try {
    if (!(failure instanceof Error)) {
      return sanitizeUntrustedField(thrownText(failure), LOG_TEXT_CHARS);
    }
    const chain: Error[] = [];
    let link: unknown = failure;
    while (
      link instanceof Error &&
      !chain.includes(link) &&
      chain.length <= LOG_CAUSE_DEPTH
    ) {
      chain.push(link);
      link = link.cause;
    }
    return chain
      .map((error) =>
        sanitizeUntrustedField(
          typeof error.stack === 'string' && error.stack !== ''
            ? error.stack
            : error.message,
          LOG_STACK_CHARS,
        ),
      )
      .join(' | caused by: ');
  } catch {
    // The line says it; a second one for the same failure would double it.
    return 'a failure that cannot be printed';
  }
}

/** What names a source in the pipeline's output. */
export interface ImportSourceDescriptor<P extends string> {
  /** The `app.documents.source_provider` every imported document carries. */
  sourceProvider: P;
  /** The metadata key the source's own item id is kept under. */
  itemIdMetadataKey: string;
  /** The tag of the pipeline's log lines (`google_drive.importFiles`). */
  logTag: string;
}

export interface ImportItem {
  id: string;
  name: string;
  size: number;
  relativePath?: string;
  isDirectlySelected?: boolean;
  selectedParentId?: string;
  selectedParentName?: string;
  selectedParentPath?: string;
}

export interface ImportFileResult {
  fileId: string;
  fileName: string;
  status: 'success' | 'skipped' | 'error';
  documentId?: Id<'documents'>;
  /** What failed, for the log: often the provider's own answer. */
  error?: string;
  /** Why the file was refused, in words a person can read — set only for
   *  a refusal Tale wrote for people; a fault carries none. */
  reason?: ImportFileReason;
}

export interface ImportFilesResult {
  success: boolean;
  results: ImportFileResult[];
  totalFiles: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  /** The grant's own sentence when it ended part-way (`resolveToken`): the
   *  import stopped at that file, and `results` holds the files before it. */
  error?: string;
}

interface FileMetadata {
  hash?: string;
  mimeType?: string;
  size?: number;
  /** Vendor last-modified, ms — with `size`, the change key when the
   *  vendor sent no hash. */
  modifiedAt?: number;
}

export interface ImportFilesDependencies<P extends string = string> {
  getFileMetadata: (
    itemId: string,
    token: string,
  ) => Promise<{
    success: boolean;
    data?: FileMetadata;
    error?: string;
    /** The provider refused the token (HTTP 401). */
    unauthorized?: boolean;
  }>;
  downloadToStorage: (args: { itemId: string; token: string }) => Promise<{
    success: boolean;
    storageId?: BlobRef;
    mimeType?: string;
    size?: number;
    error?: string;
    /** The provider refused the token (HTTP 401). */
    unauthorized?: boolean;
    /** A refusal a person can read: the file is past the size cap. */
    refusal?: ImportFileReason;
  }>;
  findDocumentByExternalId: (args: {
    organizationId: string;
    externalItemId: string;
  }) => Promise<{
    _id: Id<'documents'>;
    contentHash?: string;
    /** The stored metadata — read for the sync binding it may carry. */
    metadata?: Record<string, unknown> | null;
    /** The hub folder the document sits in (`null` at the root); a sync
     *  import moves an adopted document into its selected folder when the
     *  two differ. Absent when the caller does not track placement. */
    folderId?: string | null;
  } | null>;
  createDocument: (args: {
    organizationId: string;
    title: string;
    fileId: BlobRef;
    mimeType?: string;
    sourceProvider: P;
    externalItemId: string;
    contentHash?: string;
    teamId?: string;
    metadata?: Record<string, unknown>;
    createdBy?: string;
    folderId?: Id<'folders'>;
  }) => Promise<Id<'documents'>>;
  updateDocument: (args: {
    documentId: Id<'documents'>;
    title: string;
    fileId: BlobRef;
    mimeType?: string;
    sourceProvider: P;
    externalItemId: string;
    contentHash?: string;
    teamId?: string;
    metadata?: Record<string, unknown>;
    folderId?: Id<'folders'>;
  }) => Promise<void>;
  getOrCreateFolderPath?: (
    organizationId: string,
    pathSegments: string[],
    createdBy?: string,
    teamId?: string,
    parentId?: string,
  ) => Promise<Id<'folders'> | undefined>;
  saveFileMetadata: (
    storageId: BlobRef,
    fileName: string,
    contentType: string,
    size: number,
    documentId: Id<'documents'>,
  ) => Promise<void>;
  linkDocumentToFile?: (
    storageId: BlobRef,
    documentId: Id<'documents'>,
  ) => Promise<void>;
  scheduleHubDocumentRagIndexing?: (
    documentId: Id<'documents'>,
  ) => Promise<void>;
  /**
   * Bind an already-imported document to a sync config without touching its
   * content — a merge into its metadata. A "Sync import" over a file an
   * earlier one-time import already brought in, unchanged, adopts it this
   * way, so the config updates and prunes it from now on.
   */
  bindDocumentToSync?: (args: {
    documentId: Id<'documents'>;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
  /**
   * Re-file a document the sync adopted UNCHANGED into the folder its
   * selection names — the folder is created on the new/changed path only,
   * so a file that was already in the hub (an earlier one-time import at
   * the root, a directly picked file) used to stay where it was, and a
   * folder whose every file was adopted never existed at all.
   */
  setDocumentFolder?: (args: {
    documentId: Id<'documents'>;
    folderId: Id<'folders'>;
  }) => Promise<void>;
  upsertSyncConfig?: (
    target: SyncTarget & {
      organizationId: string;
      userId: string;
      teamId?: string;
      targetBucket: string;
      storagePrefix?: string;
    },
  ) => Promise<string | null>;
  /**
   * Read the importing member's grant again — before each file, and with a
   * forced refresh when Drive refuses the token (`ImportGrant`). The import
   * route passes it; a grant that answers "reconnect" stops the import at
   * that file. Absent (the sync engine), `token` is used as it is.
   */
  resolveToken?: ResolveImportToken;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The keys that describe the user's selection an import item came from. */
function selectionOf(item: ImportItem): Record<string, unknown> {
  return {
    ...(item.selectedParentId && { selectedParentId: item.selectedParentId }),
    ...(item.selectedParentName && {
      selectedParentName: item.selectedParentName,
    }),
    ...(item.selectedParentPath && {
      selectedParentPath: item.selectedParentPath,
    }),
    ...(item.isDirectlySelected !== undefined && {
      isDirectlySelected: item.isDirectlySelected,
    }),
  };
}

const SYNC_SELECTION_KEYS = [
  'selectedParentId',
  'selectedParentName',
  'selectedParentPath',
  'isDirectlySelected',
] as const;

/**
 * The binding a sync-owned document already carries, so a one-time re-import
 * of the same file does not detach it: the config keeps updating and pruning
 * it, and the selection keys stay so the trash lane can still stop a
 * single-file sync. Empty for a manual document.
 */
function inheritedSyncBinding(
  existingMeta: Record<string, unknown>,
): Record<string, unknown> {
  if (
    existingMeta.sourceMode !== 'auto' ||
    typeof existingMeta.syncConfigId !== 'string'
  ) {
    return {};
  }
  const kept: Record<string, unknown> = {
    sourceMode: 'auto',
    syncConfigId: existingMeta.syncConfigId,
  };
  for (const key of SYNC_SELECTION_KEYS) {
    if (existingMeta[key] !== undefined) kept[key] = existingMeta[key];
  }
  return kept;
}

export interface ImportFilesArgs {
  items: ImportItem[];
  organizationId: string;
  importType: 'one-time' | 'sync';
  teamId?: string;
  /** The hub folder the import lands in — the folder the person had open.
   *  Undefined imports at the hub root, which is what every import did
   *  before: placement came only from mirroring the provider's own path,
   *  so files picked at the top of the picker had no path to mirror and
   *  landed at the root whatever folder was on screen. */
  destinationFolderId?: string;
  token: string;
  userId: string;
  /** A run told to stop (a sync reached its queue's time limit, or the worker
   *  is shutting down): the file in hand is finished and no other begins, so
   *  the run ends cleanly with what it did and the next one goes on. */
  signal?: AbortSignal;
}

export async function importFilesFrom<P extends string>(
  descriptor: ImportSourceDescriptor<P>,
  args: ImportFilesArgs,
  deps: ImportFilesDependencies<P>,
): Promise<ImportFilesResult> {
  const results: ImportFileResult[] = [];
  let successCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  const configIdByItemId = new Map<string, string>();
  if (args.importType === 'sync' && deps.upsertSyncConfig) {
    for (const target of deriveSyncTargets(args.items)) {
      const configId = await deps.upsertSyncConfig({
        ...target,
        organizationId: args.organizationId,
        userId: args.userId,
        teamId: args.teamId,
        targetBucket: 'documents',
        storagePrefix: target.itemPath
          ? `${args.organizationId}/${target.itemPath}`
          : args.organizationId,
      });
      if (configId) configIdByItemId.set(target.itemId, configId);
      // The sync root exists from the moment the config does — the row a
      // person stops the sync from — even when every file below it is
      // adopted unchanged and the per-file lane never creates a folder.
      if (target.itemType === 'folder' && deps.getOrCreateFolderPath) {
        try {
          await deps.getOrCreateFolderPath(
            args.organizationId,
            (target.itemPath || target.itemName).split('/'),
            args.userId,
            args.teamId,
            args.destinationFolderId,
          );
        } catch (error) {
          // One string: the console reads a percent sign in the first of two
          // arguments as a directive, and a folder name may hold one.
          console.warn(
            `[importFiles] could not create the sync root for "${sanitizeUntrustedField(target.itemName, LOG_TEXT_CHARS)}": ${failureText(error)}`,
          );
        }
      }
    }
  }

  /** The hub folder the item's path names — created on demand — or
   *  `undefined` when the path has no folder part. */
  const intendedFolderId = async (
    item: ImportItem,
  ): Promise<Id<'folders'> | undefined> => {
    const destination = args.destinationFolderId;
    if (!deps.getOrCreateFolderPath || !item.relativePath) return destination;
    const segments = item.relativePath.split('/').slice(0, -1);
    if (segments.length === 0) return destination;
    return deps.getOrCreateFolderPath(
      args.organizationId,
      segments,
      args.userId,
      args.teamId,
      args.destinationFolderId,
    );
  };

  /** One file, end to end: skipped when unchanged, else downloaded and
   *  filed. Throws what failed; `token` is the grant's current one. */
  const importOne = async (
    item: ImportItem,
    token: string,
  ): Promise<ImportFileResult> => {
    const existingDoc = await deps.findDocumentByExternalId({
      organizationId: args.organizationId,
      externalItemId: item.id,
    });

    const metadataResult = await deps.getFileMetadata(item.id, token);
    if (!metadataResult.success || !metadataResult.data) {
      const failure = metadataResult.error || 'Failed to get file metadata';
      if (metadataResult.unauthorized === true) {
        throw new ProviderTokenRefusedError(failure);
      }
      throw new Error(failure);
    }

    const contentHash = metadataResult.data.hash;
    const syncConfigId = configIdByItemId.get(item.selectedParentId ?? item.id);
    const existingMeta = isRecord(existingDoc?.metadata)
      ? existingDoc.metadata
      : {};

    // Unchanged by hash, or — when the vendor sent none — by the stamped
    // size + modified fingerprint; a file with neither re-downloads.
    const fingerprint = sourceFingerprint(metadataResult.data);
    if (
      existingDoc &&
      isSourceUnchanged({
        hash: contentHash,
        storedHash: existingDoc.contentHash,
        fingerprint,
        storedFingerprint: existingMeta.sourceFingerprint,
      })
    ) {
      // Unchanged — but a sync import still adopts a document an earlier
      // one-time import left unbound; otherwise the config would neither
      // track nor prune it until its content happened to change.
      const boundToThisSync =
        existingMeta.syncConfigId === syncConfigId &&
        existingMeta.sourceMode === 'auto';
      if (syncConfigId !== undefined && !boundToThisSync) {
        await deps.bindDocumentToSync?.({
          documentId: existingDoc._id,
          metadata: {
            sourceMode: 'auto',
            syncConfigId,
            ...selectionOf(item),
          },
        });
      }
      // A sync import files the document where its selection says, even
      // when the bytes did not change: the folder row is what the person
      // stops the sync from. Only INTO a folder — a path without a folder
      // part keeps a manual move, the way the changed path does.
      if (syncConfigId !== undefined && deps.setDocumentFolder) {
        const folderId = await intendedFolderId(item);
        if (
          folderId !== undefined &&
          existingDoc.folderId !== undefined &&
          existingDoc.folderId !== folderId
        ) {
          await deps.setDocumentFolder({
            documentId: existingDoc._id,
            folderId,
          });
        }
      }
      await deps.scheduleHubDocumentRagIndexing?.(existingDoc._id);
      return {
        fileId: item.id,
        fileName: item.name,
        status: 'skipped',
        documentId: existingDoc._id,
      };
    }

    const stored = await deps.downloadToStorage({
      itemId: item.id,
      token,
    });
    if (!stored.success || !stored.storageId) {
      const failure = stored.error || 'Failed to download file';
      if (stored.unauthorized === true) {
        throw new ProviderTokenRefusedError(failure);
      }
      if (stored.refusal !== undefined) {
        throw new ImportFileRefusal(stored.refusal);
      }
      throw new Error(failure);
    }

    const storageId = stored.storageId;
    const contentType = resolveFileType(
      item.name,
      stored.mimeType || 'application/octet-stream',
    );
    const fileSize = stored.size ?? metadataResult.data.size ?? item.size;
    const storagePath = item.relativePath
      ? `${args.organizationId}/${item.relativePath}`
      : `${args.organizationId}/${item.name}`;

    const metadata: Record<string, unknown> = {
      [descriptor.itemIdMetadataKey]: item.id,
      itemPath: item.relativePath || '',
      sourceMode: args.importType === 'sync' ? 'auto' : 'manual',
      storagePath,
      size: fileSize,
      ...(fingerprint !== undefined && { sourceFingerprint: fingerprint }),
      ...(syncConfigId && { syncConfigId }),
      ...selectionOf(item),
      // A one-time re-import of a file a sync config owns must not detach
      // it (the metadata is written whole, so the binding has to be
      // carried over explicitly).
      ...(syncConfigId === undefined ? inheritedSyncBinding(existingMeta) : {}),
    };

    const folderId = await intendedFolderId(item);

    let documentId: Id<'documents'>;
    if (existingDoc) {
      await deps.updateDocument({
        documentId: existingDoc._id,
        title: item.name,
        fileId: storageId,
        mimeType: contentType,
        sourceProvider: descriptor.sourceProvider,
        externalItemId: item.id,
        contentHash,
        teamId: args.teamId,
        metadata,
        folderId,
      });
      documentId = existingDoc._id;
    } else {
      documentId = await deps.createDocument({
        organizationId: args.organizationId,
        title: item.name,
        fileId: storageId,
        mimeType: contentType,
        sourceProvider: descriptor.sourceProvider,
        externalItemId: item.id,
        contentHash,
        teamId: args.teamId,
        metadata,
        createdBy: args.userId,
        folderId,
      });
    }

    await deps.saveFileMetadata(
      storageId,
      item.name,
      contentType,
      fileSize,
      documentId,
    );
    await deps.linkDocumentToFile?.(storageId, documentId);
    await deps.scheduleHubDocumentRagIndexing?.(documentId);

    return {
      fileId: item.id,
      fileName: item.name,
      status: 'success',
      documentId,
    };
  };

  const grant = new ImportGrant(args.token, deps.resolveToken);
  for (const item of args.items) {
    if (args.signal?.aborted === true) break;
    // The grant again before each file, the check each listing makes: a
    // grant revoked or expired since the last file stops the import here.
    if (!(await grant.beforeFile())) break;
    try {
      const result = await grant.run((token) => importOne(item, token));
      results.push(result);
      if (result.status === 'skipped') skippedCount++;
      else successCount++;
    } catch (error) {
      // The grant ended at this file: it is not imported, nor is any after
      // it — the files before it stay.
      if (grant.ended !== undefined) break;
      // The file's name and a server's answer are the source's own text, and
      // the source may be a share anyone with write access names things on:
      // one line, whatever either held, and one string, so that a percent
      // sign in the name is no directive of the console's format.
      console.error(
        `[${descriptor.logTag}] Failed ${sanitizeUntrustedField(item.name, LOG_TEXT_CHARS)}: ${failureText(error)}`,
      );
      results.push({
        fileId: item.id,
        fileName: item.name,
        status: 'error',
        error: error instanceof Error ? error.message : 'Unknown error',
        ...(error instanceof ImportFileRefusal && { reason: error.reason }),
      });
      failedCount++;
    }
  }

  const ended = grant.ended;
  return {
    success: failedCount === 0 && ended === undefined,
    results,
    totalFiles: args.items.length,
    successCount,
    failedCount,
    skippedCount,
    ...(ended !== undefined && { error: ended }),
  };
}
