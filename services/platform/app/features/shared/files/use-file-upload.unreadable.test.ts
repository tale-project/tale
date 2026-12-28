// @vitest-environment jsdom
import { toast } from '@tale/ui/use-toast';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useFileUpload } from './use-file-upload';

// A picked file the browser can no longer read (moved or deleted since it was
// picked) rejects its first read with a `NotFoundError`. That used to reject
// the whole upload: nothing was said, and the files after it were dropped.

const generateBlobUpload = vi
  .fn()
  .mockResolvedValue({ url: '/api/app/files/upload', method: 'POST' });
const saveFileMetadata = vi.fn().mockResolvedValue(undefined);

vi.mock('@/app/hooks/use-backend-action', () => ({
  useBackendAction: () => ({ mutateAsync: generateBlobUpload }),
}));

vi.mock('@/app/hooks/use-backend-mutation', () => ({
  useBackendMutation: () => ({ mutateAsync: saveFileMetadata }),
}));

vi.mock('@/app/features/settings/governance/hooks/queries', () => ({
  useUploadPolicy: () => ({
    policyEnabled: false,
    maxFileSize: 100 * 1024 * 1024,
    allowedTypes: [],
    blockedExtensions: [],
    allowedExtensions: [],
  }),
}));

vi.mock('@tale/ui/use-toast', () => ({ toast: vi.fn() }));

vi.mock('@tale/ui/i18n/client', () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('@/lib/shared/file-types', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/shared/file-types')>();
  return {
    ...actual,
    detectMediaMime: vi.fn(async (file: File) => {
      if (file.name === 'gone.txt') {
        throw new DOMException(
          'A requested file or directory could not be found at the time an operation was processed.',
          'NotFoundError',
        );
      }
      return null;
    }),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useFileUpload with an unreadable file', () => {
  it('names it and still uploads the other files', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ storageId: 'file-1' })),
    );
    const { result } = renderHook(() =>
      useFileUpload({ organizationId: 'org-1' }),
    );

    await act(async () => {
      await result.current.uploadFiles([
        new File(['x'], 'gone.txt', { type: 'text/plain' }),
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      ]);
    });

    expect(result.current.attachments.map((a) => a.fileName)).toEqual([
      'notes.txt',
    ]);
    expect(vi.mocked(toast)).toHaveBeenCalledWith({
      title: 'fileUnreadable:{"names":"gone.txt"}',
      variant: 'destructive',
    });
  });
});
