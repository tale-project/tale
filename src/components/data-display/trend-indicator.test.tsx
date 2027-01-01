import { describe, expect, it } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen } from '@/tests/utils/render';

import {
  computePointChange,
  computeTrend,
  formatChange,
} from '../../lib/trend';
import { TrendIndicator } from './trend-indicator';

describe('computeTrend', () => {
  it('computes a positive percentage for an increase', () => {
    expect(computeTrend(120, 100)).toEqual({
      deltaPct: 20,
      direction: 'up',
      isComputable: true,
    });
  });

  it('computes a negative percentage for a decrease', () => {
    expect(computeTrend(80, 100)).toEqual({
      deltaPct: -20,
      direction: 'down',
      isComputable: true,
    });
  });

  it('reports a flat, computable trend for an unchanged value', () => {
    expect(computeTrend(100, 100)).toEqual({
      deltaPct: 0,
      direction: 'flat',
      isComputable: true,
    });
  });

  it('treats 0 → 0 as flat and computable', () => {
    expect(computeTrend(0, 0)).toEqual({
      deltaPct: 0,
      direction: 'flat',
      isComputable: true,
    });
  });

  it('treats 0 → n as upward but NOT computable (no finite percentage)', () => {
    expect(computeTrend(5, 0)).toEqual({
      deltaPct: null,
      direction: 'up',
      isComputable: false,
    });
  });

  it('treats a missing previous value as not computable', () => {
    expect(computeTrend(5, undefined)).toEqual({
      deltaPct: null,
      direction: 'flat',
      isComputable: false,
    });
    expect(computeTrend(5, null)).toEqual({
      deltaPct: null,
      direction: 'flat',
      isComputable: false,
    });
  });
});

describe('formatChange', () => {
  it('writes a change in the language’s own digits, a small one with a decimal', () => {
    expect(formatChange(2503.6, 'en', false)).toBe('+2,504%');
    expect(formatChange(-3.44, 'en', false)).toBe('-3.4%');
    expect(formatChange(0, 'en', false)).toBe('0%');
    expect(formatChange(-3.44, 'de', true)).toBe('-3,4');
    expect(computePointChange(0.5, undefined).isComputable).toBe(false);
  });
});

describe('TrendIndicator', () => {
  describe('rendering', () => {
    it('renders the percentage and comparison label', () => {
      render(
        <TrendIndicator
          value={120}
          previous={100}
          comparisonLabel="vs prior"
        />,
      );
      expect(screen.getByText('+20%')).toBeInTheDocument();
      expect(screen.getByText('vs prior')).toBeInTheDocument();
    });

    it('colors a normal increase as positive (success)', () => {
      const { container } = render(
        <TrendIndicator value={120} previous={100} />,
      );
      expect(
        container.querySelector('.text-chart-success'),
      ).toBeInTheDocument();
    });

    it('flips sentiment color when inverted (an increase is bad)', () => {
      const { container } = render(
        <TrendIndicator value={120} previous={100} inverted />,
      );
      expect(
        container.querySelector('.text-chart-failure'),
      ).toBeInTheDocument();
    });

    it('colors nothing for a figure that is neither good nor bad', () => {
      const { container } = render(
        <TrendIndicator value={120} previous={100} neutral />,
      );
      expect(screen.getByText('+20%')).toBeInTheDocument();
      expect(
        container.querySelector('.text-chart-success, .text-chart-failure'),
      ).not.toBeInTheDocument();
    });

    it('counts the change of a share in points', () => {
      const { rerender } = render(
        <TrendIndicator value={0.9} previous={0.8} points />,
      );
      expect(screen.getByText('+10 pts')).toBeInTheDocument();
      // Shares worked out from different counts differ in their last bits.
      rerender(<TrendIndicator value={0.1 + 0.2} previous={0.3} points />);
      expect(screen.getByText('0 pts')).toBeInTheDocument();
    });

    it('renders a neutral dash when there is no prior data', () => {
      const { container } = render(<TrendIndicator value={12} previous={0} />);
      expect(screen.getByText('—')).toBeInTheDocument();
      expect(
        container.querySelector('.text-muted-foreground'),
      ).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('passes axe audit', async () => {
      const { container } = render(
        <TrendIndicator
          value={120}
          previous={100}
          comparisonLabel="vs prior"
        />,
      );
      await checkAccessibility(container);
    });
  });
});
