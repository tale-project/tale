/**
 * The settlement of a turn's gateway key where the spend's figure and its
 * booking can lie apart. The gateway logs a call some seconds after answering
 * it, and a turn is booked from its calls: so the figure is read and kept,
 * the key deleted at once, and a later attempt books what the log says. The
 * steps are those of `settleGatewayKey`; what this adds is that a kept figure
 * is not yet a booked one, and the outcome stays open until it is.
 */

import {
  type GatewayKeySettlementOutcome,
  type GatewayKeySettlementPort,
  type GatewayKeySettlementState,
  settleGatewayKey,
} from './gateway_key_settlement';

export type TurnSpendRecorded = 'booked' | 'pending';

export interface TurnKeySettlementPort extends Omit<
  GatewayKeySettlementPort,
  'recordSpend'
> {
  /** Keep the figure and book the spend: `booked` once that fact is stamped,
   * `pending` while the calls behind the figure cannot be read yet. `null`
   * is no figure (the key was gone before it could be read). Idempotent. */
  recordSpend(cents: number | null): Promise<TurnSpendRecorded>;
}

export async function settleTurnKey(
  state: GatewayKeySettlementState,
  port: TurnKeySettlementPort,
  warn: (message: string, error?: unknown) => void,
): Promise<GatewayKeySettlementOutcome> {
  let recorded: TurnSpendRecorded = 'booked';
  const outcome = await settleGatewayKey(
    state,
    {
      readSpend: () => port.readSpend(),
      recordSpend: async (cents) => {
        recorded = await port.recordSpend(cents);
      },
      revokeKey: () => port.revokeKey(),
      markKeyRevoked: () => port.markKeyRevoked(),
    },
    warn,
  );
  return {
    ...outcome,
    spendSettled: outcome.spendSettled && recorded === 'booked',
  };
}
