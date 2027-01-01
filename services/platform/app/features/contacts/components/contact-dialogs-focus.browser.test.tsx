import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import { cleanup, render, screen, waitFor } from '@/tests/utils/render';

import { ContactCreateDialog } from './contact-create-dialog';
import { ContactEditDialog } from './contact-edit-dialog';

/**
 * A refused Save gives the focus to the field that is wrong. The dialogs lock
 * their fields while Save checks them, and the form library moves the focus at
 * once and again from a timer: whether the field is free by then is up to the
 * order in which a browser does things, so a real one is asked. jsdom runs the
 * timer and React's turn in an order of its own; what else a refused Save does
 * is in `contact-create-dialog.test.tsx` and `contact-edit-dialog.test.tsx`.
 */
const save = vi.hoisted(() => vi.fn());

vi.mock('@tale/ui/use-toast', () => ({
  toast: vi.fn(),
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock('../hooks/mutations', () => ({
  useCreateContact: () => ({ mutateAsync: save }),
  useUpdateContact: () => ({ mutateAsync: save }),
}));
vi.mock('@/app/hooks/use-organization-id', () => ({
  useOrganizationId: () => 'org-1',
}));

afterEach(() => {
  cleanup();
  save.mockReset();
});

describe('Save on a phone that holds letters', () => {
  it.each([
    {
      contact: 'a new contact',
      dialog: (
        <ContactCreateDialog isOpen onClose={vi.fn()} organizationId="org-1" />
      ),
    },
    {
      contact: 'a stored contact',
      dialog: (
        <ContactEditDialog
          isOpen
          onClose={vi.fn()}
          contact={{
            _id: 'contact-1' as never,
            _creationTime: 0,
            organizationId: 'org-1',
            name: 'Jane',
            email: 'jane@example.com',
            phone: '+1-555-0100',
            source: 'manual_import',
            locale: 'en',
          }}
        />
      ),
    },
  ])('puts the focus into the field of $contact', async ({ dialog }) => {
    render(dialog);
    await userEvent.fill(page.getByLabelText(/email/i), 'jane@example.com');
    await userEvent.fill(page.getByLabelText(/phone/i), '+41abc');
    await userEvent.click(page.getByRole('button', { name: /save/i }));

    const phone = screen.getByLabelText(/phone/i);
    await waitFor(() => expect(phone).toHaveFocus());
    expect(screen.getByRole('alert')).toBeVisible();
    expect(save).not.toHaveBeenCalled();

    // The person goes on in the field with no click in between.
    await userEvent.keyboard('{End}{Backspace}{Backspace}{Backspace}');
    expect(phone).toHaveValue('+41');
  });
});
