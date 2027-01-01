import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backendKey } from '@/app/lib/backend/query-keys';
import { authClient } from '@/lib/auth-client';
import { i18n } from '@/lib/i18n/i18n';
import {
  SESSION_ENDED,
  SHIPPED_LOCALES,
  forgetSavedLocale,
  lapsedSessionRefusal,
  saveLocale,
} from '@/tests/utils/lapsed-session';
import { act, cleanup, render, screen, waitFor } from '@/tests/utils/render';

import { TeamEditDialog } from './team-edit-dialog';

vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-a',
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@tale/ui/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/lib/auth-client', () => ({
  authClient: { organization: { updateTeam: vi.fn() } },
}));
const members = vi.hoisted(() => ({
  value: [{ _id: 'tm-a', userId: 'user-a' }],
}));
vi.mock('../hooks/queries', () => ({
  useTeamMembers: () => ({ teamMembers: members.value }),
}));
const addMember = vi.hoisted(() => vi.fn());
vi.mock('../hooks/mutations', () => ({
  useAddTeamMember: () => ({ mutateAsync: addMember }),
  useRemoveTeamMember: () => ({ mutateAsync: vi.fn() }),
}));
// Stands in for the member list: one press adds a second member, another a
// third.
vi.mock('./team-member-checklist', () => ({
  TeamMemberChecklist: ({
    onToggleMember,
    disabled,
    selectedMemberIds,
  }: {
    onToggleMember: (userId: string) => void;
    disabled?: boolean;
    selectedMemberIds: Set<string>;
  }) => (
    <>
      <output aria-label="Selected members">
        {Array.from(selectedMemberIds).sort().join(',')}
      </output>
      <button
        type="button"
        disabled={disabled}
        onClick={() => onToggleMember('user-b')}
      >
        Add user-b
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => onToggleMember('user-c')}
      >
        Add user-c
      </button>
    </>
  ),
}));

const key = backendKey('org-a', 'team', 'org-list');
let storedName = 'Original team';
function TeamList() {
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => [{ name: storedName }],
    staleTime: Infinity,
  });
  return <output aria-label="Team list">{data?.[0]?.name}</output>;
}

// The dialog as a parent holds it: one instance whose `open` flips.
function editDialog(
  client: QueryClient,
  props: { open?: boolean; onOpenChange?: (open: boolean) => void } = {},
) {
  return (
    <QueryClientProvider client={client}>
      <TeamEditDialog
        team={{ id: 'team-a', name: storedName, memberCount: 1, createdAt: 0 }}
        organizationId="org-a"
        open={props.open ?? true}
        onOpenChange={props.onOpenChange ?? vi.fn()}
      />
    </QueryClientProvider>
  );
}

