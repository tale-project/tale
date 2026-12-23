// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { Toaster } from '@tale/ui/toaster';
import { toast } from '@tale/ui/use-toast';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backendFetch } from '@/app/lib/backend/api-client';
import { checkAccessibility } from '@/tests/utils/a11y';
import { i18n } from '@/tests/utils/i18n-all-languages';
import { forgetSavedLocale, saveLocale } from '@/tests/utils/lapsed-session';
import { cleanup, render, screen, waitFor, within } from '@/tests/utils/render';
import type { DocumentSyncHealth } from '@/types/documents';

import { DocumentSourceIcon } from './document-source-icon';
import { SyncHealthButton } from './sync-health-button';

vi.mock('@tale/ui/use-toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tale/ui/use-toast')>();
  return { ...actual, toast: vi.fn(actual.toast) };
});
vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));
const viewer = vi.hoisted(() => ({ userId: 'user_owner' }));
vi.mock('@/app/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ data: { userId: viewer.userId } }),
}));
vi.mock('@/app/lib/backend/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/backend/api-client')>()),
  backendFetch: vi.fn(),
}));

const documents = (key: string, options?: Record<string, unknown>) =>
  i18n.t(key, { ns: 'documents', lng: 'en', ...options });

const SAVED = {
  connected: false,
  status: 'needs-reauth',
  baseUrl: 'https://nas.example.com:5006',
  username: 'ada',
  accountLabel: 'ada@nas.example.com:5006',
  updatedAt: 2_000,
};

const webdavHealth = (patch: Partial<DocumentSyncHealth> = {}) =>
  ({
    configId: 'cfg_1',
    provider: 'webdav_remote',
    status: 'failed',
    needsReauth: true,
    ownerUserId: 'user_owner',
    ownerName: 'Dana',
    errorSince: Date.UTC(2026, 11, 20, 9, 0),
    ...patch,
  }) satisfies DocumentSyncHealth;

let requests: { method: string; route: string; body: unknown }[];

