import { toast } from '@tale/ui/use-toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '@/lib/shared/errors/app-error';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, waitFor, within } from '@/tests/utils/render';
import type { DocumentSyncHealth } from '@/types/documents';

import { ProjectFilesTab } from './project-files-tab';

// A project filled from a server folder: the project IS that folder, so the
// tab says it is kept in step with a server and how the sync is doing — once,
// for the project, since its files have no folder of their own to carry it —
// and offers no delete on the folders the sync fills: the server refuses one,
// and the next run would only redo it. The tab, its tree and the source mark
// run for real; the reads and writes are stubbed seams.

interface FolderFixture {
  _id: string;
  name: string;
  parentId?: string;
  inSyncedTree?: boolean;
}

const HEALTHY: DocumentSyncHealth = {
  configId: 'cfg-1',
  provider: 'webdav_remote',
  status: 'healthy',
  needsReauth: false,
  ownerUserId: 'user-ada',
  ownerName: 'Ada',
};
const LEFT_OUT: DocumentSyncHealth = {
  ...HEALTHY,
  status: 'partial',
  filesFailed: 2,
  errorMessage: 'Annex A.txt: This file is already a document elsewhere.',
};
const FAILED: DocumentSyncHealth = {
  ...HEALTHY,
  status: 'failed',
  errorSince: 1_700_000_000_000,
  errorMessage: 'The NAS is away',
};

/** `2026` and its `Q1` were made by the sync; `Notes` is a person's own. */
const Y2026: FolderFixture = {
  _id: 'f-2026',
  name: '2026',
  inSyncedTree: true,
};
const Q1: FolderFixture = {
  _id: 'f-q1',
  name: 'Q1',
  parentId: 'f-2026',
  inSyncedTree: true,
};
const NOTES: FolderFixture = { _id: 'f-notes', name: 'Notes' };

const ACTIVE_PROJECT: { canEdit: boolean; name: string; archivedAt?: number } =
  { canEdit: true, name: 'Alpha' };
/** How the read of the sync stands: answered, or failed (never answered, or
 * answered once and since failed to refresh). */
const ANSWERED = {
  unavailable: false,
  stale: false,
  retrying: false,
  failureCount: 0,
};

interface DocumentFixture {
  _id: string;
  _creationTime: number;
  title: string;
  fileId: string;
  mimeType: string;
  ragStatus: 'completed';
  sourceProvider: string;
}

const documentOf = (
  id: string,
  title: string,
  sourceProvider: string,
): DocumentFixture => ({
  _id: id,
  _creationTime: 0,
  title,
  fileId: `storage-${id}`,
  mimeType: 'text/plain',
  ragStatus: 'completed',
  sourceProvider,
});

let documentsFixture: DocumentFixture[] = [];
let foldersFixture: FolderFixture[] = [];
let syncFixture: DocumentSyncHealth | null = null;
let projectFixture = ACTIVE_PROJECT;
let syncRead = ANSWERED;
const retrySync = vi.fn();

vi.mock('../hooks/queries', () => ({
  useProject: () => ({ project: projectFixture, isLoading: false }),
  useProjectDocuments: () => ({
    documents: documentsFixture,
    isLoading: false,
  }),
  useProjectFolders: () => ({ folders: foldersFixture, isLoading: false }),
  useProjectSync: () => ({ sync: syncFixture, ...syncRead, retry: retrySync }),
}));

const detachMutateAsync = vi.fn();
vi.mock('../hooks/mutations', () => ({
  useDetachDocumentFromProject: () => ({ mutateAsync: detachMutateAsync }),
}));

