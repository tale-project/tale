'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { SavedBackupCodesDialog } from './saved-backup-codes-dialog';

interface BackupCodesContextValue {
  showBackupCodes: (codes: string[]) => void;
  returnTargetRef: (node: HTMLElement | null) => void;
}

const BackupCodesContext = createContext<BackupCodesContextValue | null>(null);

/**
 * Hosts the "just-enrolled / just-regenerated backup codes" dialog at the
 * root of the app.
 *
 * Why root-level: the codes arrive the moment enrolment succeeds, which is
 * also the moment the two-factor status flips and `TwoFactorSection` swaps
 * its not-enrolled state for the enrolled one — unmounting the component
 * that asked to show them — and a layout error boundary's retry remounts
 * the whole settings page. If the dialog state lived inside that tree, the
 * backup codes would be wiped before the user sees them. Owning the state
 * above the dashboard keeps the dialog on screen throughout the transition.
 *
 * For the same reason the dialog cannot return the focus to what had it when
 * it opened: that is the password or code prompt, closing under it. The
 * section names the return target instead (`useBackupCodesReturnRef`).
 */
export function BackupCodesDialogProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [codes, setCodes] = useState<string[] | null>(null);
  const showBackupCodes = useCallback((next: string[]) => setCodes(next), []);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const heldFocus = useRef(false);
  // `Button` hands a ref its node and later `null`, never running a cleanup.
  const returnTargetRef = useCallback((node: HTMLElement | null) => {
    const previous = returnFocusRef.current;
    returnFocusRef.current = node;
    if (node === null) {
      heldFocus.current =
        previous !== null && document.activeElement === previous;
      // Only a successor mounted in the same commit inherits the focus.
      queueMicrotask(() => {
        heldFocus.current = false;
      });
      return;
    }
    // The status can arrive after the dialog closed: the focused "Enable"
    // button then gives way to its successor, which takes the focus over.
    if (heldFocus.current && document.activeElement === document.body) {
      node.focus();
    }
  }, []);
  const value = useMemo(
    () => ({ showBackupCodes, returnTargetRef }),
    [showBackupCodes, returnTargetRef],
  );

  return (
    <BackupCodesContext.Provider value={value}>
      {children}
      {codes !== null && (
        <SavedBackupCodesDialog
          backupCodes={codes}
          restoreFocusRef={returnFocusRef}
          onClose={() => setCodes(null)}
        />
      )}
    </BackupCodesContext.Provider>
  );
}

function useBackupCodesContext(): BackupCodesContextValue {
  const ctx = useContext(BackupCodesContext);
  if (!ctx) {
    throw new Error(
      'Backup codes hooks must be used within BackupCodesDialogProvider',
    );
  }
  return ctx;
}

export function useShowBackupCodes(): BackupCodesContextValue['showBackupCodes'] {
  return useBackupCodesContext().showBackupCodes;
}

/** Ref for the control focus returns to once the codes dialog closes. */
export function useBackupCodesReturnRef(): BackupCodesContextValue['returnTargetRef'] {
  return useBackupCodesContext().returnTargetRef;
}
