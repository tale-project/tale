import { readFileSync } from 'node:fs';

import { type Page } from '@playwright/test';

import { TIMEOUT } from '../helpers/env';
import { expect, test } from '../helpers/fixtures';
import { labelStart } from '../helpers/forms';
import { t } from '../helpers/i18n';

/**
 * Settings → Metrics on a fresh org: each of the five pages paints its cards,
 * its chart and its tables in words, the period goes along from page to page,
 * the addresses of the pages before these still lead somewhere, and the report
 * arrives as a PDF. Read-only — it only navigates, asserts and downloads.
 */

const PAGES = ['overview', 'usage', 'chats', 'runs', 'projects'] as const;

const metricsBase = (organizationId: string) =>
  `/dashboard/${organizationId}/settings/metrics`;

/** A page's own region, once its figures have arrived. */
async function openedPage(page: Page, name: (typeof PAGES)[number]) {
  const region = page.getByRole('region', {
    name: t(`metrics.groups.${name}`),
    exact: true,
  });
  await expect(region).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
  await expect(region.locator('[aria-busy="true"]')).toHaveCount(0, {
    timeout: TIMEOUT.VISIBLE,
  });
  return region;
}

/**
 * A missing translation renders its raw key (`metrics.usage.cards.tokens`), so
 * the body must never contain `metrics.` followed by a known first segment.
 * Matching a bare `metrics.<letter>` is NOT safe: `textContent` concatenates
 * adjacent elements without whitespace, so a sentence ending in "… metrics."
 * runs straight into the next label ("Chat") and false-positives.
 */
async function expectNoRawI18nKeys(page: Page): Promise<void> {
  await expect(page.locator('body')).not.toContainText(
    /\bmetrics\.(title|groups|compared|errors|report|filter|billing|sources|chart|breakdown|table|usage|chats|runs|projects|overview|range)\b/,
  );
}

const WORDS: Record<(typeof PAGES)[number], readonly string[]> = {
  overview: [
    'metrics.usage.chart.title',
    'metrics.overview.top.team',
    'metrics.overview.top.provider',
    'metrics.overview.attention.title',
  ],
  usage: [
    'metrics.usage.cards.listCost',
    'metrics.usage.chart.title',
    'metrics.usage.tabs.title',
    'metrics.usage.notes.title',
  ],
  chats: [
    'metrics.chats.cards.failed',
    'metrics.chats.chart.title',
    'metrics.chats.recentRatings.title',
    'metrics.chats.recentErrors.title',
  ],
  runs: [
    'metrics.runs.cards.median',
    'metrics.runs.chart.title',
    'metrics.runs.tabs.title',
  ],
  projects: [
    'metrics.projects.cards.completed',
    'metrics.projects.chart.title',
    'metrics.projects.list.title',
  ],
};

for (const name of PAGES) {
  test(`${name} renders its figures in words, with the period, the filter and the report`, async ({
    page,
    org,
  }) => {
    await page.goto(`${metricsBase(org.organizationId)}/${name}`);
    const region = await openedPage(page, name);
    for (const key of WORDS[name]) {
      await expect(
        region.getByText(t(key), { exact: true }).first(),
      ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
    }
    for (const button of [
      page.getByRole('button', { name: labelStart(t('metrics.range.label')) }),
      page.getByRole('button', {
        name: t('common.labels.filter'),
        exact: true,
      }),
      page.getByRole('button', { name: t('metrics.report.download') }),
    ]) {
      await expect(button).toBeVisible({ timeout: TIMEOUT.VISIBLE });
    }
    await expectNoRawI18nKeys(page);
  });
}

test('a period picked on one page is the period of the next', async ({
  page,
  org,
}) => {
  await page.goto(`${metricsBase(org.organizationId)}/usage`);
  await openedPage(page, 'usage');
  const period = page.getByRole('button', {
    name: labelStart(t('metrics.range.label')),
  });
  await period.click();
  await page
    .getByRole('dialog', { name: t('metrics.range.label') })
    .getByRole('button', {
      name: t('metrics.range.presets.lastMonth'),
      exact: true,
    })
    .click();
  await expect(page).toHaveURL(/period=last-month/, { timeout: TIMEOUT.NAV });
  await expect(period).toContainText(t('metrics.range.presets.lastMonth'));

  await page
    .getByRole('link', { name: t('metrics.groups.chats'), exact: true })
    .first()
    .click();
  await openedPage(page, 'chats');
  await expect(page).toHaveURL(/metrics\/chats\?.*period=last-month/);
  await expect(period).toContainText(t('metrics.range.presets.lastMonth'));
});

test('the addresses of earlier pages lead to the ones that took them over', async ({
  page,
  org,
}) => {
  const base = metricsBase(org.organizationId);
  for (const [address, target] of [
    [base, /metrics\/overview/],
    [`${base}/feedback?period=90`, /metrics\/chats\?.*period=90d/],
    [`${base}/chat-health`, /metrics\/chats/],
    [`${base}/external-turns`, /metrics\/runs/],
    [`/dashboard/${org.organizationId}/automations/metrics`, /metrics\/runs/],
  ] as const) {
    await page.goto(address);
    await expect(page).toHaveURL(target, { timeout: TIMEOUT.NAV });
  }
});

test('the report of what a page shows arrives as a PDF', async ({
  page,
  org,
}) => {
  await page.goto(
    `${metricsBase(org.organizationId)}/usage?from=2026-01-01&to=2026-01-31`,
  );
  await openedPage(page, 'usage');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: t('metrics.report.download') }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(
    'tale-metrics-usage-2026-01-01_2026-01-31.pdf',
  );
  const file = readFileSync(await download.path());
  expect(file.subarray(0, 5).toString()).toBe('%PDF-');
});
