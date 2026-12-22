import type { Sql } from 'postgres';

import type { CallMeter } from '../../core/chat/call_meter.ts';
import {
  type DirectCallSubject,
  isDirectCallLease,
  openTokenCall,
  releaseDirectCall,
  settleTokenCall,
} from '../governance/direct-calls.ts';

/**
 * The meter of a model call the platform makes for a person on a ctx shim
 * that has no ledger of its own — a thread's title, the reading of a chat's
 * pictures: the call is a direct call (`governance/direct-calls.ts`) under
 * `subject`, held against the limits that bind it while it runs and booked
 * in the hold's place after it. `lane` names the call's op row
 * (`direct-call:<lane>`), `subject.agentSlug` its label in the ledger, and
 * `maxDurationMs` the longest its hold may outlive a process that died
 * mid-call.
 */
export function tokenCallMeter(
  sql: Sql,
  args: {
    organizationId: string;
    subject: DirectCallSubject;
    lane: string;
    maxDurationMs: number;
  },
): CallMeter {
  return {
    async open(call) {
      const admission = await openTokenCall(sql, {
        organizationId: args.organizationId,
        provider: call.provider,
        model: call.model,
        lane: args.lane,
        subject: args.subject,
        promptTokens: call.promptTokens,
        maxOutputTokens: call.maxOutputTokens,
        maxDurationMs: args.maxDurationMs,
      });
      return admission.allowed ? { lease: admission.lease } : null;
    },
    async settle(lease, usage) {
      if (!isDirectCallLease(lease)) return;
      await settleTokenCall(sql, lease, {
        organizationId: args.organizationId,
        ...usage,
      });
    },
    async release(lease) {
      if (!isDirectCallLease(lease)) return;
      await releaseDirectCall(sql, lease);
    },
  };
}