async function renderCell(
  health: DocumentSyncHealth,
  {
    locale = 'en' as 'en' | 'de' | 'fr',
    ofProject = false,
  }: { locale?: 'en' | 'de' | 'fr'; ofProject?: boolean } = {},
) {
  saveLocale(locale);
  await i18n.changeLanguage(locale);
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SyncHealthButton
        health={health}
        itemName="Reports"
        {...(ofProject ? { ofProject } : {})}
      >
        <span data-testid="mark" />
      </SyncHealthButton>
      <Toaster />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  requests = [];
  viewer.userId = 'user_owner';
  vi.mocked(toast).mockClear();
  vi.mocked(backendFetch).mockImplementation(async (route, options = {}) => {
    const method =
      options.method ?? (options.body !== undefined ? 'POST' : 'GET');
    requests.push({ method, route, body: options.body });
    if (method === 'GET' && route === '/webdav-source/connection') {
      return SAVED as never;
    }
    if (method === 'PUT' && route === '/webdav-source/connection') {
      return {
        success: true,
        accountLabel: SAVED.accountLabel,
        baseUrl: SAVED.baseUrl,
      } as never;
    }
    throw new Error(`unexpected request: ${method} ${route}`);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await forgetSavedLocale();
});

// A sync of a WebDAV server whose connection stopped working: the Source
// cell's mark opens the reason and the way back. There is no consent page to
// send the owner to, as for Microsoft 365 and Google Drive: the way back is
// the connect form itself.
describe('the Source cell of a WebDAV sync whose connection ended', () => {
  it('names the server, and gives its owner the way back', async () => {
    const { user } = await renderCell(webdavHealth());

    const mark = screen.getByRole('button', {
      name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
    });
    await user.click(mark);

    const dialog = await screen.findByRole('dialog', {
      name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
    });
    expect(dialog).toHaveAccessibleDescription(
      documents('syncHealth.dialog.needsReauthDescriptionWebdav', {
        name: 'Reports',
      }),
    );
    expect(dialog).toHaveTextContent(
      documents('syncHealth.dialog.ownerNextStepWebdav'),
    );
    expect(
      within(dialog).getByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeEnabled();
    // Nothing of a drive's OAuth in it.
    expect(dialog).not.toHaveTextContent('Microsoft');
    expect(dialog).not.toHaveTextContent('Google');
    await checkAccessibility(dialog);
  });

  it('opens the connect form, filled in, on the password', async () => {
    const { user } = await renderCell(webdavHealth());
    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    );

    await user.click(
      await screen.findByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    );

    const form = await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });
    expect(within(form).getByLabelText(/^Server address/)).toHaveValue(
      SAVED.baseUrl,
    );
    expect(within(form).getByLabelText(/^Username/)).toHaveValue('ada');
    const password = within(form).getByLabelText(/^Password/);
    expect(password).toHaveValue('');
    await waitFor(() => expect(password).toHaveFocus());
    await checkAccessibility(form);
  });

  it('reconnects, says when syncing resumes, and goes back to the reason', async () => {
    const { user } = await renderCell(webdavHealth());
    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    );
    await user.click(
      await screen.findByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    );
    const form = await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });

    await user.type(within(form).getByLabelText(/^Password/), 'new-password');
    await user.click(within(form).getByRole('button', { name: 'Connect' }));

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        variant: 'success',
        title: documents('webdavSource.reconnected'),
        description: documents('webdavSource.reconnectedDescription'),
      }),
    );
    expect(
      requests.filter((r) => r.method === 'PUT').map((r) => r.body),
    ).toEqual([
      { baseUrl: SAVED.baseUrl, username: 'ada', password: 'new-password' },
    ]);
    expect(documents('webdavSource.reconnectedDescription')).toContain(
      '15 minutes',
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: documents('webdavSource.reconnect'),
        }),
      ).toBeNull(),
    );
    // The reason is still there: the run that proves the connection clears it.
    expect(
      screen.getByRole('dialog', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    ).toBeVisible();
  });

  it('sends everyone else to the member whose connection it is', async () => {
    viewer.userId = 'someone_else';
    const { user } = await renderCell(webdavHealth());

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      documents('syncHealth.dialog.otherNextStep', { ownerName: 'Dana' }),
    );
    expect(
      within(dialog).queryByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeNull();
  });

  // A project's sync belongs to the project: a library import of the same
  // folder is refused (WDSRC-R23), so the dialog never tells anyone to start
  // one to take it over.
  it('tells another member of a project’s sync to ask its owner, and offers no import to take it over [WDSRC-R23]', async () => {
    viewer.userId = 'someone_else';
    const { user } = await renderCell(webdavHealth(), { ofProject: true });

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      documents('syncHealth.dialog.otherNextStepProject', {
        ownerName: 'Dana',
      }),
    );
    expect(dialog).not.toHaveTextContent(
      documents('syncHealth.dialog.otherNextStep', { ownerName: 'Dana' }),
    );
  });

  it('says a project’s sync cannot resume when the account it ran under is gone [WDSRC-R23]', async () => {
    viewer.userId = 'someone_else';
    const { user } = await renderCell(
      { ...webdavHealth(), ownerName: undefined },
      { ofProject: true },
    );

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.needsReauthTitleWebdav'),
      }),
    );

    expect(await screen.findByRole('dialog')).toHaveTextContent(
      documents('syncHealth.dialog.otherNextStepProjectUnknown'),
    );
  });

  it.each([
    [
      'de',
      'Zugriff auf den WebDAV-Server abgelaufen',
      'WebDAV-Server erneut verbinden',
    ],
    ['fr', 'Accès au serveur WebDAV expiré', 'Reconnecter le serveur WebDAV'],
  ] as const)('speaks %s', async (locale, title, reconnect) => {
    const { user } = await renderCell(webdavHealth(), { locale });

    await user.click(await screen.findByRole('button', { name: title }));

    expect(
      await screen.findByRole('button', { name: reconnect }),
    ).toBeVisible();
  });
});

// A WebDAV sync that fails for another reason keeps the failure dialog every
// source has: the reason, and nothing to reconnect.
describe('the Source cell of a WebDAV sync that failed', () => {
  it('shows the failure, with no reconnect', async () => {
    const { user } = await renderCell(
      webdavHealth({
        needsReauth: false,
        errorMessage: 'The server did not answer in time.',
      }),
    );

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.failedTitle'),
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The server did not answer in time.');
    expect(
      within(dialog).queryByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeNull();
  });
});

// A project's sync has no screen that stops it, and its folder may be gone for
// good, so the dialog never promises that the notice clears itself: it says
// how often Tale tries again and where the cause is.
describe('the mark of a project’s sync that failed [FOLDER-R11]', () => {
  const failed = (patch: Partial<DocumentSyncHealth> = {}) =>
    webdavHealth({
      needsReauth: false,
      errorMessage: 'No folder inside "/Clients" has the id of this folder.',
      ...patch,
    });

  it('says Tale tries again while the project is not archived, and does not say the notice clears [FOLDER-R11]', async () => {
    const { user } = await renderCell(failed(), { ofProject: true });

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.failedTitle'),
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(
      documents('syncHealth.dialog.failedDescriptionProject', {
        name: 'Reports',
      }),
    );
    expect(dialog).toHaveTextContent('while the project is not archived');
    expect(dialog).not.toHaveTextContent('clears this notice');
    expect(dialog).toHaveTextContent('No folder inside "/Clients"');
  });

  it('keeps the library’s sentence for a sync of the library [FOLDER-R11]', async () => {
    const { user } = await renderCell(failed());

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.failedTitle'),
      }),
    );

    expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(
      documents('syncHealth.dialog.failedDescription', { name: 'Reports' }),
    );
  });

  it.each([
    ['de', 'solange das Projekt nicht archiviert ist'],
    ['fr', 'tant que le projet n’est pas archivé'],
  ] as const)('says it in %s too [FOLDER-R11]', async (locale, words) => {
    const { user } = await renderCell(failed(), { ofProject: true, locale });

    await user.click(
      await screen.findByRole('button', {
        name: i18n.t('syncHealth.dialog.failedTitle', {
          ns: 'documents',
          lng: locale,
        }),
      }),
    );

    expect(await screen.findByRole('dialog')).toHaveTextContent(words);
  });
});

