'use client';

import { Button } from '@tale/ui/button';
import { CatalogLoadError } from '@tale/ui/catalog/catalog-view';
import { Dialog } from '@tale/ui/dialog/dialog';
import { isFilterAffordanceDisabled } from '@tale/ui/filters/filter-panel';
import { HStack, Row } from '@tale/ui/layout';
import { SearchInput } from '@tale/ui/search-input';
import { Spinner } from '@tale/ui/spinner';
import { Text } from '@tale/ui/text';
import { toast } from '@tale/ui/use-toast';
import { Server } from 'lucide-react';
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useOrgTeams } from '@/app/features/settings/teams/hooks/queries';
import { failureDetail } from '@/app/lib/backend/adapters';
import { readStateOf } from '@/app/lib/backend/read-state';
import { useT } from '@/lib/i18n/client';

import { useImportWebdavFiles } from '../hooks/actions';
import { useWebdavConnection, useWebdavFiles } from '../hooks/queries';
import { useCloudImportInteraction } from '../hooks/use-cloud-import-interaction';
import { useWebdavFailureText } from '../hooks/use-webdav-failure-text';
import type { CloudImportInterruption } from '../lib/cloud-import-outcome';
import {
  needsReconnect,
  readWebdavImportAnswer,
  WEBDAV_MAX_SELECTIONS,
  webdavAccountLabel,
  WebdavFailureError,
} from '../lib/webdav-source';
import { OneDriveFileTable } from './onedrive-import/onedrive-file-table';
import { OneDriveSettingsStage } from './onedrive-import/onedrive-settings-stage';
import type {
  ImportType,
  OneDriveApiItem,
  OneDriveSelectedItem,
  Stage,
} from './onedrive-import/types';
import {
  toggleVisibleSelection,
  visibleSelectionState,
} from './onedrive-import/visible-selection';
import { WebdavBreadcrumb, type WebdavPathCrumb } from './webdav-breadcrumb';
import { WebdavConnectForm } from './webdav-connect-form';
import { WebdavDisconnectButton } from './webdav-disconnect-button';

const noop = () => {};

/** The picked item's id stands for its path: a selection is one folder's. */
const itemPathOf = (item: OneDriveApiItem): string => item.id;

/** The connection ended while an import ran, or the listing found it ended:
 *  what the connect form says brought the person back to it. */
interface ReconnectNotice {
  /** How far the import got, when one was running. */
  interruption?: CloudImportInterruption;
}

interface WebdavImportDialogProps {
  /** The hub folder the person had open. The import lands there instead of
   *  at the hub root, and a sync root is filed underneath it. */
  destinationFolderId?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  organizationId: string;
  onSuccess?: () => void;
}

/**
 * Import from a member's own WebDAV server — a Synology NAS, Nextcloud, any
 * RFC 4918 server. One dialog from the first connection to the import: it
 * asks for the server's address and an account when there is no working
 * connection (there is no consent page to send the person to, as for the
 * drives), then browses the server folder by folder, and finally asks how to
 * import — once, or kept in sync — and for whom. A connection that ends while
 * the dialog is open (a changed password, a disconnect in another tab) turns
 * it back to the connect form.
 */
