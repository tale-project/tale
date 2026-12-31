import { describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, waitFor, within } from '@/tests/utils/render';

import type { MetricsRangeSelection } from './metrics-range';
import { MetricsRangePicker } from './metrics-range-picker';

const TODAY = '2026-12-30';

function setup(selection: MetricsRangeSelection = {}) {
  const onChange = vi.fn();
  const view = render(
    <MetricsRangePicker
      selection={selection}
      today={TODAY}
      onChange={onChange}
    />,
  );
  return { ...view, onChange, button: screen.getByRole('button') };
}

/** The calendar comes on demand, so the panel is waited for. */
async function openPanel(user: ReturnType<typeof setup>['user']) {
  await user.click(screen.getByRole('button'));
  const panel = await screen.findByRole('dialog', { name: 'Period' });
  await waitFor(
    () => expect(panel.querySelector('.react-datepicker')).toBeInTheDocument(),
    // Loading the calendar's engine for the first time takes its time.
    { timeout: 10_000 },
  );
  return panel;
}

function dayIn(panel: HTMLElement, day: number): HTMLElement {
  const found = [
    ...panel.querySelectorAll<HTMLElement>(
      '.react-datepicker__day:not(.react-datepicker__day--outside-month)',
    ),
  ].find((entry) => entry.textContent === String(day));
  if (found === undefined) throw new Error(`no day ${day}`);
  return found;
}

describe('MetricsRangePicker', () => {
  it('says which days the page shows: a ready-made period by name, with its days for assistive technology', () => {
    const { button } = setup();
    expect(button).toHaveTextContent('Last 30 days');
    expect(button.getAttribute('aria-label')?.replace(/\s/gu, ' ')).toBe(
      'Period: Last 30 days, Dec 1 – 30, 2026',
    );
  });

  it('says chosen days as those days', () => {
    const { button } = setup({ from: '2026-11-03', to: '2026-11-09' });
    expect(button.textContent?.replace(/\s/gu, ' ')).toBe('Nov 3 – 9, 2026');
  });

  it('reports a ready-made period by its name, so a link keeps meaning it', async () => {
    const { user, onChange } = setup();
    const panel = await openPanel(user);
    expect(
      within(panel).getByRole('button', { name: 'Last 30 days' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(panel).getByRole('button', { name: 'Last month' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ period: 'last-month' });
    // The panel closes with the choice.
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
  });

  it('reports two chosen days as those days, once both are chosen', async () => {
    const { user, onChange } = setup();
    const panel = await openPanel(user);
    await user.click(dayIn(panel, 7));
    expect(onChange).not.toHaveBeenCalled();
    await user.click(dayIn(panel, 18));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      from: '2026-12-07',
      to: '2026-12-18',
    });
  });

  it('takes one day chosen twice for that day', async () => {
    const { user, onChange } = setup();
    const panel = await openPanel(user);
    await user.click(dayIn(panel, 7));
    await user.click(dayIn(panel, 7));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      from: '2026-12-07',
      to: '2026-12-07',
    });
  });

  it('offers no day that lies ahead', async () => {
    const { user, onChange } = setup();
    const panel = await openPanel(user);
    const tomorrow = dayIn(panel, 31);
    expect(tomorrow).toHaveAttribute('aria-disabled', 'true');
    await user.click(tomorrow);
    await user.click(tomorrow);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('passes an axe audit, closed and open', async () => {
    const { container, user } = setup();
    await checkAccessibility(container);
    await checkAccessibility(await openPanel(user));
  });
});
