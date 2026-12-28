// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import type { WebdavImportAnswer } from '@/app/lib/backend/contract/webdav-source';
import { AppError } from '@/lib/shared/errors/app-error';

import {
  needsReconnect,
  readWebdavImportAnswer,
  retryWebdavListing,
  webdavAccountLabel,
  WebdavFailureError,
} from './webdav-source';

const none = {
  results: [] as WebdavImportAnswer['results'],
  totalFiles: 0,
  successCount: 0,
  failedCount: 0,
  skippedCount: 0,
};

const imported = (fileName: string) => ({
  fileId: fileName,
  fileName,
  status: 'success' as const,
});

describe('needsReconnect', () => {
  it.each([
    [{ code: 'NOT_CONNECTED' }, true],
    [{ code: 'UNAUTHORIZED' }, true],
    [{ code: 'UNREACHABLE', needsReauth: true }, true],
    [{ code: 'UNREACHABLE' }, false],
    [{ code: 'HOST_REFUSED' }, false],
    [{ code: 'TLS_ERROR', needsReauth: false }, false],
  ])('reads %j as %s', (failure, expected) => {
    expect(needsReconnect(failure)).toBe(expected);
  });
});

describe('readWebdavImportAnswer', () => {
  // A sync import answers only that the sync was registered: nothing was read
  // yet, so it is not "completed" however its counts read.
  it('reads a registered sync as queued, never as completed', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: true,
      totalFiles: 2,
      successCount: 2,
      queued: 2,
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'syncQueued',
      queued: 2,
    });
  });

  it('counts a one-time import with the files an earlier one brought in', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: true,
      results: [imported('a.pdf'), imported('b.pdf')],
      totalFiles: 3,
      successCount: 2,
      skippedCount: 1,
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'completed',
      imported: 3,
      total: 3,
    });
  });

  it('says so when the picked folders held no file', () => {
    expect(readWebdavImportAnswer({ ...none, success: true })).toEqual({
      kind: 'empty',
    });
  });

  it.each([
    ['NOT_CONNECTED', true],
    ['UNAUTHORIZED', true],
    ['UNREACHABLE', true],
  ])(
    'sends a request refused as %s (needsReauth %s) back to the connect form',
    (code, needsReauth) => {
      const answer: WebdavImportAnswer = {
        ...none,
        totalFiles: 1,
        success: false,
        code,
        error: 'The WebDAV server is not connected.',
        needsReauth,
      };
      expect(readWebdavImportAnswer(answer)).toEqual({
        kind: 'reconnect',
        interruption: undefined,
      });
    },
  );

  it.each([
    'TOO_MANY_FILES',
    'UNREACHABLE',
    'CONNECTION_MOVED',
    'TLS_ERROR',
    'SYNC_CONFIG_CONFLICT',
  ])(
    'keeps the code of a request refused as %s, for the screen to word',
    (code) => {
      const answer: WebdavImportAnswer = {
        ...none,
        success: false,
        code,
        error: 'English for the log',
      };
      expect(readWebdavImportAnswer(answer)).toEqual({
        kind: 'refused',
        code,
      });
    },
  );

  // A connection that ended part-way answers with its code beside the
  // sentence, and the files before it still count.
  it.each([
    ['NOT_CONNECTED', 'The WebDAV server is not connected.'],
    ['UNAUTHORIZED', 'The server refused the saved password.'],
  ])('reads a connection that ended during the import (%s)', (code, error) => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      results: [imported('a.pdf')],
      totalFiles: 4,
      successCount: 1,
      code,
      needsReauth: true,
      error,
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'reconnect',
      interruption: { imported: 1, total: 4 },
    });
  });

  it('counts the files an earlier import already brought in as done', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      results: [imported('a.pdf'), imported('b.pdf')],
      totalFiles: 5,
      successCount: 1,
      skippedCount: 1,
      code: 'NOT_CONNECTED',
      needsReauth: true,
      error: 'ended',
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'reconnect',
      interruption: { imported: 2, total: 5 },
    });
  });

  it('does not take the English sentence for the signal: no code, no interruption', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      results: [imported('a.pdf')],
      totalFiles: 4,
      successCount: 1,
      error: 'Connect it again from Documents.',
    };
    expect(readWebdavImportAnswer(answer).kind).toBe('partial');
  });

  it('keeps the cap a one-time refusal names, for the screen to word', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      code: 'TOO_MANY_FILES',
      limit: 500,
      error: 'English for the log',
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'refused',
      code: 'TOO_MANY_FILES',
      limit: 500,
    });
  });

  it('does not read a file that failed as a connection that ended', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      results: [
        imported('a.pdf'),
        {
          fileId: 'b',
          fileName: 'b.pdf',
          status: 'error',
          error: 'HTTP 500',
        },
      ],
      totalFiles: 2,
      successCount: 1,
      failedCount: 1,
    };
    expect(readWebdavImportAnswer(answer)).toEqual({
      kind: 'partial',
      imported: 1,
      total: 2,
      failure: undefined,
    });
  });

  it('names the first failed file when its failure has words to show', () => {
    const answer: WebdavImportAnswer = {
      ...none,
      success: false,
      results: [
        {
          fileId: 'b',
          fileName: 'b.pdf',
          status: 'error',
          error: 'HTTP 413',
          reason: { code: 'FILE_TOO_LARGE', message: 'Over the 512 MiB limit' },
        },
      ],
      totalFiles: 1,
      failedCount: 1,
    };
    expect(readWebdavImportAnswer(answer)).toMatchObject({
      kind: 'failed',
      total: 1,
      failure: { name: 'b.pdf' },
    });
  });
});

