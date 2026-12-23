'use client';

import { useCallback } from 'react';

import { useT } from '@/lib/i18n/client';

import { WEBDAV_ONE_TIME_MAX_FILES } from '../lib/webdav-source';

/**
 * Words for what a WebDAV server (or the saved connection) refused with.
 * The door answers a server's refusal as `{ success: false, code, error }`;
 * `error` is the backend's English and never reaches a person — the code is
 * worded here, in the person's language, and a code this app does not know
 * yet reads as the generic failure.
 */
export function useWebdavFailureText(): (
  code: string,
  options?: { limit?: number },
) => string {
  const { t } = useT('documents');
  const { t: tCommon } = useT('common');

  return useCallback(
    (code: string, options?: { limit?: number }): string => {
      switch (code) {
        case 'INVALID_URL':
          return t('webdavSource.failure.invalidUrl');
        case 'HOST_REFUSED':
          return t('webdavSource.failure.hostRefused');
        case 'UNAUTHORIZED':
          return t('webdavSource.failure.unauthorized');
        case 'NOT_WEBDAV':
          return t('webdavSource.failure.notWebdav');
        case 'UNREACHABLE':
          return t('webdavSource.failure.unreachable');
        case 'TLS_ERROR':
          return t('webdavSource.failure.tlsError');
        case 'FORBIDDEN':
          return t('webdavSource.failure.forbidden');
        case 'NOT_FOUND':
          return t('webdavSource.failure.notFound');
        case 'LISTING_TOO_LARGE':
          return t('webdavSource.failure.listingTooLarge');
        case 'TOO_MANY_FILES':
          return t('webdavSource.failure.tooManyFiles', {
            max: options?.limit ?? WEBDAV_ONE_TIME_MAX_FILES,
          });
        case 'SERVER_ERROR':
          return t('webdavSource.failure.serverError');
        case 'NOT_CONNECTED':
          return t('webdavSource.failure.notConnected');
        case 'CONNECTION_MOVED':
          return t('webdavSource.failure.connectionMoved');
        case 'SYNC_CONFIG_CONFLICT':
          return t('webdavSource.failure.syncConflict');
        default:
          return tCommon('errors.generic');
      }
    },
    [t, tCommon],
  );
}
