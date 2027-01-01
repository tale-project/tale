export type TrendDirection = 'up' | 'down' | 'flat';

export interface TrendResult {
  /** Signed percentage change, or `null` when it can't be computed. */
  deltaPct: number | null;
  /** Direction of the change relative to the previous value. */
  direction: TrendDirection;
  /**
   * Whether a meaningful percentage is available. False when there is no prior
   * period to compare against (new org / first period) — the indicator renders
   * a neutral dash rather than a misleading "+100%" / "−100%".
   */
  isComputable: boolean;
}

/**
 * Pure period-over-period delta. The single place this math lives, so the
 * "no prior data → neutral, not ±100%" rule is enforced once and unit-tested.
 *
 * - `previous` undefined/null → not computable (no comparison exists yet).
 * - `previous === 0`: a 0→0 move is flat; a 0→n move is real growth but has no
 *   finite percentage, so it's reported as `up` + not computable.
 */
export function computeTrend(
  value: number,
  previous: number | null | undefined,
): TrendResult {
  if (previous === null || previous === undefined) {
    return { deltaPct: null, direction: 'flat', isComputable: false };
  }
  if (previous === 0) {
    if (value === 0)
      return { deltaPct: 0, direction: 'flat', isComputable: true };
    return { deltaPct: null, direction: 'up', isComputable: false };
  }
  const deltaPct = ((value - previous) / previous) * 100;
  const direction: TrendDirection =
    deltaPct > 0 ? 'up' : deltaPct < 0 ? 'down' : 'flat';
  return { deltaPct, direction, isComputable: true };
}

/** The change between two shares (0 to 1), in percentage points. */
export function computePointChange(
  value: number,
  previous: number | null | undefined,
): TrendResult {
  if (previous === null || previous === undefined) {
    return { deltaPct: null, direction: 'flat', isComputable: false };
  }
  // Two shares worked out from different counts differ in their last bits.
  const change = Math.round((value - previous) * 1000) / 10;
  return {
    deltaPct: change,
    direction: change > 0 ? 'up' : change < 0 ? 'down' : 'flat',
    isComputable: true,
  };
}

/** `+12%`, `−3.4%`: a signed change in the language's own digits, whole from
 * ten up and with one decimal below. */
export function formatChange(
  change: number,
  locale: string,
  points: boolean,
): string {
  const digits = Math.abs(change) >= 10 ? 0 : 1;
  const options = {
    maximumFractionDigits: digits,
    signDisplay: 'exceptZero',
  } as const;
  return points
    ? new Intl.NumberFormat(locale, options).format(change)
    : new Intl.NumberFormat(locale, { ...options, style: 'percent' }).format(
        change / 100,
      );
}
