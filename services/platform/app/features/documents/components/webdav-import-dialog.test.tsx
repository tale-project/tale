// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { Toaster } from '@tale/ui/toaster';
import { toast } from '@tale/ui/use-toast';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  backendApiErrorFromBody,
  backendFetch,
  type BackendFetchOptions,
} from '@/app/lib/backend/api-client';
import type {
  WebdavConnectionView,
  WebdavListItem,
} from '@/app/lib/backend/contract/webdav-source';
import { checkAccessibility } from '@/tests/utils/a11y';
import { i18n } from '@/tests/utils/i18n-all-languages';
import {
  forgetSavedLocale,
  saveLocale,
  SHIPPED_LOCALES,
  type ShippedLocale,
} from '@/tests/utils/lapsed-session';
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@/tests/utils/render';

import { WebdavImportDialog } from './webdav-import-dialog';

// The dialog from the connect form to the import's last word: the real hooks
// and adapter rows, the real toast, and a fake server under `backendFetch` —
// the seam every adapted call goes through — so the routes, methods and
// bodies a person's clicks end in are what the test reads.
vi.mock('@tale/ui/use-toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tale/ui/use-toast')>();
  return { ...actual, toast: vi.fn(actual.toast) };
});
vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));
vi.mock('@/app/features/settings/teams/hooks/queries', () => ({
  useOrgTeams: () => ({ teams: [], isLoading: false }),
}));
vi.mock('@/app/lib/backend/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/backend/api-client')>()),
  backendFetch: vi.fn(),
}));

const documents = (key: string, options?: Record<string, unknown>) =>
  i18n.t(key, { ns: 'documents', lng: 'en', ...options });

/** What `getByText` matches a sentence against: whitespace collapsed, the
 *  non-breaking spaces of the French included. */
const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The sentence as a pattern that reads any run of whitespace as one: how a
 *  screen reader's accessible description spaces it. */
const loosely = (text: string) =>
  new RegExp(plain(text).split(' ').map(escapeRegExp).join('\\s+'));

const BASE_URL = 'https://nas.example.com:5006';
const idOf = (path: string) => `webdav:${BASE_URL}#${path}`;

const CONNECTED: WebdavConnectionView = {
  connected: true,
  status: 'active',
  baseUrl: BASE_URL,
  username: 'ada',
  accountLabel: 'ada@nas.example.com:5006',
  updatedAt: 1_000,
};
const NEEDS_REAUTH: WebdavConnectionView = {
  ...CONNECTED,
  connected: false,
  status: 'needs-reauth',
  updatedAt: 2_000,
};
const NOT_CONNECTED: WebdavConnectionView = { connected: false };

const SHARED: WebdavListItem = {
  id: idOf('/Shared'),
  name: 'Shared',
  size: 0,
  isFolder: true,
};
const NOTES: WebdavListItem = {
  id: idOf('/notes.txt'),
  name: 'notes.txt',
  size: 120,
  isFolder: false,
  mimeType: 'text/plain',
};
const REPORT: WebdavListItem = {
  id: idOf('/Shared/report.pdf'),
  name: 'report.pdf',
  size: 4_096,
  isFolder: false,
};

const imported = (fileName: string, index: number) => ({
  fileId: `file-${index}`,
  fileName,
  status: 'success' as const,
  documentId: `doc-${index}`,
});

/** What the fake server answers, one handler per door; a test replaces one. */
interface FakeServer {
  connection: WebdavConnectionView;
  /** The folder listings, by folder id (`''` is the top level). */
  folders: Record<string, WebdavListItem[]>;
  /** Answers PUT /connection; the default proves and saves it. */
  save: (body: Record<string, unknown>) => unknown;
  list: (folderId: string | undefined) => unknown;
  import: (body: Record<string, unknown>) => unknown;
}

let server: FakeServer;
/** Every request, as `METHOD route` with its body. */
let requests: { method: string; route: string; body: unknown }[];

function freshServer(): FakeServer {
  const fake: FakeServer = {
    connection: CONNECTED,
    folders: { '': [SHARED, NOTES], [SHARED.id]: [REPORT] },
    save: (body) => {
      fake.connection = {
        connected: true,
        status: 'active',
        baseUrl: String(body.baseUrl),
        username: String(body.username),
        accountLabel: `${String(body.username)}@nas.example.com:5006`,
        updatedAt: (fake.connection.updatedAt ?? 0) + 1,
      };
      return {
        success: true,
        accountLabel: fake.connection.accountLabel,
        baseUrl: body.baseUrl,
      };
    },
    list: (folderId) => ({
      success: true,
      folder: { id: folderId ?? idOf('/'), name: '', path: '/' },
      items: fake.folders[folderId ?? ''] ?? [],
    }),
    import: (body) => ({
      success: true,
      results: [imported('notes.txt', 1)],
      totalFiles: 1,
      successCount: 1,
      failedCount: 0,
      skippedCount: 0,
      ...(body.importType === 'sync' ? { queued: 1 } : {}),
    }),
  };
  return fake;
}

function installServer() {
  vi.mocked(backendFetch).mockImplementation(
    async (route: string, options: BackendFetchOptions = {}) => {
      const method =
        options.method ?? (options.body !== undefined ? 'POST' : 'GET');
      requests.push({ method, route, body: options.body });
      const body = (options.body ?? {}) as Record<string, unknown>;
      switch (`${method} ${route}`) {
        case 'GET /webdav-source/connection':
          return server.connection;
        case 'PUT /webdav-source/connection':
          return server.save(body);
        case 'DELETE /webdav-source/connection':
          server.connection = NOT_CONNECTED;
          return { ok: true };
        case 'POST /webdav-source/list-files':
          return server.list(
            typeof body.folderId === 'string' ? body.folderId : undefined,
          );
        case 'POST /webdav-source/import':
          return server.import(body);
        default:
          throw new Error(`unexpected request: ${method} ${route}`);
      }
    },
  );
}

