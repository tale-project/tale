// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/tests/utils/i18n-all-languages';
import { forgetSavedLocale, saveLocale } from '@/tests/utils/lapsed-session';
import { render, screen, waitFor } from '@/tests/utils/render';

import { DocumentDeleteFolderDialog } from './document-delete-folder-dialog';

afterEach(forgetSavedLocale);

const documents = (key: string, lng = 'en') =>
  i18n.t(key, { ns: 'documents', lng });

function renderDialog(props: {
  isSyncFolder?: boolean;
  syncProvider?: string;
}) {
  return render(
    <DocumentDeleteFolderDialog
      open
      onOpenChange={vi.fn()}
      onConfirmDelete={vi.fn()}
      folderName="Reports"
      {...props}
    />,
  );
}

// Deleting a synced folder deletes the copy in Tale, never the original: the
// dialog says where the originals are, so a person with files on a NAS is not
// told their OneDrive is safe.
describe('DocumentDeleteFolderDialog on a sync folder', () => {
  it('tells a WebDAV server’s folder that the files stay on the server', async () => {
    renderDialog({ isSyncFolder: true, syncProvider: 'webdav_remote' });

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'not delete the files from your WebDAV server.',
    );
    expect(dialog).not.toHaveTextContent('OneDrive');
  });

  it.each(['onedrive', 'sharepoint', undefined])(
    'keeps its OneDrive sentence for a %s folder',
    async (syncProvider) => {
      renderDialog({ isSyncFolder: true, syncProvider });

      expect(await screen.findByRole('dialog')).toHaveTextContent(
        'not delete the files from your OneDrive.',
      );
    },
  );

  it.each([
    ['de', 'die Dateien aus deinem WebDAV-Server löschen.'],
    ['fr', 'les fichiers de ton serveur WebDAV.'],
  ] as const)('says it in %s', async (locale, sentence) => {
    saveLocale(locale);
    renderDialog({ isSyncFolder: true, syncProvider: 'webdav_remote' });

    await waitFor(() =>
      expect(screen.getByRole('dialog')).toHaveTextContent(sentence),
    );
    expect(
      documents('deleteSyncFolder.willNotDelete.suffixWebdav', locale),
    ).toBe(sentence);
  });

  it('leaves a plain folder’s sentence alone', async () => {
    renderDialog({ isSyncFolder: false, syncProvider: 'webdav_remote' });

    expect(await screen.findByRole('dialog')).toHaveTextContent(
      documents('deleteFolder.requirement'),
    );
  });
});
