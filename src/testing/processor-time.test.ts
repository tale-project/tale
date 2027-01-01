import { describe, expect, it } from 'vitest';

import { processorTime } from './processor-time';

describe('processorTime', () => {
  it('leaves out the time its thread waits for a processor or anything else', () => {
    const nobodyWakesIt = new Int32Array(new SharedArrayBuffer(4));
    const started = performance.now();
    const { result, ms } = processorTime(() =>
      Atomics.wait(nobodyWakesIt, 0, 0, 300),
    );
    expect(result).toBe('timed-out');
    expect(performance.now() - started).toBeGreaterThan(290);
    expect(ms).toBeLessThan(100);
  });

  it('counts the work its thread does, and hands the result on', () => {
    const { result, ms } = processorTime(() => {
      let sum = 0;
      for (let i = 0; i < 20_000_000; i += 1) sum += Math.sqrt(i);
      return sum;
    });
    expect(result).toBeGreaterThan(0);
    expect(ms).toBeGreaterThan(1);
  });
});