const sent = (method: string, route: string) =>
  requests.filter((r) => r.method === method && r.route === route);

function shownToasts() {
  return vi.mocked(toast).mock.calls.map(([shown]) => shown);
}

const onOpenChange = vi.fn();
const onSuccess = vi.fn();

async function renderDialog(
  locale: ShippedLocale = 'en',
  props: { destinationFolderId?: string } = {},
) {
  saveLocale(locale);
  await i18n.changeLanguage(locale);
  // Listings retry without their backoff.
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <WebdavImportDialog
          open
          onOpenChange={onOpenChange}
          organizationId="org-1"
          onSuccess={onSuccess}
          {...props}
        />
        <Toaster />
      </QueryClientProvider>,
    ),
  };
}

/** The connect form, once the saved connection was read and found to need
 *  (re)connecting. */
const connectForm = (locale: ShippedLocale = 'en') =>
  screen.findByRole('dialog', {
    name: i18n.t('webdavSource.notConnected', { ns: 'documents', lng: locale }),
  });

/** A field's label as its language words it (an asterisk may follow). */
const labelled = (key: string, locale: ShippedLocale = 'en') =>
  new RegExp(
    `^${escapeRegExp(i18n.t(key, { ns: 'documents', lng: locale }))}\\s*\\*?$`,
  );

/** The connect form's fields, by their labels. */
const addressField = (locale: ShippedLocale = 'en') =>
  screen.getByLabelText(labelled('webdavSource.address', locale));
const usernameField = (locale: ShippedLocale = 'en') =>
  screen.getByLabelText(labelled('webdavSource.username', locale));
const passwordField = (locale: ShippedLocale = 'en') =>
  screen.getByLabelText(labelled('webdavSource.password', locale));
const connectButton = (locale: ShippedLocale = 'en') =>
  screen.getByRole('button', {
    name: i18n.t('webdavSource.connect', { ns: 'documents', lng: locale }),
  });

async function fillAndConnect(
  user: UserEvent,
  values: { address?: string; username?: string; password?: string } = {},
  locale: ShippedLocale = 'en',
) {
  const { address, username, password } = {
    address: BASE_URL,
    username: 'ada',
    password: 'p4ss w0rd',
    ...values,
  };
  if (address !== '') await user.type(addressField(locale), address);
  if (username !== '') await user.type(usernameField(locale), username);
  if (password !== '') await user.type(passwordField(locale), password);
  await user.click(connectButton(locale));
}

const rowBox = (name: string, kind: 'File' | 'Folder' = 'File') =>
  screen.findByRole('checkbox', {
    name: documents(`aria.select${kind}`, { name }),
  });

beforeEach(() => {
  server = freshServer();
  requests = [];
  installServer();
  vi.mocked(toast).mockClear();
  onOpenChange.mockClear();
  onSuccess.mockClear();
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});

// React objects to an update outside `act` only while this is set.
// testing-library sets it for the first file of a worker alone.
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/** What the code under test logs on purpose; anything else on the error
 *  channel is React or a library objecting (an `act` warning, a bad key). */
const EXPECTED_ERROR_LOGS = [
  'Failed to connect the WebDAV server:',
  'Failed to import from the WebDAV server:',
  'Failed to disconnect the WebDAV server:',
  'Action failed:',
  'Mutation failed:',
];

afterEach(async () => {
  const unexpected = vi
    .mocked(console.error)
    .mock.calls.filter(
      ([first]) =>
        !EXPECTED_ERROR_LOGS.some(
          (prefix) => typeof first === 'string' && first.startsWith(prefix),
        ),
    );
  cleanup();
  vi.restoreAllMocks();
  await forgetSavedLocale();
  expect(unexpected).toEqual([]);
});