// A project's sync that went through but left some files out is neither
// healthy nor failed: its mark says how many files stayed out, and its dialog
// the reasons.
describe('the mark of a project’s sync that left files out [FOLDER-R11]', () => {
  const leftOut = (patch: Partial<DocumentSyncHealth> = {}) =>
    webdavHealth({
      status: 'partial',
      needsReauth: false,
      filesFailed: 2,
      errorSince: undefined,
      errorMessage:
        'Annex A.txt: This file is already a document outside this project.\nand 1 more file',
      ...patch,
    });

  it('opens the files that stayed out and why, from a mark named for them [FOLDER-R11]', async () => {
    const { user } = await renderCell(leftOut(), { ofProject: true });

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.partialTitle'),
      }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: documents('syncHealth.dialog.partialTitle'),
    });
    expect(dialog).toHaveAccessibleDescription(
      documents('syncHealth.dialog.partialDescription', {
        name: 'Reports',
        count: 2,
      }),
    );
    expect(dialog).toHaveTextContent(
      '2 files of "Reports" could not be synced',
    );
    expect(dialog).toHaveTextContent('Annex A.txt: This file is already');
    expect(dialog).toHaveTextContent('and 1 more file');
    expect(dialog).toHaveTextContent(
      documents('syncHealth.dialog.syncedBy', { ownerName: 'Dana' }),
    );
    // Not a failure: no failing-since line, nothing to reconnect.
    expect(dialog).not.toHaveTextContent('Failing since');
    expect(
      within(dialog).queryByRole('button', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeNull();
    await checkAccessibility(dialog);
  });

  it('says one file in the singular [FOLDER-R11]', async () => {
    const { user } = await renderCell(leftOut({ filesFailed: 1 }), {
      ofProject: true,
    });

    await user.click(
      screen.getByRole('button', {
        name: documents('syncHealth.dialog.partialTitle'),
      }),
    );

    expect(await screen.findByRole('dialog')).toHaveTextContent(
      '1 file of "Reports" could not be synced',
    );
  });

  it('leaves a library sync’s plain mark as it was, which this change does not mark [FOLDER-R11]', async () => {
    saveLocale('en');
    await i18n.changeLanguage('en');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DocumentSourceIcon
          sourceProvider="webdav_remote"
          sourceMode="auto"
          syncHealth={leftOut()}
          itemName="Reports"
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole('img', { name: 'WebDAV server (synced)' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: documents('syncHealth.dialog.partialTitle'),
      }),
    ).toBeNull();
  });

  it('puts a warning beside the project’s server mark, not the failure’s [FOLDER-R11]', async () => {
    saveLocale('en');
    await i18n.changeLanguage('en');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DocumentSourceIcon
          sourceProvider="webdav_remote"
          sourceMode="auto"
          syncHealth={leftOut()}
          itemName="Reports"
          ofProject
        />
      </QueryClientProvider>,
    );

    const mark = screen.getByRole('button', {
      name: documents('syncHealth.dialog.partialTitle'),
    });
    const glyph = mark.querySelector('svg.lucide-triangle-alert');
    expect(glyph).not.toBeNull();
    expect(glyph?.getAttribute('class')).not.toContain('text-destructive');
  });

  it.each([
    ['de', 'Einige Dateien konnten nicht synchronisiert werden'],
    ['fr', 'Certains fichiers n’ont pas pu être synchronisés'],
  ] as const)('speaks %s [FOLDER-R11]', async (locale, title) => {
    const { user } = await renderCell(leftOut(), { ofProject: true, locale });

    await user.click(await screen.findByRole('button', { name: title }));

    expect(await screen.findByRole('dialog', { name: title })).toBeVisible();
  });
});
