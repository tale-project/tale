// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  importFiles as nativeImportFiles,
  type ImportFilesDependencies,
} from '@/backend/core/onedrive/import_files';
import { i18n } from '@/lib/i18n/i18n';
import {
  SESSION_ENDED,
  SHIPPED_LOCALES,
  lapsedSessionRefusal,
} from '@/tests/utils/lapsed-session';

vi.mock('@tale/ui/i18n/client', () => ({
  useT: (ns: string) => ({
    t: (key: string, params?: Record<string, unknown>) => {
      // A row's checkbox is named after its item: keep the name in the label.
      if (key === 'aria.selectFolder' || key === 'aria.selectFile') {
        return `${ns}.${key} ${String(params?.name)}`;
      }
      if (params) {
        return Object.entries(params).reduce(
          (acc, [k, v]) => acc.replace(`{${k}}`, String(v)),
          `${ns}.${key}`,
        );
      }
      return `${ns}.${key}`;
    },
  }),
}));

// A toast hands back its handle, as the real one does: the dialog dismisses
// its "Import started" notice when the import ends in the connect dialog.
const toastHandle = vi.hoisted(() => ({ dismiss: () => {} }));
vi.mock('@tale/ui/use-toast', () => ({
  toast: vi.fn(() => ({ id: 'toast-1', update: () => {}, ...toastHandle })),
}));

vi.mock('@tale/ui/use-format-date', () => ({
  useFormatDate: () => ({
    format: (value: unknown) => String(value),
    formatSmart: (value: unknown) => String(value),
    formatHeader: (value: unknown) => String(value),
  }),
}));

// The file table formats sizes through useFormatNumber → useLocale, which
// needs the app's LocaleProvider — stub the provider hook instead.
vi.mock('@tale/ui/i18n/locale-provider', () => ({
  useLocale: () => ({ locale: 'en' }),
}));

vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

vi.mock('@/app/features/settings/teams/hooks/queries', () => ({
  useOrgTeams: () => ({ teams: [], isLoading: false }),
}));

// Contents of the "Meetings" folder returned when collectAllFiles expands it.
const mockListFiles = vi.fn().mockResolvedValue({
  success: true,
  items: [
    { id: 'file-1', name: 'notes.docx', size: 10, isFolder: false },
    { id: 'file-2', name: 'standup.docx', size: 20, isFolder: false },
  ],
});

vi.mock('@/app/hooks/use-backend-action', () => ({
  useBackendAction: (ref: string) => ({
    mutateAsync: ref === 'onedrive/actions:listFiles' ? mockListFiles : vi.fn(),
  }),
}));