function roster(...letters: string[]) {
  return letters.map((letter) => ({
    _id: `tm-${letter}`,
    userId: `user-${letter}`,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  storedName = 'Original team';
  members.value = [{ _id: 'tm-a', userId: 'user-a' }];
});

describe('TeamEditDialog', () => {
  it('preserves name focus through an Enter-save and a refused rename', async () => {
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<typeof authClient.organization.updateTeam>>
      >();
    vi.mocked(authClient.organization.updateTeam).mockReturnValue(
      pending.promise,
    );
    const client = new QueryClient();
    const onOpenChange = vi.fn();
    const { user } = render(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    );
    const name = screen.getByRole('textbox', { name: /Team name/ });
    await user.clear(name);
    await user.type(name, 'First draft{Enter}');
    await waitFor(() =>
      expect(authClient.organization.updateTeam).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(name).toHaveAttribute('readonly'));
    expect(name).toHaveFocus();
    expect(name).not.toBeDisabled();
    await user.keyboard('Later unsaved draft');
    expect(name).toHaveValue('First draft');
    await act(async () =>
      pending.resolve({
        data: null,
        error: {
          code: 'TEAM_NAME_TAKEN',
          message: 'Name taken',
          status: 409,
          statusText: 'Conflict',
        },
      }),
    );
    expect(
      await screen.findByText('A team with this name already exists'),
    ).toBeInTheDocument();
    expect(name).toHaveFocus();
    expect(name).not.toBeDisabled();
    expect(name).not.toHaveAttribute('readonly');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await user.keyboard(' corrected');
    expect(name).toHaveValue('First draft corrected');
    client.clear();
  });

  it('keeps name and roster locked until the membership write settles after the rename', async () => {
    const rename =
      Promise.withResolvers<
        Awaited<ReturnType<typeof authClient.organization.updateTeam>>
      >();
    const membership = Promise.withResolvers<void>();
    vi.mocked(authClient.organization.updateTeam).mockReturnValue(
      rename.promise,
    );
    addMember.mockReturnValue(membership.promise);
    const client = new QueryClient();
    const onOpenChange = vi.fn();
    const { user } = render(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    );
    const name = screen.getByRole('textbox', { name: /Team name/ });
    const member = screen.getByRole('button', { name: 'Add user-b' });
    await user.click(member);
    await user.clear(name);
    await user.type(name, 'First draft{Enter}');
    await waitFor(() =>
      expect(authClient.organization.updateTeam).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(member).toBeDisabled());
    expect(name).toHaveAttribute('readonly');
    expect(addMember).not.toHaveBeenCalled();
    await act(async () => rename.resolve({ data: null, error: null }));
    await waitFor(() =>
      expect(addMember).toHaveBeenCalledWith({
        teamId: 'team-a',
        userId: 'user-b',
        organizationId: 'org-a',
      }),
    );
    expect(name).toHaveFocus();
    expect(name).not.toBeDisabled();
    expect(name).toHaveAttribute('readonly');
    expect(member).toBeDisabled();
    await user.keyboard('Later unsaved draft');
    await user.click(member);
    expect(name).toHaveValue('First draft');
    expect(addMember).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    await act(async () => membership.resolve());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(name).not.toHaveAttribute('readonly');
    expect(member).toBeEnabled();
    client.clear();
  });

  it.each([true, false])(
    'saves the submitted draft and closes (attempt later edits: %s)',
    async (attemptLaterEdits) => {
      const pending =
        Promise.withResolvers<
          Awaited<ReturnType<typeof authClient.organization.updateTeam>>
        >();
      vi.mocked(authClient.organization.updateTeam).mockReturnValue(
        pending.promise,
      );
      const client = new QueryClient();
      const onOpenChange = vi.fn();
      const onSuccess = vi.fn();
      const { user } = render(
        <QueryClientProvider client={client}>
          <TeamEditDialog
            team={{
              id: 'team-a',
              name: storedName,
              memberCount: 1,
              createdAt: 0,
            }}
            organizationId="org-a"
            open
            onOpenChange={onOpenChange}
            onSuccess={onSuccess}
          />
        </QueryClientProvider>,
      );
      const name = screen.getByRole('textbox', { name: /Team name/ });
      await user.clear(name);
      await user.type(name, 'First draft');
      await user.click(screen.getByRole('button', { name: /Save/ }));
      await waitFor(() =>
        expect(authClient.organization.updateTeam).toHaveBeenCalledTimes(1),
      );
      expect(authClient.organization.updateTeam).toHaveBeenCalledWith({
        teamId: 'team-a',
        data: { name: 'First draft', organizationId: 'org-a' },
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      if (attemptLaterEdits) {
        await waitFor(() => expect(name).toHaveAttribute('readonly'));
        await user.type(name, 'Later unsaved draft');
        await user.click(screen.getByRole('button', { name: 'Add user-b' }));
        expect(name).not.toBeDisabled();
        expect(name).toHaveValue('First draft');
        expect(
          screen.getByRole('button', { name: 'Add user-b' }),
        ).toBeDisabled();
        expect(addMember).not.toHaveBeenCalled();
      }
      await act(async () => pending.resolve({ data: null, error: null }));
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(onOpenChange).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith({
        title: 'Team updated',
        variant: 'success',
      });
      expect(authClient.organization.updateTeam).toHaveBeenCalledTimes(1);
      expect(addMember).not.toHaveBeenCalled();
      client.clear();
    },
  );

  it('preserves a roster draft and blocks saving after a remote roster refresh', async () => {
    const client = new QueryClient();
    const { user, rerender } = render(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    members.value = [
      { _id: 'tm-a', userId: 'user-a' },
      { _id: 'tm-c', userId: 'user-c' },
    ];
    rerender(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 2,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The team membership changed in another session',
    );
    expect(screen.getByLabelText('Selected members')).toHaveTextContent(
      'user-a,user-b',
    );
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    expect(addMember).not.toHaveBeenCalled();
    client.clear();
  });

  it('preserves a roster draft when a refresh keeps the same users', async () => {
    const client = new QueryClient();
    const { user, rerender } = render(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    members.value = [{ _id: 'tm-a-refreshed', userId: 'user-a' }];
    rerender(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The team membership changed in another session',
    );
    expect(screen.getByLabelText('Selected members')).toHaveTextContent(
      'user-a,user-b',
    );
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    client.clear();
  });

  it('opens again without a conflict after a saved roster change', async () => {
    addMember.mockResolvedValue(undefined);
    const client = new QueryClient();
    const onOpenChange = vi.fn();
    const { user, rerender } = render(editDialog(client, { onOpenChange }));

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    // The parent closes the dialog it keeps mounted, then the saved roster
    // comes back and the dialog opens again.
    rerender(editDialog(client, { open: false, onOpenChange }));
    members.value = roster('a', 'b');
    rerender(editDialog(client, { open: false, onOpenChange }));
    rerender(editDialog(client, { open: true, onOpenChange }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Selected members')).toHaveTextContent(
      'user-a,user-b',
    );
    // Opened again, it takes a new edit: dropping the member is a change.
    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    expect(screen.getByRole('button', { name: /Save/ })).toBeEnabled();
    client.clear();
  });

  it('does not read the refresh its own save causes as another session', async () => {
    const write = Promise.withResolvers<void>();
    addMember.mockReturnValue(write.promise);
    const client = new QueryClient();
    const onOpenChange = vi.fn();
    const { user, rerender } = render(editDialog(client, { onOpenChange }));

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(addMember).toHaveBeenCalledTimes(1));
    // The write has landed and refreshed the roster while the save runs on.
    members.value = roster('a', 'b');
    rerender(editDialog(client, { onOpenChange }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => write.resolve());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    client.clear();
  });

  it('shows the roster the server holds after a refused membership change', async () => {
    addMember
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('refused'));
    const client = new QueryClient();
    const { user, rerender } = render(editDialog(client));

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    await user.click(screen.getByRole('button', { name: 'Add user-c' }));
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "Couldn't update team",
        description:
          '1 membership change was refused. The list has been refreshed.',
        variant: 'destructive',
      }),
    );
    // The refresh the save asked for: the server took the first write only.
    members.value = roster('a', 'b');
    rerender(editDialog(client));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Selected members')).toHaveTextContent(
      'user-a,user-b',
    );
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    client.clear();
  });

  it('keeps guarding a draft that is edited after a refused membership change', async () => {
    addMember.mockRejectedValue(new Error('refused'));
    const client = new QueryClient();
    const { user, rerender } = render(editDialog(client));

    await user.click(screen.getByRole('button', { name: 'Add user-b' }));
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Add user-c' }));
    members.value = roster('a', 'd');
    rerender(editDialog(client));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The team membership changed in another session',
    );
    expect(screen.getByLabelText('Selected members')).toHaveTextContent(
      'user-a,user-b,user-c',
    );
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    client.clear();
  });

  it('refreshes the visible list after a name-only Better Auth update without reloading', async () => {
    vi.mocked(authClient.organization.updateTeam).mockImplementation(
      async () => {
        storedName = 'Renamed team';
        return { data: null, error: null };
      },
    );
    const client = new QueryClient();
    client.setQueryData(key, [{ name: storedName }]);
    const other = backendKey('org-b', 'team', 'org-list');
    client.setQueryData(other, [{ name: 'Other org' }]);
    const { user } = render(
      <QueryClientProvider client={client}>
        <TeamList />
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const name = screen.getByRole('textbox', { name: /Team name/ });
    await user.clear(name);
    await user.type(name, 'Renamed team');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() =>
      expect(screen.getByLabelText('Team list')).toHaveTextContent(
        'Renamed team',
      ),
    );
    expect(authClient.organization.updateTeam).toHaveBeenCalledWith({
      teamId: 'team-a',
      data: { name: 'Renamed team', organizationId: 'org-a' },
    });
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    client.clear();
  });

  // E-01: a rename onto a name another team of the organization already
  // reads as is refused by the server (`TEAM_NAME_TAKEN`, 409); the dialog
  // says so under the field and stays open.
  it('shows the uniqueness refusal under the field when the new name is taken', async () => {
    vi.mocked(authClient.organization.updateTeam).mockResolvedValue({
      data: null,
      error: {
        code: 'TEAM_NAME_TAKEN',
        message: 'A team named "Finance" already exists',
        status: 409,
        statusText: 'Conflict',
      },
    });
    const client = new QueryClient();
    const onOpenChange = vi.fn();
    const { user } = render(
      <QueryClientProvider client={client}>
        <TeamEditDialog
          team={{
            id: 'team-a',
            name: storedName,
            memberCount: 1,
            createdAt: 0,
          }}
          organizationId="org-a"
          open
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    );
    const name = screen.getByRole('textbox', { name: /Team name/ });
    await user.clear(name);
    await user.type(name, 'Finance');
    await user.click(screen.getByRole('button', { name: /Save/ }));

    expect(
      await screen.findByText('A team with this name already exists'),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(name).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add user-b' })).toBeEnabled();
    await user.clear(name);
    await user.type(name, 'Available team');
    expect(name).toHaveValue('Available team');
    client.clear();
  });

  // Better Auth's session middleware answers a rename whose session has
  // ended with 401 `UNAUTHORIZED` and the English "Unauthorized", which the
  // dialog toasted under the localized title; a change of members alone is
  // refused by the session door itself.
  describe.each(SHIPPED_LOCALES)('after a lapsed session (%s)', (locale) => {
    beforeEach(async () => {
      saveLocale(locale);
      await i18n.changeLanguage(locale);
    });
    // Unmount first: the app shell still applying the saved language would
    // otherwise switch it back after the reset.
    afterEach(async () => {
      cleanup();
      await forgetSavedLocale();
    });

    it.each(['a rename', 'a new member'] as const)(
      'says the session ended for %s',
      async (change) => {
        vi.mocked(authClient.organization.updateTeam).mockResolvedValue({
          data: null,
          error: {
            status: 401,
            statusText: 'UNAUTHORIZED',
            code: 'UNAUTHORIZED',
            message: 'Unauthorized',
          },
        });
        addMember.mockImplementation(lapsedSessionRefusal);
        const settings = i18n.getFixedT(locale, 'settings');
        const client = new QueryClient();
        const { user } = render(
          <QueryClientProvider client={client}>
            <TeamEditDialog
              team={{
                id: 'team-a',
                name: storedName,
                memberCount: 1,
                createdAt: 0,
              }}
              organizationId="org-a"
              open
              onOpenChange={vi.fn()}
            />
          </QueryClientProvider>,
        );
        if (change === 'a rename') {
          const name = screen.getByRole('textbox');
          await user.clear(name);
          await user.type(name, 'Renamed team');
        } else {
          await user.click(screen.getByRole('button', { name: 'Add user-b' }));
        }
        await user.click(
          screen.getByRole('button', { name: settings('teams.saveChanges') }),
        );

        await waitFor(() =>
          expect(toast).toHaveBeenCalledWith({
            title: settings('teams.teamUpdateFailed'),
            description: SESSION_ENDED[locale],
            variant: 'destructive',
          }),
        );
        expect(addMember).toHaveBeenCalledTimes(change === 'a rename' ? 0 : 1);
        client.clear();
      },
    );
  });
});