describe('connecting a server', () => {
  beforeEach(() => {
    server.connection = NOT_CONNECTED;
  });

  it('asks for the address, an account and its password', async () => {
    await renderDialog();

    const dialog = await screen.findByRole('dialog', {
      name: documents('webdavSource.notConnected'),
    });
    expect(dialog).toHaveAccessibleDescription(
      documents('webdavSource.notConnectedDescription'),
    );
    expect(addressField()).toHaveAttribute('placeholder', BASE_URL);
    expect(addressField()).toHaveAttribute('type', 'url');
    expect(
      within(dialog).getByText(documents('webdavSource.addressHint')),
    ).toBeVisible();
    expect(
      within(dialog).getByText(documents('webdavSource.accountHelp')),
    ).toBeVisible();
    // The password is a real password field, kept out of saved logins.
    expect(passwordField()).toHaveAttribute('type', 'password');
    expect(passwordField()).toHaveAttribute('autocomplete', 'off');
    expect(passwordField()).toHaveAttribute('data-1p-ignore');
    // The dialog opens on the first field.
    await waitFor(() => expect(addressField()).toHaveFocus());
    await checkAccessibility(dialog);
  });

  it('names the Synology package and its port in the help', async () => {
    await renderDialog();

    const hint = await screen.findByText(documents('webdavSource.addressHint'));
    expect(hint).toHaveTextContent('"WebDAV Server"');
    expect(hint).toHaveTextContent('5006');
  });

  it('proves nothing without all three fields, and says which is missing', async () => {
    const { user } = await renderDialog();
    await connectForm();

    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Server address is required')).toBeVisible();
    expect(screen.getByText('Username is required')).toBeVisible();
    expect(screen.getByText('Password is required')).toBeVisible();
    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(0);
  });

  // The door refuses a longer field as an invalid body that names none: the
  // form holds the limits itself, and names the field.
  it('names the field whose text is longer than the door takes', async () => {
    const { user } = await renderDialog();
    await connectForm();

    await user.click(addressField());
    await user.paste(`https://${'a'.repeat(2_000)}.example.com`);
    await user.type(usernameField(), 'ada');
    await user.type(passwordField(), 'pw');
    await user.click(connectButton());

    expect(
      await screen.findByText(
        'Server address must be 2000 characters or fewer',
      ),
    ).toBeVisible();
    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(0);
  });

  it('saves the trimmed address and name, then opens the server', async () => {
    const { user } = await renderDialog();
    await connectForm();

    await fillAndConnect(user, {
      address: `  ${BASE_URL}  `,
      username: ' ada ',
    });

    // The top level of the server shows: the connection works.
    expect(await screen.findByText('Shared')).toBeVisible();
    expect(sent('PUT', '/webdav-source/connection')).toEqual([
      {
        method: 'PUT',
        route: '/webdav-source/connection',
        body: { baseUrl: BASE_URL, username: 'ada', password: 'p4ss w0rd' },
      },
    ]);
    expect(
      screen.getByText(
        documents('webdavSource.connectedAs', {
          account: 'ada@nas.example.com:5006',
        }),
      ),
    ).toBeVisible();
    expect(shownToasts()).toEqual([]);
  });

  // The password is typed, sent and forgotten: nothing logs it, shows it or
  // keeps it in the page.
  it('never logs, toasts or prints the password', async () => {
    const password = 'SENTINEL-p4ss-w0rd';
    server.save = () => ({
      success: false,
      code: 'UNAUTHORIZED',
      error: `The server rejected the password ${password}`,
    });
    const { user } = await renderDialog();
    await connectForm();

    await fillAndConnect(user, { password });
    await screen.findByText(documents('webdavSource.failure.unauthorized'));

    const logged = [console.log, console.info, console.warn, console.error]
      .flatMap((spy) => vi.mocked(spy).mock.calls)
      .map((args) => JSON.stringify(args));
    expect(logged.join('\n')).not.toContain(password);
    expect(JSON.stringify(shownToasts())).not.toContain(password);
    expect(document.body.innerHTML).not.toContain(password);
  });

  // react-query keeps what a mutation was called with after it settled; the
  // call that saves a connection was called with the password.
  it('does not keep the password in the mutation cache once the form is gone', async () => {
    const { user, client } = await renderDialog();
    await connectForm();

    await fillAndConnect(user, { password: 'SENTINEL-in-the-cache' });
    await screen.findByText('Shared');

    await waitFor(() =>
      expect(
        JSON.stringify(
          client
            .getMutationCache()
            .getAll()
            .map((mutation) => mutation.state.variables),
        ),
      ).not.toContain('SENTINEL-in-the-cache'),
    );
  });

  // The server's refusal answers 200 `{ success: false, code, error }`. Its
  // `error` is the backend's English, for the log: each code is worded in the
  // person's language, under the field it blames, in no toast.
  describe.each(SHIPPED_LOCALES)('a refused connection (%s)', (locale) => {
    const words = (key: string, options?: Record<string, unknown>) =>
      i18n.t(key, { ns: 'documents', lng: locale, ...options });

    it.each([
      ['INVALID_URL', 'invalidUrl', 'address'],
      ['HOST_REFUSED', 'hostRefused', 'address'],
      ['NOT_WEBDAV', 'notWebdav', 'address'],
      ['UNREACHABLE', 'unreachable', 'address'],
      ['TLS_ERROR', 'tlsError', 'address'],
      ['NOT_FOUND', 'notFound', 'address'],
      ['LISTING_TOO_LARGE', 'listingTooLarge', 'address'],
      ['SERVER_ERROR', 'serverError', 'address'],
      ['UNAUTHORIZED', 'unauthorized', 'password'],
      ['FORBIDDEN', 'forbidden', 'form'],
      ['TOO_MANY_FILES', 'tooManyFiles', 'form'],
    ] as const)('words %s as %s under the %s', async (code, key, where) => {
      const backendEnglish = `Backend English for ${code}: a path /srv/secret/x`;
      server.save = () => ({ success: false, code, error: backendEnglish });
      const { user } = await renderDialog(locale);
      await connectForm(locale);

      await fillAndConnect(user, {}, locale);

      const message = words(`webdavSource.failure.${key}`, { max: 500 });
      expect(message).not.toBe(`webdavSource.failure.${key}`);
      const shown = await screen.findByText(plain(message));
      expect(shown).toBeVisible();
      if (where === 'address') {
        expect(addressField(locale)).toHaveAccessibleDescription(
          loosely(message),
        );
        expect(addressField(locale)).toBeInvalid();
        await waitFor(() => expect(addressField(locale)).toHaveFocus());
      } else if (where === 'password') {
        expect(passwordField(locale)).toBeInvalid();
        await waitFor(() => expect(passwordField(locale)).toHaveFocus());
      } else {
        expect(shown.closest('[role="alert"]')).not.toBeNull();
      }
      // Never the backend's English, and one report: no toast.
      expect(document.body).not.toHaveTextContent(backendEnglish);
      expect(shownToasts()).toEqual([]);
      // The draft stays for the next try; nothing was saved.
      expect(addressField(locale)).toHaveValue(BASE_URL);
      expect(usernameField(locale)).toHaveValue('ada');
      expect(passwordField(locale)).toHaveValue('p4ss w0rd');
      expect(server.connection).toEqual(NOT_CONNECTED);
    });

    it('words a code it does not know as the generic failure', async () => {
      server.save = () => ({
        success: false,
        code: 'A_NEW_CODE',
        error: 'Something the backend invented',
      });
      const { user } = await renderDialog(locale);
      await connectForm(locale);

      await fillAndConnect(user, {}, locale);

      const generic = i18n.t('errors.generic', { ns: 'common', lng: locale });
      expect(await screen.findByText(plain(generic))).toBeVisible();
      expect(document.body).not.toHaveTextContent('invented');
    });
  });

  it('keeps the TOO_MANY_FILES limit out of the connect form’s way', async () => {
    // The limit is an import's: the connect form words it only as a code it
    // may be handed, with the number the app knows.
    server.save = () => ({ success: false, code: 'TOO_MANY_FILES', error: '' });
    const { user } = await renderDialog();
    await connectForm();

    await fillAndConnect(user);

    expect(
      await screen.findByText(
        documents('webdavSource.failure.tooManyFiles', { max: 500 }),
      ),
    ).toHaveTextContent('500');
  });

  it('says why in the door’s own words when the request itself is refused', async () => {
    server.save = () => {
      throw backendApiErrorFromBody(429, {
        error: 'RATE_LIMITED',
        message: 'Too many requests. Wait a moment.',
      });
    };
    const { user } = await renderDialog();
    await connectForm();

    await fillAndConnect(user);

    expect(
      await screen.findByText('Too many requests. Wait a moment.'),
    ).toBeVisible();
    expect(shownToasts()).toEqual([]);
  });

  it('closes on Cancel without saving anything', async () => {
    const { user } = await renderDialog();
    await connectForm();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(0);
  });

  // The same request twice would prove the connection twice.
  it('sends the request once when Enter is pressed again while it runs', async () => {
    let finish!: (answer: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    server.save = () => pending as never;
    const { user } = await renderDialog();
    await connectForm();
    await user.type(addressField(), BASE_URL);
    await user.type(usernameField(), 'ada');
    await user.type(passwordField(), 'pw{Enter}{Enter}');

    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(1);
    expect(connectButton()).toBeDisabled();

    finish({ success: false, code: 'UNREACHABLE', error: '' });
    // The refusal lands under the address and the button is free again.
    await screen.findByText(documents('webdavSource.failure.unreachable'));
    await waitFor(() => expect(connectButton()).toBeEnabled());
    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(1);
  });
});

describe('a connection that needs making again', () => {
  beforeEach(() => {
    server.connection = NEEDS_REAUTH;
  });

  it('opens on the password, with the address and user name filled in', async () => {
    await renderDialog();

    const dialog = await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });
    expect(dialog).toHaveAccessibleDescription(
      documents('webdavSource.reconnectDescription'),
    );
    expect(addressField()).toHaveValue(BASE_URL);
    expect(usernameField()).toHaveValue('ada');
    // Never the password: the server does not hand it back.
    expect(passwordField()).toHaveValue('');
    await waitFor(() => expect(passwordField()).toHaveFocus());
    await checkAccessibility(dialog);
  });

  it('opens the server again once the password is right', async () => {
    const { user } = await renderDialog();
    await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });

    await user.type(passwordField(), 'new-password');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Shared')).toBeVisible();
    expect(sent('PUT', '/webdav-source/connection')[0]?.body).toEqual({
      baseUrl: BASE_URL,
      username: 'ada',
      password: 'new-password',
    });
  });
});

