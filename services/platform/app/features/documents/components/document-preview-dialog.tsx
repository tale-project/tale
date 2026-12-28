'use client';

import { ActionRow } from '@tale/ui/action-row';
import { Button } from '@tale/ui/button';
import { cn } from '@tale/ui/cn';
import { Dialog } from '@tale/ui/dialog/dialog';
import { DocumentIcon } from '@tale/ui/document-icon';
import { useLocale } from '@tale/ui/i18n/locale-provider';
import { IconButton } from '@tale/ui/icon-button';
import { HStack, Row, Stack } from '@tale/ui/layout';
import { Separator } from '@tale/ui/separator';
import { SkeletonBox } from '@tale/ui/skeleton';
import { Skeletonize } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { useToast } from '@tale/ui/use-toast';
import { Download, X, Loader2 } from 'lucide-react';
import { type RefObject, useMemo, useState } from 'react';

import { useLegalHoldByTarget } from '@/app/features/settings/governance/hooks/queries';
import { LegalHoldBadge } from '@/app/features/settings/governance/legal-hold/legal-hold-badge';
import { useTeamNames } from '@/app/features/settings/teams/hooks/queries';
import { useFileUrl } from '@/app/features/shared/files/use-file-url';
import { useOrganizationId } from '@/app/hooks/use-organization-id';
import { useT } from '@/lib/i18n/client';
import { documentIconExtension } from '@/lib/shared/file-types';
import { formatBytes } from '@/lib/utils/format/number';

import type { Document } from '../hooks/queries';
import { useDocument } from '../hooks/queries';
import { useDocumentSource } from '../hooks/use-document-source';
import { DocumentPreview } from './document-preview';
import { DocumentSourceMark } from './document-source-icon';
import { PreviewPaneSkeleton } from './preview-pane';
import { RagStatusBadge } from './rag-status-badge';

interface DocumentPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId?: string;
  /** Convex storage ID — used when documentId is not available (e.g. citation source cards). */
  fileId?: string;
  fileName?: string;
  /** Where focus returns if the opener is gone when the preview closes. */
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

/** The store's answers to a link that ran out: a new one may still work. */
const EXPIRED_LINK_STATUSES: ReadonlySet<number> = new Set([401, 403, 410]);

function SidebarRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Text as="span" variant="label-sm" className="text-muted-foreground">
        {label}
      </Text>
      <div className="text-foreground text-sm leading-snug">{children}</div>
    </div>
  );
}

function SidebarSection({ children }: { children: React.ReactNode }) {
  return <div className="px-5 py-4">{children}</div>;
}

