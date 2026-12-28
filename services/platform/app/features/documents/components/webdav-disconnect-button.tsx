'use client';

import { Button } from '@tale/ui/button';
import { ConfirmDialog } from '@tale/ui/dialog/confirm-dialog';
import { toast } from '@tale/ui/use-toast';
import { useCallback, useRef, useState } from 'react';

import { failureDetail } from '@/app/lib/backend/adapters';
import { useT } from '@/lib/i18n/client';

import { useDisconnectWebdav } from '../hooks/mutations';

interface WebdavDisconnectButtonProps {
  organizationId: string;
  className?: string;
  /** The connection is gone; the import dialog turns to its connect form. */
  onDisconnected?: () => void;
}

/**
 * Drops the signed-in member's WebDAV connection — after asking, because
 * every sync that runs under it stops until a connection is made again. What
 * is already imported stays. A failure keeps the connection and says why.
 */
export function WebdavDisconnectButton({
  organizationId,
  className,
  onDisconnected,
}: WebdavDisconnectButtonProps) {
  const { t } = useT('documents');
  const { t: tCommon } = useT('common');
  const [confirming, setConfirming] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The failure toast below says why the connection stayed.
  const { mutateAsync: disconnect, isPending } = useDisconnectWebdav();

  const handleConfirm = useCallback(() => {
    if (isPending) return;
    // Reported from the call itself, not from `mutate`'s callbacks, which are
    // dropped when the caller unmounts mid-request: one failure, one toast.
    void disconnect({ organizationId }).then(
      () => {
        setConfirming(false);
        onDisconnected?.();
      },
      (error: unknown) => {
        console.error('Failed to disconnect the WebDAV server:', error);
        toast({
          title: t('webdavSource.disconnectFailed'),
          description: failureDetail(error) ?? tCommon('errors.generic'),
          variant: 'destructive',
        });
      },
    );
  }, [isPending, disconnect, organizationId, onDisconnected, t, tCommon]);

  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        variant="ghost"
        size="sm"
        className={className}
        onClick={() => setConfirming(true)}
      >
        {t('webdavSource.disconnect')}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        variant="destructive"
        title={t('webdavSource.disconnectTitle')}
        description={t('webdavSource.disconnectDescription')}
        confirmText={t('webdavSource.disconnect')}
        isLoading={isPending}
        onConfirm={handleConfirm}
        restoreFocusRef={buttonRef}
      />
    </>
  );
}