vi.mock('@/app/hooks/use-backend-mutation', () => ({
  useBackendMutation: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

const mockImportFiles = vi.fn().mockResolvedValue({
  success: true,
  successCount: 2,
  totalFiles: 2,
});

vi.mock('../hooks/actions', () => ({
  useImportOneDriveFiles: () => ({
    mutateAsync: mockImportFiles,
    isPending: false,
  }),
}));

// Whether the CURRENT folder's listing was cut at the bound — the picker's
// notice keys on it. `pair` lists PAIR on either tab instead, and `empty`
// lists nothing on either tab.
const listingState = vi.hoisted(() => ({
  truncated: false,
  browse: false,
  pair: false,
  empty: false,
}));

// Two files for the search tests: one selected before a search, one the
// search shows.
const PAIR = [
  { id: 'alpha', name: 'Alpha.txt', size: 10, isFolder: false },
  { id: 'bravo', name: 'Bravo.txt', size: 10, isFolder: false },
];

vi.mock('../hooks/queries', () => ({
  useCloudImportAuthorizationStatus: () => ({
    data: { status: 'active', provider: 'microsoft' },
    isLoading: false,
    error: null,
  }),
  useOneDriveFiles: (_org: string, folderId?: string) => ({
    data: {
      items: listingState.empty
        ? []
        : listingState.pair
          ? PAIR
          : listingState.browse && folderId
            ? [
                {
                  id: 'personal-file',
                  name: 'Budget.txt',
                  size: 10,
                  isFolder: false,
                },
              ]
            : [{ id: 'folder-1', name: 'Meetings', size: 0, isFolder: true }],
      truncated: listingState.truncated,
    },
    isLoading: false,
    error: null,
  }),
  useSharePointSites: () => ({
    data: [
      { id: 'site-1', displayName: 'Test site', name: 'Test site' },
      { id: 'site-2', displayName: 'Other site', name: 'Other site' },
    ],
    isLoading: false,
  }),
  useSharePointDrives: () => ({
    data: [
      { id: 'drive-1', name: 'Documents' },
      { id: 'drive-2', name: 'Other library' },
    ],
    isLoading: false,
  }),
  useSharePointFiles: () => ({
    data: {
      items: listingState.empty
        ? []
        : listingState.pair
          ? PAIR
          : [
              { id: 'report', name: 'Report.txt', size: 10, isFolder: false },
              ...(listingState.browse
                ? [
                    {
                      id: 'audit-folder',
                      name: 'Audits',
                      size: 0,
                      isFolder: true,
                    },
                  ]
                : []),
            ],
      truncated: false,
    },
    isLoading: false,
    error: null,
  }),
}));

import { toast } from '@tale/ui/use-toast';

import { OneDriveImportDialog } from './onedrive-import-dialog';

/** The "Meetings" folder's row checkbox, found by the name it is read by. */
const meetingsCheckbox = () =>
  screen.getByRole('checkbox', {
    name: 'documents.aria.selectFolder Meetings',
  });

function nativeImportDeps() {
  return {
    getFileMetadata: vi.fn().mockResolvedValue({ success: true, data: {} }),
    downloadToStorage: vi.fn().mockResolvedValue({
      success: true,
      storageId: 'storage-1',
      mimeType: 'text/plain',
      size: 10,
    }),
    findDocumentByExternalId: vi.fn().mockResolvedValue(null),
    createDocument: vi.fn().mockResolvedValue('doc-1'),
    updateDocument: vi.fn().mockResolvedValue(undefined),
    saveFileMetadata: vi.fn().mockResolvedValue(undefined),
    upsertSyncConfig: vi.fn().mockResolvedValue('cfg-1'),
  } satisfies ImportFilesDependencies;
}

async function selectSharePointReport(
  user: ReturnType<typeof userEvent.setup>,
) {
  await user.click(
    screen.getByRole('tab', { name: 'documents.microsoft365.sharePointSites' }),
  );
  await user.click(screen.getByText('Test site'));
  await user.click(screen.getByText('Documents'));
  await user.click(
    screen.getByRole('checkbox', {
      name: 'documents.aria.selectFile Report.txt',
    }),
  );
  await user.click(
    screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
  );
}

describe('OneDriveImportDialog', () => {
  const defaultProps = {
    open: true,
    onOpenChange: vi.fn(),
    organizationId: 'org-1',
  };

  beforeEach(() => {
    mockListFiles.mockClear();
    mockListFiles.mockResolvedValue({
      success: true,
      items: [
        { id: 'file-1', name: 'notes.docx', size: 10, isFolder: false },
        { id: 'file-2', name: 'standup.docx', size: 20, isFolder: false },
      ],
    });
    mockImportFiles.mockClear();
    vi.mocked(toast).mockClear();
    listingState.truncated = false;
    listingState.browse = false;
    listingState.pair = false;
    listingState.empty = false;
  });

  it('imports a SharePoint root file into the hub after browsing OneDrive', async () => {
    listingState.browse = true;
    const deps = {
      ...nativeImportDeps(),
      getOrCreateFolderPath: vi.fn().mockResolvedValue('child-folder'),
    };
    mockImportFiles.mockImplementationOnce((args) =>
      nativeImportFiles({ ...args, token: 'fixture', userId: 'user-1' }, deps),
    );
    const user = userEvent.setup();
    render(
      <OneDriveImportDialog
        {...defaultProps}
        destinationFolderId="hub-target"
      />,
    );
    await user.click(screen.getByText('Meetings'));
    await user.click(
      screen.getByRole('checkbox', {
        name: 'documents.aria.selectFile Budget.txt',
      }),
    );
    await selectSharePointReport(user);
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );
    await waitFor(() =>
      expect(mockImportFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationFolderId: 'hub-target',
          items: [
            expect.objectContaining({
              id: 'report',
              relativePath: 'Report.txt',
              sourceType: 'sharepoint',
              siteId: 'site-1',
              driveId: 'drive-1',
            }),
          ],
        }),
      ),
    );
    await waitFor(() =>
      expect(deps.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({ folderId: 'hub-target' }),
      ),
    );
    expect(deps.getOrCreateFolderPath).not.toHaveBeenCalled();
  });

  it.each(['onedrive', 'sharepoint'] as const)(
    'preserves the active %s subfolder in the native destination',
    async (source) => {
      listingState.browse = true;
      const deps = {
        ...nativeImportDeps(),
        getOrCreateFolderPath: vi.fn().mockResolvedValue('child-folder'),
      };
      mockImportFiles.mockImplementationOnce((args) =>
        nativeImportFiles(
          { ...args, token: 'fixture', userId: 'user-1' },
          deps,
        ),
      );
      const user = userEvent.setup();
      render(
        <OneDriveImportDialog
          {...defaultProps}
          destinationFolderId="hub-target"
        />,
      );
      if (source === 'sharepoint') {
        await user.click(
          screen.getByRole('tab', {
            name: 'documents.microsoft365.sharePointSites',
          }),
        );
        await user.click(screen.getByText('Test site'));
        await user.click(screen.getByText('Documents'));
      }
      await user.click(
        screen.getByText(source === 'onedrive' ? 'Meetings' : 'Audits'),
      );
      await user.click(
        screen.getByRole('checkbox', {
          name: `documents.aria.selectFile ${source === 'onedrive' ? 'Budget.txt' : 'Report.txt'}`,
        }),
      );
      await user.click(
        screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
      );
      await user.click(
        screen.getByRole('button', {
          name: /documents\.onedrive\.importItems/,
        }),
      );
      const folder = source === 'onedrive' ? 'Meetings' : 'Audits';
      await waitFor(() =>
        expect(deps.getOrCreateFolderPath).toHaveBeenCalledWith(
          'org-1',
          [folder],
          'user-1',
          undefined,
          'hub-target',
        ),
      );
      expect(mockImportFiles.mock.calls[0][0].items[0].relativePath).toBe(
        `${folder}/${source === 'onedrive' ? 'Budget.txt' : 'Report.txt'}`,
      );
      await waitFor(() =>
        expect(deps.createDocument).toHaveBeenCalledWith(
          expect.objectContaining({ folderId: 'child-folder' }),
        ),
      );
    },
  );

  it.each(['provider', 'site', 'library'] as const)(
    'resets the path and selection when changing %s',
    async (change) => {
      listingState.browse = true;
      const user = userEvent.setup();
      render(<OneDriveImportDialog {...defaultProps} />);
      await user.click(screen.getByText('Meetings'));
      await user.click(
        screen.getByRole('tab', {
          name: 'documents.microsoft365.sharePointSites',
        }),
      );
      await user.click(screen.getByText('Test site'));
      await user.click(screen.getByText('Documents'));
      await user.click(screen.getByText('Audits'));
      await user.click(
        screen.getByRole('checkbox', {
          name: 'documents.aria.selectFile Report.txt',
        }),
      );
      if (change === 'provider') {
        await user.click(
          screen.getByRole('tab', {
            name: 'documents.microsoft365.myOneDrive',
          }),
        );
        expect(screen.queryByText('Budget.txt')).not.toBeInTheDocument();
        expect(meetingsCheckbox()).not.toBeChecked();
        await user.click(
          screen.getByRole('tab', {
            name: 'documents.microsoft365.sharePointSites',
          }),
        );
        await user.click(screen.getByText('Test site'));
        await user.click(screen.getByText('Documents'));
      } else if (change === 'site') {
        await user.click(
          screen.getByRole('button', {
            name: 'documents.microsoft365.sharePointSites',
          }),
        );
        await user.click(screen.getByText('Other site'));
        await user.click(screen.getByText('Documents'));
      } else {
        await user.click(screen.getByRole('button', { name: 'Test site' }));
        await user.click(screen.getByText('Other library'));
      }
      expect(
        screen.getByRole('checkbox', {
          name: 'documents.aria.selectFile Report.txt',
        }),
      ).not.toBeChecked();
      await user.click(
        screen.getByRole('checkbox', {
          name: 'documents.aria.selectFile Report.txt',
        }),
      );
      await user.click(
        screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
      );
      await user.click(
        screen.getByRole('button', {
          name: /documents\.onedrive\.importItems/,
        }),
      );
      await waitFor(() =>
        expect(mockImportFiles).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              expect.objectContaining({
                relativePath: 'Report.txt',
                siteId: change === 'site' ? 'site-2' : 'site-1',
                driveId: change === 'library' ? 'drive-2' : 'drive-1',
              }),
            ],
          }),
        ),
      );
    },
  );

  // Regression: the header box added only the rows a search shows, but
  // clearing it emptied the whole selection — a file selected before the
  // search was dropped unseen, and Import fell to 0.
  it.each(['onedrive', 'sharepoint'] as const)(
    'keeps a %s file selected before a search when the header box is cleared',
    async (source) => {
      listingState.pair = true;
      const user = userEvent.setup();
      render(<OneDriveImportDialog {...defaultProps} />);
      if (source === 'sharepoint') {
        await user.click(
          screen.getByRole('tab', {
            name: 'documents.microsoft365.sharePointSites',
          }),
        );
        await user.click(screen.getByText('Test site'));
        await user.click(screen.getByText('Documents'));
      }
      const fileBox = (name: string) =>
        screen.getByRole('checkbox', {
          name: `documents.aria.selectFile ${name}`,
        });
      const headerBox = () =>
        screen.getByRole('checkbox', { name: 'common.aria.selectAll' });
      const search = screen.getByRole('textbox', {
        name: 'documents.searchFilesAndFolders',
      });

      await user.click(fileBox('Alpha.txt'));
      await user.type(search, 'Bravo');
      expect(screen.queryByText('Alpha.txt')).not.toBeInTheDocument();
      expect(headerBox()).not.toBeChecked();
      await user.click(headerBox());
      expect(fileBox('Bravo.txt')).toBeChecked();
      await user.click(headerBox());
      expect(fileBox('Bravo.txt')).not.toBeChecked();
      // The search box is readonly until focused (anti-autofill), and the
      // header click took focus from it — click to focus it first.
      await user.click(search);
      await user.clear(search);

      expect(fileBox('Alpha.txt')).toBeChecked();
      expect(fileBox('Bravo.txt')).not.toBeChecked();
      const importButton = screen.getByRole('button', {
        name: 'documents.onedrive.importCount',
      });
      expect(importButton).toBeEnabled();
      await user.click(importButton);
      await user.click(
        screen.getByRole('button', {
          name: /documents\.onedrive\.importItems/,
        }),
      );
      await waitFor(() => expect(mockImportFiles).toHaveBeenCalledTimes(1));
      expect(mockImportFiles.mock.calls[0][0].items).toEqual([
        expect.objectContaining({ id: 'alpha', relativePath: 'Alpha.txt' }),
      ]);
    },
  );

  it('offers SharePoint only one-time after a previous OneDrive sync selection', async () => {
    const deps = nativeImportDeps();
    mockImportFiles.mockImplementationOnce((args) =>
      nativeImportFiles({ ...args, token: 'fixture', userId: 'user-1' }, deps),
    );
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);
    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(screen.getByText('documents.onedrive.syncImport'));
    expect(
      screen.getByRole('button', { name: /documents\.onedrive\.syncItems/ }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'common.actions.back' }),
    );
    await selectSharePointReport(user);
    expect(
      screen.queryByText('documents.onedrive.syncImport'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('radio', { name: 'documents.onedrive.oneTimeImport' }),
    ).toBeChecked();
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );
    await waitFor(() =>
      expect(mockImportFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          importType: 'one-time',
          items: [
            expect.objectContaining({ id: 'report', sourceType: 'sharepoint' }),
          ],
        }),
      ),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'documents.onedrive.importCompleted',
        }),
      ),
    );
    expect(toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'documents.onedrive.syncCompleted' }),
    );
    expect(deps.upsertSyncConfig).not.toHaveBeenCalled();
    expect(deps.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ sourceMode: 'manual' }),
      }),
    );
    expect(
      deps.createDocument.mock.calls[0][0].metadata.syncConfigId,
    ).toBeUndefined();
  });

  it('keeps settings open and reports Import failed when native SharePoint metadata is refused', async () => {
    const deps = nativeImportDeps();
    deps.getFileMetadata.mockResolvedValue({ success: false });
    mockImportFiles.mockImplementationOnce((args) =>
      nativeImportFiles({ ...args, token: 'fixture', userId: 'user-1' }, deps),
    );
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(
      <OneDriveImportDialog {...defaultProps} onOpenChange={onOpenChange} />,
    );
    await selectSharePointReport(user);
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'documents.onedrive.importFailed',
          variant: 'destructive',
        }),
      ),
    );
    expect(
      await screen.findByRole('button', {
        name: /documents\.onedrive\.importItems/,
      }),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(deps.upsertSyncConfig).not.toHaveBeenCalled();
    expect(deps.createDocument).not.toHaveBeenCalled();
  });

  it('still registers native OneDrive sync and reports Sync completed', async () => {
    const deps = nativeImportDeps();
    mockImportFiles.mockImplementationOnce((args) =>
      nativeImportFiles({ ...args, token: 'fixture', userId: 'user-1' }, deps),
    );
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);
    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(screen.getByText('documents.onedrive.syncImport'));
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.syncItems/ }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'documents.onedrive.syncCompleted' }),
      ),
    );
    expect(deps.upsertSyncConfig).toHaveBeenCalledTimes(1);
    expect(deps.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          sourceMode: 'auto',
          syncConfigId: 'cfg-1',
        }),
      }),
    );
  });

  // Regression: the listers took Graph's first page only and the dialog
  // imported whatever came back, so a 300-file folder imported 100 and the
  // toast said success. A folder the listing could not cover whole now stops
  // the import — nothing is sent, and the user is told which folder.
  it('refuses to import a folder whose listing was cut at the bound', async () => {
    mockListFiles.mockResolvedValue({
      success: true,
      items: [{ id: 'file-1', name: 'notes.docx', size: 10, isFolder: false }],
      truncated: true,
    });
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    expect(mockImportFiles).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'destructive',
        title: 'documents.onedrive.importFailed',
        description: 'documents.onedrive.folderTooLargeToImport',
      }),
    );
  });

  // The provider's own answer used to stand under the title, in English.
  it('stops the import when a folder cannot be listed at all', async () => {
    mockListFiles.mockResolvedValue({
      success: false,
      error: 'OneDrive API error: 503 {"error":{"code":"serviceNotAvailable"}}',
    });
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    expect(mockImportFiles).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'documents.onedrive.importFailed',
      description: 'common.errors.generic',
    });
  });

  // The grant check's sentence on the answer: access ended part-way. The
  // connect dialog says so, with the count — no toast, and the "Import
  // started" notice is taken down.
  it('hands an import the grant stopped to the connect dialog, with no toast', async () => {
    const dismiss = vi.spyOn(toastHandle, 'dismiss');
    mockImportFiles.mockResolvedValueOnce({
      success: false,
      results: [
        { fileId: 'file-1', fileName: 'notes.docx', status: 'success' },
      ],
      totalFiles: 2,
      successCount: 1,
      failedCount: 0,
      skippedCount: 0,
      error:
        'OneDrive is not authorized for importing. Connect Microsoft 365 from Documents.',
    });
    const onRequireConnect = vi.fn();
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(
      <OneDriveImportDialog
        {...defaultProps}
        onOpenChange={onOpenChange}
        onRequireConnect={onRequireConnect}
      />,
    );

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    await waitFor(() =>
      expect(onRequireConnect).toHaveBeenCalledWith({ imported: 1, total: 2 }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(vi.mocked(toast).mock.calls.map(([shown]) => shown.title)).toEqual([
      'documents.onedrive.importStarted',
    ]);
    expect(dismiss).toHaveBeenCalled();
    dismiss.mockRestore();
  });

  // Any other `error` on the answer is the backend's own English (a token
  // refresh the provider could not answer): the toast keeps the counts.
  it("keeps an unsuccessful import answer's own words out of the toast", async () => {
    mockImportFiles.mockResolvedValueOnce({
      success: false,
      results: [],
      totalFiles: 2,
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
      error:
        'Cloud authorization could not be refreshed right now (HTTP 503) — the next sync retries',
    });
    const onRequireConnect = vi.fn();
    const user = userEvent.setup();
    render(
      <OneDriveImportDialog
        {...defaultProps}
        onRequireConnect={onRequireConnect}
      />,
    );

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        variant: 'destructive',
        title: 'documents.onedrive.importFailed',
        description: 'documents.onedrive.filesImportedCount',
      }),
    );
    expect(onRequireConnect).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(toast).mock.calls)).not.toContain(
      'HTTP 503',
    );
  });

  // An empty folder used to send an empty list, which the door refused in
  // zod's English ("items: Too small: …") after an "Importing 0 items".
  it('says there is nothing to import in a selection of empty folders', async () => {
    mockListFiles.mockResolvedValue({ success: true, items: [] });
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: 'documents.onedrive.importFailed',
        description: 'documents.onedrive.noFilesSelected',
        variant: 'destructive',
      }),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    expect(mockImportFiles).not.toHaveBeenCalled();
  });

  it('says when the shown folder holds more than the listing bound', () => {
    listingState.truncated = true;
    render(<OneDriveImportDialog {...defaultProps} />);

    expect(screen.getByRole('status')).toHaveTextContent(
      'documents.onedrive.listingTruncated',
    );
  });

  it('shows no such notice for a whole listing', () => {
    render(<OneDriveImportDialog {...defaultProps} />);

    expect(screen.queryByRole('status')).toBeNull();
  });

  // #2802: an empty folder has nothing to search, while a search that found
  // nothing keeps its box, so the query can be cleared.
  describe('search', () => {
    const searchBox = () =>
      screen.getByRole('textbox', { name: 'documents.searchFilesAndFolders' });

    it('is disabled in an empty OneDrive folder', () => {
      listingState.empty = true;
      render(<OneDriveImportDialog {...defaultProps} />);

      expect(screen.getByText('documents.onedrive.folderEmpty')).toBeVisible();
      expect(searchBox()).toBeDisabled();
    });

    it('stays usable when it found nothing, so it can be cleared', async () => {
      const user = userEvent.setup();
      render(<OneDriveImportDialog {...defaultProps} />);

      await user.type(searchBox(), 'no such file');
      expect(screen.getByText('documents.noItemsMatchingSearch')).toBeVisible();
      // Judged after focus leaves: a focused box never turns disabled.
      act(() => searchBox().blur());
      expect(searchBox()).toBeEnabled();

      // Readonly until focused again (anti-autofill): click to focus it first.
      await user.click(searchBox());
      await user.clear(searchBox());
      expect(meetingsCheckbox()).toBeInTheDocument();
    });

    it('is disabled in an empty SharePoint library', async () => {
      listingState.empty = true;
      const user = userEvent.setup();
      render(<OneDriveImportDialog {...defaultProps} />);

      await user.click(
        screen.getByRole('tab', {
          name: 'documents.microsoft365.sharePointSites',
        }),
      );
      await user.click(screen.getByText('Test site'));
      await user.click(screen.getByText('Documents'));

      expect(screen.getByText('documents.onedrive.folderEmpty')).toBeVisible();
      expect(searchBox()).toBeDisabled();
    });
  });

  // Regression test: the picker and settings stages are plain functions called
  // from the dialog's render, so any hook they call counts toward the dialog's
  // own hook list. When the stages called useT themselves, switching stages
  // changed the hook count and React threw "Rendered more hooks than during
  // the previous render", crashing the dialog into the error boundary.
  it('switches from picker to settings without crashing', async () => {
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);

    expect(screen.getByText('Meetings')).toBeInTheDocument();

    // Select the folder, then proceed — this is the stage transition that
    // used to change the parent's hook count.
    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );

    // Title renders twice (dialog title + custom header) — both are settings.
    expect(
      screen.getAllByText('documents.onedrive.importSettings').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByText('documents.onedrive.oneTimeImport'),
    ).toBeInTheDocument();
  });

  // Regression test: relativePath must carry the full path including the file
  // name. The backend derives the destination folder chain by dropping the
  // last segment, so a folder-only path ("Meetings") would import every file
  // into the hub root instead of recreating the folder.
  it('sends file paths that preserve the selected folder structure', async () => {
    const user = userEvent.setup();
    render(<OneDriveImportDialog {...defaultProps} />);

    await user.click(meetingsCheckbox());
    await user.click(
      screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
    );
    await user.click(
      screen.getByRole('button', { name: /documents\.onedrive\.importItems/ }),
    );

    expect(mockImportFiles).toHaveBeenCalledTimes(1);
    const { items } = mockImportFiles.mock.calls[0][0];
    expect(items.map((i: { relativePath?: string }) => i.relativePath)).toEqual(
      ['Meetings/notes.docx', 'Meetings/standup.docx'],
    );
  });

  // The refusal's own `message` is its serialized payload; the import toast
  // used to show `{"code":"UNAUTHORIZED",…}` under its title.
  describe.each(SHIPPED_LOCALES)('after a lapsed session (%s)', (locale) => {
    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    it('says the session ended when the import is refused', async () => {
      await i18n.changeLanguage(locale);
      mockImportFiles.mockImplementationOnce(lapsedSessionRefusal);
      const user = userEvent.setup();
      render(<OneDriveImportDialog {...defaultProps} />);

      await user.click(meetingsCheckbox());
      await user.click(
        screen.getByRole('button', { name: 'documents.onedrive.importCount' }),
      );
      await user.click(
        screen.getByRole('button', {
          name: /documents\.onedrive\.importItems/,
        }),
      );

      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith({
          title: 'documents.onedrive.importFailed',
          description: SESSION_ENDED[locale],
          variant: 'destructive',
        }),
      );
      expect(toast).not.toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining('"code"'),
        }),
      );
    });
  });
});
