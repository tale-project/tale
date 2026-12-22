// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render } from '@/tests/utils/render';

const mockOpenRevision = vi.fn();
let replacementDialogProps:
  | { open: boolean; recordState?: 'draft' | 'in_review' | 'approved' }
  | undefined;
let submitDialogOpenings: {
  standingReviewer?: { userId?: string; name?: string };
}[] = [];

vi.mock('@tale/ui/i18n/client', () => ({
  useT: (ns: string) => ({
    t: (key: string, params?: Record<string, string>) => {
      if (params) {
        return Object.entries(params).reduce(
          (acc, [k, v]) => acc.replace(`{${k}}`, v),
          `${ns}.${key}`,
        );
      }
      return `${ns}.${key}`;
    },
  }),
}));

vi.mock('@/app/hooks/use-ability', () => ({
  useAbility: () => ({ can: () => true }),
}));

vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

let mockLegalHold: unknown = null;
vi.mock('@/app/features/settings/governance/hooks/queries', () => ({
  useLegalHoldByTarget: () => ({ data: mockLegalHold }),
}));

const { deleteFolderMutate, cancelSync } = vi.hoisted(() => ({
  deleteFolderMutate: vi.fn(),
  // One spy per source's "Stop syncing": the row picks the door by provider.
  cancelSync: {
    onedrive: vi.fn(),
    google: vi.fn(),
    webdav: vi.fn(),
  },
}));

vi.mock('@tale/ui/use-toast', () => ({
  toast: vi.fn(),
}));

