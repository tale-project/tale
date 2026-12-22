'use client';

import {
  DataTableActionMenu,
  type DataTableActionMenuItem,
} from '@tale/ui/data-table/data-table-action-menu';
import { GoogleIcon } from '@tale/ui/icons/google-icon';
import { MicrosoftIcon } from '@tale/ui/icons/microsoft-icon';
import { lazyComponent } from '@tale/ui/lazy-component';
import { FolderPlus, HardDrive, Server, Upload } from 'lucide-react';
import { useState, useCallback, useMemo, useEffect, useRef } from 'react';

import { useAbility } from '@/app/hooks/use-ability';
import { useT } from '@/lib/i18n/client';

import { useCloudImportAuthorizationStatus } from '../hooks/queries';
import type { CloudImportInterruption } from '../lib/cloud-import-outcome';
import { CloudImportConnectDialog } from './cloud-import-connect-dialog';
import { CreateFolderDialog } from './create-folder-dialog';

const OneDriveImportDialog = lazyComponent(() =>
  import('./onedrive-import-dialog').then((mod) => ({
    default: mod.OneDriveImportDialog,
  })),
);

const GoogleDriveImportDialog = lazyComponent(() =>
  import('./google-drive-import-dialog').then((mod) => ({
    default: mod.GoogleDriveImportDialog,
  })),
);

const WebdavImportDialog = lazyComponent(() =>
  import('./webdav-import-dialog').then((mod) => ({
    default: mod.WebdavImportDialog,
  })),
);

const DocumentUploadDialog = lazyComponent(() =>
  import('./document-upload-dialog').then((mod) => ({
    default: mod.DocumentUploadDialog,
  })),
);

export interface DocumentsActionMenuProps {
  organizationId: string;
  currentFolderId?: string;
  parentFolderTeamId?: string;
  /** Controlled open state for the Microsoft 365 picker (OAuth return). */
  oneDriveOpen?: boolean;
  onOneDriveOpenChange?: (open: boolean) => void;
  /** Controlled open state for the Google Drive picker (OAuth return). */
  googleDriveOpen?: boolean;
  onGoogleDriveOpenChange?: (open: boolean) => void;
}

