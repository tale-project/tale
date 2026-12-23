'use client';

import { Button } from '@tale/ui/button';
import { CatalogLoadError } from '@tale/ui/catalog/catalog-view';
import { cn } from '@tale/ui/cn';
import { ConfirmDialog } from '@tale/ui/dialog/confirm-dialog';
import { EmptyState } from '@tale/ui/empty-state';
import { EntityRowActions } from '@tale/ui/entity/entity-row-actions';
import {
  iconForPath,
  TreeRowButton,
  treeNavigationKeyDown,
} from '@tale/ui/file-tree-primitives';
import { FileUpload } from '@tale/ui/file-upload';
import { FormSection } from '@tale/ui/form-section';
import { IconButton } from '@tale/ui/icon-button';
import { HStack } from '@tale/ui/layout';
import { Text } from '@tale/ui/text';
import { toast } from '@tale/ui/use-toast';
import { useNavigate } from '@tanstack/react-router';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  History,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { DocumentDeleteDialog } from '@/app/features/documents/components/document-delete-dialog';
import { DocumentHistoryDialog } from '@/app/features/documents/components/document-history-dialog';
import { DocumentPreviewDialog } from '@/app/features/documents/components/document-preview-dialog';
import { DocumentRecordBadge } from '@/app/features/documents/components/document-record-badge';
import { DocumentSourceIcon } from '@/app/features/documents/components/document-source-icon';
import {
  useCreateFolder,
  useDeleteDocument,
  useDeleteFolder,
} from '@/app/features/documents/hooks/mutations';
import { useDocumentByExternalItemId } from '@/app/features/documents/hooks/queries';
import { useDocumentRecordActions } from '@/app/features/documents/hooks/use-document-record-actions';
import {
  documentUploadSelectionIssueMessage,
  validateDocumentUploadSelection,
} from '@/app/features/documents/lib/document-upload-selection';
import { useUploadPolicy } from '@/app/features/settings/governance/hooks/queries';
import { useBackendAction } from '@/app/hooks/use-backend-action';
import { useBackendMutation } from '@/app/hooks/use-backend-mutation';
import {
  backendErrorFromResponse,
  backendRefusalDetail,
  failureDetail,
} from '@/app/lib/backend/adapters';
import { readStateOf } from '@/app/lib/backend/read-state';
import { useT } from '@/lib/i18n/client';
import { isAuthoredSourceProvider } from '@/lib/shared/document-source-providers';
import { AppError } from '@/lib/shared/errors/app-error';
import {
  DOCUMENT_UPLOAD_ACCEPT,
  resolveFileType,
} from '@/lib/shared/file-types';

import { useDetachDocumentFromProject } from '../hooks/mutations';
import {
  useProject,
  useProjectDocuments,
  useProjectFolders,
  useProjectSync,
} from '../hooks/queries';
import { ProjectCreateFolderDialog } from './project-create-folder-dialog';
import {
  ProjectFilesFrame,
  ProjectFilesTreeSkeleton,
} from './project-tab-skeletons';

// Batch guards for the whole-folder pick (`webkitdirectory` hands over the
// ENTIRE tree): a node_modules-sized selection would start thousands of
// sequential blob POSTs and then die on the org upload rate limit mid-batch.
// One refusal up front names the caps; nothing is created.
const FOLDER_UPLOAD_MAX_FILES = 200;
const FOLDER_UPLOAD_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

/** Cache sentinel for a folder path that failed on FOLDER_NAME_TAKEN —
 * later files under the same path fail once, locally, instead of repeating
 * the failing create per file. */
const DUPLICATE_PATH = '!duplicate';

/** One upload summary sentence per distinct reason, in first-seen order:
 * the first three names beside it and a count of the rest. */
function groupNamesByReason(
  files: ReadonlyArray<{ name: string; reason: string }>,
): Array<{ names: string; more: number; reason: string }> {
  const byReason = new Map<string, string[]>();
  for (const { name, reason } of files) {
    const names = byReason.get(reason) ?? [];
    names.push(name);
    byReason.set(reason, names);
  }
  return Array.from(byReason, ([reason, names]) => {
    const shown = names.slice(0, 3);
    return {
      names: shown.join(', '),
      more: names.length - shown.length,
      reason,
    };
  });
}

interface ProjectFilesTabProps {
  organizationId: string;
  projectId: string;
  /** Deep-link from automation navigate / shareable URL (`?folderId=`). */
  initialFolderId?: string;
  /** Deep-link to open the create-folder dialog once (`?createFolder=1`). */
  openCreateFolder?: boolean;
  /**
   * Deep-link to open version history for a document resolved by
   * `externalItemId` (e.g. `acme:{projectId}:transform.py`).
   */
  historyExternalItemId?: string;
  /**
   * Deep-link to open a document's preview by id (`?doc=`) — review
   * notifications land the reviewer here, on the frozen artifact.
   */
  previewDocumentId?: string;
}

type ProjectDocumentRow = ReturnType<
  typeof useProjectDocuments
>['documents'][number];
type ProjectFolderRow = ReturnType<typeof useProjectFolders>['folders'][number];

/**
 * Controlled-record lifecycle menu for one project file row — the same
 * actions and dialogs the Knowledge Hub row menu offers
 * (`useDocumentRecordActions`), gated on the caller's project edit access
 * instead of org `knowledgeWrite`; the server re-enforces the real rule
 * either way. Hides itself when no lifecycle action applies to the row.
 */
