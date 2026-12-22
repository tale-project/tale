// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { render, screen, waitFor, within } from '@/tests/utils/render';

const ability = vi.hoisted(() => ({ writesKnowledge: true }));

vi.mock('@/app/hooks/use-ability', () => ({
  useAbility: () => ({
    can: () => ability.writesKnowledge,
    cannot: () => !ability.writesKnowledge,
  }),
}));

// The two OAuth sources ask whether the member is connected; WebDAV connects
// inside its own dialog and asks nothing from the menu.
vi.mock('../hooks/queries', () => ({
  useCloudImportAuthorizationStatus: () => ({
    data: { status: 'active' },
    isLoading: false,
  }),
}));

// The dialogs are lazy chunks with hooks of their own: each is a stand-in
// that shows what the menu handed it.
vi.mock('./webdav-import-dialog', () => ({
  WebdavImportDialog: (props: {
    organizationId: string;
    destinationFolderId?: string;
    open?: boolean;
    onSuccess?: () => void;
  }) => (
    <div role="dialog" aria-label="the WebDAV picker">
      <span data-testid="org">{props.organizationId}</span>
      <span data-testid="destination">{props.destinationFolderId}</span>
      <button type="button" onClick={props.onSuccess}>
        import done
      </button>
    </div>
  ),
}));
vi.mock('./onedrive-import-dialog', () => ({
  OneDriveImportDialog: () => null,
}));
vi.mock('./google-drive-import-dialog', () => ({
  GoogleDriveImportDialog: () => null,
}));
vi.mock('./document-upload-dialog', () => ({
  DocumentUploadDialog: () => null,
}));
vi.mock('./cloud-import-connect-dialog', () => ({
  CloudImportConnectDialog: () => null,
}));
vi.mock('./create-folder-dialog', () => ({ CreateFolderDialog: () => null }));

import { DocumentsActionMenu } from './documents-action-menu';

beforeEach(() => {
  ability.writesKnowledge = true;
});

async function openMenu() {
  const view = render(
    <DocumentsActionMenu organizationId="org-1" currentFolderId="folder-9" />,
  );
  await view.user.click(
    screen.getByRole('button', { name: 'Upload documents' }),
  );
  return view;
}

describe('the Upload documents menu', () => {
  it('offers the WebDAV server after Google Drive, before New folder', async () => {
    await openMenu();

    const entries = screen.getAllByRole('menuitem');
    expect(entries.map((entry) => entry.textContent)).toEqual([
      'From your device',
      'From Microsoft 365',
      'From Google Drive',
      'From a WebDAV server',
      'New folder',
    ]);
  });

  // A server of any make — a NAS, Nextcloud — has no logo of its own here, and
  // the glyph is not the one "From your device" already wears.
  it('marks it with a generic glyph, no vendor’s mark', async () => {
    await openMenu();

    const icon = (name: string) =>
      screen
        .getByRole('menuitem', { name })
        .querySelector('svg')
        ?.getAttribute('class') ?? '';
    expect(icon('From a WebDAV server')).toContain('lucide-server');
    expect(icon('From your device')).toContain('lucide-hard-drive');
    expect(icon('From a WebDAV server')).not.toBe(icon('From Google Drive'));
  });

  it('opens the picker with the organization and the folder the person is in', async () => {
    const { user } = await openMenu();

    await user.click(
      screen.getByRole('menuitem', { name: 'From a WebDAV server' }),
    );

    const picker = await screen.findByRole('dialog', {
      name: 'the WebDAV picker',
    });
    expect(within(picker).getByTestId('org')).toHaveTextContent('org-1');
    expect(within(picker).getByTestId('destination')).toHaveTextContent(
      'folder-9',
    );
  });

  it('closes the picker when an import is done', async () => {
    const { user } = await openMenu();
    await user.click(
      screen.getByRole('menuitem', { name: 'From a WebDAV server' }),
    );
    await screen.findByRole('dialog', { name: 'the WebDAV picker' });

    await user.click(screen.getByRole('button', { name: 'import done' }));

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'the WebDAV picker' }),
      ).toBeNull(),
    );
  });

  // Importing writes Knowledge: whoever cannot has no menu at all, so no entry
  // of any source — the WebDAV one included — is offered.
  it('offers nothing to a member who cannot write Knowledge', () => {
    ability.writesKnowledge = false;

    const { container } = render(
      <DocumentsActionMenu organizationId="org-1" />,
    );

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText('From a WebDAV server')).toBeNull();
  });
});