describe('browsing the server', () => {
  it('lists the top level, folders first, with a way back up', async () => {
    await renderDialog();

    // The picker, not the dialog that waits for the connection to be read.
    expect(await screen.findByText('Shared')).toBeVisible();
    const dialog = screen.getByRole('dialog', {
      name: documents('webdavSource.title'),
    });
    expect(dialog).toHaveAccessibleDescription(
      documents('webdavSource.selectDescription'),
    );
    expect(screen.getByText('notes.txt')).toBeVisible();
    const trail = screen.getByRole('navigation', {
      name: documents('breadcrumb.navigation'),
    });
    expect(
      within(trail).getByText('WebDAV server').closest('[aria-current]'),
    ).toHaveAttribute('aria-current', 'page');
    expect(
      screen.getByText(
        documents('webdavSource.connectedAs', {
          account: 'ada@nas.example.com:5006',
        }),
      ),
    ).toBeVisible();
    // A close control and no import before something is picked.
    expect(screen.getByRole('button', { name: 'Close' })).toBeVisible();
    expect(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 0 }),
      }),
    ).toBeDisabled();
    expect(sent('POST', '/webdav-source/list-files')).toEqual([
      expect.objectContaining({ body: {} }),
    ]);
    await checkAccessibility(dialog);
  });

  it('opens a folder by its name and goes back up from the trail', async () => {
    const { user } = await renderDialog();

    await user.click(await screen.findByRole('button', { name: 'Shared' }));

    expect(await screen.findByText('report.pdf')).toBeVisible();
    expect(sent('POST', '/webdav-source/list-files')[1]?.body).toEqual({
      folderId: SHARED.id,
    });
    const trail = screen.getByRole('navigation', {
      name: documents('breadcrumb.navigation'),
    });
    expect(
      within(trail).getByText('Shared').closest('[aria-current]'),
    ).toHaveAttribute('aria-current', 'page');

    await user.click(
      within(trail).getByRole('button', { name: 'WebDAV server' }),
    );

    expect(await screen.findByText('notes.txt')).toBeVisible();
  });

  it('selects files and folders alike, and clears the pick on leaving a folder', async () => {
    const { user } = await renderDialog();

    await user.click(await rowBox('Shared', 'Folder'));
    await user.click(await rowBox('notes.txt'));
    expect(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 2 }),
      }),
    ).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Shared' }));
    await screen.findByText('report.pdf');
    expect(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 0 }),
      }),
    ).toBeDisabled();
  });

  it('narrows the folder by what is typed', async () => {
    const { user } = await renderDialog();
    await screen.findByText('notes.txt');

    await user.type(
      screen.getByRole('textbox', {
        name: documents('searchFilesAndFolders'),
      }),
      'note',
    );

    expect(screen.queryByText('Shared')).not.toBeInTheDocument();
    expect(screen.getByText('notes.txt')).toBeVisible();
  });

  it('says an empty folder is empty, with nothing to search', async () => {
    server.folders[''] = [];
    await renderDialog();

    expect(
      await screen.findByText(documents('onedrive.folderEmpty')),
    ).toBeVisible();
    expect(
      screen.getByRole('textbox', { name: documents('searchFilesAndFolders') }),
    ).toBeDisabled();
  });

  // The folder could not be read: never an empty table that passes for an
  // empty folder, and never the backend's English.
  describe.each(SHIPPED_LOCALES)(
    'a folder that cannot be read (%s)',
    (locale) => {
      it.each([
        ['UNREACHABLE', 'unreachable'],
        ['TLS_ERROR', 'tlsError'],
        ['NOT_FOUND', 'notFound'],
        ['HOST_REFUSED', 'hostRefused'],
        ['CONNECTION_MOVED', 'connectionMoved'],
        ['LISTING_TOO_LARGE', 'listingTooLarge'],
      ] as const)(
        'words %s inline, with a way to ask again',
        async (code, key) => {
          const backendEnglish = `English for ${code}`;
          let asked = 0;
          server.list = () => {
            asked += 1;
            return { success: false, code, error: backendEnglish };
          };
          const { user } = await renderDialog(locale);

          const message = i18n.t(`webdavSource.failure.${key}`, {
            ns: 'documents',
            lng: locale,
          });
          expect(await screen.findByText(plain(message))).toBeVisible();
          expect(document.body).not.toHaveTextContent(backendEnglish);
          expect(shownToasts()).toEqual([]);
          expect(
            screen.queryByText(documents('onedrive.folderEmpty')),
          ).toBeNull();

          const before = asked;
          await user.click(
            screen.getByRole('button', {
              name: i18n.t('actions.tryAgain', { ns: 'common', lng: locale }),
            }),
          );
          await waitFor(() => expect(asked).toBeGreaterThan(before));
        },
      );
    },
  );

  it('asks a server that did not answer once more, but never a refusal', async () => {
    let transient = 0;
    server.list = () => {
      transient += 1;
      return { success: false, code: 'UNREACHABLE', error: '' };
    };
    await renderDialog();
    await screen.findByText(documents('webdavSource.failure.unreachable'));
    expect(transient).toBe(3);

    cleanup();
    let refused = 0;
    server.list = () => {
      refused += 1;
      return { success: false, code: 'NOT_FOUND', error: '' };
    };
    await renderDialog();
    await screen.findByText(documents('webdavSource.failure.notFound'));
    expect(refused).toBe(1);
  });
});

