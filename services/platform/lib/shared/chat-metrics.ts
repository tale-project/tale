import type { MetricsRange } from '@tale/ui/metrics/metrics-range';

import type { ChatErrorCode } from './chat-errors.ts';

/**
 * What the chats page is told: the payload of `GET /metrics/chats`, as the
 * backend adds it up (`backend/domains/metrics/chats.ts`), the page shows it
 * and the report prints it.
 */

export interface ChatFigures {
  /** The assistant's answers, failed and withheld ones included. */
  replies: number;
  /** The ones that ended in an error. */
  failed: number;
  /** The ones a guardrail withheld. */
  blocked: number;
  /** Replies rated thumbs up, and thumbs down. */
  helpful: number;
  notHelpful: number;
}

/** One UTC day. */
export interface ChatPoint extends ChatFigures {
  day: string;
}

export interface ChatAssistantRow extends ChatFigures {
  /** A project agent's id, or the slug of the workspace's own assistant;
   * `null` for the ratings of a chat that is gone. */
  agent: string | null;
  /** The project agent's name. */
  displayName?: string;
}

export interface ChatModelRow extends ChatFigures {
  /** Empty when no reply of the model says who served it. */
  provider: string;
  model: string;
}

export interface ChatFailure {
  at: number;
  code: ChatErrorCode;
  provider: string | null;
  model: string | null;
  agent: string | null;
  displayName?: string;
}

/** Two models people compared side by side, in alphabetical order. */
export interface ChatMatchup {
  modelLeft: string;
  modelRight: string;
  leftWins: number;
  rightWins: number;
  ties: number;
  bothBad: number;
  total: number;
}

export interface ChatComparisons {
  /** Verdicts on two different models: the matchups' sum. */
  total: number;
  decisive: number;
  ties: number;
  bothBad: number;
  /** Verdicts on two copies of one model, which compare nothing. */
  sameModel: number;
  matchups: ChatMatchup[];
}

export type GuardrailPoint = {
  day: string;
  detected: number;
  blocked: number;
  errors: number;
};

export interface GuardrailMetrics {
  total: number;
  previousTotal: number;
  blocked: number;
  /** What each guardrail did, the most often first: `pii` `detected`, …. */
  events: { filter: string; kind: string; count: number }[];
  series: GuardrailPoint[];
}

export interface ChatMetrics {
  range: MetricsRange;
  previousRange: MetricsRange;
  /** The organization has had a reply at all. */
  hasAnyReply: boolean;
  summary: ChatFigures;
  previous: ChatFigures;
  /** Every day of the range, oldest first. */
  series: ChatPoint[];
  assistants: ChatAssistantRow[];
  models: ChatModelRow[];
  errors: { code: ChatErrorCode; count: number }[];
  /** The newest failures, at most twenty. */
  recentErrors: ChatFailure[];
  comparisons: ChatComparisons;
  /** `null` while the page is narrowed to a provider or a model: what a
   * guardrail saw names neither. */
  guardrails: GuardrailMetrics | null;
}
