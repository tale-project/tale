import { toast } from '@tale/ui/use-toast';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WRITE_ADAPTERS } from '@/app/lib/backend/adapters';
import { AppError } from '@/lib/shared/errors/app-error';
import { act, cleanup, render, screen, waitFor } from '@/tests/utils/render';

import { ProductCreateDialog } from './product-create-dialog';

vi.mock('@tale/ui/use-toast', () => ({ toast: vi.fn() }));
vi.mock('../hooks/use-product-image-upload', () => ({
  PRODUCT_IMAGE_ACCEPT: 'image/*',
  PRODUCT_IMAGE_MAX_BYTES: 5_000_000,
  useProductImageUpload: () => ({ uploadImage: vi.fn(), isUploading: false }),
}));

function deferredWrite() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function DialogHost({
  onClose,
  externalOpen,
}: {
  onClose: () => void;
  externalOpen?: boolean;
}) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen product
      </button>
      <ProductCreateDialog
        isOpen={externalOpen ?? open}
        organizationId="org-1"
        onClose={() => {
          onClose();
          setOpen(false);
        }}
      />
    </>
  );
}

function renderDialog(strict = false) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const onClose = vi.fn();
  const host = (externalOpen?: boolean) => (
    <QueryClientProvider client={client}>
      <DialogHost onClose={onClose} externalOpen={externalOpen} />
    </QueryClientProvider>
  );
  const rendered = render(strict ? <StrictMode>{host()}</StrictMode> : host());
  const setExternalOpen = (open: boolean) => rendered.rerender(host(open));
  return { ...rendered, client, onClose, setExternalOpen };
}

// From Basics to Create. A step opens a moment after Next, once the form has
// checked the one before it: only Pricing asks for a price, and only Review
// offers Create.
async function createFromBasics(user: ReturnType<typeof renderDialog>['user']) {
  await user.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByLabelText(/^Price/);
  await user.click(screen.getByRole('button', { name: 'Next' }));
  await user.click(await screen.findByRole('button', { name: 'Create' }));
}

async function submitWizard(user: ReturnType<typeof renderDialog>['user']) {
  await user.type(
    screen.getByLabelText('Product name'),
    'Audit product pending',
  );
  await user.type(
    screen.getByLabelText('Description', { exact: false }),
    'Original description',
  );
  await createFromBasics(user);
}

describe('Product Create pending lifecycle', () => {
  const adapter = WRITE_ADAPTERS['products/mutations:createProduct'];
  if (!adapter) throw new Error('Product create adapter is missing');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(adapter, 'invalidate').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps Create and Back busy for the real write and refuses a repeat', async () => {
    const pending = deferredWrite();
    const run = vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, client, onClose } = renderDialog();
    await submitWizard(user);
    await waitFor(() => expect(client.isMutating()).toBe(1));

    const create = screen.getByRole('button', { name: 'Create' });
    const back = screen.getByRole('button', { name: 'Back' });
    expect(create).toBeDisabled();
    expect(back).toBeDisabled();
    await user.click(create);
    await user.click(back);
    expect(run).toHaveBeenCalledTimes(1);
    expect(client.isMutating()).toBe(1);

    await act(async () => pending.resolve('product-1'));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('blocks Escape and close requests until the write settles', async () => {
    const pending = deferredWrite();
    vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, client, onClose } = renderDialog();
    await submitWizard(user);
    await waitFor(() => expect(client.isMutating()).toBe(1));

    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(client.isMutating()).toBe(1);

    await act(async () =>
      pending.reject(new AppError({ code: 'DUPLICATE_PRODUCT_NAME' })),
    );
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps an offline-paused write locked until settlement or an external close', async () => {
    const pending = deferredWrite();
    const run = vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    onlineManager.setOnline(false);
    const { user, client, onClose, setExternalOpen } = renderDialog();
    try {
      await submitWizard(user);
      await waitFor(() =>
        expect(client.getMutationCache().getAll()[0]?.state.isPaused).toBe(
          true,
        ),
      );
      expect(run).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      setExternalOpen(false);
      setExternalOpen(true);
      await user.type(
        screen.getByLabelText('Product name'),
        'Offline replacement',
      );
    } finally {
      onlineManager.setOnline(true);
      await act(async () => pending.resolve('product-1'));
      await waitFor(() => expect(client.isMutating()).toBe(0));
    }
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Product name')).toHaveValue(
      'Offline replacement',
    );
  });

  it('retains a refused draft and allows a repaired submission', async () => {
    const first = deferredWrite();
    const repaired = deferredWrite();
    const run = vi
      .spyOn(adapter, 'run')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(repaired.promise);
    const { user, client, onClose } = renderDialog();
    await submitWizard(user);
    await waitFor(() => expect(client.isMutating()).toBe(1));
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () =>
      first.reject(new AppError({ code: 'DUPLICATE_PRODUCT_NAME' })),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'destructive' }),
    );
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    const name = screen.getByLabelText('Product name');
    expect(name).toHaveValue('Audit product pending');
    expect(screen.getByLabelText('Description', { exact: false })).toHaveValue(
      'Original description',
    );
    await user.clear(name);
    await user.type(name, 'Repaired product draft');
    expect(client.isMutating()).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
    await createFromBasics(user);
    await waitFor(() => expect(client.isMutating()).toBe(1));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toMatchObject({
      name: 'Repaired product draft',
      description: 'Original description',
    });
    await act(async () => repaired.resolve('product-2'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer draft when an externally closed submission succeeds late', async () => {
    const pending = deferredWrite();
    vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, client, onClose, setExternalOpen } = renderDialog();
    await submitWizard(user);
    await waitFor(() => expect(client.isMutating()).toBe(1));

    // Parent-driven state changes bypass the dialog's dismissal guard.
    setExternalOpen(false);
    setExternalOpen(true);
    const name = screen.getByLabelText('Product name');
    expect(name).toHaveValue('');
    expect(name).toBeEnabled();
    await user.type(name, 'Newer draft');
    await user.type(
      screen.getByLabelText('Description', { exact: false }),
      'New description',
    );

    await act(async () => pending.resolve('product-1'));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(name).toHaveValue('Newer draft');
    expect(screen.getByLabelText('Description', { exact: false })).toHaveValue(
      'New description',
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('validates a fresh draft only after blur following a successful create', async () => {
    const pending = deferredWrite();
    vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, onClose } = renderDialog();
    await submitWizard(user);
    await act(async () => pending.resolve('product-1'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Reopen product' }));
    const name = screen.getByLabelText('Product name');
    await user.type(name, 'Next product');
    await user.clear(name);
    expect(name).not.toHaveAttribute('aria-invalid', 'true');
    await user.tab();
    await waitFor(() => expect(name).toHaveAttribute('aria-invalid', 'true'));
  });

  it('closes a healthy submission under StrictMode effect replay', async () => {
    const pending = deferredWrite();
    vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, onClose } = renderDialog(true);
    await submitWizard(user);
    await act(async () => pending.resolve('product-1'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'success' }),
    );
  });

  it('closes and resets exactly once after a healthy success', async () => {
    const pending = deferredWrite();
    const run = vi.spyOn(adapter, 'run').mockReturnValue(pending.promise);
    const { user, onClose } = renderDialog();
    await submitWizard(user);
    await act(async () => pending.resolve('product-1'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'success' }),
    );
    await user.click(screen.getByRole('button', { name: 'Reopen product' }));
    expect(screen.getByLabelText('Product name')).toHaveValue('');
    expect(screen.getByLabelText('Description', { exact: false })).toHaveValue(
      '',
    );
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});
