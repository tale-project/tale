export const AUTOMATION_LLM_OP_KIND = 'automation-llm';
/**
 * How long one call may take, bounded independently of the worker that owns
 * it. Ten minutes: a model on a machine of one's own serves a few requests at
 * a time, so a call may wait behind others before its own work begins, and
 * the reply comes in one piece, with no sign of life before it. The same
 * limit decides when the cost of a call that never reported one is booked as
 * its reserved estimate.
 */
export const AUTOMATION_LLM_LIFETIME_MS = 600_000;

/** The durable effect attempt, including nested/repeated node addresses. */
export interface LlmAttemptAddress {
  nodeId: string;
  itemIndex: number;
  pass: number;
  attempt: number;
}
