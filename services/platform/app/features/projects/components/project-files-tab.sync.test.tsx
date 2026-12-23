import { toast } from '@tale/ui/use-toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '@/lib/shared/errors/app-error';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, waitFor, within } from '@/tests/utils/render';
import type { DocumentSyncHealth } from '@/types/documents';

import { ProjectFilesTab } from './project-files-tab';

// A project whose folder is filled by a server sync: the tree says which
// folder that is and how the sync is doing, and offers no delete at, inside or
// above it — the server refuses one, and the next run would only redo it. The
// tab, its tree and the source mark run for real; the reads and writes are
// stubbed seams.

interface FolderFixture {
  _id: string;
  name: string;
  parentId?: string;
  syncConfigId?: string;
  sync?: DocumentSyncHealth;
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
const FAILED: DocumentSyncHealth = {
  ...HEALTHY,
  status: 'failed',
  errorSince: 1_700_000_000_000,
  errorMessage: 'The NAS is away',
};

const root = (sync: DocumentSyncHealth): FolderFixture => ({
  _id: 'f-contracts',
  name: 'Contracts',
  syncConfigId: 'cfg-1',
  sync,
  inSyncedTree: true,
});
const INSIDE: FolderFixture = {
  _id: 'f-2026',
  name: '2026',
  parentId: 'f-contracts',
  inSyncedTree: true,
};
const OWN: FolderFixture = { _id: 'f-notes', name: 'Notes' };

let foldersFixture: FolderFixture[] = [];

vi.mock('../hooks/queries', () => ({
  useProject: () => ({ project: { canEdit: true }, isLoading: false }),
  useProjectDocuments: () => ({ documents: [], isLoading: false }),
  useProjectFolders: () => ({ folders: foldersFixture, isLoading: false }),
}));

vi.mock('../hooks/mutations', () => ({
  useDetachDocumentFromProject: () => ({ mutateAsync: vi.fn() }),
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

/** The folder's row, which holds its name, its marks and its actions. */
const rowOf = (name: string): HTMLElement => {
  const row = screen.getByRole('button', { name }).closest('li');
  if (row === null) throw new Error(`no row for ${name}`);
  return row;
};
/** Only the folder's own actions — not the rows nested below it. */
const ownActions = (name: string): HTMLElement => {
  const row = screen.getByRole('button', { name }).parentElement?.parentElement;
  if (row === null || row === undefined)
    throw new Error(`no actions of ${name}`);
  return row;
};

beforeEach(() => {
  foldersFixture = [];
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('a project folder its sync fills', () => {
  it('says the sync fills it, and offers no delete at, inside or above it [FOLDER-R10]', async () => {
    foldersFixture = [root(HEALTHY), INSIDE, OWN];
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );
    // Open the folder so its subfolder is on screen.
    await user.click(screen.getByRole('button', { name: 'Contracts' }));

    // The mark is on the folder the sync fills, and on no other.
    expect(
      within(ownActions('Contracts')).getByRole('img', {
        name: 'WebDAV server (synced)',
      }),
    ).toBeInTheDocument();
    expect(
      within(rowOf('Notes')).queryByRole('img', { name: /WebDAV/ }),
    ).not.toBeInTheDocument();

    // No delete where the sync decides; new folders are still the person's.
    expect(
      within(ownActions('Contracts')).queryByRole('button', {
        name: 'Delete folder',
      }),
    ).not.toBeInTheDocument();
    expect(
      within(ownActions('2026')).queryByRole('button', {
        name: 'Delete folder',
      }),
    ).not.toBeInTheDocument();
    expect(
      within(ownActions('Contracts')).getByRole('button', {
        name: 'New folder inside',
      }),
    ).toBeInTheDocument();
    // A folder the person made keeps its delete.
    expect(
      within(ownActions('Notes')).getByRole('button', {
        name: 'Delete folder',
      }),
    ).toBeInTheDocument();
  });

  it('opens the reason from a sync that stopped working [FOLDER-R10]', async () => {
    foldersFixture = [root(FAILED)];
    const { user } = render(
      <ProjectFilesTab organizationId="org-1" projectId="project-a" />,
    );

    await user.click(screen.getByRole('button', { name: 'Sync failed' }));

    expect(
      await screen.findByText(
        /The last sync of "Contracts" did not go through/,
      ),
    ).toBeInTheDocument();
  });

  it('says why the server refused a delete the tab did not offer [FOLDER-R9]', async () => {
    // A tab that was open before the sync began still shows the delete; the
    // server then refuses it, and the refusal is told in its own words.
    foldersFixture = [OWN];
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
            'This folder is kept in step with a server — stop the sync before deleting it.',
          variant: 'destructive',
        }),
      ),
    );
  });

  it('has no accessibility violations in the tree with a failing sync on screen [FOLDER-R10]', async () => {
    foldersFixture = [root(FAILED), INSIDE, OWN];
    render(<ProjectFilesTab organizationId="org-1" projectId="project-a" />);

    // The tree is what this change renders: the upload zone beside it is the
    // tab's own and is audited where it is tested.
    const tree = screen
      .getByRole('button', { name: 'Contracts' })
      .closest('ul');
    expect(tree).not.toBeNull();
    if (tree !== null) await checkAccessibility(tree);
  });
});
