import type { MetricsNamed } from './types.ts';

/** A text of another topic of the message catalogs. */
export interface NamedText {
  topic: 'tasks' | 'governance';
  key: string;
}

const GUARDRAILS: Record<string, string> = {
  pii: 'guardrailsOverview.filterNames.pii',
  chat_filter: 'guardrailsOverview.filterNames.chatFilter',
  moderation_provider: 'guardrailsOverview.filterNames.moderation',
};

const GUARDRAIL_EVENTS: Record<string, string> = {
  detected: 'guardrailsOverview.recentEvents.kindDetected',
  blocked: 'guardrailsOverview.recentEvents.kindBlocked',
  step_error: 'guardrailsOverview.recentEvents.kindStepError',
  circuit_open: 'guardrailsOverview.recentEvents.kindCircuitOpen',
};

/** Where the catalogs keep what another part of Tale calls something: the
 * metrics use its word and keep none of their own. `null` for a value that
 * part has no word for, which is then shown as it is. */
export function namedText(kind: MetricsNamed, value: string): NamedText | null {
  if (kind === 'taskStatus') return { topic: 'tasks', key: `status.${value}` };
  const key = (kind === 'guardrail' ? GUARDRAILS : GUARDRAIL_EVENTS)[value];
  return key === undefined ? null : { topic: 'governance', key };
}
