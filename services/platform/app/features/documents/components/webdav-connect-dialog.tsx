'use client';

import { Dialog } from '@tale/ui/dialog/dialog';
import { type RefObject, useRef } from 'react';

import { useT } from '@/lib/i18n/client';

import { WebdavConnectForm } from './webdav-connect-form';

interface WebdavConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  organizationId: string;
  /** What the saved connection holds, for the fields — never the password. */
  defaults?: { baseUrl?: string; username?: string };
  /** `reconnect`: the saved connection no longer works, so the dialog opens
   *  on its password with the address and user name filled in. */
  mode: 'connect' | 'reconnect';
  /** The connection was proven and saved; the dialog closes itself. */
  onConnected?: () => void;
}

/**
 * The compact connect dialog for a WebDAV server: where "Reconnect" lands
 * from the Source cell of a sync that lost its connection, with no picker
 * behind it to resize. The import dialog hosts the same form for the first
 * connection and for a change.
 */
export function WebdavConnectDialog({
  open,
  onOpenChange,
  restoreFocusRef,
  organizationId,
  defaults,
  mode,
  onConnected,
}: WebdavConnectDialogProps) {
  const { t } = useT('documents');
  const passwordRef = useRef<HTMLInputElement>(null);

  const reconnecting = mode === 'reconnect';
  return (
    <Dialog
      restoreFocusRef={restoreFocusRef}
      initialFocusRef={reconnecting ? passwordRef : undefined}
      open={open}
      onOpenChange={onOpenChange}
      title={
        reconnecting
          ? t('webdavSource.reconnect')
          : t('webdavSource.notConnected')
      }
      description={
        reconnecting
          ? t('webdavSource.reconnectDescription')
          : t('webdavSource.notConnectedDescription')
      }
      size="md"
    >
      <WebdavConnectForm
        organizationId={organizationId}
        defaults={defaults}
        passwordRef={passwordRef}
        onConnected={() => {
          onConnected?.();
          onOpenChange(false);
        }}
        onCancel={() => onOpenChange(false)}
      />
    </Dialog>
  );
}
