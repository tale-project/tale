import { useBackendAction } from '@/app/hooks/use-backend-action';

// The status badge and the row menu toast a failed retry themselves, with
// the reason; the default toast would report it a second time.
export function useRetryRagIndexing() {
  return useBackendAction('documents/actions:retryRagIndexing', {
    errorToast: false,
  });
}

// The import dialogs report a failed import in their own toast, under the
// import's title; the hook's default toast would report the same failure a
// second time.
export function useImportOneDriveFiles() {
  return useBackendAction('onedrive/actions:importFiles', {
    errorToast: false,
  });
}

export function useImportGoogleDriveFiles() {
  return useBackendAction('google_drive/actions:importFiles', {
    errorToast: false,
  });
}

// The connect form words a refused connection (and a refusal the door threw)
// itself, inline; the import dialog reports a failed import in its own toast.
// The hook's default toast would report either one a second time.
export function useSaveWebdavConnection() {
  return useBackendAction('webdav_source/actions:saveConnection', {
    errorToast: false,
    // The call's variables hold the password the person typed: react-query
    // keeps them for five minutes after the form is gone, unless asked not to.
    gcTime: 0,
  });
}

export function useImportWebdavFiles() {
  return useBackendAction('webdav_source/actions:importFiles', {
    errorToast: false,
  });
}
