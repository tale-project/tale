import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  syntheticBackend,
  type SyntheticBackend,
} from '@/tests/utils/synthetic-backend';

import { downloadMetricsReport } from './download-report';

const QUERY = {
  organizationId: 'org-1',
  from: '2026-12-01',
  to: '2026-12-30',
  provider: 'openai',
};

let backend: SyntheticBackend;
const forgotten = vi.fn();
const saved: { name: string; href: string }[] = [];

beforeEach(() => {
  backend = syntheticBackend();
  saved.length = 0;
  // jsdom neither makes object URLs nor follows a link to one.
  URL.createObjectURL = vi.fn(() => 'blob:report');
  forgotten.mockClear();
  URL.revokeObjectURL = forgotten;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
    function click(this: HTMLAnchorElement) {
      saved.push({ name: this.download, href: this.href });
    },
  );
});
afterEach(() => vi.restoreAllMocks());

describe('downloading the PDF report', () => {
  it('asks for what the page shows and saves it under the name the server gives', async () => {
    backend.on(/^GET \/api\/app\/metrics\/report\?/, () => {
      return new Response('%PDF', {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition':
            'attachment; filename="tale-metrics.pdf"; filename*=UTF-8\'\'tale-metrics-usage-2026-12-01_2026-12-30.pdf',
        },
      });
    });
    await downloadMetricsReport({
      query: QUERY,
      sections: ['usage', 'chats'],
      locale: 'de-CH',
    });
    expect(backend.calls).toEqual([
      'GET /api/app/metrics/report?from=2026-12-01&to=2026-12-30&provider=openai&sections=usage,chats&locale=de-CH&orgId=org-1',
    ]);
    expect(saved).toEqual([
      {
        name: 'tale-metrics-usage-2026-12-01_2026-12-30.pdf',
        href: 'blob:report',
      },
    ]);
    // The link is gone from the page, and so is the memory behind it.
    expect(document.querySelector('a[download]')).toBeNull();
    expect(forgotten).toHaveBeenCalledWith('blob:report');
  });

  it('rejects with the server’s own refusal and saves nothing', async () => {
    backend.on(/^GET \/api\/app\/metrics\/report\?/, () =>
      Response.json(
        { error: 'RATE_LIMITED', code: 'RATE_LIMITED', message: 'Slow down' },
        { status: 429 },
      ),
    );
    await expect(
      downloadMetricsReport({
        query: QUERY,
        sections: ['usage'],
        locale: 'en',
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(saved).toEqual([]);
  });
});