function DetailsSidebar({
  doc,
  loading,
}: {
  /** Undefined while the metadata is still loading; rows render masked. */
  doc?: Document;
  loading?: boolean;
}) {
  const { t } = useT('documents');
  const { formatDate } = useFormatDate();
  const { nameOf: teamNameOf } = useTeamNames();
  const organizationId = useOrganizationId();
  const { data: legalHold } = useLegalHoldByTarget({
    organizationId: organizationId ?? undefined,
    targetType: 'document',
    targetId: doc?.id,
  });

  // The directory names every team of the organization, so a document
  // shared with a team the viewer is not in still shows that team's name.
  const teamNames = useMemo(
    () =>
      (doc?.teamIds ?? [])
        .map((id: string) => teamNameOf(id))
        .filter((name): name is string => name !== undefined),
    [doc?.teamIds, teamNameOf],
  );

  // The same map the Source column reads, so the two never name one
  // provenance differently — or print its internal slug.
  const source = useDocumentSource(doc?.sourceProvider, doc?.sourceMode);

  const modifiedDate = useMemo(() => {
    if (!doc?.lastModified) return undefined;
    return formatDate(new Date(doc.lastModified), 'short');
  }, [doc?.lastModified, formatDate]);

  const hasProvenance =
    teamNames.length > 0 ||
    Boolean(doc?.createdByName) ||
    Boolean(modifiedDate);

  return (
    <Skeletonize
      loading={loading ?? false}
      label={t('preview.sidebar.document')}
      className="bg-background border-border flex min-w-0 shrink-0 flex-col border-t md:h-full md:min-h-0 md:overflow-y-auto"
    >
      <aside
        aria-label={t('preview.sidebar.document')}
        className="flex flex-col"
      >
        <SidebarSection>
          <Stack gap={3}>
            <SidebarRow label={t('preview.sidebar.source')}>
              <SkeletonBox>
                {source ? (
                  <HStack gap={2} className="items-center">
                    <span
                      aria-hidden
                      className="inline-flex items-center gap-1"
                    >
                      <DocumentSourceMark source={source} />
                    </span>
                    <span>{source.label}</span>
                  </HStack>
                ) : (
                  '—'
                )}
              </SkeletonBox>
            </SidebarRow>
          </Stack>
        </SidebarSection>

        <Separator />

        <SidebarSection>
          <Stack gap={3}>
            <SidebarRow label={t('preview.sidebar.ragStatus')}>
              <HStack gap={2} className="flex-wrap items-center">
                <SkeletonBox>
                  <RagStatusBadge
                    status={doc?.ragStatus}
                    indexedAt={doc?.ragIndexedAt}
                    error={doc?.ragError}
                    errorCode={doc?.ragErrorCode}
                    documentId={doc?.id}
                  />
                </SkeletonBox>
                <LegalHoldBadge hold={legalHold} />
              </HStack>
            </SidebarRow>

            {doc?.scannedPagesDetected != null &&
              doc.scannedPagesDetected > 0 && (
                <SidebarRow label={t('preview.sidebar.imagePages')}>
                  {String(doc.scannedPagesDetected)}
                  {doc.ragStatus === 'completed' && doc.ocrApplied != null && (
                    <Text variant="label-sm" className="text-muted-foreground">
                      {doc.ocrApplied
                        ? t('ocr.processingWithOcr')
                        : t('ocr.unavailable')}
                    </Text>
                  )}
                </SidebarRow>
              )}
          </Stack>
        </SidebarSection>

        {hasProvenance && (
          <>
            <Separator />

            <SidebarSection>
              <Stack gap={3}>
                {teamNames.length > 0 && (
                  <SidebarRow label={t('preview.sidebar.teams')}>
                    {teamNames.join(', ')}
                  </SidebarRow>
                )}

                {doc?.createdByName && (
                  <SidebarRow label={t('preview.sidebar.uploadedBy')}>
                    {doc.createdByName}
                  </SidebarRow>
                )}

                {modifiedDate && (
                  <SidebarRow label={t('preview.sidebar.modified')}>
                    {modifiedDate}
                  </SidebarRow>
                )}
              </Stack>
            </SidebarSection>
          </>
        )}
      </aside>
    </Skeletonize>
  );
}

