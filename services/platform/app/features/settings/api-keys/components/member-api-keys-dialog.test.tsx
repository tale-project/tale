import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import {
  act,
  cleanup,
  configure,
  render,
  screen,
  waitFor,
  within,
} from '@/tests/utils/render';
import {
  serviceUnavailable,
  syntheticBackend,
  type SyntheticBackend,
} from '@/tests/utils/synthetic-backend';

import type {
  ApiKeyHolderBlock,
  MemberPersonalApiKey,
  MemberPersonalApiKeys,
} from '../types';
import { MemberApiKeysDialog } from './member-api-keys-dialog';

/**
 * A member's own keys on their row (APIKEY-R11), over the real hooks and
 * `backendFetch` against a closed synthetic transport: an Owner or Admin
 * blocks the member here, never one key, and lifts the block after a
 * confirmation; a viewer who may not reads who placed the block and why.
 */

// The real retry policy makes four attempts before a failure settles; on a
// loaded runner that outlasts the default one-second wait.
configure({ asyncUtilTimeout: 10_000 });

const toast = vi.fn();
vi.mock('@tale/ui/use-toast', () => ({
  toast: (...args: unknown[]) => toast(...args),
  useToast: () => ({ toast }),
}));

const KEYS_DOOR =
  /^GET \/api\/app\/api-keys\/members\/mia\/personal\?orgId=org-1$/;
const BLOCK_DOOR =
  /^PUT \/api\/app\/api-keys\/members\/mia\/block\?orgId=org-1$/;
const LIFT_DOOR =
  /^DELETE \/api\/app\/api-keys\/members\/mia\/block\?orgId=org-1$/;
const BLOCK_TITLE = 'Block all personal API keys of Mia Keller here?';
const COVERS =
  'A block covers every API key Mia Keller makes for themselves, including keys they make later.';

function personalKey(
  overrides: Partial<MemberPersonalApiKey> = {},
): MemberPersonalApiKey {
  return {
    id: 'key-1',
    name: 'Deploy bot',
    start: 'tale_abc',
    prefix: 'tale_',
    suffix: 'wxyz',
    enabled: true,
    expiresAt: null,
    createdAt: Date.UTC(2026, 9, 1),
    ...overrides,
  };
}

const BLOCK: ApiKeyHolderBlock = {
  at: Date.UTC(2026, 9, 20),
  by: { userId: 'ada', name: 'Ada', role: 'admin' },
};

let backend: SyntheticBackend;
let client: QueryClient;
/** What the keys door answers; a block or a lift changes it. */
let answer: MemberPersonalApiKeys;

beforeEach(() => {
  window.history.replaceState({}, '', '/dashboard/org-1/settings/members');
  backend = syntheticBackend();
  // No backoff between the policy's attempts; the attempt count is real.
  client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
  });
  answer = {
    keys: [personalKey(), personalKey({ id: 'key-2', name: 'Old laptop' })],
    blocked: null,
    canBlock: true,
    canLift: false,
  };
  backend.on(KEYS_DOOR, () => Response.json(answer));
});
afterEach(() => {
  cleanup();
  client.clear();
  toast.mockReset();
  vi.restoreAllMocks();
});

async function renderDialog() {
  const view = render(
    <QueryClientProvider client={client}>
      <MemberApiKeysDialog
        open
        onOpenChange={vi.fn()}
        organizationId="org-1"
        member={{
          userId: 'mia',
          displayName: 'Mia Keller',
          email: 'mia@example.test',
        }}
      />
    </QueryClientProvider>,
  );
  // The app shell settles its language once mounted; let that land in act.
  await act(async () => {});
  return view;
}

async function keyRows() {
  const list = await screen.findByRole('list', {
    name: 'Personal API keys of Mia Keller',
  });
  await waitFor(() =>
    expect(within(list).getByText('Deploy bot')).toBeInTheDocument(),
  );
  return within(list).getAllByRole('listitem');
}

/** The part above the list that says whether the member is blocked here. */
const holder = (state: 'Blocked' | 'Not blocked') =>
  screen.findByRole('group', { name: `${state} in this organization` });