export function DocumentsActionMenu({
  organizationId,
  currentFolderId,
  parentFolderTeamId,
  oneDriveOpen,
  onOneDriveOpenChange,
  googleDriveOpen,
  onGoogleDriveOpenChange,
}: DocumentsActionMenuProps) {
  const { t: tDocuments } = useT('documents');
  const ability = useAbility();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const { data: microsoftAuth, isLoading: microsoftAuthLoading } =
    useCloudImportAuthorizationStatus(organizationId, true, 'onedrive');
  const { data: googleAuth, isLoading: googleAuthLoading } =
    useCloudImportAuthorizationStatus(organizationId, true, 'google-drive');

  const [uncontrolledOneDriveImportOpen, setUncontrolledOneDriveImportOpen] =
    useState(false);
  const isOneDriveImportOpen = oneDriveOpen ?? uncontrolledOneDriveImportOpen;
  const setIsOneDriveImportOpen =
    onOneDriveOpenChange ?? setUncontrolledOneDriveImportOpen;

  const [
    uncontrolledGoogleDriveImportOpen,
    setUncontrolledGoogleDriveImportOpen,
  ] = useState(false);
  const isGoogleDriveImportOpen =
    googleDriveOpen ?? uncontrolledGoogleDriveImportOpen;
  const setIsGoogleDriveImportOpen =
    onGoogleDriveOpenChange ?? setUncontrolledGoogleDriveImportOpen;

  // The WebDAV source connects inside its own picker, so there is no connect
  // dialog to hand off to and no OAuth return to wait for.
  const [isWebdavImportOpen, setIsWebdavImportOpen] = useState(false);

  const [isOneDriveConnectOpen, setIsOneDriveConnectOpen] = useState(false);
  const [isGoogleDriveConnectOpen, setIsGoogleDriveConnectOpen] =
    useState(false);
  // An import that access ended part-way: the connect dialog says how many
  // files came in before it. Cleared whenever that dialog closes.
  const [oneDriveInterruption, setOneDriveInterruption] = useState<
    CloudImportInterruption | undefined
  >(undefined);
  const [googleDriveInterruption, setGoogleDriveInterruption] = useState<
    CloudImportInterruption | undefined
  >(undefined);

  // Menu click while auth status is still loading — resolve once the query
  // settles so we open connect vs picker without guessing.
  const [pendingOneDriveOpen, setPendingOneDriveOpen] = useState(false);
  const [pendingGoogleDriveOpen, setPendingGoogleDriveOpen] = useState(false);

  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false);
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);

  const openOneDriveFlow = useCallback(() => {
    if (microsoftAuth?.status === 'active') {
      setIsOneDriveImportOpen(true);
    } else {
      setIsOneDriveConnectOpen(true);
    }
  }, [microsoftAuth?.status, setIsOneDriveImportOpen]);

  const openGoogleDriveFlow = useCallback(() => {
    if (googleAuth?.status === 'active') {
      setIsGoogleDriveImportOpen(true);
    } else {
      setIsGoogleDriveConnectOpen(true);
    }
  }, [googleAuth?.status, setIsGoogleDriveImportOpen]);

  useEffect(() => {
    if (!pendingOneDriveOpen || microsoftAuthLoading) return;
    setPendingOneDriveOpen(false);
    openOneDriveFlow();
  }, [pendingOneDriveOpen, microsoftAuthLoading, openOneDriveFlow]);

  useEffect(() => {
    if (!pendingGoogleDriveOpen || googleAuthLoading) return;
    setPendingGoogleDriveOpen(false);
    openGoogleDriveFlow();
  }, [pendingGoogleDriveOpen, googleAuthLoading, openGoogleDriveFlow]);

  const handleDeviceUpload = useCallback(() => {
    setIsUploadDialogOpen(true);
  }, []);

  const handleOneDriveClick = useCallback(() => {
    if (microsoftAuthLoading) {
      setPendingOneDriveOpen(true);
      return;
    }
    openOneDriveFlow();
  }, [microsoftAuthLoading, openOneDriveFlow]);

  const handleGoogleDriveClick = useCallback(() => {
    if (googleAuthLoading) {
      setPendingGoogleDriveOpen(true);
      return;
    }
    openGoogleDriveFlow();
  }, [googleAuthLoading, openGoogleDriveFlow]);

  const handleOneDriveDisconnected = useCallback(
    (interruption?: CloudImportInterruption) => {
      setOneDriveInterruption(interruption);
      setIsOneDriveImportOpen(false);
      setIsOneDriveConnectOpen(true);
    },
    [setIsOneDriveImportOpen],
  );

  const handleGoogleDriveDisconnected = useCallback(
    (interruption?: CloudImportInterruption) => {
      setGoogleDriveInterruption(interruption);
      setIsGoogleDriveImportOpen(false);
      setIsGoogleDriveConnectOpen(true);
    },
    [setIsGoogleDriveImportOpen],
  );

  const handleOneDriveConnectOpenChange = useCallback((open: boolean) => {
    setIsOneDriveConnectOpen(open);
    if (!open) setOneDriveInterruption(undefined);
  }, []);

  const handleGoogleDriveConnectOpenChange = useCallback((open: boolean) => {
    setIsGoogleDriveConnectOpen(open);
    if (!open) setGoogleDriveInterruption(undefined);
  }, []);

  const handleWebdavClick = useCallback(() => {
    setIsWebdavImportOpen(true);
  }, []);

  const handleCreateFolder = useCallback(() => {
    setIsCreateFolderOpen(true);
  }, []);

  const menuItems = useMemo<DataTableActionMenuItem[]>(() => {
    return [
      {
        label: tDocuments('upload.fromYourDevice'),
        icon: HardDrive,
        onClick: handleDeviceUpload,
      },
      {
        label: tDocuments('upload.fromMicrosoft365'),
        icon: MicrosoftIcon,
        onClick: handleOneDriveClick,
      },
      {
        label: tDocuments('upload.fromGoogleDrive'),
        icon: GoogleIcon,
        onClick: handleGoogleDriveClick,
      },
      {
        label: tDocuments('upload.fromWebdav'),
        icon: Server,
        onClick: handleWebdavClick,
      },
      {
        label: tDocuments('folder.newFolder'),
        icon: FolderPlus,
        onClick: handleCreateFolder,
      },
    ];
  }, [
    tDocuments,
    handleDeviceUpload,
    handleOneDriveClick,
    handleGoogleDriveClick,
    handleWebdavClick,
    handleCreateFolder,
  ]);

  if (ability.cannot('write', 'knowledgeWrite')) {
    return null;
  }

  return (
    <>
      <DataTableActionMenu
        triggerRef={triggerRef}
        label={tDocuments('upload.importDocuments')}
        icon={Upload}
        menuItems={menuItems}
      />

      {isUploadDialogOpen && (
        <DocumentUploadDialog
          restoreFocusRef={triggerRef}
          open={isUploadDialogOpen}
          onOpenChange={setIsUploadDialogOpen}
          organizationId={organizationId}
          folderId={currentFolderId}
        />
      )}

      {isOneDriveConnectOpen && (
        <CloudImportConnectDialog
          restoreFocusRef={triggerRef}
          open={isOneDriveConnectOpen}
          onOpenChange={handleOneDriveConnectOpenChange}
          provider="onedrive"
          interruption={oneDriveInterruption}
        />
      )}

      {isGoogleDriveConnectOpen && (
        <CloudImportConnectDialog
          restoreFocusRef={triggerRef}
          open={isGoogleDriveConnectOpen}
          onOpenChange={handleGoogleDriveConnectOpenChange}
          provider="google-drive"
          interruption={googleDriveInterruption}
        />
      )}

      {isOneDriveImportOpen && (
        <OneDriveImportDialog
          restoreFocusRef={triggerRef}
          destinationFolderId={currentFolderId}
          open={isOneDriveImportOpen}
          onOpenChange={setIsOneDriveImportOpen}
          organizationId={organizationId}
          onSuccess={() => setIsOneDriveImportOpen(false)}
          onRequireConnect={handleOneDriveDisconnected}
        />
      )}

      {isGoogleDriveImportOpen && (
        <GoogleDriveImportDialog
          restoreFocusRef={triggerRef}
          destinationFolderId={currentFolderId}
          open={isGoogleDriveImportOpen}
          onOpenChange={setIsGoogleDriveImportOpen}
          organizationId={organizationId}
          onSuccess={() => setIsGoogleDriveImportOpen(false)}
          onRequireConnect={handleGoogleDriveDisconnected}
        />
      )}

      {isWebdavImportOpen && (
        <WebdavImportDialog
          restoreFocusRef={triggerRef}
          destinationFolderId={currentFolderId}
          open={isWebdavImportOpen}
          onOpenChange={setIsWebdavImportOpen}
          organizationId={organizationId}
          onSuccess={() => setIsWebdavImportOpen(false)}
        />
      )}

      {isCreateFolderOpen && (
        <CreateFolderDialog
          restoreFocusRef={triggerRef}
          open={isCreateFolderOpen}
          onOpenChange={setIsCreateFolderOpen}
          organizationId={organizationId}
          parentFolderId={currentFolderId}
          parentFolderTeamId={parentFolderTeamId}
        />
      )}
    </>
  );
}
