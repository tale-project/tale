'use client';

import { Button } from '@tale/ui/button';
import { useLocale } from '@tale/ui/i18n/locale-provider';
import { toast } from '@tale/ui/use-toast';
import { useMutation } from '@tanstack/react-query';
import { FileDown } from 'lucide-react';

import { failureDetail } from '@/app/lib/backend/adapters';
import type { MetricsReadArgs } from '@/app/lib/backend/contract/metrics';
import { useT } from '@/lib/i18n/client';

import { downloadMetricsReport, type ReportSection } from '../download-report';

/** Saves a PDF of what the page shows: these days, this filter. */
export function ReportButton({
  query,
  sections,
}: {
  query: MetricsReadArgs;
  sections: readonly ReportSection[];
}) {
  const { t } = useT('metrics');
  const { locale } = useLocale();
  const report = useMutation({
    mutationFn: () => downloadMetricsReport({ query, sections, locale }),
    onError: (error) =>
      toast({
        title: t('report.failed'),
        description: failureDetail(error),
        variant: 'destructive',
      }),
  });
  return (
    <Button
      variant="secondary"
      className="hover:bg-muted h-9 shrink-0 px-3 @lg:px-4"
      icon={FileDown}
      iconClassName="mr-0 @lg:mr-2"
      isLoading={report.isPending}
      aria-label={t('report.download')}
      onClick={() => report.mutate()}
    >
      {/* A phone's toolbar has room for the icon; the name stays. */}
      <span className="hidden @lg:inline">{t('report.download')}</span>
    </Button>
  );
}