export function DocumentPreviewDialog({
  open,
  onOpenChange,
  documentId,
  fileId,
  fileName,
  restoreFocusRef,
}: DocumentPreviewDialogProps) {
  const { t } = useT('documents');
  const { locale } = useLocale();
  const [isDownloading, setIsDownloading] = useState(false);
  const { toast } = useToast();

  const {
    data: docData,
    isLoading: isLoadingDoc,
    refetch: refetchDocument,
  } = useDocument(open && documentId ? documentId : undefined);
  const doc = docData ?? undefined;

  const {
    data: storageUrl,
    isLoading: isLoadingUrl,
    refetch: refetchFileUrl,
  } = useFileUrl(!documentId && fileId ? fileId : undefined, !open);

  const resolvedUrl = doc?.url ?? storageUrl ?? undefined;
  const isLoading = documentId ? isLoadingDoc : isLoadingUrl;
  const displayName = fileName || doc?.name || t('preview.document');

  /** The dialog can stand open longer than its link lives. */
  const renewUrl = async () =>
    documentId
      ? (await refetchDocument()).data?.url
      : (await refetchFileUrl()).data;

  const handleDownload = async () => {
    if (!resolvedUrl) return;

    try {
      setIsDownloading(true);

      let response = await fetch(resolvedUrl);
      if (EXPIRED_LINK_STATUSES.has(response.status)) {
        const renewedUrl = await renewUrl();
        if (renewedUrl) response = await fetch(renewedUrl);
      }
      // Reported to error tracking: the status, never the signed URL.
      if (!response.ok) {
        throw new Error(
          `Document download failed with HTTP ${response.status}`,
        );
      }

      const blob = await response.blob();

      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = displayName;
      document.body.appendChild(link);
      link.click();

      document.body.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);

      toast({
        title: t('preview.downloadComplete'),
        description: t('preview.downloadedSuccessfully', {
          filename: displayName,
        }),
        variant: 'success',
      });
    } catch (error) {
      console.error('Download error:', error);
      toast({
        title: t('preview.downloadFailed'),
        variant: 'destructive',
      });
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('preview.title')}
      size="wide"
      hideClose
      restoreFocusRef={restoreFocusRef}
      className="flex h-[85vh] flex-col gap-0 overflow-hidden border-0 p-0 ring-0 md:p-0"
      customHeader={
        documentId ? (
          <div className="grid shrink-0 grid-cols-1 md:grid-cols-[minmax(0,1fr)_260px]">
            <div className="border-border min-w-0 border-b px-5 py-3">
              <HStack gap={3} className="min-w-0">
                <DocumentIcon
                  fileName={displayName}
                  extension={documentIconExtension(displayName, doc?.mimeType)}
                  className="size-8 shrink-0"
                />
                <Stack gap={1} className="min-w-0">
                  <Text
                    as="span"
                    className="text-foreground text-base leading-tight font-semibold tracking-tight break-words md:truncate"
                  >
                    {displayName}
                  </Text>
                  {doc?.size != null && (
                    <Text
                      as="span"
                      variant="caption"
                      className="text-muted-foreground"
                    >
                      {formatBytes(doc.size, locale)}
                    </Text>
                  )}
                </Stack>
              </HStack>
            </div>
            <div className="border-border flex items-center justify-end gap-2 border-b px-5 py-3 md:border-b-0">
              {resolvedUrl && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleDownload}
                  disabled={isDownloading}
                  aria-label={t('preview.downloadFile')}
                >
                  {isDownloading ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Download className="mr-1.5 size-3.5" />
                  )}
                  {t('preview.download')}
                </Button>
              )}
              <IconButton
                icon={X}
                aria-label={t('preview.closePreview')}
                onClick={() => onOpenChange(false)}
              />
            </div>
          </div>
        ) : (
          <div className="border-border w-full shrink-0 border-b">
            <Row gap={4} justify="between" className="px-5 py-3">
              <HStack gap={3} className="min-w-0">
                <DocumentIcon
                  fileName={displayName}
                  extension={documentIconExtension(displayName, doc?.mimeType)}
                  className="size-8 shrink-0"
                />
                <Stack gap={1} className="min-w-0">
                  <Text
                    as="span"
                    className="text-foreground truncate text-base leading-tight font-semibold tracking-tight"
                  >
                    {displayName}
                  </Text>
                </Stack>
              </HStack>
              <ActionRow gap={2} className="shrink-0">
                {resolvedUrl && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleDownload}
                    disabled={isDownloading}
                    aria-label={t('preview.downloadFile')}
                  >
                    {isDownloading ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Download className="mr-1.5 size-3.5" />
                    )}
                    {t('preview.download')}
                  </Button>
                )}
                <IconButton
                  icon={X}
                  aria-label={t('preview.closePreview')}
                  onClick={() => onOpenChange(false)}
                />
              </ActionRow>
            </Row>
          </div>
        )
      }
    >
      {!isLoading && !resolvedUrl && open ? (
        <div className="grid flex-1 place-items-center p-6">
          <Text as="div" variant="error">
            {t('preview.failedToLoad')}
          </Text>
        </div>
      ) : (
        <div
          className={cn(
            '-mx-2 -mt-1 -mb-1 grid min-h-0 flex-1',
            documentId &&
              'flex flex-col overflow-y-auto md:grid md:grid-cols-[minmax(0,1fr)_260px] md:overflow-hidden',
          )}
        >
          <div
            className={cn(
              'flex min-h-0 min-w-0 flex-col overflow-hidden',
              documentId && 'h-[60vh] shrink-0 md:h-auto md:shrink',
            )}
          >
            {resolvedUrl ? (
              <DocumentPreview
                url={resolvedUrl}
                fileName={displayName}
                mimeType={doc?.mimeType}
              />
            ) : (
              <PreviewPaneSkeleton />
            )}
          </div>
          {documentId && <DetailsSidebar doc={doc} loading={isLoading} />}
        </div>
      )}
    </Dialog>
  );
}
