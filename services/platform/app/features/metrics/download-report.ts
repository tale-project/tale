import { backendUrl, readBackendApiError } from '@/app/lib/backend/api-client';
import type { MetricsReadArgs } from '@/app/lib/backend/contract/metrics';
import { metricsQueryString } from '@/app/lib/backend/metrics';

/** The parts a report may have, by the page that shows each. */
export type ReportSection = 'usage' | 'chats' | 'runs' | 'projects';

/** The name the server gave the file, or a plain one. */
function fileNameOf(response: Response): string {
  const disposition = response.headers.get('content-disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  return encoded === undefined
    ? 'metrics-report.pdf'
    : decodeURIComponent(encoded);
}

/**
 * Make the PDF report of what a page shows — its days, its filter, its part of
 * the metrics — and save it. Rejects with the server's refusal.
 */
export async function downloadMetricsReport(args: {
  query: MetricsReadArgs;
  sections: readonly ReportSection[];
  locale: string;
}): Promise<void> {
  const { organizationId, ...query } = args.query;
  const response = await fetch(
    backendUrl(
      `/metrics/report?${metricsQueryString(query)}&sections=${args.sections.join(',')}&locale=${encodeURIComponent(args.locale)}`,
      organizationId,
    ),
    { credentials: 'include' },
  );
  if (!response.ok) throw await readBackendApiError(response);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = fileNameOf(response);
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