describe('importing once', () => {
  async function pickNotesAndOpenSettings(user: UserEvent) {
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    );
  }

  it('sends the pick as ticked and reports the files that came in', async () => {
    const { user } = await renderDialog();
    await user.click(await rowBox('Shared', 'Folder'));
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 2 }),
      }),
    );

    const settings = await screen.findByRole('dialog', {
      name: documents('webdavSource.importSettings'),
    });
    expect(settings).toHaveAccessibleDescription(
      documents('webdavSource.settingsDescription', { count: 2 }),
    );
    expect(
      screen.getByRole('radio', {
        name: documents('webdavSource.oneTimeImport'),
      }),
    ).toBeChecked();
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 2 }),
      }),
    );

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(sent('POST', '/webdav-source/import')).toEqual([
      {
        method: 'POST',
        route: '/webdav-source/import',
        body: {
          selections: [
            { id: SHARED.id, name: 'Shared', isFolder: true, size: 0 },
            { id: NOTES.id, name: 'notes.txt', isFolder: false, size: 120 },
          ],
          importType: 'one-time',
        },
      },
    ]);
    expect(shownToasts().map((shown) => shown.title)).toEqual([
      documents('webdavSource.importStarted'),
      documents('webdavSource.importCompleted'),
    ]);
    expect(shownToasts()[1]).toEqual({
      variant: 'success',
      title: documents('webdavSource.importCompleted'),
      description: documents('webdavSource.filesImportedCount', {
        count: 1,
        total: 1,
      }),
    });
  });

  it('keeps the dialog open when some files could not come in, and says how many did', async () => {
    server.import = () => ({
      success: false,
      results: [
        imported('a.pdf', 1),
        {
          fileId: 'file-2',
          fileName: 'b.pdf',
          status: 'error',
          error: 'HTTP 500 /srv/raw',
          reason: { code: 'FILE_TOO_LARGE', message: 'Over the 512 MiB limit' },
        },
      ],
      totalFiles: 2,
      successCount: 1,
      failedCount: 1,
      skippedCount: 0,
    });
    const { user } = await renderDialog();
    await pickNotesAndOpenSettings(user);
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()).toContainEqual({
        variant: 'warning',
        title: documents('cloudImport.importedPartial', {
          imported: 1,
          total: 2,
        }),
        description: documents('cloudImport.failedFileDetail', {
          name: 'b.pdf',
          reason: 'Over the 512 MiB limit',
        }),
      }),
    );
    expect(onSuccess).not.toHaveBeenCalled();
    expect(JSON.stringify(shownToasts())).not.toContain('/srv/raw');
  });

  it('reports a failed import once, without the backend’s English', async () => {
    server.import = () => ({
      success: false,
      results: [
        {
          fileId: 'file-1',
          fileName: 'notes.txt',
          status: 'error',
          error: 'PROPFIND 502 <html>raw</html>',
        },
      ],
      totalFiles: 1,
      successCount: 0,
      failedCount: 1,
      skippedCount: 0,
    });
    const { user } = await renderDialog();
    await pickNotesAndOpenSettings(user);
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()).toContainEqual({
        variant: 'destructive',
        title: documents('webdavSource.importFailed'),
        description: documents('webdavSource.filesImportedCount', {
          count: 0,
          total: 1,
        }),
      }),
    );
    expect(JSON.stringify(shownToasts())).not.toContain('raw');
  });

  it('says a folder with no file in it brought nothing in', async () => {
    server.import = () => ({
      success: true,
      results: [],
      totalFiles: 0,
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
    });
    const { user } = await renderDialog();
    await pickNotesAndOpenSettings(user);
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()).toContainEqual({
        variant: 'destructive',
        title: documents('webdavSource.importFailed'),
        description: documents('webdavSource.noFilesSelected'),
      }),
    );
    expect(onSuccess).not.toHaveBeenCalled();
  });

  describe.each(SHIPPED_LOCALES)(
    'a request the server refused (%s)',
    (locale) => {
      it('words TOO_MANY_FILES with the limit, in one toast', async () => {
        server.import = () => ({
          results: [],
          totalFiles: 1,
          successCount: 0,
          failedCount: 0,
          skippedCount: 0,
          success: false,
          code: 'TOO_MANY_FILES',
          error: 'A one-time import brings in at most 500 files.',
        });
        const { user } = await renderDialog(locale);
        await user.click(
          await screen.findByRole('checkbox', {
            name: i18n.t('aria.selectFolder', {
              ns: 'documents',
              lng: locale,
              name: 'Shared',
            }),
          }),
        );
        await user.click(
          screen.getByRole('button', {
            name: i18n.t('webdavSource.importCount', {
              ns: 'documents',
              lng: locale,
              count: 1,
            }),
          }),
        );
        await user.click(
          screen.getByRole('button', {
            name: i18n.t('webdavSource.importItems', {
              ns: 'documents',
              lng: locale,
              count: 1,
            }),
          }),
        );

        await waitFor(() =>
          expect(shownToasts()).toContainEqual({
            variant: 'destructive',
            title: i18n.t('webdavSource.importFailed', {
              ns: 'documents',
              lng: locale,
            }),
            description: i18n.t('webdavSource.failure.tooManyFiles', {
              ns: 'documents',
              lng: locale,
              max: 500,
            }),
          }),
        );
        // The started notice is taken down, and no second toast reports it.
        expect(
          shownToasts().filter((shown) => shown.variant === 'destructive'),
        ).toHaveLength(1);
        expect(onSuccess).not.toHaveBeenCalled();
      });

      it('words SYNC_CONFIG_CONFLICT as a folder a project already syncs, in one toast [WDSRC-R23]', async () => {
        const backendEnglish = 'English for the log, naming "Shared".';
        server.import = () => ({
          results: [],
          totalFiles: 1,
          successCount: 0,
          failedCount: 0,
          skippedCount: 0,
          success: false,
          code: 'SYNC_CONFIG_CONFLICT',
          error: backendEnglish,
        });
        const { user } = await renderDialog(locale);
        await user.click(
          await screen.findByRole('checkbox', {
            name: i18n.t('aria.selectFolder', {
              ns: 'documents',
              lng: locale,
              name: 'Shared',
            }),
          }),
        );
        await user.click(
          screen.getByRole('button', {
            name: i18n.t('webdavSource.importCount', {
              ns: 'documents',
              lng: locale,
              count: 1,
            }),
          }),
        );
        await user.click(
          screen.getByRole('button', {
            name: i18n.t('webdavSource.importItems', {
              ns: 'documents',
              lng: locale,
              count: 1,
            }),
          }),
        );

        await waitFor(() =>
          expect(shownToasts()).toContainEqual({
            variant: 'destructive',
            title: i18n.t('webdavSource.importFailed', {
              ns: 'documents',
              lng: locale,
            }),
            description: i18n.t('webdavSource.failure.syncConflict', {
              ns: 'documents',
              lng: locale,
            }),
          }),
        );
        // The door's English is for the log: no toast carries it.
        expect(JSON.stringify(shownToasts())).not.toContain(backendEnglish);
        expect(
          shownToasts().filter((shown) => shown.variant === 'destructive'),
        ).toHaveLength(1);
        expect(onSuccess).not.toHaveBeenCalled();
      });
    },
  );

  it('reports a refusal of the door in its own words, once', async () => {
    server.import = () => {
      throw backendApiErrorFromBody(403, {
        error: 'FOLDER_FORBIDDEN',
        message: 'You cannot write to that folder.',
      });
    };
    const { user } = await renderDialog();
    await pickNotesAndOpenSettings(user);
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()).toContainEqual({
        title: documents('webdavSource.importFailed'),
        description: 'You cannot write to that folder.',
        variant: 'destructive',
      }),
    );
    expect(
      shownToasts().filter((shown) => shown.variant === 'destructive'),
    ).toHaveLength(1);
  });

  // An import keeps running when its picker closes: its result is told in a
  // toast, and never closes a picker opened later.
  it('goes back to the picker with the pick kept', async () => {
    const { user } = await renderDialog();
    await pickNotesAndOpenSettings(user);

    await user.click(screen.getByRole('button', { name: 'Back' }));

    expect(await rowBox('notes.txt')).toBeChecked();
    expect(sent('POST', '/webdav-source/import')).toHaveLength(0);
  });
});

