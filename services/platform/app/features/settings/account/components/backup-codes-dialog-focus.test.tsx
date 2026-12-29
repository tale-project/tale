// @vitest-environment jsdom
import { act } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { render, screen, waitFor, within } from '@/tests/utils/render';

// Closing "Save your backup codes" left the keyboard on `<body>`: the dialog
// is hosted above the settings page and opens as the password or code dialog
// closes, so what had the focus then is gone by the time it closes (#5775,
// WCAG 2.4.3).

const { status } = vi.hoisted(() => {
  let twoFactorEnabled = false;
  const listeners = new Set<() => void>();
  return {
    status: {
      get: () => twoFactorEnabled,
      set(next: boolean) {
        twoFactorEnabled = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({
    data: {
      authenticated: true,
      hasCredential: true,
      enforced: false,
      twoFactorEnabled: useSyncExternalStore(status.subscribe, status.get),
    },
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('@tale/ui/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock('@/lib/auth-client', () => ({
  authClient: {
    twoFactor: {
      enable: vi.fn().mockResolvedValue({
        data: {
          method: 'totp',
          totpURI: 'otpauth://totp/Tale:test?secret=JBSWY3DPEHPK3PXP',
          backupCodes: ['synthetic-code'],
        },
        error: null,
      }),
      verifyTotp: vi.fn().mockResolvedValue({ data: {}, error: null }),
      generateBackupCodes: vi.fn().mockResolvedValue({
        data: { backupCodes: ['synthetic-code'] },
        error: null,
      }),
    },
  },
}));

vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

import { BackupCodesDialogProvider } from './backup-codes-dialog-provider';
import { TwoFactorSection } from './two-factor-section';

function renderSection() {
  return render(
    <BackupCodesDialogProvider>
      <TwoFactorSection />
    </BackupCodesDialogProvider>,
  );
}

type User = ReturnType<typeof renderSection>['user'];

const codesDialogName = { name: 'Save your backup codes' };
const regenerateName = { name: 'Regenerate backup codes' };

/** Opens `button`'s password prompt and submits it, by keyboard alone. */
async function submitPassword(user: User, button: string) {
  screen.getByRole('button', { name: button }).focus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog');
  await user.type(
    within(dialog).getByLabelText('Password'),
    'synthetic-password{Enter}',
  );
}

async function enrol(user: User) {
  await submitPassword(user, 'Enable two-factor');
  const verify = await screen.findByRole('dialog', {
    name: 'Set up two-factor authentication',
  });
  await user.type(
    within(verify).getByLabelText('Verification code'),
    '123456{Enter}',
  );
  return screen.findByRole('dialog', codesDialogName);
}

const closings = {
  Done: async (user: User) => {
    within(screen.getByRole('dialog', codesDialogName))
      .getByRole('button', { name: 'Done' })
      .focus();
    await user.keyboard('{Enter}');
  },
  Escape: (user: User) => user.keyboard('{Escape}'),
};

describe.each(Object.entries(closings))(
  'backup codes dialog closed with %s',
  (_name, close) => {
    beforeEach(() => {
      status.set(false);
    });

    it('returns focus to "Regenerate backup codes" after a regeneration', async () => {
      status.set(true);
      const { user } = renderSection();
      await submitPassword(user, 'Regenerate backup codes');
      await screen.findByRole('dialog', codesDialogName);

      await close(user);

      await waitFor(() =>
        expect(screen.getByRole('button', regenerateName)).toHaveFocus(),
      );
    });

    it('focuses "Regenerate backup codes" after an enrolment', async () => {
      const { user } = renderSection();
      await enrol(user);
      act(() => status.set(true));

      await close(user);

      await waitFor(() =>
        expect(screen.getByRole('button', regenerateName)).toHaveFocus(),
      );
    });

    it('keeps the focus in the section when the status arrives after the close', async () => {
      const { user } = renderSection();
      await enrol(user);

      await close(user);
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Enable two-factor' }),
        ).toHaveFocus(),
      );
      act(() => status.set(true));

      expect(screen.getByRole('button', regenerateName)).toHaveFocus();
    });
  },
);