function ProjectFileRecordMenu({
  doc,
  displayTitle,
  canEdit,
}: {
  doc: ProjectDocumentRow;
  displayTitle: string;
  canEdit: boolean;
}) {
  const { t: tCommon } = useT('common');
  const { t: tDocuments } = useT('documents');
  const { t: tLegalHold } = useT('legalHold');
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { mutateAsync: deleteDocument, isPending: isDeleting } =
    useDeleteDocument();
  const { actions, dialogs, isHeld, isRecordProtected } =
    useDocumentRecordActions({
      documentId: doc._id,
      documentName: displayTitle,
      mimeType: doc.mimeType,
      extension: doc.extension,
      sourceProvider: doc.sourceProvider,
      record: doc.record,
      canWrite: canEdit,
      // Records are file-backed (approval snapshots the blob) — a row whose
      // bytes are not stored yet gets no lifecycle entry, mirroring the
      // server's DOCUMENT_RECORD_NEEDS_FILE refusal.
      enabled: doc.fileId != null,
      restoreFocusRef: menuTriggerRef,
    });

  const handleDeleteConfirm = useCallback(() => {
    void deleteDocument({ documentId: doc._id }).then(
      () => setConfirmDelete(false),
      (error: unknown) => {
        console.error('Failed to delete project document:', error);
        toast({
          title: tDocuments('actions.deleteFileFailed'),
          variant: 'destructive',
        });
      },
    );
  }, [deleteDocument, doc._id, tDocuments]);

  // Delete belongs on THIS row, not only in the Knowledge Hub. Without it the
  // only route to removing a project file was Remove from project — which
  // detaches to the ORGANISATION (`destination: 'organization'`, restoring no
  // team scope), so the file became org-wide readable until someone found it in
  // the hub and deleted it there. The server has always supported the direct
  // path: `deleteDocument` gates a project-scoped row on project edit access
  // and refuses with PROJECT_FORBIDDEN.
  //
  // Same shape as the hub row: `useDocumentRecordActions` supplies the
  // hold/frozen signals, and the label says WHY it is disabled rather than
  // vanishing, so a blocked delete is explained instead of absent.
  // Provenance gate, mirroring the hub's intent: deleting a connector-synced
  // file just invites the next sync to restore it. A row authored here — a
  // member's upload, or a file an agent wrote into the project (a reading, a
  // generated report) — has no sync behind it, so it is deletable; a desk
  // asks the operator to remove exactly such rows. The line is the one the
  // record gate reads (`document-source-providers.ts`), not a local copy.
  // Still NARROWER than the hub's `sourceMode === 'manual' ||
  // isDirectlySelected` on purpose — `listProjectDocuments` returns neither
  // field, so a directly-selected connector row that the hub WOULD let you
  // delete is refused here. That errs toward not offering a delete that
  // re-syncs; widening it means adding those two fields to the query.
  const isSyncOwned = !isAuthoredSourceProvider(doc.sourceProvider);

  const rowActions = [
    ...actions,
    {
      key: 'delete',
      label: isHeld
        ? tLegalHold('blockedByHold')
        : isRecordProtected
          ? tDocuments('record.blockedByRecord')
          : tCommon('actions.delete'),
      icon: Trash2,
      onClick: () => setConfirmDelete(true),
      destructive: true,
      visible: canEdit && !isSyncOwned,
      disabled: isHeld || isRecordProtected,
    },
  ];

  return (
    <>
      <EntityRowActions actions={rowActions} triggerRef={menuTriggerRef} />
      {dialogs}
      <DocumentDeleteDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        onConfirmDelete={handleDeleteConfirm}
        isLoading={isDeleting}
        fileName={displayTitle}
      />
    </>
  );
}

/** Client-side tree assembly: projects hold at most a few hundred rows. */
function buildTree(folders: ProjectFolderRow[], docs: ProjectDocumentRow[]) {
  const childFolders = new Map<string, ProjectFolderRow[]>();
  for (const folder of folders) {
    const key = folder.parentId ? folder.parentId : '';
    const list = childFolders.get(key) ?? [];
    list.push(folder);
    childFolders.set(key, list);
  }
  for (const list of childFolders.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }
  const filesByFolder = new Map<string, ProjectDocumentRow[]>();
  for (const doc of docs) {
    const key = doc.folderId ? doc.folderId : '';
    const list = filesByFolder.get(key) ?? [];
    list.push(doc); // listProjectDocuments is already newest-first
    filesByFolder.set(key, list);
  }
  return { childFolders, filesByFolder };
}

/** A folder's id and every id below it, from `buildTree`'s child index. */
function folderSubtree(
  childFolders: ReadonlyMap<string, ProjectFolderRow[]>,
  folderId: string,
): ReadonlySet<string> {
  const ids = new Set([folderId]);
  // A Set visits what is added during its iteration: a breadth-first walk.
  for (const id of ids) {
    for (const child of childFolders.get(id) ?? []) ids.add(child._id);
  }
  return ids;
}