describe('keeping a folder in sync', () => {
  async function startSync(user: UserEvent) {
    await user.click(await rowBox('Shared', 'Folder'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    );
    await user.click(
      screen.getByRole('radio', { name: documents('webdavSource.syncImport') }),
    );
    expect(
      screen.getByText(documents('webdavSource.syncDescription')),
    ).toHaveTextContent('15 minutes');
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.syncItems', { count: 1 }),
      }),
    );
  }

  it('says the sync started, that files appear as they are read, and when it checks', async () => {
    const { user } = await renderDialog();

    await startSync(user);

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(sent('POST', '/webdav-source/import')[0]?.body).toEqual({
      selections: [{ id: SHARED.id, name: 'Shared', isFolder: true, size: 0 }],
      importType: 'sync',
    });
    // One notice, no "Sync completed" for files nobody read yet.
    expect(shownToasts()).toEqual([
      {
        variant: 'success',
        title: documents('webdavSource.syncStarted'),
        description: documents('webdavSource.syncStartedDescription', {
          count: 1,
        }),
      },
    ]);
    const description = shownToasts()[0]?.description;
    expect(description).toContain('15 minutes');
    expect(description).toMatch(/appear as Tale reads them/);
  });

  it('counts the picked items in the notice', async () => {
    server.import = () => ({
      success: true,
      results: [],
      totalFiles: 2,
      successCount: 2,
      failedCount: 0,
      skippedCount: 0,
      queued: 2,
    });
    const { user } = await renderDialog();
    await user.click(await rowBox('Shared', 'Folder'));
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 2 }),
      }),
    );
    await user.click(
      screen.getByRole('radio', { name: documents('webdavSource.syncImport') }),
    );
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.syncItems', { count: 2 }),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()[0]?.description).toBe(
        documents('webdavSource.syncStartedDescription', { count: 2 }),
      ),
    );
    expect(shownToasts()[0]?.description).toContain('2 items');
  });

  it('lands the sync in the folder the person had open', async () => {
    const { user } = await renderDialog('en', {
      destinationFolderId: 'hub-folder-1',
    });

    await startSync(user);

    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(sent('POST', '/webdav-source/import')[0]?.body).toMatchObject({
      destinationFolderId: 'hub-folder-1',
      importType: 'sync',
    });
  });
});

