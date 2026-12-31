import { describe, expect, it } from 'vitest';

import { metricsFormat } from './metrics-format';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** `Intl` parts numbers and units by thin and unbreakable spaces, which moves
 * between its releases and is no concern of these tests. */
const plain = (text: string) => text.replace(/\s/gu, ' ');

describe('how the metrics write a figure', () => {
  const en = metricsFormat('en');
  const de = metricsFormat('de');
  const fr = metricsFormat('fr');

  it('groups digits, and shortens them for an axis', () => {
    expect(en.count(71_446_631)).toBe('71,446,631');
    expect(de.count(71_446_631)).toBe('71.446.631');
    expect(en.compact(71_446_631)).toBe('71.4M');
    expect(plain(de.compact(71_446_631))).toBe('71,4 Mio.');
  });

  it('keeps a fraction of a cent legible', () => {
    expect(en.cost(2153.68)).toBe('$21.54');
    expect(en.cost(0)).toBe('$0.00');
    expect(en.cost(0.068)).toBe('$0.00068');
  });

  it('has no share of nothing', () => {
    expect(en.share(119, 141)).toBe('84.4%');
    expect(en.share(0, 0)).toBe('—');
    expect(en.rate(0.9)).toBe('90%');
    expect(en.rate(null)).toBe('—');
  });

  it.each([
    [340, '340ms'],
    [45 * SECOND, '45s'],
    [2 * MINUTE + 30 * SECOND, '2m 30s'],
    [2 * MINUTE, '2m'],
    [5 * HOUR + 12 * MINUTE, '5h 12m'],
    [47 * HOUR + 59.8 * MINUTE, '2d'],
    [76 * HOUR, '3d 4h'],
  ])('writes %i ms as %s', (ms, text) => {
    expect(en.duration(ms)).toBe(text);
  });

  it('writes a duration in the language’s own units', () => {
    expect(plain(de.duration(2 * MINUTE + 30 * SECOND))).toBe('2 min 30 s');
    expect(plain(metricsFormat('de-CH').duration(76 * HOUR))).toBe('3 T 4 h');
    expect(plain(fr.duration(76 * HOUR))).toBe('3 j 4 h');
    expect(en.duration(null)).toBe('—');
  });

  it('keeps the hours of an axis hours', () => {
    expect(en.hours(80)).toBe('80h');
    expect(en.hours(0.25)).toBe('0.3h');
    expect(plain(de.hours(7.5))).toBe('7,5 h');
  });

  it('writes a range of days the way the language does, never shifted', () => {
    const range = { from: '2026-12-01', to: '2026-12-30' };
    expect(plain(en.range(range))).toBe('Dec 1 – 30, 2026');
    expect(plain(de.range(range))).toBe('1.–30. Dez. 2026');
    expect(plain(en.range({ from: '2026-12-30', to: '2026-12-30' }))).toBe(
      'Dec 30, 2026',
    );
    expect(plain(en.range({ from: '2026-11-28', to: '2026-12-30' }))).toBe(
      'Nov 28 – Dec 30, 2026',
    );
  });

  it('names a bar by its day, its week or its month', () => {
    expect(en.tick('2026-12-28', 'day')).toBe('Dec 28');
    expect(en.tick('2026-12-28', 'week')).toBe('Dec 28');
    expect(en.tick('2026-12-01', 'month')).toBe('Dec 2026');
    expect(en.bucket('2026-12-28', 'day')).toBe('Dec 28, 2026');
    expect(plain(en.bucket('2026-12-28', 'week'))).toBe(
      'Dec 28, 2026 – Jan 3, 2027',
    );
    expect(en.bucket('2026-12-01', 'month')).toBe('December 2026');
  });
});
