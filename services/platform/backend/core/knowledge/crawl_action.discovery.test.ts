// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_ROBOTS_POLICY } from '../../../lib/knowledge/crawl-parse';
import { safeFetch } from '../../../lib/net/safe-fetch';
import {
  discoverAndRecordUrls,
  setCrawlFetchDelayForTests,
} from './crawl_action';

vi.mock('../../../lib/net/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/net/safe-fetch')>()),
  safeFetch: vi.fn(),
}));

const DOMAIN = 'docs.example';

const sql = (() => {
  const unsafe = (): Promise<unknown[]> => Promise.resolve([]);
  const double = {
    unsafe,
    begin: async (run: (tx: { unsafe: typeof unsafe }) => Promise<void>) =>
      run({ unsafe }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return double as unknown as Sql;
})();

const answer = (status: number, headers: Record<string, string> = {}) => ({
  status,
  statusText: '',
  headers: new Headers(headers),
  body: '',
  finalUrl: `https://${DOMAIN}/sitemap.xml`,
});

const discover = () =>
  discoverAndRecordUrls(
    sql,
    DOMAIN,
    Date.now() + 60_000,
    { ...EMPTY_ROBOTS_POLICY, sitemaps: [] },
    '2026-10-06T13:00:00.000Z',
  );

const asked = () => vi.mocked(safeFetch).mock.calls.map(([url]) => url);

beforeEach(() => {
  vi.mocked(safeFetch).mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('discovery — the pause between two pages', () => {
  const HOME = `https://${DOMAIN}/`;
  const page = (body: string) => ({
    ...answer(200, { 'content-type': 'text/html' }),
    body,
    finalUrl: HOME,
  });

  /** When the walk over the site's links read its two pages. */
  const readsAt = async (crawlDelayMs: number): Promise<number[]> => {
    const at: number[] = [];
    vi.mocked(safeFetch).mockImplementation(async (url) => {
      if (url.endsWith('.xml')) return answer(404);
      at.push(Date.now());
      return page('<a href="/second">second</a>');
    });
    const done = discoverAndRecordUrls(
      sql,
      DOMAIN,
      Date.now() + 60_000,
      { ...EMPTY_ROBOTS_POLICY, crawlDelayMs, sitemaps: [] },
      '2026-10-06T13:00:00.000Z',
    );
    await vi.runAllTimersAsync();
    await done;
    return at;
  };
  const between = ([first = 0, second = 0]: number[]) => second - first;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is half a second, and never less than the site asks for', async () => {
    expect(between(await readsAt(0))).toBe(500);
    expect(between(await readsAt(3_000))).toBe(3_000);
  });

  it('is as short as a suite asks, but for what the site asks for', async () => {
    const restore = setCrawlFetchDelayForTests(0);
    expect(between(await readsAt(0))).toBe(0);
    expect(between(await readsAt(3_000))).toBe(3_000);
    restore();
    expect(between(await readsAt(0))).toBe(500);
  });
});

describe('discovery — a site that answers 429 [KNOW-R22]', () => {
  it('asks for nothing more when the wait does not fit its search time [KNOW-R22]', async () => {
    vi.mocked(safeFetch).mockResolvedValue(
      answer(429, { 'retry-after': '120' }),
    );

    await expect(discover()).resolves.toBe(120_000);

    expect(asked()).toEqual([`https://${DOMAIN}/sitemap.xml`]);
  });

  it('waits and asks for the same address again when the wait fits [KNOW-R22]', async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(answer(429, { 'retry-after': '1' }))
      .mockResolvedValue(answer(404));

    await expect(discover()).resolves.toBeNull();

    expect(asked().slice(0, 2)).toEqual([
      `https://${DOMAIN}/sitemap.xml`,
      `https://${DOMAIN}/sitemap.xml`,
    ]);
  });
});