describe('MemberApiKeysDialog', () => {
  it('offers one block for the member, not one per key, and says it covers later keys [APIKEY-R11]', async () => {
    await renderDialog();
    const rows = await keyRows();

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(within(row).getByText('Works here')).toBeInTheDocument();
      expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    }
    expect(within(rows[0]!).getByText('tale_abc … wxyz')).toBeInTheDocument();
    const group = await holder('Not blocked');
    expect(within(group).getByText(COVERS)).toBeInTheDocument();
    expect(
      within(group).getByRole('button', { name: 'Block' }),
    ).toHaveAccessibleDescription(COVERS);
    expect(screen.getAllByRole('button', { name: 'Block' })).toHaveLength(1);
    expect(backend.count(KEYS_DOOR)).toBe(1);
  });

  it('blocks the member only after a confirmation, then shows every key blocked [APIKEY-R11]', async () => {
    backend.on(BLOCK_DOOR, () => {
      answer = { ...answer, blocked: BLOCK, canLift: true };
      return Response.json({ ok: true, blocked: true, changed: true });
    });
    const { user } = await renderDialog();
    await keyRows();

    await user.click(screen.getByRole('button', { name: 'Block' }));
    const confirm = await screen.findByRole('dialog', { name: BLOCK_TITLE });
    expect(
      within(confirm).getByText(
        'This organization will refuse every API key Mia Keller made for themselves, and any they make later. Until the block is lifted, Mia Keller cannot create API keys here. The block does not reach their other organizations, and Mia Keller is notified.',
      ),
    ).toBeInTheDocument();
    expect(backend.count(BLOCK_DOOR)).toBe(0);

    await user.click(
      within(confirm).getByRole('button', { name: 'Block all keys' }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: 'Personal API keys blocked in this organization',
        variant: 'success',
      }),
    );
    expect(backend.count(BLOCK_DOOR)).toBe(1);
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: BLOCK_TITLE }),
      ).not.toBeInTheDocument(),
    );
    const group = await holder('Blocked');
    expect(
      within(group).getByText(/^Blocked by Ada \(Admin\) on /),
    ).toBeInTheDocument();
    for (const row of await keyRows()) {
      expect(within(row).getByText('Blocked here')).toBeInTheDocument();
    }
    // The button that opened the confirmation takes the focus back.
    await waitFor(() =>
      expect(
        within(group).getByRole('button', { name: 'Lift block' }),
      ).toHaveFocus(),
    );
  });

  it('lifts the member’s block after a confirmation [APIKEY-R11]', async () => {
    answer = { ...answer, blocked: BLOCK, canLift: true };
    backend.on(LIFT_DOOR, () => {
      answer = { ...answer, blocked: null, canLift: false };
      return Response.json({ ok: true, blocked: false, changed: true });
    });
    const { user } = await renderDialog();
    await keyRows();

    await user.click(screen.getByRole('button', { name: 'Lift block' }));
    const confirm = await screen.findByRole('dialog', {
      name: 'Lift the block?',
    });
    await user.click(
      within(confirm).getByRole('button', { name: 'Lift block' }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: 'Block lifted',
        variant: 'success',
      }),
    );
    expect(backend.count(LIFT_DOOR)).toBe(1);
    expect(backend.count(BLOCK_DOOR)).toBe(0);
    expect(await holder('Not blocked')).toBeInTheDocument();
    for (const row of await keyRows()) {
      expect(within(row).getByText('Works here')).toBeInTheDocument();
    }
  });

  it('shows a block the viewer cannot lift with who placed it and their role, and no button [APIKEY-R11]', async () => {
    answer = {
      ...answer,
      blocked: {
        ...BLOCK,
        by: { userId: 'olav', name: 'Olav', role: 'owner' },
      },
      canLift: false,
    };
    await renderDialog();
    await keyRows();

    const group = await holder('Blocked');
    expect(group).toHaveAccessibleDescription(
      /^Blocked by Olav \(Owner\) on .* Only an Owner can lift this block\.$/,
    );
    expect(within(group).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Lift block' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Block' })).toBeNull();
  });

  it('names a placer who has left as a former member, with their role [APIKEY-R11]', async () => {
    answer = {
      ...answer,
      blocked: { ...BLOCK, by: { userId: 'gone', name: null, role: 'admin' } },
      canLift: true,
    };
    await renderDialog();

    expect(
      await screen.findByText(/^Blocked by Former member \(Admin\) on /),
    ).toBeInTheDocument();
  });

  it('keeps the member as they were when the block is refused, and says so [APIKEY-R11]', async () => {
    backend.on(BLOCK_DOOR, () =>
      Response.json(
        {
          error: "An Admin cannot block or free an Owner's API keys.",
          code: 'API_KEY_BLOCK_FORBIDDEN',
        },
        { status: 403 },
      ),
    );
    const { user } = await renderDialog();
    await keyRows();

    await user.click(screen.getByRole('button', { name: 'Block' }));
    const confirm = await screen.findByRole('dialog', { name: BLOCK_TITLE });
    await user.click(
      within(confirm).getByRole('button', { name: 'Block all keys' }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'The personal API keys could not be blocked',
          variant: 'destructive',
        }),
      ),
    );
    // The confirmation stays for another try; cancelling it leaves the keys
    // working here.
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(await holder('Not blocked')).toBeInTheDocument();
    expect(backend.count(BLOCK_DOOR)).toBe(1);
  });

  it('shows an Admin an Owner’s keys without a Block, and says why [APIKEY-R11]', async () => {
    answer = { ...answer, canBlock: false };
    await renderDialog();
    await keyRows();

    const group = await holder('Not blocked');
    expect(within(group).queryByRole('button')).not.toBeInTheDocument();
    expect(
      within(group).getByText("Only an Owner can block an Owner's API keys."),
    ).toBeInTheDocument();
  });

  it('blocks a member who has no keys of their own yet [APIKEY-R11]', async () => {
    answer = { ...answer, keys: [] };
    await renderDialog();

    expect(
      await screen.findByText('Mia Keller has no personal API keys.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Block' })).toBeEnabled();
  });

  it('names a failed read instead of an empty list', async () => {
    backend.on(KEYS_DOOR, () => serviceUnavailable());
    await renderDialog();

    expect(
      await screen.findByText('The keys could not be loaded.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Mia Keller has no personal API keys.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Block' })).toBeNull();
  });

  describe('accessibility', () => {
    it('passes axe audit with a block the viewer may place', async () => {
      const { baseElement } = await renderDialog();
      await keyRows();
      await checkAccessibility(baseElement);
    });

    it('passes axe audit with a block the viewer cannot lift', async () => {
      answer = {
        ...answer,
        blocked: {
          ...BLOCK,
          by: { userId: 'olav', name: 'Olav', role: 'owner' },
        },
      };
      const { baseElement } = await renderDialog();
      await keyRows();
      await checkAccessibility(baseElement);
    });
  });
});