export function WebdavImportDialog({
  organizationId,
  destinationFolderId,
  onSuccess,
  open,
  onOpenChange,
  restoreFocusRef,
}: WebdavImportDialogProps) {
  const { t } = useT('documents');
  const { t: tCommon } = useT('common');
  const describeFailure = useWebdavFailureText();
  const captureInteraction = useCloudImportInteraction(
    open,
    organizationId,
    destinationFolderId,
  );
  const rootLabel = t('breadcrumb.webdavServer');
  const rootPath = useMemo<WebdavPathCrumb[]>(
    () => [{ id: undefined, name: rootLabel }],
    [rootLabel],
  );

  const { mutateAsync: importFilesAction, isPending: isImporting } =
    useImportWebdavFiles();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isBusy = isImporting || isSubmitting;

  const [stage, setStage] = useState<Stage>('picker');
  const [importType, setImportType] = useState<ImportType>('one-time');
  // The picker's team for a root-level import; a destination folder's own
  // audience wins over it (the server re-reads the landing folder).
  const [selectedTeamIdLocal, setSelectedTeamIdLocal] = useState<
    string | undefined
  >(undefined);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedItems, setSelectedItems] = useState(
    new Map<string, OneDriveSelectedItem>(),
  );
  const [currentFolderId, setCurrentFolderId] = useState<string | undefined>(
    undefined,
  );
  const [folderPath, setFolderPath] = useState<WebdavPathCrumb[]>(rootPath);
  // "Change connection": the connect form over a connection that works.
  const [changingConnection, setChangingConnection] = useState(false);
  // An import found the connection ended: the connect form says so.
  const [reconnectNotice, setReconnectNotice] = useState<
    ReconnectNotice | undefined
  >(undefined);
  const passwordRef = useRef<HTMLInputElement>(null);

  const { teams, isLoading: isLoadingTeams } = useOrgTeams();

  const connectionQuery = useWebdavConnection(organizationId, open === true);
  const { refetch: refetchConnection } = connectionQuery;
  const connection = connectionQuery.data;
  const connectionRead = readStateOf(connectionQuery);
  const isConnected = connection?.connected === true;

  const listingQuery = useWebdavFiles(
    organizationId,
    connection?.updatedAt,
    currentFolderId,
    stage === 'picker' &&
      isConnected &&
      !changingConnection &&
      reconnectNotice === undefined,
  );
  const { refetch: refetchListing } = listingQuery;
  const listing = listingQuery.data;
  const loadError = listingQuery.error;
  const listingRead = readStateOf(listingQuery);

  // The server no longer accepts the saved connection (the password changed,
  // the connection was dropped elsewhere): the connect form takes over from
  // the listing instead of a failure to read.
  const listingEnded =
    loadError instanceof WebdavFailureError && needsReconnect(loadError);
  const needsConnection =
    (connection !== undefined && !isConnected) ||
    changingConnection ||
    reconnectNotice !== undefined ||
    listingEnded;

  // The saved connection's state is what the screen read before the listing
  // found it ended: read it again, so the form reads as a reconnect.
  useEffect(() => {
    if (listingEnded) void refetchConnection();
  }, [listingEnded, refetchConnection]);

  // The server's own answer is English: it goes to the log, and the listing's
  // failure shows in the person's words (`describeFailure`) once.
  useEffect(() => {
    if (loadError instanceof WebdavFailureError) {
      console.warn('WebDAV listing failed:', loadError.code, loadError.message);
    }
  }, [loadError]);

  const currentItems = useMemo(() => listing?.items ?? [], [listing]);
  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return currentItems;
    const q = searchQuery.toLowerCase();
    return currentItems.filter((item) => item.name.toLowerCase().includes(q));
  }, [currentItems, searchQuery]);

  const resetBrowse = useCallback(() => {
    setSelectedItems(new Map());
    setSearchQuery('');
    setCurrentFolderId(undefined);
    setFolderPath(rootPath);
    setStage('picker');
  }, [rootPath]);

  const close = () => (onOpenChange ?? noop)(false);

  // The connection was proven and saved — maybe to another server: read it
  // back (its version keys the listing), and start from the top of it.
  const handleConnected = useCallback(async () => {
    await refetchConnection();
    setChangingConnection(false);
    setReconnectNotice(undefined);
    resetBrowse();
  }, [refetchConnection, resetBrowse]);

  const handleDisconnected = useCallback(async () => {
    resetBrowse();
    setChangingConnection(false);
    setReconnectNotice(undefined);
    // Until it answers "not connected" the picker would stand over a
    // connection that is gone.
    await refetchConnection();
  }, [refetchConnection, resetBrowse]);

  const getCheckedState = (item: OneDriveSelectedItem): boolean =>
    selectedItems.has(item.id);

  const handleCheckChange = (itemId: string, isSelected: boolean) => {
    const next = new Map(selectedItems);
    if (isSelected) {
      const data = currentItems.find((item) => item.id === itemId);
      if (data) {
        next.set(itemId, {
          id: data.id,
          name: data.name,
          path: itemPathOf(data),
          type: data.isFolder ? 'folder' : 'file',
          size: data.size,
        });
      }
    } else {
      next.delete(itemId);
    }
    setSelectedItems(next);
  };

  const getSelectAllState = (): boolean | 'indeterminate' =>
    visibleSelectionState(filteredItems, selectedItems);

  const handleSelectAllChange = (checked: boolean | 'indeterminate') => {
    setSelectedItems(
      toggleVisibleSelection(selectedItems, filteredItems, checked, itemPathOf),
    );
  };

  const handleFolderClick = (folder: OneDriveApiItem) => {
    setCurrentFolderId(folder.id);
    setFolderPath([...folderPath, { id: folder.id, name: folder.name }]);
    setSelectedItems(new Map());
    setSearchQuery('');
  };

  const handleBreadcrumbClick = (index: number) => {
    setFolderPath(folderPath.slice(0, index + 1));
    setCurrentFolderId(folderPath[index]?.id);
    setSelectedItems(new Map());
    setSearchQuery('');
  };

  // More ticked than the door takes: the Import button waits, and the
  // notice says what to do instead.
  const overSelectionLimit = selectedItems.size > WEBDAV_MAX_SELECTIONS;

  const proceedToSettings = () => {
    if (selectedItems.size === 0 || overSelectionLimit) return;
    setStage('settings');
  };

  // A dismissed import reports without replacing a newer picker.
  const reportEndedConnection = (
    interruption: CloudImportInterruption | undefined,
    isCurrentInteraction: boolean,
  ) => {
    if (isCurrentInteraction) {
      setReconnectNotice({
        ...(interruption !== undefined && { interruption }),
      });
      setStage('picker');
      return;
    }
    toast({
      variant:
        interruption !== undefined && interruption.imported > 0
          ? 'warning'
          : 'destructive',
      title: t('webdavSource.reconnect'),
      description:
        interruption === undefined
          ? t('webdavSource.reconnectDescription')
          : t('webdavSource.importInterrupted', {
              imported: interruption.imported,
              total: interruption.total ?? interruption.imported,
            }),
    });
  };

  const handleImport = async () => {
    const isCurrentInteraction = captureInteraction();
    setIsSubmitting(true);
    let started: { dismiss: () => void } | undefined;
    const failedTitle =
      importType === 'one-time'
        ? t('webdavSource.importFailed')
        : t('webdavSource.syncFailed');
    try {
      const selections = Array.from(selectedItems.values(), (item) => ({
        id: item.id,
        name: item.name,
        isFolder: item.type === 'folder',
        size: item.size,
      }));
      // A one-time import reads the files before it answers, which takes a
      // while: say it started, for a person who closes the picker meanwhile.
      // A sync answers at once, and says it all in its one notice.
      if (importType === 'one-time') {
        started = toast({
          title: t('webdavSource.importStarted'),
          description: t('webdavSource.importingItems', {
            count: selections.length,
          }),
        });
      }

      const answer = await importFilesAction({
        organizationId,
        importType,
        selections,
        ...(selectedTeamIdLocal !== undefined && {
          teamId: selectedTeamIdLocal,
        }),
        ...(destinationFolderId !== undefined && { destinationFolderId }),
      });
      started?.dismiss();

      const outcome = readWebdavImportAnswer(answer);
      switch (outcome.kind) {
        case 'syncQueued':
          toast({
            variant: 'success',
            title: t('webdavSource.syncStarted'),
            description: t('webdavSource.syncStartedDescription', {
              count: outcome.queued,
            }),
          });
          if (isCurrentInteraction()) {
            setSelectedItems(new Map());
            onSuccess?.();
          }
          return;
        case 'empty':
          toast({
            variant: 'destructive',
            title: failedTitle,
            description: t('webdavSource.noFilesSelected'),
          });
          return;
        case 'reconnect':
          console.warn('WebDAV import stopped: the connection ended.');
          reportEndedConnection(outcome.interruption, isCurrentInteraction());
          return;
        case 'refused':
          // The door's own English goes to the log; the toast words the code.
          console.warn('WebDAV import refused:', outcome.code, answer.error);
          toast({
            variant: 'destructive',
            title: failedTitle,
            description: describeFailure(outcome.code, {
              limit: outcome.limit,
            }),
          });
          return;
        case 'completed':
          toast({
            variant: 'success',
            title: t('webdavSource.importCompleted'),
            description: t('webdavSource.filesImportedCount', {
              count: outcome.imported,
              total: outcome.total,
            }),
          });
          if (isCurrentInteraction()) {
            setSelectedItems(new Map());
            onSuccess?.();
          }
          return;
        case 'partial':
        case 'failed': {
          // What each file failed on is the backend's own English — often the
          // server's raw answer: the log keeps it. The toast names the first
          // failed file only when its failure has words a person can read.
          console.warn(
            'WebDAV import did not complete:',
            answer.error,
            answer.results.filter((row) => row.status === 'error'),
          );
          const failedFile =
            outcome.failure === undefined
              ? undefined
              : t('cloudImport.failedFileDetail', {
                  name: outcome.failure.name,
                  reason: outcome.failure.reason,
                });
          if (outcome.kind === 'partial') {
            // Some files came in: a warning, never an error that hides them.
            toast({
              variant: 'warning',
              title: t('cloudImport.importedPartial', {
                imported: outcome.imported,
                total: outcome.total,
              }),
              description: failedFile,
            });
            return;
          }
          toast({
            variant: 'destructive',
            title: failedTitle,
            description:
              failedFile ??
              t('webdavSource.filesImportedCount', {
                count: 0,
                total: outcome.total,
              }),
          });
          return;
        }
      }
    } catch (error) {
      started?.dismiss();
      // A refusal keeps its words; a fault says nothing a person can act on.
      console.error('Failed to import from the WebDAV server:', error);
      toast({
        title: failedTitle,
        description: failureDetail(error) ?? tCommon('errors.generic'),
        variant: 'destructive',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (needsConnection && connection !== undefined) {
    // A connection that has to be made again opens on its password; a first
    // connection, or a change, on the address.
    const reconnecting =
      !changingConnection &&
      (connection.status === 'needs-reauth' ||
        reconnectNotice !== undefined ||
        listingEnded);
    // Back to the picker when there is a working connection to go back to;
    // otherwise Cancel is the way out of the dialog.
    const canReturn =
      changingConnection && isConnected && reconnectNotice === undefined;
    const interruption = reconnectNotice?.interruption;
    return (
      <Dialog
        restoreFocusRef={restoreFocusRef}
        initialFocusRef={reconnecting ? passwordRef : undefined}
        open={open ?? false}
        onOpenChange={onOpenChange ?? noop}
        title={
          reconnecting
            ? t('webdavSource.reconnect')
            : t('webdavSource.notConnected')
        }
        description={
          reconnecting
            ? t('webdavSource.reconnectDescription')
            : t('webdavSource.notConnectedDescription')
        }
        size="md"
      >
        <WebdavConnectForm
          organizationId={organizationId}
          defaults={connection}
          passwordRef={passwordRef}
          focus={reconnecting ? 'password' : 'baseUrl'}
          notice={
            interruption === undefined
              ? undefined
              : t('webdavSource.importInterrupted', {
                  imported: interruption.imported,
                  total: interruption.total ?? interruption.imported,
                }) +
                ' ' +
                t('webdavSource.reconnectToImportRest')
          }
          onConnected={handleConnected}
          onCancel={canReturn ? () => setChangingConnection(false) : close}
        />
      </Dialog>
    );
  }

  if (connection === undefined) {
    return (
      <Dialog
        restoreFocusRef={restoreFocusRef}
        open={open ?? false}
        onOpenChange={onOpenChange ?? noop}
        title={t('webdavSource.title')}
        size="md"
      >
        {connectionRead.unavailable ? (
          <CatalogLoadError
            failureKey={connectionRead.failureCount}
            message={t('webdavSource.connectionLoadFailed')}
            onRetry={() => void refetchConnection()}
            isRetrying={connectionRead.retrying}
          />
        ) : (
          <Row gap={0} justify="center" className="py-8">
            <Spinner size="sm" label={tCommon('actions.loading')} />
          </Row>
        )}
      </Dialog>
    );
  }

  if (stage === 'settings') {
    const settings = OneDriveSettingsStage({
      selectedItemCount: selectedItems.size,
      importType,
      isImporting: isBusy,
      teams: teams ?? undefined,
      isLoadingTeams,
      selectedTeamId: selectedTeamIdLocal,
      t,
      tCommon,
      copy: {
        importSettings: t('webdavSource.importSettings'),
        settingsDescription: t('webdavSource.settingsDescription', {
          count: selectedItems.size,
        }),
        oneTimeImport: t('webdavSource.oneTimeImport'),
        oneTimeDescription: t('webdavSource.oneTimeDescription'),
        syncImport: t('webdavSource.syncImport'),
        syncDescription: t('webdavSource.syncDescription'),
        importing: t('webdavSource.importing'),
        syncing: t('webdavSource.syncing'),
        importItems: t('webdavSource.importItems', {
          count: selectedItems.size,
        }),
        syncItems: t('webdavSource.syncItems', { count: selectedItems.size }),
      },
      onImportTypeChange: setImportType,
      onSelectTeam: setSelectedTeamIdLocal,
      onBack: () => setStage('picker'),
      onImport: handleImport,
    });
    return (
      <Dialog
        restoreFocusRef={restoreFocusRef}
        open={open ?? false}
        onOpenChange={onOpenChange ?? noop}
        title={settings.title}
        description={settings.description}
        size="md"
        className="gap-0 p-0 sm:p-0 md:p-0 md:pt-0 md:pb-0"
        headerClassName="border-border border-b px-6 py-5"
        bodyClassName="mx-0 my-0 px-0 py-0"
        footer={settings.footer}
        footerClassName={settings.footerClassName}
      >
        {settings.content}
      </Dialog>
    );
  }

  const account = webdavAccountLabel(connection);
  const listingFailureText =
    loadError === null || listingEnded
      ? undefined
      : loadError instanceof WebdavFailureError
        ? describeFailure(loadError.code)
        : (failureDetail(loadError) ?? tCommon('errors.generic'));

  return (
    <Dialog
      restoreFocusRef={restoreFocusRef}
      open={open ?? false}
      onOpenChange={onOpenChange ?? noop}
      title={t('webdavSource.title')}
      description={t('webdavSource.selectDescription')}
      size="wide"
      className="gap-0 p-0 sm:p-0 md:p-0 md:pt-0 md:pb-0"
      headerClassName="border-border border-b px-8 pt-5 pb-3"
      bodyClassName="mx-0 my-0 px-0 py-0"
    >
      <div className="flex flex-col gap-3 px-8 pt-3 pb-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <div className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm">
            <Server className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">
              {account === undefined
                ? t('webdavSource.connected')
                : t('webdavSource.connectedAs', { account })}
            </span>
          </div>
          <HStack gap={1}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setChangingConnection(true)}
            >
              {t('webdavSource.changeConnection')}
            </Button>
            <WebdavDisconnectButton
              organizationId={organizationId}
              onDisconnected={handleDisconnected}
            />
          </HStack>
        </div>

        <WebdavBreadcrumb
          path={folderPath}
          rootLabel={rootLabel}
          onNavigate={handleBreadcrumbClick}
        />

        <HStack gap={3}>
          <SearchInput
            placeholder={t('searchFilesAndFolders')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            wrapperClassName="flex-1"
            // Nothing to search in an empty folder; a search that found
            // nothing keeps the box, so it can be cleared. A listing that has
            // not answered, or failed, is an unknown folder, never an empty
            // one.
            disabled={isFilterAffordanceDisabled({
              isLoading: listing === undefined,
              isError: loadError !== null,
              itemCount: currentItems.length,
              hasActiveFilters: searchQuery.trim() !== '',
            })}
          />
          <Button
            onClick={proceedToSettings}
            disabled={selectedItems.size === 0 || overSelectionLimit}
            className="whitespace-nowrap"
          >
            {t('webdavSource.importCount', { count: selectedItems.size })}
          </Button>
        </HStack>
        {overSelectionLimit && (
          <Text as="p" variant="muted" role="status">
            {t('webdavSource.selectionLimit', { max: WEBDAV_MAX_SELECTIONS })}
          </Text>
        )}

        {listingFailureText !== undefined && listing === undefined ? (
          // The folder could not be read: say why, in words, with a way to
          // ask again — never an empty table that passes for an empty folder.
          <CatalogLoadError
            failureKey={listingRead.failureCount}
            message={listingFailureText}
            onRetry={() => void refetchListing()}
            isRetrying={listingRead.retrying}
          />
        ) : (
          <OneDriveFileTable
            items={filteredItems}
            isLoading={listingQuery.isLoading}
            searchQuery={searchQuery}
            selectedItems={selectedItems}
            getSelectAllState={getSelectAllState}
            handleSelectAllChange={handleSelectAllChange}
            getCheckedState={getCheckedState}
            handleCheckChange={handleCheckChange}
            handleFolderClick={handleFolderClick}
            buildItemPath={itemPathOf}
          />
        )}
      </div>
    </Dialog>
  );
}