describe('a connection that ends while the dialog is open', () => {
  it('turns a listing the server refused the password for into the connect form', async () => {
    server.list = () => ({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'HTTP 401 from the server',
      needsReauth: true,
    });
    await renderDialog();

    // The reconnect form, prefilled: no toast, no raw error, no retry loop.
    expect(
      await screen.findByRole('dialog', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeVisible();
    await waitFor(() => expect(passwordField()).toHaveFocus());
    expect(addressField()).toHaveValue(BASE_URL);
    expect(usernameField()).toHaveValue('ada');
    expect(shownToasts()).toEqual([]);
    expect(document.body).not.toHaveTextContent('HTTP 401');
    expect(sent('POST', '/webdav-source/list-files')).toHaveLength(1);
    // The saved connection is read again, so the screen follows it.
    await waitFor(() =>
      expect(sent('GET', '/webdav-source/connection').length).toBeGreaterThan(
        1,
      ),
    );
  });

  it('turns a listing with no usable connection into the connect form', async () => {
    server.list = () => ({
      success: false,
      code: 'NOT_CONNECTED',
      error: 'The WebDAV server is not connected.',
      needsReauth: true,
    });
    await renderDialog();

    expect(
      await screen.findByRole('dialog', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeVisible();
    expect(shownToasts()).toEqual([]);
  });

  it('goes back to the server once reconnected, from its top level', async () => {
    server.list = () => ({
      success: false,
      code: 'UNAUTHORIZED',
      error: '',
      needsReauth: true,
    });
    const { user } = await renderDialog();
    await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });
    // The password is right again.
    server.list = freshServer().list;
    server.connection = NEEDS_REAUTH;

    await user.type(passwordField(), 'new-password');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('notes.txt')).toBeVisible();
  });

  it('turns an import the connection was refused for into the connect form', async () => {
    server.import = () => ({
      results: [],
      totalFiles: 1,
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
      success: false,
      code: 'NOT_CONNECTED',
      error: 'The WebDAV server is not connected.',
      needsReauth: true,
    });
    const { user } = await renderDialog();
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    expect(
      await screen.findByRole('dialog', {
        name: documents('webdavSource.reconnect'),
      }),
    ).toBeVisible();
    // The "Import started" notice is the only toast, and it is taken down.
    expect(
      shownToasts().filter((shown) => shown.variant === 'destructive'),
    ).toEqual([]);
    expect(document.body).not.toHaveTextContent('is not connected');
  });

  it('says how many files came in before the connection ended', async () => {
    server.import = () => ({
      success: false,
      results: [imported('a.pdf', 1)],
      totalFiles: 4,
      successCount: 1,
      failedCount: 0,
      skippedCount: 0,
      error:
        'The WebDAV server is not connected, or no longer accepts the saved password. Connect it again from Documents.',
      code: 'NOT_CONNECTED',
      needsReauth: true,
    });
    const { user } = await renderDialog();
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: documents('webdavSource.reconnect'),
    });
    const notice = within(dialog).getByRole('alert');
    expect(notice).toHaveTextContent(
      documents('webdavSource.importInterrupted', { imported: 1, total: 4 }),
    );
    expect(notice).toHaveTextContent(
      documents('webdavSource.reconnectToImportRest'),
    );
    expect(document.body).not.toHaveTextContent('Connect it again from');
    expect(
      shownToasts().filter((shown) => shown.variant === 'destructive'),
    ).toEqual([]);
  });
});

describe('changing the connection', () => {
  it('opens the connect form over a working connection, and Cancel goes back', async () => {
    const { user } = await renderDialog();

    await user.click(
      await screen.findByRole('button', {
        name: documents('webdavSource.changeConnection'),
      }),
    );

    expect(
      await screen.findByRole('dialog', {
        name: documents('webdavSource.notConnected'),
      }),
    ).toBeVisible();
    expect(addressField()).toHaveValue(BASE_URL);
    expect(usernameField()).toHaveValue('ada');
    await waitFor(() => expect(addressField()).toHaveFocus());

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(await screen.findByText('notes.txt')).toBeVisible();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(sent('PUT', '/webdav-source/connection')).toHaveLength(0);
  });

  it('reads another server from its top level, never from the old one’s cache', async () => {
    const { user } = await renderDialog();
    await user.click(await screen.findByRole('button', { name: 'Shared' }));
    await screen.findByText('report.pdf');
    server.folders[''] = [
      { id: idOf('/Other'), name: 'Other', size: 0, isFolder: true },
    ];

    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.changeConnection'),
      }),
    );
    await user.clear(addressField());
    await user.type(addressField(), 'https://other.example.com');
    await user.type(passwordField(), 'pw');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Other')).toBeVisible();
    expect(screen.queryByText('notes.txt')).toBeNull();
    expect(screen.queryByText('report.pdf')).toBeNull();
  });
});

