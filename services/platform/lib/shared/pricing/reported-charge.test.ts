import { describe, expect, it } from 'vitest';

import { reportedChargeUsd } from './reported-charge';

describe('reportedChargeUsd', () => {
  it('reads the number OpenRouter writes, and the object a gateway relays', () => {
    expect(reportedChargeUsd({ cost: 0.0123 })).toBe(0.0123);
    expect(reportedChargeUsd({ cost: { total_cost: 0.039 } })).toBe(0.039);
    expect(reportedChargeUsd({ cost: 0 })).toBe(0);
  });

  it('adds what the vendor charged the organization’s own key to OpenRouter’s fee', () => {
    expect(
      reportedChargeUsd({
        cost: 0.005,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.1 },
      }),
    ).toBeCloseTo(0.105, 12);
    expect(reportedChargeUsd({ cost: 0.005, is_byok: true })).toBe(0.005);
    // Not the organization's own key: the detail is already in the cost.
    expect(
      reportedChargeUsd({
        cost: 0.1,
        is_byok: false,
        cost_details: { upstream_inference_cost: 0.1 },
      }),
    ).toBe(0.1);
  });

  it('knows no charge where none, or none that can be one, is reported', () => {
    for (const usage of [
      undefined,
      null,
      'free',
      {},
      { cost: '0.01' },
      { cost: -1 },
      { cost: Number.NaN },
      { cost: {} },
    ]) {
      expect(reportedChargeUsd(usage)).toBeUndefined();
    }
  });
});
