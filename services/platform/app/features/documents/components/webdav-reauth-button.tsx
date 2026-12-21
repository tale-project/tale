'use client';

import { Button } from '@tale/ui/button';
import { toast } from '@tale/ui/use-toast';
import { RefreshCw } from 'lucide-react';
import { useRef, useState } from 'react';

import { useOrganizationId } from '@/app/hooks/use-organization-id';
import { useT } from '@/lib/i18n/client';

import { useWebdavConnection } from '../hooks/queries';
import { WebdavConnectDialog } from './webdav-connect-dialog';

interface WebdavReauthButtonProps {
  className?: string;
}

/**
 * Starts the reconnect of a WebDAV server: the Source cell's way back for a
 * sync whose connection stopped working. There is no consent page to send
 * the person to, as for Microsoft 365 and Google Drive — the connection is an
 * address, a user name and a password — so the button opens the connect
 * dialog on top of the failure's own, with the saved address and user name
 * filled in.
 */
export function WebdavReauthButton({ className }: WebdavReauthButtonProps) {
  const { t } = useT('documents');
  const organizationId = useOrganizationId();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Read before the click, so the dialog opens on its fields filled in. Held
  // back while it loads; a read that failed leaves them for the person to
  // type.
  const connection = useWebdavConnection(
    organizationId ?? '',
    organizationId !== undefined,
  );

  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        variant="destructive"
        className={className}
        disabled={organizationId === undefined || connection.isLoading}
        onClick={() => setOpen(true)}
      >
        <RefreshCw className="mr-2 size-4" aria-hidden="true" />
        {t('webdavSource.reconnect')}
      </Button>
      {open && organizationId !== undefined && (
        <WebdavConnectDialog
          restoreFocusRef={buttonRef}
          open={open}
          onOpenChange={setOpen}
          organizationId={organizationId}
          defaults={connection.data}
          mode="reconnect"
          onConnected={() =>
            // The failure stays on the row until the next run proves the
            // connection: say so, or the red mark reads as a failed attempt.
            toast({
              title: t('webdavSource.reconnected'),
              description: t('webdavSource.reconnectedDescription'),
              variant: 'success',
            })
          }
        />
      )}
    </>
  );
}
