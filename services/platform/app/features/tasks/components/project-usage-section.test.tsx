import { describe, expect, it } from 'vitest';

import type { UsageFigures } from '@/lib/shared/usage-metrics';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen } from '@/tests/utils/render';

import { ProjectUsageSection } from './project-usage-section';

const figures = (overrides: Partial<UsageFigures>): UsageFigures => ({
  requests: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  tokens: 0,
  costCents: 0,
  listCostCents: 0,
  ...overrides,
});

const USED = {
  current: figures({
    requests: 14,
    inputTokens: 20_000,
    cachedInputTokens: 15_000,
    outputTokens: 1_200,
    tokens: 21_200,
    costCents: 0,
    listCostCents: 310,
  }),
  previous: figures({ inputTokens: 10_000, listCostCents: 620 }),
};

describe('ProjectUsageSection', () => {
  it('shows what the project used, and what it would have cost at OpenRouter', () => {
    render(<ProjectUsageSection usage={USED} periodDays={30} />);
    expect(
      screen.getByRole('heading', { name: 'AI usage (30d)' }),
    ).toBeVisible();
    for (const text of [
      '20,000',
      '75% cached',
      '1,200',
      '14 requests',
      // A subscription did the work: nothing charged, and still worth it.
      '$0.00',
      '$3.10',
    ]) {
      expect(screen.getByText(text)).toBeVisible();
    }
    // Not the figure the Spend card above shows.
    expect(
      screen.getByText(/The Spend card above counts its task agents only/),
    ).toBeVisible();
  });

  it('reads as no usage for a project that has none', () => {
    const none = figures({});
    render(
      <ProjectUsageSection
        usage={{ current: none, previous: none }}
        periodDays={7}
      />,
    );
    // No share of nothing.
    expect(screen.getByText('— cached')).toBeVisible();
    expect(screen.getByText('0 requests')).toBeVisible();
  });

  it('passes axe audit', async () => {
    const { container } = render(
      <ProjectUsageSection usage={USED} periodDays={30} />,
    );
    await checkAccessibility(container);
  });
});