describe('disconnecting', () => {
  async function askToDisconnect(user: UserEvent) {
    await user.click(
      await screen.findByRole('button', {
        name: documents('webdavSource.disconnect'),
      }),
    );
    return screen.findByRole('dialog', {
      name: documents('webdavSource.disconnectTitle'),
    });
  }

  it('asks first, and says what stays and what stops', async () => {
    const { user } = await renderDialog();

    const confirm = await askToDisconnect(user);

    expect(confirm).toHaveAccessibleDescription(
      documents('webdavSource.disconnectDescription'),
    );
    expect(sent('DELETE', '/webdav-source/connection')).toHaveLength(0);
    await checkAccessibility(confirm);
  });

  // The notices are kept outside the page, and one that an earlier test
  // dismissed leaves on a timer of its own.
  it('passes the check while a notice comes and goes', async () => {
    const { user } = await renderDialog();
    const confirm = await askToDisconnect(user);

    setTimeout(() => toast({ title: 'Import started' }).dismiss(), 0);
    await checkAccessibility(confirm);

    expect(shownToasts()).toEqual([{ title: 'Import started' }]);
  });

  it('keeps the connection when the question is declined', async () => {
    const { user } = await renderDialog();
    const confirm = await askToDisconnect(user);

    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: documents('webdavSource.disconnectTitle'),
        }),
      ).toBeNull(),
    );
    expect(sent('DELETE', '/webdav-source/connection')).toHaveLength(0);
    expect(screen.getByText('notes.txt')).toBeVisible();
  });

  it('drops the connection and offers the connect form, empty', async () => {
    const { user } = await renderDialog();
    const confirm = await askToDisconnect(user);

    await user.click(
      within(confirm).getByRole('button', {
        name: documents('webdavSource.disconnect'),
      }),
    );

    expect(
      await screen.findByRole('dialog', {
        name: documents('webdavSource.notConnected'),
      }),
    ).toBeVisible();
    expect(sent('DELETE', '/webdav-source/connection')).toHaveLength(1);
    // The server forgot the address: so does the form.
    expect(addressField()).toHaveValue('');
    expect(usernameField()).toHaveValue('');
    expect(shownToasts()).toEqual([]);
  });

  it('keeps the connection and says why when it could not be dropped', async () => {
    vi.mocked(backendFetch).mockImplementation(async (route, options = {}) => {
      if (options.method === 'DELETE') {
        throw backendApiErrorFromBody(403, {
          error: 'FORBIDDEN',
          message: 'Not allowed to disconnect.',
        });
      }
      return server.connection as never;
    });
    const { user } = await renderDialog();
    const confirm = await askToDisconnect(user);

    await user.click(
      within(confirm).getByRole('button', {
        name: documents('webdavSource.disconnect'),
      }),
    );

    await waitFor(() =>
      expect(shownToasts()).toContainEqual({
        title: documents('webdavSource.disconnectFailed'),
        description: 'Not allowed to disconnect.',
        variant: 'destructive',
      }),
    );
    expect(
      shownToasts().filter((shown) => shown.variant === 'destructive'),
    ).toHaveLength(1);
  });
});

describe('a selection the door would refuse', () => {
  it('waits for fewer than 100 items and says what to do instead', async () => {
    const many: WebdavListItem[] = Array.from({ length: 101 }, (_, index) => ({
      id: idOf(`/f${index}.txt`),
      name: `f${index}.txt`,
      size: 1,
      isFolder: false,
    }));
    server.folders[''] = many;
    const { user } = await renderDialog();
    await screen.findByText('f0.txt');

    await user.click(screen.getByRole('checkbox', { name: 'Select all' }));

    const importButton = screen.getByRole('button', {
      name: documents('webdavSource.importCount', { count: 101 }),
    });
    expect(importButton).toBeDisabled();
    // Announced when the pick crosses the limit.
    expect(
      screen.getByText(documents('webdavSource.selectionLimit', { max: 100 })),
    ).toHaveAttribute('role', 'status');

    await user.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await user.click(await rowBox('f0.txt'));

    expect(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    ).toBeEnabled();
    expect(
      screen.queryByText(
        documents('webdavSource.selectionLimit', { max: 100 }),
      ),
    ).toBeNull();
  });
});

describe('the connection could not be read', () => {
  it('says so and asks again, instead of showing a form or a list', async () => {
    vi.mocked(backendFetch).mockImplementation(async () => {
      throw backendApiErrorFromBody(403, {
        error: 'FORBIDDEN',
        message: 'No.',
      });
    });
    const { user } = await renderDialog();

    expect(
      await screen.findByText(documents('webdavSource.connectionLoadFailed')),
    ).toBeVisible();
    expect(screen.queryByLabelText(/^Server address/)).toBeNull();

    installServer();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('notes.txt')).toBeVisible();
  });
});

describe('what it says in German and French', () => {
  it.each(['de', 'fr'] as const)(
    'words the connect form in %s',
    async (locale) => {
      server.connection = NOT_CONNECTED;
      await renderDialog(locale);

      const t = (key: string) => i18n.t(key, { ns: 'documents', lng: locale });
      expect(
        await screen.findByRole('dialog', {
          name: t('webdavSource.notConnected'),
        }),
      ).toBeVisible();
      expect(
        screen.getByLabelText(new RegExp(`^${t('webdavSource.address')}`)),
      ).toBeVisible();
      expect(
        screen.getByText(plain(t('webdavSource.addressHint'))),
      ).toBeVisible();
      // Not English left over in the other languages.
      expect(t('webdavSource.notConnected')).not.toBe(
        documents('webdavSource.notConnected'),
      );
    },
  );
});

// Run last: a pending import settles after its picker was closed.
describe('an import that outlives its picker', () => {
  it('still tells its result in a toast', async () => {
    let finish!: (answer: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    server.import = () => pending as never;
    const { user, rerender } = await renderDialog();
    await user.click(await rowBox('notes.txt'));
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importCount', { count: 1 }),
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: documents('webdavSource.importItems', { count: 1 }),
      }),
    );
    await waitFor(() =>
      expect(sent('POST', '/webdav-source/import')).toHaveLength(1),
    );
    // The picker closes: its caller unmounts it.
    rerender(<div />);

    await act(async () => {
      finish({
        success: true,
        results: [imported('notes.txt', 1)],
        totalFiles: 1,
        successCount: 1,
        failedCount: 0,
        skippedCount: 0,
      });
      await pending;
    });

    expect(shownToasts().map((shown) => shown.title)).toContain(
      documents('webdavSource.importCompleted'),
    );
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