const deleteFolderMutateAsync = vi.fn();
vi.mock('@/app/features/documents/hooks/mutations', () => ({
  useDeleteDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteFolder: () => ({ mutateAsync: deleteFolderMutateAsync }),
  useCreateFolder: () => ({ mutateAsync: vi.fn() }),
  useMarkDocumentControlled: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useOpenRecordRevision: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSubmitRecordForReview: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRespondToDocumentRecordReview: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

vi.mock('@/app/features/documents/hooks/queries', () => ({
  useDocumentByExternalItemId: () => ({ data: undefined, isLoading: false }),
  useDocumentVersions: () => ({ data: undefined, isLoading: false }),
  usePendingDocumentRecordReview: () => ({ data: undefined }),
  useEligibleDocumentReviewerIds: () => ({ data: [] }),
  useLastDocumentRecordReview: () => ({ data: undefined }),
}));

vi.mock('@/app/features/settings/governance/hooks/queries', () => ({
  useLegalHoldByTarget: () => ({ data: null }),
  useUploadPolicy: () => ({}),
}));

vi.mock('@/app/features/settings/organization/hooks/queries', () => ({
  useMembers: () => ({ members: [] }),
}));

vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

vi.mock('@/app/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ data: { userId: 'user-noah' } }),
}));

vi.mock('@/app/hooks/use-backend-mutation', () => ({
  useBackendMutation: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock('@/app/hooks/use-backend-action', () => ({
  useBackendAction: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock('@tale/ui/use-toast', () => ({
  toast: vi.fn(),
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/app/features/documents/components/document-preview-dialog', () => ({
  DocumentPreviewDialog: () => null,
}));

/** Only the folder's own actions — not the rows nested below it. */
const ownActions = (name: string): HTMLElement => {
  const row = screen.getByRole('button', { name }).parentElement?.parentElement;
  if (row === null || row === undefined) {
    throw new Error(`no actions of ${name}`);
  }
  return row;
};
const hasDelete = (name: string): boolean =>
  within(ownActions(name)).queryByRole('button', { name: 'Delete folder' }) !==
  null;

const STATUS_LINE = 'Kept in step with a folder on a server';

beforeEach(() => {
  documentsFixture = [];
  foldersFixture = [];
  syncFixture = null;
  projectFixture = ACTIVE_PROJECT;
  syncRead = ANSWERED;
});
afterEach(() => {
  vi.clearAllMocks();
  // The spies of a test (the console it silences) end with it, whatever its
  // expectations did.
  vi.restoreAllMocks();
});

describe('a project filled from a server folder', () => {
  it('says it is kept in step with a server, once, for the project [FOLDER-R11]', () => {
    syncFixture = HEALTHY;
    foldersFixture = [Y2026, NOTES];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(screen.getByText(STATUS_LINE)).toBeInTheDocument();
    // One mark, for the project: no folder carries one.
    const marks = screen.getAllByRole('img', {
      name: 'WebDAV server (synced)',
    });
    expect(marks).toHaveLength(1);
    expect(marks[0]?.closest('li')).toBeNull();
  });

  // The line says what is true of the sync now. A failing one is no longer
  // "kept in step", and a screen reader hears one reading, not two that
  // disagree.
  it('says the sync failed, not that it is kept in step, beside its failure mark [FOLDER-R11]', () => {
    syncFixture = FAILED;
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getByText('The sync with the server folder failed'),
    ).toBeInTheDocument();
    expect(screen.queryByText(STATUS_LINE)).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Sync failed' }),
    ).toBeInTheDocument();
  });

  // A sync that went through and left files out is no longer "kept in step",
  // and it is not a failure either: the line says how many files stayed out.
  it('says how many files the sync left out, not that it is kept in step, beside a mark that opens why [FOLDER-R11]', async () => {
    syncFixture = LEFT_OUT;
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    expect(
      screen.getByText('2 files of the server folder could not be synced'),
    ).toBeInTheDocument();
    expect(screen.queryByText(STATUS_LINE)).not.toBeInTheDocument();
    expect(
      screen.queryByText('The sync with the server folder failed'),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Some files could not be synced' }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'Annex A.txt: This file is already a document elsewhere.',
    );
  });

  it('says one file in the singular, in the live region that announces a change [FOLDER-R11]', () => {
    syncFixture = { ...LEFT_OUT, filesFailed: 1 };
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(screen.getByRole('status')).toHaveTextContent(
      '1 file of the server folder could not be synced',
    );
  });

  it('says a failed sync before one that left files out [FOLDER-R11]', () => {
    // The failure is what a person has to fix first.
    syncFixture = { ...FAILED, filesFailed: 2 };
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getByText('The sync with the server folder failed'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/could not be synced/)).not.toBeInTheDocument();
  });

  it('says the connection has to be made again when the server refused the saved password [FOLDER-R11]', () => {
    syncFixture = { ...FAILED, needsReauth: true };
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getByText(
        'The server connection has to be made again for the sync to resume',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(STATUS_LINE)).not.toBeInTheDocument();
  });

  it('says the sync is paused while the project is archived, and not that it is failing [FOLDER-R11]', () => {
    // An archived project's sync waits (ODRIVE-R12): the line says so, with the
    // plain mark of a sync that is on.
    syncFixture = HEALTHY;
    projectFixture = { ...ACTIVE_PROJECT, archivedAt: 1_700_000_000_000 };
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getByText('Paused while this project is archived'),
    ).toBeInTheDocument();
    expect(screen.queryByText(STATUS_LINE)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Sync failed' }),
    ).not.toBeInTheDocument();
  });

  it('keeps the line in a polite live region, so a run that changes it is announced [FOLDER-R11]', () => {
    syncFixture = HEALTHY;
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(screen.getByRole('status')).toHaveTextContent(STATUS_LINE);
  });

  it('names a read of the sync that failed, with a way to ask again, and never a tab that just reads as having no sync [FOLDER-R11]', async () => {
    syncRead = { ...ANSWERED, unavailable: true, failureCount: 1 };
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    expect(
      screen.getByText("Couldn't load how this project's sync is doing."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retrySync).toHaveBeenCalledOnce();
  });

  it('keeps the last answer when a refresh failed and says it may be out of date [FOLDER-R11]', () => {
    syncFixture = HEALTHY;
    syncRead = { ...ANSWERED, stale: true, failureCount: 1 };
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(screen.getByText(STATUS_LINE)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Couldn't refresh how this project's sync is doing. What's shown may be out of date.",
      ),
    ).toBeInTheDocument();
  });

  it('says nothing of a sync for a project that has none [FOLDER-R11]', () => {
    foldersFixture = [Y2026, NOTES];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(screen.queryByText(STATUS_LINE)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('img', { name: /WebDAV/ }),
    ).not.toBeInTheDocument();
  });

  it('opens the reason from a sync that stopped working, naming the project [FOLDER-R11]', async () => {
    syncFixture = FAILED;
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    await user.click(screen.getByRole('button', { name: 'Sync failed' }));

    expect(
      await screen.findByText(/The last sync of "Alpha" did not go through/),
    ).toBeInTheDocument();
  });

  it('tells another member to ask the owner to reconnect, and offers no import to take the sync over [FOLDER-R11]', async () => {
    // Noah is not the sync's owner (Ada is): a project's sync belongs to the
    // project, and a new sync import cannot take it over.
    syncFixture = { ...FAILED, needsReauth: true };
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    await user.click(
      screen.getByRole('button', {
        name: 'Access to the WebDAV server expired',
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      "Ask Ada to reconnect. A new sync import cannot take over a project's sync.",
    );
    expect(dialog).not.toHaveTextContent(
      /start a new sync import of this item/i,
    );
  });

  it('offers no Remove from project on a file the sync keeps, and keeps it on a person’s upload [DOC-R14]', () => {
    // Taking a mirror out of the project would publish it to the whole
    // library and leave the sync failing on it at every run.
    syncFixture = HEALTHY;
    documentsFixture = [
      documentOf('doc-offer', 'Offer.pdf', 'webdav_remote'),
      documentOf('doc-notes', 'Notes.docx', 'upload'),
    ];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getAllByRole('button', { name: 'Remove from project' }),
    ).toHaveLength(1);
  });

  it('offers Remove from project on a server file once nothing keeps it [DOC-R14]', () => {
    // No sync, or a stopped one: the file is the project's like any other.
    documentsFixture = [documentOf('doc-offer', 'Offer.pdf', 'webdav_remote')];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    expect(
      screen.getByRole('button', { name: 'Remove from project' }),
    ).toBeInTheDocument();
  });

  it('says why the server refused a removal the tab did not offer [DOC-R14]', async () => {
    // A tab opened before the sync was registered still offers the removal;
    // the server then refuses it, and the refusal is told in words.
    documentsFixture = [documentOf('doc-offer', 'Offer.pdf', 'webdav_remote')];
    detachMutateAsync.mockRejectedValueOnce(
      new AppError({ code: 'DOCUMENT_SYNC_MANAGED' }),
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    await user.click(
      screen.getByRole('button', { name: 'Remove from project' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('button', { name: 'Remove from project' }),
    );

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title:
            "This file is kept in step with a server, so it can't be removed from the project while its sync is active.",
          variant: 'destructive',
        }),
      ),
    );
  });

  it('offers no delete on the folders its sync fills, and keeps it on a person’s own [FOLDER-R10]', async () => {
    syncFixture = HEALTHY;
    foldersFixture = [Y2026, Q1, NOTES];
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );
    // Open the folder so its subfolder is on screen.
    await user.click(screen.getByRole('button', { name: '2026' }));

    expect(hasDelete('2026')).toBe(false);
    expect(hasDelete('Q1')).toBe(false);
    expect(hasDelete('Notes')).toBe(true);
    // A new folder inside the sync's is still the person's to make.
    expect(
      within(ownActions('2026')).getByRole('button', {
        name: 'New folder inside',
      }),
    ).toBeInTheDocument();
  });

  it('says why the server refused a delete the tab did not offer [FOLDER-R9]', async () => {
    // A tab that was open before the sync made its folders still shows the
    // delete; the server then refuses it, and the refusal is told in words.
    foldersFixture = [NOTES];
    deleteFolderMutateAsync.mockRejectedValueOnce(
      new AppError({ code: 'FOLDER_SYNC_MANAGED' }),
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    await user.click(
      within(ownActions('Notes')).getByRole('button', {
        name: 'Delete folder',
      }),
    );
    await user.click(
      await screen.findByRole('button', { name: /^Delete$|^Delete folder$/ }),
    );

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title:
            "This folder is kept in step with a server, so it can't be deleted while its sync is active.",
          variant: 'destructive',
        }),
      ),
    );
    // It says why and promises no control: the tab has no stop action to name.
    expect(JSON.stringify(vi.mocked(toast).mock.calls)).not.toMatch(
      /stop the sync/i,
    );
  });

  it('has no accessibility violations in the status and the tree with a failing sync [FOLDER-R11]', async () => {
    syncFixture = FAILED;
    foldersFixture = [Y2026, Q1, NOTES];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    // The status and the tree are what this change renders: the upload zone
    // beside them is the tab's own and is audited where it is tested.
    const status = screen.getByRole('status');
    const tree = screen.getByRole('button', { name: '2026' }).closest('ul');
    expect(status).not.toBeNull();
    expect(tree).not.toBeNull();
    if (status !== null) await checkAccessibility(status);
    if (tree !== null) await checkAccessibility(tree);
  });
});
