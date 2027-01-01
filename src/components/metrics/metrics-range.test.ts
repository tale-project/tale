import { describe, expect, it } from 'vitest';

import {
  addDays,
  bucketOf,
  bucketPoints,
  daysOf,
  elapsedRange,
  granularityOf,
  isDay,
  isMetricsRange,
  METRICS_PRESETS,
  metricsRangeSearchSchema,
  previousRange,
  rangeDays,
  rangeOfPreset,
  resolveMetricsRange,
  utcDay,
} from './metrics-range';

const TODAY = '2026-12-30';

describe('the days of a preset', () => {
  it.each([
    ['today', '2026-12-30', '2026-12-30'],
    ['7d', '2026-12-24', '2026-12-30'],
    ['30d', '2026-12-01', '2026-12-30'],
    ['90d', '2026-10-02', '2026-12-30'],
    ['month', '2026-12-01', '2026-12-30'],
    ['last-month', '2026-11-01', '2026-11-30'],
    ['year', '2026-01-01', '2026-12-30'],
    ['365d', '2025-12-31', '2026-12-30'],
  ] as const)('%s', (preset, from, to) => {
    expect(rangeOfPreset(preset, TODAY)).toEqual({ from, to });
  });

  it('finds last month across a year and into a leap February', () => {
    expect(rangeOfPreset('last-month', '2027-01-31')).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(rangeOfPreset('last-month', '2028-03-31')).toEqual({
      from: '2028-02-01',
      to: '2028-02-29',
    });
  });

  it('never names a range the server would refuse', () => {
    for (const preset of METRICS_PRESETS) {
      for (const today of ['2028-12-31', '2027-01-01', '2028-02-29']) {
        expect(isMetricsRange(rangeOfPreset(preset, today))).toBe(true);
      }
    }
  });
});

describe('a selection', () => {
  it('is its own two days before its preset, and the last 30 days without either', () => {
    expect(
      resolveMetricsRange(
        { period: '7d', from: '2026-11-03', to: '2026-11-09' },
        TODAY,
      ),
    ).toEqual({ from: '2026-11-03', to: '2026-11-09' });
    expect(resolveMetricsRange({ period: '7d' }, TODAY).from).toBe(
      '2026-12-24',
    );
    expect(resolveMetricsRange({}, TODAY)).toEqual(rangeOfPreset('30d', TODAY));
  });

  it('falls back to the preset when its days are the wrong way round, too far apart or half given', () => {
    for (const days of [
      { from: '2026-11-09', to: '2026-11-03' },
      { from: '2024-01-01', to: '2026-01-01' },
      { from: '2026-11-03' },
    ]) {
      expect(resolveMetricsRange({ period: '7d', ...days }, TODAY)).toEqual(
        rangeOfPreset('7d', TODAY),
      );
    }
  });
});

describe('a range', () => {
  it('counts both of its ends', () => {
    expect(rangeDays({ from: TODAY, to: TODAY })).toBe(1);
    expect(rangeDays({ from: '2026-12-01', to: TODAY })).toBe(30);
    expect(daysOf({ from: '2026-02-27', to: '2026-03-02' })).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
      '2026-03-02',
    ]);
  });

  it('keeps whole days across a change of the clocks', () => {
    expect(rangeDays({ from: '2026-03-01', to: '2026-03-31' })).toBe(31);
    expect(addDays('2026-10-24', 2)).toBe('2026-10-26');
  });

  it('is compared with as many days right before it', () => {
    expect(previousRange({ from: '2026-12-01', to: '2026-12-30' })).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(previousRange({ from: TODAY, to: TODAY })).toEqual({
      from: '2026-12-29',
      to: '2026-12-29',
    });
  });

  it('is about the days that have happened', () => {
    expect(
      elapsedRange({ from: '2026-12-01', to: '2026-12-31' }, TODAY),
    ).toEqual({ from: '2026-12-01', to: TODAY });
    expect(
      elapsedRange({ from: '2026-11-01', to: '2026-11-30' }, TODAY),
    ).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(
      elapsedRange({ from: '2027-01-01', to: '2027-01-31' }, TODAY),
    ).toEqual({ from: '2027-01-01', to: '2027-01-01' });
  });

  it('holds a year at most, and only days the calendar has', () => {
    expect(isMetricsRange({ from: '2028-01-01', to: '2028-12-31' })).toBe(true);
    expect(isMetricsRange({ from: '2027-12-31', to: '2028-12-31' })).toBe(
      false,
    );
    expect(isDay('2026-02-30')).toBe(false);
    expect(isDay('2026-2-3')).toBe(false);
    expect(isDay('yesterday')).toBe(false);
  });

  it('starts and ends its days in UTC', () => {
    expect(utcDay(Date.parse('2026-12-31T00:30:00+01:00'))).toBe(TODAY);
  });
});

describe('the bars of a chart', () => {
  it('are days for a month, weeks for a quarter, months for a year', () => {
    expect(granularityOf(rangeOfPreset('30d', TODAY))).toBe('day');
    expect(granularityOf(rangeOfPreset('90d', TODAY))).toBe('week');
    expect(granularityOf(rangeOfPreset('365d', TODAY))).toBe('month');
  });

  it('start a week on its Monday and a month on its first', () => {
    expect(bucketOf('2026-12-27', 'week')).toBe('2026-12-21');
    expect(bucketOf('2026-12-28', 'week')).toBe('2026-12-28');
    expect(bucketOf('2026-12-28', 'month')).toBe('2026-12-01');
    expect(bucketOf('2026-12-28', 'day')).toBe('2026-12-28');
  });

  it('add the days up and keep their order, leaving the days as they were', () => {
    const days = [
      { day: '2026-12-26', tokens: 1, cost: 0.5 },
      { day: '2026-12-27', tokens: 2, cost: 0 },
      { day: '2026-12-28', tokens: 4, cost: 1 },
    ];
    expect(bucketPoints(days, 'week')).toEqual([
      { day: '2026-12-21', tokens: 3, cost: 0.5 },
      { day: '2026-12-28', tokens: 4, cost: 1 },
    ]);
    expect(bucketPoints(days, 'day')).toEqual(days);
    expect(days[0]).toEqual({ day: '2026-12-26', tokens: 1, cost: 0.5 });
  });
});

describe('the range in an address', () => {
  // The router hands a bare `?period=90` over as the number 90, which a plain
  // string enum refuses: a shared link then opened the error page.
  it('reads a number as the preset it names', () => {
    expect(metricsRangeSearchSchema.parse({ period: 90 }).period).toBe('90d');
    expect(metricsRangeSearchSchema.parse({ period: '7' }).period).toBe('7d');
    expect(metricsRangeSearchSchema.parse({ period: '30d' }).period).toBe(
      '30d',
    );
  });

  it('still opens the links of earlier versions', () => {
    expect(metricsRangeSearchSchema.parse({ period: 1 }).period).toBe('today');
    expect(metricsRangeSearchSchema.parse({ period: 'all' }).period).toBe(
      '365d',
    );
  });

  it('has no name the router would have to quote', () => {
    // `?period=30` as text is written `?period=%2230%22`.
    for (const preset of METRICS_PRESETS) {
      expect(() => JSON.parse(preset)).toThrow();
    }
  });

  it('leaves out what names no range, and never fails', () => {
    expect(metricsRangeSearchSchema.parse({ period: 999 })).toEqual({});
    expect(
      metricsRangeSearchSchema.parse({ from: '2026-02-30', to: 20261230 }),
    ).toEqual({});
    expect(metricsRangeSearchSchema.parse({})).toEqual({});
  });
});