export function ProjectFilesTab({
  organizationId,
  projectId,
  initialFolderId,
  openCreateFolder,
  historyExternalItemId,
  previewDocumentId,
}: ProjectFilesTabProps) {
  const { t } = useT('projects');
  const { t: tDocuments } = useT('documents');
  const navigate = useNavigate();
  const policyLimits = useUploadPolicy(organizationId);
  const { project } = useProject(projectId);
  const { sync, ...syncRead } = useProjectSync(projectId);
  const documentsRead = useProjectDocuments(projectId);
  const { documents, isLoading } = documentsRead;
  const foldersRead = useProjectFolders(projectId);
  const { folders } = foldersRead;
  const { mutateAsync: detachDocument } = useDetachDocumentFromProject();
  const { mutateAsync: deleteFolder } = useDeleteFolder();
  const { mutateAsync: createFolder } = useCreateFolder();
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  // An upload that did not land is named in the batch's one summary toast,
  // beside its reason, and a refused retry in the tab's own toast: these
  // writes keep their default toast quiet.
  const { mutateAsync: generateUploadUrl } = useBackendMutation(
    'files/mutations:generateUploadUrl',
    { errorToast: false },
  );
  const { mutateAsync: createDocumentFromUpload } = useBackendMutation(
    'documents/mutations:createDocumentFromUpload',
    { errorToast: false },
  );
  const { mutateAsync: retryRagIndexing } = useBackendAction(
    'documents/actions:retryRagIndexing',
    { errorToast: false },
  );

  const [uploading, setUploading] = useState(false);
  const [retryingIds, setRetryingIds] = useState(new Set<string>());
  const [confirmDetachId, setConfirmDetachId] = useState<string | null>(null);
  const [confirmDeleteFolder, setConfirmDeleteFolder] =
    useState<ProjectFolderRow | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [historyDoc, setHistoryDoc] = useState<{
    id: string;
    title: string;
  } | null>(null);
  // Expanded folder ids; the selected folder is the upload target.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  // The upload target as the mounted tab shows it now, for a write that
  // answers later: the tree stays usable while a folder delete is pending,
  // so the reader may have picked another folder, switched project or left
  // the tab (#3917).
  const selectedFolderIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    selectedFolderIdRef.current = selectedFolderId;
    return () => {
      selectedFolderIdRef.current = null;
    };
  }, [selectedFolderId]);
  const [createFolderParent, setCreateFolderParent] = useState<{
    parentId?: string;
  } | null>(null);
  const treeRef = useRef<HTMLUListElement | null>(null);
  // Where focus goes when a retry replaces the control that ran it, or a
  // refresh that worked takes a focused alert away.
  const treeAreaRef = useRef<HTMLDivElement | null>(null);
  const focusTreeArea = useCallback(() => {
    treeAreaRef.current?.focus();
  }, []);
  const unplacedLabelId = useId();
  const hydratedFolderIdRef = useRef<string | null>(null);
  const hydratedCreateFolderRef = useRef(false);
  const hydratedHistoryRef = useRef<string | null>(null);
  const hydratedPreviewRef = useRef<string | null>(null);

  const historyLookup = useDocumentByExternalItemId(historyExternalItemId, {
    projectId: projectId,
    enabled: Boolean(historyExternalItemId),
  });
  const { refetch: refetchHistoryLookup } = historyLookup;
  // A lookup that failed is not a file without history (#4577): the link
  // stays in the address, and the tab names the failure and looks it up
  // again.
  const historyLookupRead = readStateOf(historyLookup);
  const retryHistoryLookup = useCallback(() => {
    // Onto the tree first: the notice that held focus goes once the lookup
    // answers.
    focusTreeArea();
    void refetchHistoryLookup();
  }, [focusTreeArea, refetchHistoryLookup]);

  const syncFolderSearch = useCallback(
    (folderId: string | null) => {
      void navigate({
        to: '/dashboard/$id/projects/$projectId/files',
        params: { id: organizationId, projectId: projectId },
        search: folderId ? { folderId: folderId } : {},
        replace: true,
      });
    },
    [navigate, organizationId, projectId],
  );

  const selectFolder = useCallback(
    (folderId: string | null) => {
      setSelectedFolderId(folderId);
      syncFolderSearch(folderId);
    },
    [syncFolderSearch],
  );
  // A late answer clears through the committed callback, so the address it
  // writes names the project the tab shows now.
  const selectFolderRef = useRef(selectFolder);
  useLayoutEffect(() => {
    selectFolderRef.current = selectFolder;
  });

  // One-shot deep-link hydrate: select + expand the folder (and ancestors)
  // once folders have loaded and `initialFolderId` matches a real row.
  useEffect(() => {
    if (!initialFolderId || folders.length === 0) return;
    if (hydratedFolderIdRef.current === initialFolderId) return;
    const match = folders.find((f) => f._id === initialFolderId);
    if (!match) return;
    hydratedFolderIdRef.current = initialFolderId;
    setSelectedFolderId(match._id);
    const toExpand = new Set<string>();
    let cursor: ProjectFolderRow | undefined = match;
    while (cursor) {
      toExpand.add(cursor._id);
      const parentId: string | undefined = cursor.parentId;
      cursor = parentId ? folders.find((f) => f._id === parentId) : undefined;
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const id of toExpand) next.add(id);
      return next;
    });
  }, [folders, initialFolderId]);

  // One-shot deep-link: once the project has loaded, open the create-folder
  // dialog at project root for someone who can edit it (`canEdit` is false
  // on an archived project too), then strip `createFolder` from the URL so
  // refresh does not re-open it. Anyone else gets no dialog, as the tab
  // shows them no create-folder control.
  const canEditProject = project?.canEdit;
  useEffect(() => {
    if (!openCreateFolder || hydratedCreateFolderRef.current) return;
    if (canEditProject === undefined) return;
    hydratedCreateFolderRef.current = true;
    if (canEditProject) setCreateFolderParent({});
    void navigate({
      to: '/dashboard/$id/projects/$projectId/files',
      params: { id: organizationId, projectId: projectId },
      search: initialFolderId ? { folderId: initialFolderId } : {},
      replace: true,
    });
  }, [
    openCreateFolder,
    canEditProject,
    navigate,
    organizationId,
    projectId,
    initialFolderId,
  ]);

  // One-shot deep-link: open History for a document resolved by externalItemId
  // (Case Setup transform.py), then strip the search param. Only an answer
  // uses the link up: while the lookup has none, failed included, the param
  // stays for the retry.
  useEffect(() => {
    if (!historyExternalItemId) return;
    if (hydratedHistoryRef.current === historyExternalItemId) return;
    if (historyLookup.data === undefined) return;

    hydratedHistoryRef.current = historyExternalItemId;
    const resolved = historyLookup.data;
    if (resolved) {
      setHistoryDoc({
        id: resolved.documentId,
        title: resolved.title ?? t('files.unknownTitle'),
      });
      if (resolved.folderId) {
        setSelectedFolderId(resolved.folderId);
        setExpanded((prev) => {
          const next = new Set(prev);
          next.add(String(resolved.folderId));
          return next;
        });
      }
    } else {
      toast({
        title: tDocuments('history.notFound'),
        variant: 'destructive',
      });
    }

    void navigate({
      to: '/dashboard/$id/projects/$projectId/files',
      params: { id: organizationId, projectId: projectId },
      search: initialFolderId
        ? { folderId: initialFolderId }
        : resolved?.folderId
          ? { folderId: resolved.folderId }
          : {},
      replace: true,
    });
  }, [
    historyExternalItemId,
    historyLookup.data,
    navigate,
    organizationId,
    projectId,
    initialFolderId,
    t,
    tDocuments,
  ]);

  // One-shot deep-link: `?doc=` opens the document preview (review
  // notifications land the reviewer here, on the frozen artifact), reveals
  // its folder, then strips the param. An id the list cannot resolve still
  // opens the dialog — it self-fetches and owns the not-found state, the
  // same semantics as the knowledge library's `?doc=`.
  useEffect(() => {
    if (!previewDocumentId) return;
    if (hydratedPreviewRef.current === previewDocumentId) return;
    if (isLoading) return;

    hydratedPreviewRef.current = previewDocumentId;
    const match = documents.find((d) => d._id === previewDocumentId);
    setPreviewDoc({
      id: match?._id ?? previewDocumentId,
      title: match?.title ?? match?.extension ?? t('files.unknownTitle'),
    });
    if (match?.folderId) {
      const matchFolderId = match.folderId;
      setSelectedFolderId(matchFolderId);
      setExpanded((prev) => {
        const next = new Set(prev);
        next.add(matchFolderId);
        return next;
      });
    }

    void navigate({
      to: '/dashboard/$id/projects/$projectId/files',
      params: { id: organizationId, projectId: projectId },
      search: initialFolderId
        ? { folderId: initialFolderId }
        : match?.folderId
          ? { folderId: match.folderId }
          : {},
      replace: true,
    });
  }, [
    previewDocumentId,
    isLoading,
    documents,
    navigate,
    organizationId,
    projectId,
    initialFolderId,
    t,
  ]);

  const { childFolders, filesByFolder } = useMemo(
    () => buildTree(folders, documents),
    [folders, documents],
  );

  // A failed read is named above the tree with one retry, never shown as an
  // empty project (#3736). Files are listed whenever their read answered: a
  // file whose folder is not among the folders that loaded — none did, or
  // the folder is newer than their last answer — sits in its own group
  // rather than vanishing with the folder.
  const documentsUnavailable = documentsRead.unavailable;
  const foldersUnavailable = foldersRead.unavailable;
  const readStale = documentsRead.stale || foldersRead.stale;
  const readFailed = documentsUnavailable || foldersUnavailable || readStale;
  const unplacedFiles = useMemo(() => {
    if (!foldersUnavailable && !foldersRead.stale) return [];
    const loadedFolderIds = new Set(folders.map((folder) => folder._id));
    return documents.filter(
      (doc) => doc.folderId && !loadedFolderIds.has(doc.folderId),
    );
  }, [documents, folders, foldersUnavailable, foldersRead.stale]);

  const selectedFolderName = useMemo(() => {
    if (!selectedFolderId) return null;
    return folders.find((f) => f._id === selectedFolderId)?.name ?? null;
  }, [folders, selectedFolderId]);

  const toggleFolder = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const uploadOne = useCallback(
    async (file: File, folderIdOverride?: string): Promise<void> => {
      const resolvedType = resolveFileType(file.name, file.type);
      const uploadUrl = await generateUploadUrl({});
      const response = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': resolvedType },
        body: file,
      });
      if (!response.ok) {
        // The door's own refusal, so the batch summary can say why.
        throw await backendErrorFromResponse(response);
      }
      const uploadJson: unknown = await response.json();
      if (
        typeof uploadJson !== 'object' ||
        uploadJson === null ||
        !('storageId' in uploadJson) ||
        typeof uploadJson.storageId !== 'string'
      ) {
        throw new Error('upload response missing storageId');
      }
      const { storageId } = uploadJson;
      // One mutation, scoped at insert: the former create-then-attach pair
      // left the file org-wide in the Knowledge Hub whenever the attach half
      // failed (issue #2546). The selected folder is the upload target.
      await createDocumentFromUpload({
        organizationId,
        fileId: storageId,
        fileName: file.name,
        contentType: resolvedType,
        metadata: {
          size: file.size,
          sourceProvider: 'upload',
          sourceMode: 'manual',
          lastModified: file.lastModified,
        },
        teamId: undefined,
        folderId:
          folderIdOverride !== undefined
            ? folderIdOverride
            : (selectedFolderId ?? undefined),
        fileSize: file.size,
        projectId,
      });
    },
    [
      generateUploadUrl,
      createDocumentFromUpload,
      organizationId,
      projectId,
      selectedFolderId,
    ],
  );

  /** Resolve (creating missing links) the subfolder chain for one relative
   * directory path under the currently selected folder — a folder upload
   * keeps the client's delivered structure instead of flattening it. The
   * cache spans one upload batch, so sibling files share their freshly
   * created folders instead of racing duplicate creates. */
  const ensureFolderPath = useCallback(
    async (
      segments: string[],
      cache: Map<string, string>,
    ): Promise<string | undefined> => {
      let parentId: string | undefined = selectedFolderId ?? undefined;
      let key = parentId ?? '';
      for (const segment of segments) {
        key = `${key}/${segment}`;
        const cached = cache.get(key);
        if (cached === DUPLICATE_PATH) {
          // This exact path already failed on a duplicate name this batch —
          // fail its remaining files without re-hitting the server per file.
          throw new AppError({ code: 'FOLDER_NAME_TAKEN' });
        }
        if (cached !== undefined) {
          parentId = cached;
          continue;
        }
        const existing = (childFolders.get(parentId ?? '') ?? []).find(
          (f) => f.name === segment,
        );
        let folderId: string;
        if (existing) {
          folderId = existing._id;
        } else {
          try {
            folderId = await createFolder({
              organizationId,
              name: segment,
              parentId: parentId === undefined ? undefined : parentId,
              projectId,
            });
          } catch (error) {
            // A concurrent creator (or a stale reactive folder snapshot)
            // already owns this name server-side — poison the path so the
            // batch reports it once, then rethrow for the per-file handler.
            if (
              error instanceof AppError &&
              error.data?.code === 'FOLDER_NAME_TAKEN'
            ) {
              cache.set(key, DUPLICATE_PATH);
            }
            throw error;
          }
        }
        cache.set(key, folderId);
        parentId = folderId;
      }
      return parentId;
    },
    [childFolders, createFolder, organizationId, projectId, selectedFolderId],
  );

  const handleEntriesSelected = useCallback(
    async (entries: Array<{ file: File; relativeDir?: string }>) => {
      if (entries.length === 0 || uploading) return;

      if (
        entries.length > FOLDER_UPLOAD_MAX_FILES ||
        entries.reduce((sum, entry) => sum + entry.file.size, 0) >
          FOLDER_UPLOAD_MAX_TOTAL_BYTES
      ) {
        toast({
          title: t('files.batchTooLarge', {
            maxFiles: String(FOLDER_UPLOAD_MAX_FILES),
            maxSize: String(FOLDER_UPLOAD_MAX_TOTAL_BYTES / (1024 * 1024)),
          }),
          variant: 'destructive',
        });
        return;
      }

      // Validate every file BEFORE any folder is created or any byte moves —
      // the same allowlist + org-policy + size gate as the upload dialogs.
      // A rejected file is skipped (never the batch), and folders are only
      // ensured for files that will actually land; a directory pick full of
      // OS junk must not build its folder tree first and fail after.
      const kept: typeof entries = [];
      const skipped: Array<{
        name: string;
        message: { title: string; description: string };
      }> = [];
      for (const entry of entries) {
        const issue = validateDocumentUploadSelection(entry.file, policyLimits);
        if (issue === null) {
          kept.push(entry);
        } else {
          skipped.push({
            name: entry.file.name,
            message: documentUploadSelectionIssueMessage(issue, tDocuments),
          });
        }
      }
      const [only] = skipped;
      if (only !== undefined && skipped.length === 1 && kept.length === 0) {
        // One file, refused: its refusal is the whole story — say it now.
        toast({ ...only.message, variant: 'destructive' });
        return;
      }
      // One toast shows at a time, so a toast per refusal would replace the
      // one before it, and the success toast would replace them all. Skipped
      // files ride the ONE summary toast after the upload instead — also
      // when every file was refused, and nothing uploads before it.

      /** Why a kept file did not land: the house sentence for a refusal
       * this tab's namespace names (a role, an archived project, a spent
       * rate limit — `errors.<code>`), else the server's own words, else
       * the generic one. */
      const failureReason = (error: unknown): string => {
        const code: unknown =
          error instanceof AppError ? error.data?.code : undefined;
        if (code === 'FOLDER_NOT_FOUND') {
          return t('files.folderGone', {
            defaultValue: 'That folder no longer exists.',
          });
        }
        if (code === 'FOLDER_NAME_TAKEN') {
          // ensureFolderPath hit a name that exists server-side but not in
          // the (stale) reactive snapshot — the house message; a re-pick
          // finds the existing folder once the list refreshes.
          return tDocuments('folder.duplicateName');
        }
        const detail = backendRefusalDetail(error) ?? t('files.attachError');
        return typeof code === 'string'
          ? t('errors.' + code, { defaultValue: detail })
          : detail;
      };

      setUploading(true);
      const folderCache = new Map<string, string>();
      let okCount = 0;
      // A file that fails in flight rides the same summary as a skipped one,
      // beside its reason: a toast of its own here was replaced by that
      // summary in the same tick, and the server's reason went with it.
      const failed: Array<{ name: string; reason: string }> = [];
      for (const { file, relativeDir } of kept) {
        try {
          const targetFolderId =
            relativeDir !== undefined && relativeDir !== ''
              ? await ensureFolderPath(
                  relativeDir.split('/').filter(Boolean),
                  folderCache,
                )
              : undefined;
          await uploadOne(file, targetFolderId);
          okCount++;
        } catch (error) {
          console.error('project file upload failed', file.name, error);
          failed.push({ name: file.name, reason: failureReason(error) });
        }
      }
      setUploading(false);
      // The summary counts every selected file, so a skipped or failed one
      // is visible in the arithmetic ("3 of 4 added") and named in the
      // description.
      const total = entries.length;
      if (skipped.length === 0 && okCount === kept.length) {
        toast({
          title: t('files.attachSuccess'),
          description: `${okCount} / ${total}`,
          variant: 'success',
        });
        return;
      }
      // Each skipped or failed file sits beside ITS reason: the names are
      // grouped by reason, one sentence per group, never the first file's
      // reason stamped on every name.
      const groups = [
        ...groupNamesByReason(
          skipped.map(({ name, message }) => ({
            name,
            reason: message.description,
          })),
        ).map((group) => t('files.skippedList', group)),
        ...groupNamesByReason(failed).map((group) =>
          t('files.failedList', group),
        ),
      ];
      toast({
        title: t('files.attachPartial', { ok: okCount, total }),
        description: groups.length === 0 ? undefined : groups.join(' · '),
        variant: okCount > 0 ? 'default' : 'destructive',
      });
    },
    [uploadOne, uploading, t, tDocuments, ensureFolderPath, policyLimits],
  );

  const handleFilesSelected = useCallback(
    (files: File[]) => handleEntriesSelected(files.map((file) => ({ file }))),
    [handleEntriesSelected],
  );

  /** Directory picker (webkitdirectory): every picked file carries its
   * relative path — recreate the tree under the selected folder. */
  const handleFolderPicked = useCallback(
    (fileList: FileList | null) => {
      const picked = Array.from(fileList ?? []);
      void handleEntriesSelected(
        picked.map((file) => {
          const rel = (file as File & { webkitRelativePath?: string })
            .webkitRelativePath;
          const entry: { file: File; relativeDir?: string } = { file };
          if (rel?.includes('/')) {
            entry.relativeDir = rel.split('/').slice(0, -1).join('/');
          }
          return entry;
        }),
      );
    },
    [handleEntriesSelected],
  );

  const handleDetach = useCallback(
    async (documentId: string) => {
      try {
        await detachDocument({ documentId, destination: 'organization' });
        toast({ title: t('files.detachSuccess'), variant: 'success' });
      } catch (error) {
        if (error instanceof AppError) {
          const code = error.data?.code;
          if (code === 'PROJECT_FORBIDDEN' || code === 'RBAC_FORBIDDEN') {
            toast({
              title: t('errors.' + code, {
                defaultValue: t('files.detachError'),
              }),
              variant: 'destructive',
            });
            return;
          }
          if (code === 'DOCUMENT_SYNC_MANAGED') {
            toast({
              title: t('files.detachSyncManaged'),
              variant: 'destructive',
            });
            return;
          }
        }
        console.error('detachDocument failed', error);
        toast({
          title: t('files.detachError'),
          description: failureDetail(error),
          variant: 'destructive',
        });
      }
    },
    [detachDocument, t],
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string) => {
      // The delete takes the folder's whole subtree, as the tree knew it
      // when the reader confirmed.
      const deleted = folderSubtree(childFolders, folderId);
      try {
        await deleteFolder({ folderId });
        // Clear the upload target only if it still is a deleted folder: a
        // folder picked while the write was pending stays the target.
        const current = selectedFolderIdRef.current;
        if (current !== null && deleted.has(current)) {
          selectFolderRef.current(null);
        }
        toast({
          title: t('files.folderDeleted', { defaultValue: 'Folder deleted' }),
          variant: 'success',
        });
      } catch (error) {
        console.error('deleteFolder failed', error);
        const code = error instanceof AppError ? error.data?.code : undefined;
        toast({
          title:
            code === 'LEGAL_HOLD_ACTIVE'
              ? t('files.folderDeleteHeld', {
                  defaultValue:
                    'A file in this folder is on legal hold — release it first.',
                })
              : code === 'DOCUMENT_RECORD_PROTECTED'
                ? t('files.folderDeleteProtected', {
                    defaultValue:
                      'A controlled file in this folder has an approved version, which is a retained record — move it out first.',
                  })
                : code === 'FOLDER_SYNC_MANAGED'
                  ? t('files.folderDeleteSyncManaged', {
                      defaultValue:
                        'This folder is kept in step with a server — stop the sync before deleting it.',
                    })
                  : t('files.folderDeleteFailed', {
                      defaultValue: "Couldn't delete the folder",
                    }),
          variant: 'destructive',
        });
      }
    },
    [childFolders, deleteFolder, t],
  );

  const handleRetryIndexing = useCallback(
    async (documentId: string, firstIndex = false) => {
      if (retryingIds.has(documentId)) return;
      setRetryingIds((prev) => new Set(prev).add(documentId));
      try {
        // A refusal (the rate limit, a row with no file) answers 200 with
        // `success: false` and the server's reason, not a thrown error.
        const result = await retryRagIndexing({ documentId });
        if (result.success) {
          toast({
            title: t(
              firstIndex
                ? 'files.indexingStartQueued'
                : 'files.indexingRetryQueued',
            ),
            variant: 'success',
          });
        } else {
          toast({
            title: t(
              firstIndex
                ? 'files.indexingStartFailed'
                : 'files.indexingRetryFailed',
            ),
            description: result.error,
            variant: 'destructive',
          });
        }
      } catch (error) {
        console.error('retryRagIndexing failed', error);
        toast({
          title: t(
            firstIndex
              ? 'files.indexingStartFailed'
              : 'files.indexingRetryFailed',
          ),
          description: failureDetail(error),
          variant: 'destructive',
        });
      } finally {
        setRetryingIds((prev) => {
          const next = new Set(prev);
          next.delete(documentId);
          return next;
        });
      }
    },
    [retryRagIndexing, t, retryingIds],
  );

  if (!project) return null;
  const canEdit = project.canEdit;

  // A file with no indexing state at all — bound over the API with
  // `skipRagIndexing` (the default there), or never queued — is listed and
  // readable, but a chat search never finds it. Saying nothing read as
  // "fine"; the row says "Not indexed" instead, like the hub's list does.
  const notIndexed = (status: string | null | undefined) =>
    status == null || status === 'skipped';
  const statusLabel = (status: string | null | undefined) => {
    if (status === 'queued') return t('files.ragStatusQueued');
    if (status === 'running') return t('files.ragStatusRunning');
    if (status === 'completed') return t('files.ragStatusCompleted');
    if (status === 'failed') return t('files.ragStatusFailed');
    if (status === 'unsupported') return tDocuments('rag.status.unsupported');
    if (notIndexed(status)) return t('files.ragStatusNotIndexed');
    return '';
  };
  const statusHint = (status: string | null | undefined) => {
    if (status === 'queued') return t('files.ragStatusQueuedHint');
    if (status === 'running') return t('files.ragStatusRunningHint');
    if (status === 'unsupported')
      return tDocuments('rag.dialog.unsupported.description');
    if (notIndexed(status)) return t('files.ragStatusNotIndexedHint');
    return undefined;
  };

  const renderFileRow = (doc: ProjectDocumentRow, depth: number) => {
    const isRetrying = retryingIds.has(doc._id);
    const failed = doc.ragStatus === 'failed';
    // A never-indexed file gets the same control as a failed one, worded
    // as the first run it is: the server opts the file back in and queues
    // the job — the path the assistant names when it cannot read the file.
    const indexable = failed || notIndexed(doc.ragStatus);
    const displayTitle = doc.title ?? doc.extension ?? t('files.unknownTitle');
    // A file can only be opened/downloaded once its bytes have been stored,
    // so gate the preview affordance on the storage id per row.
    const canPreview = doc.fileId != null;
    const FileIcon = iconForPath(displayTitle);
    const openPreview = () =>
      setPreviewDoc({ id: doc._id, title: displayTitle });
    return (
      <li key={doc._id}>
        <HStack gap={1} align="center" className="group">
          <div className="min-w-0 flex-1">
            {canPreview ? (
              <TreeRowButton
                semantics="list"
                isActive={previewDoc?.id === doc._id}
                depth={depth}
                onClick={openPreview}
                title={displayTitle}
                ariaLabel={displayTitle}
                dataParentPath={doc.folderId ? doc.folderId : null}
              >
                <FileIcon
                  className="text-muted-foreground size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                <DocumentRecordBadge record={doc.record} />
                <Text
                  as="span"
                  variant="caption"
                  className="shrink-0"
                  title={statusHint(doc.ragStatus)}
                >
                  {statusLabel(doc.ragStatus)}
                </Text>
              </TreeRowButton>
            ) : (
              // No stored bytes yet — nothing to open, so no treeitem
              // affordance; a plain row mirrors the pre-tree behaviour.
              <div
                className="text-muted-foreground flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs"
                style={{ paddingLeft: `${0.5 + depth * 0.75}rem` }}
              >
                <FileIcon
                  className="text-muted-foreground size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                <DocumentRecordBadge record={doc.record} />
                <Text
                  as="span"
                  variant="caption"
                  className="shrink-0"
                  title={statusHint(doc.ragStatus)}
                >
                  {statusLabel(doc.ragStatus)}
                </Text>
              </div>
            )}
          </div>
          {canPreview ? (
            <IconButton
              icon={Eye}
              variant="ghost"
              size="sm"
              aria-label={t('files.previewAction')}
              onClick={openPreview}
            />
          ) : null}
          {canPreview ? (
            <IconButton
              icon={History}
              variant="ghost"
              size="sm"
              aria-label={t('files.historyAction')}
              onClick={() =>
                setHistoryDoc({ id: doc._id, title: displayTitle })
              }
            />
          ) : null}
          {indexable && canEdit ? (
            <IconButton
              icon={RotateCcw}
              variant="ghost"
              size="sm"
              aria-label={t(
                failed ? 'files.indexingRetry' : 'files.indexingStart',
              )}
              onClick={() => void handleRetryIndexing(doc._id, !failed)}
              disabled={isRetrying}
            />
          ) : null}
          {/* A file the project's own sync keeps stays in the project: taken
              out, it would be published to the library and fail the sync at
              every run. The server decides (`DOCUMENT_SYNC_MANAGED`); the row
              does not offer what it would refuse. */}
          {canEdit &&
          !(sync !== null && doc.sourceProvider === sync.provider) ? (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => setConfirmDetachId(doc._id)}
            >
              {t('files.detachAction')}
            </Button>
          ) : null}
          {/* Editors only: skipping the mount for viewers also skips the
              per-row legal-hold subscription the menu carries. */}
          {canEdit ? (
            <ProjectFileRecordMenu
              doc={doc}
              displayTitle={displayTitle}
              canEdit={canEdit}
            />
          ) : null}
        </HStack>
      </li>
    );
  };

  const renderFolder = (folder: ProjectFolderRow, depth: number) => {
    const id = folder._id;
    const isExpanded = expanded.has(id);
    const isSelected = selectedFolderId === folder._id;
    const FolderIcon = isExpanded ? FolderOpen : Folder;
    const subFolders = childFolders.get(id) ?? [];
    const files = filesByFolder.get(id) ?? [];
    return (
      <li key={folder._id}>
        <HStack gap={1} align="center" className="group">
          <div className="min-w-0 flex-1">
            <TreeRowButton
              semantics="list"
              isActive={isSelected}
              depth={depth}
              onClick={() => {
                // Click = select as upload target; toggles expansion too so
                // the target is always visible.
                const next = isSelected ? null : folder._id;
                selectFolder(next);
                if (!isExpanded) toggleFolder(id);
                else if (isSelected) toggleFolder(id);
              }}
              title={folder.name}
              ariaLabel={folder.name}
              ariaExpanded={isExpanded}
              dataDirPath={id}
              dataParentPath={folder.parentId ? folder.parentId : null}
            >
              {isExpanded ? (
                <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight
                  className="size-3.5 shrink-0"
                  aria-hidden="true"
                />
              )}
              <FolderIcon
                className="text-muted-foreground size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">{folder.name}</span>
            </TreeRowButton>
          </div>
          {canEdit ? (
            <>
              <IconButton
                icon={FolderPlus}
                variant="ghost"
                size="sm"
                aria-label={t('files.newSubfolderAction', {
                  defaultValue: 'New folder inside',
                })}
                onClick={() => setCreateFolderParent({ parentId: folder._id })}
              />
              {/* A folder the project's sync fills: a delete would only be
                  redone by the next run, and the server refuses it. */}
              {folder.inSyncedTree === true ? null : (
                <IconButton
                  icon={Trash2}
                  variant="ghost"
                  size="sm"
                  aria-label={t('files.folderDeleteAction', {
                    defaultValue: 'Delete folder',
                  })}
                  onClick={() => setConfirmDeleteFolder(folder)}
                />
              )}
            </>
          ) : null}
        </HStack>
        {isExpanded ? (
          <ul>
            {subFolders.map((sub) => renderFolder(sub, depth + 1))}
            {files.map((doc) => renderFileRow(doc, depth + 1))}
          </ul>
        ) : null}
      </li>
    );
  };

  const rootFolders = childFolders.get('') ?? [];
  const rootFiles = filesByFolder.get('') ?? [];
  const hasTreeRows =
    rootFolders.length > 0 || rootFiles.length > 0 || unplacedFiles.length > 0;
  // Empty only when both reads answered, with nothing.
  const isEmpty =
    !readFailed && rootFolders.length === 0 && documents.length === 0;
  // The tree waits for both reads, so nested files never appear only once
  // their folders catch up; a read that failed ends the wait.
  const treeLoading = !readFailed && (isLoading || foldersRead.isLoading);
  const treeFailure =
    documentsUnavailable && foldersUnavailable
      ? t('files.treeLoadFailed')
      : documentsUnavailable
        ? t('files.loadFailed')
        : foldersUnavailable
          ? t('files.foldersLoadFailed')
          : t('files.refreshFailed');
  // What the project's sync line says: the failure first (it is what the
  // mark beside it is), then the files a run that went through left out (the
  // mark beside it says why), then the pause an archive puts it in, else that
  // it is kept in step.
  const syncLine =
    sync === null
      ? null
      : sync.status === 'failed'
        ? sync.needsReauth
          ? t('files.syncNeedsReconnect')
          : t('files.syncFailed')
        : sync.status === 'partial'
          ? t('files.syncPartial', { count: sync.filesFailed ?? 0 })
          : project?.archivedAt !== undefined
            ? t('files.syncPaused')
            : t('files.syncedFromServer');
  const retryTree = () => {
    // Onto the tree first: the alert that held focus goes once the reads
    // answer.
    focusTreeArea();
    if (documentsUnavailable || documentsRead.stale) documentsRead.retry();
    if (foldersUnavailable || foldersRead.stale) foldersRead.retry();
  };

  return (
    <ProjectFilesFrame
      action={
        canEdit ? (
          <Button
            variant="secondary"
            size="sm"
            icon={FolderPlus}
            onClick={() => setCreateFolderParent({})}
          >
            {tDocuments('folder.newFolder')}
          </Button>
        ) : undefined
      }
    >
      <FormSection>
        {/* The project IS its server folder, so how the sync is doing is the
            project's: a broken one opens its reason and the way back, as in
            the library. The line says what is true of the sync now — kept in
            step, failing, waiting to be reconnected, leaving files out, or
            paused while the project is archived — in a live region, so a run
            that changes it is announced. A read that failed is named, never a line that is
            quietly missing. */}
        {sync !== null ? (
          <div role="status">
            <HStack gap={2} align="center">
              <DocumentSourceIcon
                sourceProvider={sync.provider}
                sourceMode="auto"
                syncHealth={sync}
                itemName={project?.name ?? ''}
                ofProject
              />
              <Text as="span" variant="muted">
                {syncLine}
              </Text>
            </HStack>
          </div>
        ) : null}
        {syncRead.unavailable || syncRead.stale ? (
          <CatalogLoadError
            // Each failure is announced again; Try again keeps its node.
            failureKey={syncRead.failureCount}
            onFocusLost={focusTreeArea}
            message={
              syncRead.unavailable
                ? t('files.syncLoadFailed')
                : t('files.syncRefreshFailed')
            }
            onRetry={syncRead.retry}
            isRetrying={syncRead.retrying}
          />
        ) : null}
        <div
          ref={treeAreaRef}
          role="group"
          aria-label={t('files.title')}
          tabIndex={-1}
          className="flex flex-col gap-3 outline-none empty:hidden"
        >
          {historyLookupRead.unavailable ? (
            <CatalogLoadError
              // Each failure is announced again; Try again keeps its node.
              failureKey={historyLookupRead.failureCount}
              onFocusLost={focusTreeArea}
              message={tDocuments('history.linkLoadFailed')}
              onRetry={retryHistoryLookup}
              isRetrying={historyLookupRead.retrying}
            />
          ) : null}
          {readFailed ? (
            <CatalogLoadError
              // Each failure is announced again; Try again keeps its node.
              failureKey={documentsRead.failureCount + foldersRead.failureCount}
              onFocusLost={focusTreeArea}
              message={treeFailure}
              onRetry={retryTree}
              isRetrying={documentsRead.retrying || foldersRead.retrying}
            />
          ) : null}
          {treeLoading ? (
            <ProjectFilesTreeSkeleton canEdit={canEdit} />
          ) : hasTreeRows ? (
            /* A plain list, not a `role="tree"`: each row sits beside its own
             Preview / History / Remove / menu buttons, which a tree cannot
             own (axe `aria-required-children`). Rows keep aria-expanded,
             aria-current and the arrow-key navigation. */
            <ul
              ref={treeRef}
              aria-label={t('files.treeLabel', {
                defaultValue: 'Project files',
              })}
              className="rounded-lg border p-2"
              onKeyDown={(event) =>
                treeNavigationKeyDown(event, treeRef.current, expanded, (id) =>
                  toggleFolder(id),
                )
              }
            >
              {rootFolders.map((folder) => renderFolder(folder, 0))}
              {rootFiles.map((doc) => renderFileRow(doc, 0))}
              {unplacedFiles.length > 0 ? (
                <li>
                  <Text
                    as="span"
                    variant="caption"
                    id={unplacedLabelId}
                    className="block px-2 pt-2 pb-1"
                  >
                    {t('files.unplacedGroup')}
                  </Text>
                  <ul aria-labelledby={unplacedLabelId}>
                    {unplacedFiles.map((doc) => renderFileRow(doc, 1))}
                  </ul>
                </li>
              ) : null}
            </ul>
          ) : isEmpty && !canEdit ? (
            // An editor's empty project needs no second dashed box: the upload
            // area below is the empty state, and the one place to act on it.
            <EmptyState
              icon={FileText}
              title={t('files.emptyTitle')}
              className="rounded-lg border border-dashed py-8"
            />
          ) : null}
        </div>

        {canEdit ? (
          <FileUpload.Root>
            <FileUpload.DropZone
              onFilesSelected={(files) => void handleFilesSelected(files)}
              accept={DOCUMENT_UPLOAD_ACCEPT}
              multiple
              disabled={uploading}
              inputId="project-files-upload"
              aria-label={t('files.addButton')}
              className={cn(
                'hover:border-primary/50 relative flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed p-6 transition-colors',
                isEmpty && !treeLoading && 'py-12',
              )}
            >
              <Upload
                className="text-muted-foreground size-6"
                aria-hidden="true"
              />
              <Text as="span" variant="muted">
                {uploading
                  ? t('files.uploadingIndicator', {
                      defaultValue: 'Uploading…',
                    })
                  : selectedFolderName
                    ? t('files.addToFolder', {
                        defaultValue: 'Add file to "{folder}"',
                        folder: selectedFolderName,
                      })
                    : t('files.addButton')}
              </Text>
              <FileUpload.Overlay />
            </FileUpload.DropZone>
            <div className="mt-2 flex justify-center">
              {/* Non-standard but universally supported directory picker —
                  uploads a whole client delivery (subfolders included)
                  without flattening its structure. */}
              <input
                ref={folderInputRef}
                type="file"
                multiple
                className="sr-only"
                aria-hidden="true"
                tabIndex={-1}
                {...{ webkitdirectory: '' }}
                onChange={(event) => {
                  handleFolderPicked(event.currentTarget.files);
                  event.currentTarget.value = '';
                }}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={FolderUp}
                disabled={uploading}
                onClick={() => folderInputRef.current?.click()}
              >
                {t('files.addFolderButton')}
              </Button>
            </div>
          </FileUpload.Root>
        ) : null}
      </FormSection>

      <DocumentPreviewDialog
        open={previewDoc !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewDoc(null);
        }}
        documentId={previewDoc?.id}
        fileName={previewDoc?.title}
      />

      <DocumentHistoryDialog
        open={historyDoc !== null}
        onOpenChange={(open) => {
          if (!open) setHistoryDoc(null);
        }}
        organizationId={organizationId}
        documentId={historyDoc?.id ?? null}
        title={historyDoc?.title}
      />

      <ProjectCreateFolderDialog
        organizationId={organizationId}
        projectId={projectId}
        parentFolderId={createFolderParent?.parentId}
        open={createFolderParent !== null}
        onOpenChange={(open) => {
          if (!open) setCreateFolderParent(null);
        }}
      />

      <ConfirmDialog
        open={confirmDetachId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDetachId(null);
        }}
        title={t('files.detachAction')}
        description={t('files.detachConfirm', {
          defaultValue:
            'Remove this file from the project? It moves to Knowledge and becomes visible to everyone in the organization.',
        })}
        variant="destructive"
        confirmText={t('files.detachAction')}
        onConfirm={() => {
          if (confirmDetachId !== null) {
            void handleDetach(confirmDetachId);
          }
          setConfirmDetachId(null);
        }}
      />

      <ConfirmDialog
        open={confirmDeleteFolder !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteFolder(null);
        }}
        title={t('files.folderDeleteAction', {
          defaultValue: 'Delete folder',
        })}
        description={t('files.folderDeleteConfirm', {
          defaultValue:
            'Delete "{folder}" and everything inside it? The files are removed from the project and from the knowledge index. This cannot be undone.',
          folder: confirmDeleteFolder?.name ?? '',
        })}
        variant="destructive"
        confirmText={t('files.folderDeleteAction', {
          defaultValue: 'Delete folder',
        })}
        onConfirm={() => {
          if (confirmDeleteFolder !== null) {
            void handleDeleteFolder(confirmDeleteFolder._id);
          }
          setConfirmDeleteFolder(null);
        }}
      />
    </ProjectFilesFrame>
  );
}
