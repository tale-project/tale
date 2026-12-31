/**
 * A turn's key where the spend's figure and its booking lie apart: the key
 * goes as soon as the figure is kept, and the outcome stays open until the
 * figure is booked. Everything else is `settleGatewayKey`'s own contract.
 */

import { describe, expect, it, vi } from 'vitest';

import { settlementPending } from './gateway_key_settlement';
import {
  settleTurnKey,
  type TurnKeySettlementPort,
  type TurnSpendRecorded,
} from './turn_key_settlement';

const OPEN = { spendSettled: false, keyRevoked: false };

function port(recorded: TurnSpendRecorded, cents: number | null = 12) {
  const steps: string[] = [];
  const settlement: TurnKeySettlementPort = {
    readSpend: async () => {
      steps.push('read');
      return cents === null ? { status: 'gone' } : { status: 'ok', cents };
    },
    recordSpend: async (figure) => {
      steps.push(`record ${figure}`);
      return recorded;
    },
    revokeKey: async () => {
      steps.push('revoke');
    },
    markKeyRevoked: async () => {
      steps.push('mark');
    },
  };
  return { settlement, steps };
}

describe('settleTurnKey', () => {
  it('is done once the spend is booked and the key deleted', async () => {
    const { settlement, steps } = port('booked');
    const outcome = await settleTurnKey(OPEN, settlement, vi.fn());
    expect(outcome).toEqual({
      spendSettled: true,
      keyRevoked: true,
      spentCents: 12,
    });
    expect(settlementPending(outcome)).toBe(false);
    expect(steps).toEqual(['read', 'record 12', 'revoke', 'mark']);
  });

  it('deletes the key at once and stays open while the booking waits', async () => {
    const { settlement, steps } = port('pending');
    const outcome = await settleTurnKey(OPEN, settlement, vi.fn());
    expect(outcome).toEqual({
      spendSettled: false,
      keyRevoked: true,
      spentCents: 12,
    });
    expect(settlementPending(outcome)).toBe(true);
    expect(steps).toEqual(['read', 'record 12', 'revoke', 'mark']);
  });

  it('stays open for a key that was gone, while the log may still name its calls', async () => {
    const { settlement, steps } = port('pending', null);
    const outcome = await settleTurnKey(OPEN, settlement, vi.fn());
    expect(outcome).toEqual({ spendSettled: false, keyRevoked: true });
    expect(steps).toEqual(['read', 'record null', 'mark']);
  });

  it('asks for nothing that is done', async () => {
    const { settlement, steps } = port('pending');
    await expect(
      settleTurnKey(
        { spendSettled: true, keyRevoked: true },
        settlement,
        vi.fn(),
      ),
    ).resolves.toEqual({ spendSettled: true, keyRevoked: true });
    expect(steps).toEqual([]);
  });
});