vi.mock('../hooks/actions', () => ({
  useRetryRagIndexing: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock('../hooks/mutations', () => ({
  useCancelOneDriveSync: () => ({
    mutateAsync: cancelSync.onedrive,
    isPending: false,
  }),
  useCancelGoogleDriveSync: () => ({
    mutateAsync: cancelSync.google,
    isPending: false,
  }),
  useCancelWebdavSync: () => ({
    mutateAsync: cancelSync.webdav,
    isPending: false,
  }),
  useDeleteDocument: () => ({
    mutateAsync: () => new Promise(() => {}),
    isPending: false,
  }),
  // The row reports from the call's own promise; a test settles it through
  // `deleteFolderMutate(args, { onSuccess, onError })`.
  useDeleteFolder: () => ({
    mutateAsync: (args: unknown) =>
      new Promise((resolve, reject) => {
        deleteFolderMutate(args, { onSuccess: resolve, onError: reject });
      }),
    isPending: false,
  }),
  useMarkDocumentControlled: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useOpenRecordRevision: () => ({
    mutateAsync: mockOpenRevision,
    isPending: false,
  }),
}));

vi.mock('./document-replace-file-dialog', () => ({
  DocumentReplaceFileDialog: (props: {
    open: boolean;
    recordState?: 'draft' | 'in_review' | 'approved';
  }) => {
    replacementDialogProps = props;
    return props.open ? <div>replace-file-dialog</div> : null;
  },
}));

// The folder confirm reduces to its confirm control: the toast after a
// refused delete is what the test judges, not the dialog's copy.
vi.mock('./document-delete-folder-dialog', () => ({
  DocumentDeleteFolderDialog: (props: {
    open: boolean;
    onConfirmDelete: () => void;
  }) =>
    props.open ? (
      <button type="button" onClick={props.onConfirmDelete}>
        confirm-delete-folder
      </button>
    ) : null,
}));

vi.mock('./document-record-submit-dialog', () => ({
  DocumentRecordSubmitDialog: (props: {
    open: boolean;
    standingReviewer?: { userId?: string; name?: string };
  }) => {
    if (!props.open) return null;
    submitDialogOpenings.push({ standingReviewer: props.standingReviewer });
    return (
      <div>{props.standingReviewer ? 'reassign-dialog' : 'submit-dialog'}</div>
    );
  },
}));

import { toast } from '@tale/ui/use-toast';

import { AppError } from '@/lib/shared/errors/app-error';

import { DocumentRowActions } from './document-row-actions';

beforeEach(() => {
  vi.clearAllMocks();
  mockLegalHold = null;
  replacementDialogProps = undefined;
  submitDialogOpenings = [];
});

describe('DocumentRowActions', () => {
  describe('folder delete refusal', () => {
    // `AppError.message` is the serialized payload by design, and the toast
    // used to print it verbatim: `{"code":"DOCUMENT_RECORD_PROTECTED",…}`
    // (KNOW-B5). The description is the readable explanation instead.
    it('explains a retained record in words, not serialized JSON', async () => {
      deleteFolderMutate.mockImplementation(
        (_args: unknown, options?: { onError?: (error: unknown) => void }) => {
          options?.onError?.(
            new AppError({
              code: 'DOCUMENT_RECORD_PROTECTED',
              message: 'A retained record cannot be deleted.',
            }),
          );
        },
      );
      const user = userEvent.setup();
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Meetings"
        />,
      );
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      await user.click(screen.getByText('common.actions.delete'));
      await user.click(
        await screen.findByRole('button', { name: 'confirm-delete-folder' }),
      );

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'documents.actions.deleteFolderFailed',
          description: 'documents.actions.deleteFolderProtectedRecord',
          variant: 'destructive',
        }),
      );
      const description = vi.mocked(toast).mock.calls.at(-1)?.[0]
        ?.description as string;
      expect(description.startsWith('{')).toBe(false);
    });
  });

  describe('accessibility', () => {
    it('passes axe audit for file row actions', async () => {
      const { container } = render(
        <DocumentRowActions
          documentId="doc-1"
          itemType="file"
          name="test-document.pdf"
          sourceMode="manual"
        />,
      );
      await checkAccessibility(container);
    });
  });

  describe('view', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      return user;
    };

    it('leads a file row menu with View and opens the preview', async () => {
      const onView = vi.fn();
      render(
        <DocumentRowActions
          documentId="doc-1"
          itemType="file"
          name="report.pdf"
          sourceMode="manual"
          onView={onView}
        />,
      );
      const user = await openMenu();

      const items = screen.getAllByRole('menuitem');
      expect(items[0]).toHaveTextContent('common.actions.view');

      await user.click(items[0]);
      expect(onView).toHaveBeenCalledWith(
        'doc-1',
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
    });

    it('offers no View on a folder row, which opens by navigating', async () => {
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Meetings"
          onView={vi.fn()}
        />,
      );
      await openMenu();
      expect(screen.queryByText('common.actions.view')).not.toBeInTheDocument();
    });
  });

  describe('stop sync visibility', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
    };

    it('offers stop-sync on a directly-selected single-file sync', async () => {
      render(
        <DocumentRowActions
          documentId="doc-1"
          itemType="file"
          name="Document 1.docx"
          sourceMode="auto"
          syncConfigId="cfg-file"
          isDirectlySelected
        />,
      );
      await openMenu();
      expect(
        screen.getByText('documents.actions.stopSync'),
      ).toBeInTheDocument();
    });

    it('hides stop-sync on a file synced as part of a folder', async () => {
      // The file carries the folder config id; stopping it here would cancel
      // the whole folder, so the file row must not offer it.
      render(
        <DocumentRowActions
          documentId="doc-2"
          itemType="file"
          name="Document 1.docx"
          sourceMode="auto"
          syncConfigId="cfg-folder"
          isDirectlySelected={false}
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.actions.stopSync'),
      ).not.toBeInTheDocument();
    });

    it('still offers stop-sync on a synced folder', async () => {
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Meetings"
          syncConfigId="cfg-folder"
        />,
      );
      await openMenu();
      expect(
        screen.getByText('documents.actions.stopSync'),
      ).toBeInTheDocument();
    });
  });

  // Each source stops its own sync: a config id belongs to one source's table,
  // so the wrong door would answer "not found" and leave the sync running.
  describe('stop sync door', () => {
    const stopSyncOf = async (sourceProvider: string | undefined) => {
      const user = userEvent.setup();
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Meetings"
          sourceProvider={sourceProvider}
          sourceMode="auto"
          syncConfigId="cfg-1"
        />,
      );
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      await user.click(screen.getByText('documents.actions.stopSync'));
    };

    beforeEach(() => {
      for (const spy of Object.values(cancelSync)) {
        spy.mockReset().mockResolvedValue(null);
      }
    });

    it.each([
      ['webdav_remote', 'webdav'],
      ['google_drive', 'google'],
      ['onedrive', 'onedrive'],
      ['sharepoint', 'onedrive'],
      [undefined, 'onedrive'],
    ] as const)(
      'sends a %s sync to the %s door, and no other',
      async (sourceProvider, door) => {
        await stopSyncOf(sourceProvider);

        await waitFor(() =>
          expect(cancelSync[door]).toHaveBeenCalledWith({ configId: 'cfg-1' }),
        );
        for (const [name, spy] of Object.entries(cancelSync)) {
          if (name !== door) expect(spy).not.toHaveBeenCalled();
        }
        expect(toast).toHaveBeenCalledWith({
          title: 'documents.actions.stopSyncDone',
          variant: 'success',
        });
      },
    );

    it('says why a sync could not be stopped, once', async () => {
      cancelSync.webdav.mockRejectedValue(
        new AppError({ code: 'NOT_FOUND', message: 'No such sync.' }),
      );

      await stopSyncOf('webdav_remote');

      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith({
          title: 'documents.actions.stopSyncFailed',
          description: 'No such sync.',
          variant: 'destructive',
        }),
      );
      expect(toast).toHaveBeenCalledTimes(1);
    });
  });

  describe('rename visibility', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
    };

    it('offers rename on a folder', async () => {
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Contracts"
        />,
      );
      await openMenu();
      expect(screen.getByText('documents.actions.rename')).toBeInTheDocument();
    });

    it('hides rename on a synced folder, whose name belongs to its source', async () => {
      render(
        <DocumentRowActions
          documentId="folder-1"
          itemType="folder"
          name="Meetings"
          syncConfigId="cfg-folder"
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.actions.rename'),
      ).not.toBeInTheDocument();
    });

    it('hides rename on a folder inside or above a synced folder, which the sync rebuilds by name', async () => {
      render(
        <DocumentRowActions
          documentId="folder-2"
          itemType="folder"
          name="Clients"
          inSyncedTree
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.actions.rename'),
      ).not.toBeInTheDocument();
    });

    it('does not offer rename on a file', async () => {
      render(
        <DocumentRowActions
          documentId="doc-1"
          itemType="file"
          name="report.pdf"
          sourceMode="manual"
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.actions.rename'),
      ).not.toBeInTheDocument();
    });
  });

  describe('reindex visibility (#2598)', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
    };

    it('offers reindex on a failed file (transient, retryable)', async () => {
      render(
        <DocumentRowActions
          documentId="doc-1"
          itemType="file"
          name="report.pdf"
          sourceMode="manual"
          ragStatus="failed"
        />,
      );
      await openMenu();
      expect(screen.getByText('documents.actions.reindex')).toBeInTheDocument();
    });

    it('hides reindex on a terminal `unsupported` file — no text extractor will ever succeed', async () => {
      render(
        <DocumentRowActions
          documentId="doc-2"
          itemType="file"
          name="Daily SCRUM stand-up.loop"
          sourceMode="auto"
          ragStatus="unsupported"
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.actions.reindex'),
      ).not.toBeInTheDocument();
    });
  });

  describe('controlled-record replacement', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      return user;
    };

    it('offers file replacement for a controlled draft and opens its dialog', async () => {
      render(
        <DocumentRowActions
          documentId="doc-draft"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'draft',
            version: 2,
            currentFileId: 'storage-current',
          }}
        />,
      );
      const user = await openMenu();

      const action = screen.getByText('documents.record.actions.replaceFile');
      expect(action).toBeInTheDocument();
      await user.click(action);
      expect(screen.getByText('replace-file-dialog')).toBeInTheDocument();
      expect(replacementDialogProps?.recordState).toBe('draft');
    });

    it('offers replacement beside New revision for an approved record without opening a revision', async () => {
      render(
        <DocumentRowActions
          documentId="doc-approved"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'approved',
            version: 3,
            currentFileId: 'storage-approved',
          }}
        />,
      );
      const user = await openMenu();

      const replacement = screen.getByText(
        'documents.record.actions.replaceFile',
      );
      expect(
        screen.getByText('documents.record.actions.newRevision'),
      ).toBeInTheDocument();
      await user.click(replacement);

      expect(mockOpenRevision).not.toHaveBeenCalled();
      expect(screen.getByText('replace-file-dialog')).toBeInTheDocument();
      expect(replacementDialogProps?.recordState).toBe('approved');
    });

    it('hides replacement for uncontrolled and in-review documents', async () => {
      const { unmount } = render(
        <DocumentRowActions
          documentId="doc-plain"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.record.actions.replaceFile'),
      ).not.toBeInTheDocument();

      unmount();
      render(
        <DocumentRowActions
          documentId="doc-in-review"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'in_review',
            version: 1,
            currentFileId: 'storage-current',
          }}
        />,
      );
      await openMenu();
      expect(
        screen.queryByText('documents.record.actions.replaceFile'),
      ).not.toBeInTheDocument();
    });

    it('disables approved replacement when its current file identity is missing', async () => {
      render(
        <DocumentRowActions
          documentId="doc-approved"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{ state: 'approved', version: 1 }}
        />,
      );
      await openMenu();

      const action = screen
        .getByText('documents.record.actions.replaceFile')
        .closest('[role="menuitem"]');
      expect(action).toHaveAttribute('aria-disabled', 'true');
    });

    it('disables replacement while the document is on legal hold', async () => {
      mockLegalHold = { id: 'hold-1' };
      render(
        <DocumentRowActions
          documentId="doc-held"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'draft',
            version: 1,
            currentFileId: 'storage-current',
          }}
        />,
      );
      await openMenu();

      const blocked = screen
        .getByText('documents.record.replace.blockedByHold')
        .closest('[role="menuitem"]');
      expect(blocked).toHaveAttribute('aria-disabled', 'true');
    });
  });

  // The in_review exit: the review decision is the designee's alone, so a
  // designee who left the org, was disabled or lost the document's scope
  // froze the record for good until a writer could re-designate. The
  // server's submit door supersedes the standing request when a different
  // reviewer is named; this pins that the menu actually offers it.
  describe('controlled-record re-designation', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      return user;
    };

    it('offers Change reviewer while in review and opens the submit dialog in reassign mode', async () => {
      render(
        <DocumentRowActions
          documentId="doc-in-review"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'in_review',
            version: 1,
            currentFileId: 'storage-current',
            reviewerUserId: 'u-gone',
            reviewerName: 'Gone Reviewer',
          }}
        />,
      );
      const user = await openMenu();

      expect(
        screen.queryByText('documents.record.actions.submitForReview'),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText('documents.record.actions.review'),
      ).toBeInTheDocument();
      await user.click(
        screen.getByText('documents.record.actions.changeReviewer'),
      );

      expect(screen.getByText('reassign-dialog')).toBeInTheDocument();
      expect(submitDialogOpenings.at(-1)?.standingReviewer).toEqual({
        userId: 'u-gone',
        name: 'Gone Reviewer',
      });
    });

    it('offers Submit for review — not Change reviewer — on a draft', async () => {
      render(
        <DocumentRowActions
          documentId="doc-draft"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'draft',
            version: 1,
            currentFileId: 'storage-current',
          }}
        />,
      );
      const user = await openMenu();

      expect(
        screen.queryByText('documents.record.actions.changeReviewer'),
      ).not.toBeInTheDocument();
      await user.click(
        screen.getByText('documents.record.actions.submitForReview'),
      );
      expect(screen.getByText('submit-dialog')).toBeInTheDocument();
      expect(submitDialogOpenings.at(-1)?.standingReviewer).toBeUndefined();
    });
  });

  // The delete gate mirrors the server's recordTrashRefusal: frozen states
  // AND a draft retaining approved history refuse — the menu says so instead
  // of offering a delete the mutation would reject.
  describe('controlled-record delete gate', () => {
    const openMenu = async () => {
      const user = userEvent.setup();
      await user.click(
        screen.getByRole('button', { name: 'common.actions.openMenu' }),
      );
      return user;
    };

    it('disables delete for a draft that retains approved history', async () => {
      render(
        <DocumentRowActions
          documentId="doc-revised"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'draft',
            version: 2,
            currentFileId: 'storage-current',
            hasApprovedVersions: true,
          }}
        />,
      );
      await openMenu();

      const blocked = screen
        .getByText('documents.record.blockedByRecord')
        .closest('[role="menuitem"]');
      expect(blocked).toHaveAttribute('aria-disabled', 'true');
      expect(
        screen.queryByText('common.actions.delete'),
      ).not.toBeInTheDocument();
    });

    it('keeps delete enabled for a never-approved draft', async () => {
      render(
        <DocumentRowActions
          documentId="doc-first-draft"
          itemType="file"
          name="procedure.pdf"
          sourceMode="manual"
          record={{
            state: 'draft',
            version: 1,
            currentFileId: 'storage-current',
            hasApprovedVersions: false,
          }}
        />,
      );
      await openMenu();

      const del = screen
        .getByText('common.actions.delete')
        .closest('[role="menuitem"]');
      expect(del).not.toHaveAttribute('aria-disabled', 'true');
    });
  });
});
