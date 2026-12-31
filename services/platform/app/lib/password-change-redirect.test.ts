// @vitest-environment jsdom
import { muteErrorToasts, toast, useToast } from '@tale/ui/use-toast';
import { QueryClient } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backendFetch } from '@/app/lib/backend/api-client';
import { authClient } from '@/lib/auth-client';
import { onPasswordChangeRequired } from '@/lib/password-change-signal';

import { installPasswordChangeRedirect } from './password-change-redirect';

/**
 * Whichever request the server refuses with `PASSWORD_CHANGE_REQUIRED`, one
 * place takes the tab to the screen that changes the password, and no error
 * toast talks over it.
 */

const REFUSAL = {
  error: 'PASSWORD_CHANGE_REQUIRED',
  code: 'PASSWORD_CHANGE_REQUIRED',
  message: 'Your password must be changed before you can continue',
  data: { reason: 'admin_set' },
};
const EXPIRED = {
  expired: true,
  reason: 'admin_set',
  hasCredential: true,
  daysUntilExpiry: 0,
  rotationEnabled: false,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request is refused, but the status the redirect asks for. */
function refusing(status: () => Response) {
  const paths: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url, window.location.origin).pathname;
    paths.push(path);
    return path === '/api/app/users/password-expiry'
      ? status()
      : json(403, REFUSAL);
  });
  return paths;
}

const refused = () =>
  backendFetch('/tasks', { orgId: 'org-1' }).catch(() => {});

let uninstall: (() => void) | undefined;
let isOpen = false;
const open = vi.fn();

function install() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  uninstall = installPasswordChangeRedirect({
    queryClient,
    isOpen: () => isOpen,
    open,
  });
  return queryClient;
}

/** The redirect lets go a task after it has decided. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  window.__ENV__ = { BASE_PATH: '' };
  window.history.replaceState({}, '', '/dashboard/org-1/tasks');
  isOpen = false;
  open.mockClear();
});
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.restoreAllMocks();
  delete window.__ENV__;
});

describe('the password-change redirect', () => {
  it('opens the screen once for a page of refused requests', async () => {
    const paths = refusing(() => json(200, EXPIRED));
    install();
    await Promise.all([refused(), refused(), refused()]);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledWith('org-1');
    await settled();
    expect(open).toHaveBeenCalledTimes(1);
    expect(paths.filter((path) => path.endsWith('password-expiry'))).toEqual([
      '/api/app/users/password-expiry',
    ]);
  });

  it('opens it without an organization outside the dashboard', async () => {
    window.history.replaceState({}, '', '/dashboard');
    refusing(() => json(200, EXPIRED));
    install();
    await refused();
    await waitFor(() => expect(open).toHaveBeenCalledWith(undefined));
  });

  it('stays when the password has been changed meanwhile', async () => {
    refusing(() => json(200, { ...EXPIRED, expired: false, reason: null }));
    install();
    await refused();
    await settled();
    expect(open).not.toHaveBeenCalled();
  });

  it('still opens it when the status cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    refusing(() => json(400, { error: 'NOPE' }));
    install();
    await refused();
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  });

  it('does nothing while the screen is open', async () => {
    isOpen = true;
    const paths = refusing(() => json(200, EXPIRED));
    install();
    await refused();
    await settled();
    expect(open).not.toHaveBeenCalled();
    expect(paths).toEqual(['/api/app/tasks']);
  });

  it('drops the refused surface’s error toast, and only then', async () => {
    refusing(() => json(200, EXPIRED));
    install();
    const { result } = renderHook(() => useToast());
    await act(async () => {
      await refused();
      toast({ title: 'Loading tasks failed', variant: 'destructive' });
      await settled();
    });
    expect(result.current.toasts).toEqual([]);
    act(() => {
      toast({ title: 'A later failure', variant: 'destructive' });
    });
    expect(result.current.toasts.map((shown) => shown.title)).toEqual([
      'A later failure',
    ]);
  });
});

describe('the signal', () => {
  /** The client took `fetch` as it was made, before a test replaces it. */
  const createKey = () =>
    authClient.apiKey.create({
      name: 'laptop',
      fetchOptions: { customFetchImpl: (input, init) => fetch(input, init) },
    });

  it('is raised by the auth client’s refusals too', async () => {
    refusing(() => json(200, EXPIRED));
    const heard = vi.fn();
    const stop = onPasswordChangeRequired(heard);
    await createKey();
    stop();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('is raised by no other refusal', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      json(403, { error: 'RBAC_FORBIDDEN' }),
    );
    const heard = vi.fn();
    const stop = onPasswordChangeRequired(heard);
    await refused();
    await createKey();
    stop();
    expect(heard).not.toHaveBeenCalled();
  });
});

it('muting error toasts keeps every other toast and is released once', () => {
  const { result } = renderHook(() => useToast());
  const release = muteErrorToasts();
  const other = muteErrorToasts();
  release();
  release();
  act(() => {
    toast({ title: 'Saved', variant: 'success' });
    toast({ title: 'Failed', variant: 'destructive' });
  });
  expect(result.current.toasts.map((shown) => shown.title)).toEqual(['Saved']);
  other();
});
