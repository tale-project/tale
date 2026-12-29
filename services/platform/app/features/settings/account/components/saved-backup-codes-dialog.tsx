'use client';

import { Card } from '@tale/ui/card';
import { ConfirmDialog } from '@tale/ui/dialog/confirm-dialog';
import { Grid, Stack } from '@tale/ui/layout';
import { Text } from '@tale/ui/text';
import type { RefObject } from 'react';

import { useT } from '@/lib/i18n/client';

import { downloadBackupCodes } from '../lib/download-backup-codes';

interface SavedBackupCodesDialogProps {
  backupCodes: string[];
  onClose: () => void;
  restoreFocusRef: RefObject<HTMLElement | null>;
}

export function SavedBackupCodesDialog({
  backupCodes,
  onClose,
  restoreFocusRef,
}: SavedBackupCodesDialogProps) {
  const { t } = useT('twoFactor');
  return (
    <ConfirmDialog
      open
      restoreFocusRef={restoreFocusRef}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={t('backupCodes.title')}
      description={t('backupCodes.warningOnce')}
      confirmText={t('backupCodes.downloadButton')}
      cancelText={t('backupCodes.doneButton')}
      onConfirm={() => downloadBackupCodes(backupCodes)}
    >
      <Stack gap={2} className="pt-2">
        <Text variant="muted" className="text-sm">
          {t('backupCodes.description')}
        </Text>
        <Card padding="sm" className="bg-muted font-mono text-sm">
          <Grid as="ul" cols={2} gap={2}>
            {backupCodes.map((code) => (
              <li key={code}>{code}</li>
            ))}
          </Grid>
        </Card>
      </Stack>
    </ConfirmDialog>
  );
}