describe('retryWebdavListing', () => {
  const refusal = (code: string) =>
    new WebdavFailureError({ code, error: 'English for the log' });

  // A retry asks the server again, and the door charges its rate limit for
  // each: only an answer a retry can change is asked twice more.
  it.each(['UNREACHABLE', 'SERVER_ERROR'])('retries %s up to twice', (code) => {
    expect(retryWebdavListing(0, refusal(code))).toBe(true);
    expect(retryWebdavListing(1, refusal(code))).toBe(true);
    expect(retryWebdavListing(2, refusal(code))).toBe(false);
  });

  it.each([
    'UNAUTHORIZED',
    'NOT_CONNECTED',
    'HOST_REFUSED',
    'TLS_ERROR',
    'NOT_WEBDAV',
    'NOT_FOUND',
    'FORBIDDEN',
    'LISTING_TOO_LARGE',
    'CONNECTION_MOVED',
  ])('never retries %s', (code) => {
    expect(retryWebdavListing(0, refusal(code))).toBe(false);
  });

  it('retries a fault of the transport, not a refusal of the door', () => {
    expect(retryWebdavListing(0, new TypeError('Failed to fetch'))).toBe(true);
    expect(
      retryWebdavListing(0, new AppError({ code: 'FORBIDDEN', message: 'No' })),
    ).toBe(false);
  });
});

describe('WebdavFailureError', () => {
  it('keeps the code and the reconnect flag, and the English for the log', () => {
    const error = new WebdavFailureError({
      code: 'UNAUTHORIZED',
      error: 'The server refused the password.',
      needsReauth: true,
    });
    expect(error).toMatchObject({
      code: 'UNAUTHORIZED',
      needsReauth: true,
      message: 'The server refused the password.',
    });
    expect(
      new WebdavFailureError({ code: 'NOT_FOUND', error: 'gone' }).needsReauth,
    ).toBe(false);
  });
});

describe('webdavAccountLabel', () => {
  it('reads the label the door saved', () => {
    expect(
      webdavAccountLabel({ accountLabel: 'ada@nas.example.com:5006' }),
    ).toBe('ada@nas.example.com:5006');
  });

  it('falls back to the user name at the host of the saved address', () => {
    expect(
      webdavAccountLabel({
        username: 'ada',
        baseUrl: 'https://nas.example.com:5006/dav',
      }),
    ).toBe('ada@nas.example.com:5006');
  });

  it('has no label for a connection that holds neither', () => {
    expect(webdavAccountLabel({})).toBeUndefined();
    expect(webdavAccountLabel({ username: 'ada' })).toBeUndefined();
  });
});
