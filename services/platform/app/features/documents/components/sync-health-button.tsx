'use client';

import { Button } from '@tale/ui/button';
import { ViewDialog } from '@tale/ui/dialog/view-dialog';
import { Stack } from '@tale/ui/layout';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { type ReactNode, useState } from 'react';

import { useCurrentUser } from '@/app/hooks/use-current-user';
import { useT } from '@/lib/i18n/client';
import type { DocumentSyncHealth } from '@/types/documents';

import { GoogleReauthButton } from './google-reauth-button';
import { MicrosoftReauthButton } from './microsoft-reauth-button';
import { WebdavReauthButton } from './webdav-reauth-button';

interface SyncHealthButtonProps {
  health: DocumentSyncHealth;
  /** The synced item's display name (the folder, or the picked file). */
  itemName: string;
  /** The sync is a project's (the Files tab says how it is doing): a new sync
   * import cannot take it over, so no sentence offers one. */
  ofProject?: boolean;
  /** The Source cell's mark — the vendor logo plus the failure glyph. */
  children: ReactNode;
}

/** The vendor as the copy names it — the engines' `displayName`. */
const PROVIDER_LABEL: Record<DocumentSyncHealth['provider'], string> = {
  onedrive: 'OneDrive',
  google_drive: 'Google Drive',
  webdav_remote: 'WebDAV server',
};

/**
 * The Source cell of a synced row whose sync stopped working: the mark turns
 * into a button that opens the reason and the way back, named by what is
 * wrong and tipped with what to do. A dead grant names the member whose
 * account the sync runs under — the one person who can reconnect it — and
 * hands that member the reconnect button; everyone else learns whom to ask,
 * or that a fresh sync import takes the sync over. A project's sync that went
 * through but left some files out is marked too, and its dialog says how many
 * and why: nothing to reconnect, and the rest of the files are in. Renders
 * nothing for a healthy sync (the plain source mark stands), nor for a
 * library sync that left files out, which the library does not mark.
 */
export function SyncHealthButton({
  health,
  itemName,
  ofProject = false,
  children,
}: SyncHealthButtonProps) {
  const { t } = useT('documents');
  const { formatDate } = useFormatDate();
  const { data: currentUser } = useCurrentUser();
  const [open, setOpen] = useState(false);

  if (health.status === 'healthy') return null;
  const leftOut = health.status === 'partial';
  if (leftOut && !ofProject) return null;

  const provider = PROVIDER_LABEL[health.provider];
  // A WebDAV server is a noun phrase, not a name like the drives: its
  // sentences name the connection themselves, so each language can decline it.
  const isWebdav = health.provider === 'webdav_remote';
  const isOwner = currentUser?.userId === health.ownerUserId;
  const words = leftOut
    ? {
        label: t('syncHealth.badge.partial'),
        title: t('syncHealth.dialog.partialTitle'),
        description: t('syncHealth.dialog.partialDescription', {
          name: itemName,
          count: health.filesFailed ?? 0,
        }),
        details: t('syncHealth.dialog.partialDetails'),
      }
    : health.needsReauth
      ? {
          label: t('syncHealth.badge.needsReauth'),
          title: isWebdav
            ? t('syncHealth.dialog.needsReauthTitleWebdav')
            : t('syncHealth.dialog.needsReauthTitle', { provider }),
          description: isWebdav
            ? t('syncHealth.dialog.needsReauthDescriptionWebdav', {
                name: itemName,
              })
            : t('syncHealth.dialog.needsReauthDescription', {
                provider,
                name: itemName,
              }),
          details: t('syncHealth.dialog.errorDetails'),
        }
      : {
          label: t('syncHealth.badge.failed'),
          title: t('syncHealth.dialog.failedTitle'),
          // A project's sync has no screen that stops it and its folder may be
          // gone for good, so its notice never promises to clear itself.
          description: t(
            ofProject
              ? 'syncHealth.dialog.failedDescriptionProject'
              : 'syncHealth.dialog.failedDescription',
            { name: itemName },
          ),
          details: t('syncHealth.dialog.errorDetails'),
        };
  const { label, title, description } = words;

  return (
    <>
      <Button
        variant="ghost"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        aria-label={title}
        tooltip={label}
        // A row of marks, not a toolbar of buttons: the box hugs the mark and
        // the negative margin keeps it on the column's left edge, while `h-6`
        // holds the 24px target every pressable element owes a pointer.
        className="focus-visible:ring-border-strong -mx-1 h-6 gap-1 rounded-md px-1"
      >
        {children}
      </Button>
      <ViewDialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={description}
      >
        <Stack gap={3} className="mt-4">
          {health.errorSince !== undefined && (
            <Text>
              {t('syncHealth.dialog.failingSince', {
                time: formatDate(new Date(health.errorSince), 'long'),
              })}
            </Text>
          )}
          <Text variant="muted">
            {health.ownerName !== undefined
              ? t('syncHealth.dialog.syncedBy', { ownerName: health.ownerName })
              : t('syncHealth.dialog.syncedByUnknown')}
          </Text>
          {health.needsReauth ? (
            isOwner ? (
              <Stack gap={2}>
                <Text>
                  {isWebdav
                    ? t('syncHealth.dialog.ownerNextStepWebdav')
                    : t('syncHealth.dialog.ownerNextStep')}
                </Text>
                <div>
                  {health.provider === 'onedrive' ? (
                    <MicrosoftReauthButton error="RefreshTokenError" />
                  ) : isWebdav ? (
                    <WebdavReauthButton />
                  ) : (
                    <GoogleReauthButton error="RefreshTokenError" />
                  )}
                </div>
              </Stack>
            ) : (
              <Text>
                {health.ownerName !== undefined
                  ? t(
                      ofProject
                        ? 'syncHealth.dialog.otherNextStepProject'
                        : 'syncHealth.dialog.otherNextStep',
                      { ownerName: health.ownerName },
                    )
                  : t(
                      ofProject
                        ? 'syncHealth.dialog.otherNextStepProjectUnknown'
                        : 'syncHealth.dialog.otherNextStepUnknown',
                    )}
              </Text>
            )
          ) : (
            health.errorMessage !== undefined && (
              <div>
                <Text variant="label" className="mb-2">
                  {words.details}
                </Text>
                <pre className="bg-muted max-h-[200px] overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap">
                  {health.errorMessage}
                </pre>
              </div>
            )
          )}
        </Stack>
      </ViewDialog>
    </>
  );
}
