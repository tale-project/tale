import type { MetricsRange } from '@tale/ui/metrics/metrics-range';

/**
 * What the runs page is told: the payload of `GET /metrics/runs`, as the
 * backend adds it up (`backend/domains/metrics/runs.ts`), the page shows it
 * and the report prints it.
 */

/** Runs by how they ended. A run counts on the day it started. */
export interface RunFigures {
  /** Every run, one that is still going included. */
  runs: number;
  succeeded: number;
  failed: number;
  /** Ended by its time limit. */
  timedOut: number;
  /** Stopped by a person: no success and no failure. */
  cancelled: number;
}

/** One UTC day. */
export interface RunPoint extends RunFigures {
  day: string;
}

export interface AgentRunFigures extends RunFigures {
  /** How long half of the runs took at most, and nineteen in twenty. */
  medianMs: number | null;
  p95Ms: number | null;
}

export interface AgentRuntimeRow extends AgentRunFigures {
  /** The agent runtime's slug; `null` when nothing recorded it. */
  runtime: string | null;
}

export interface AgentRow extends AgentRunFigures {
  /** A project agent's id, or the name of the automation it worked for. */
  agent: string | null;
  /** The project agent's name. */
  displayName?: string;
  automation: boolean;
  lastRunAt: number;
}

export interface AgentRunMetrics {
  summary: AgentRunFigures & {
    /** Runs that went on after an interruption. */
    resumed: number;
  };
  previous: AgentRunFigures;
  /** Every day of the range, oldest first. */
  series: RunPoint[];
  runtimes: AgentRuntimeRow[];
  agents: AgentRow[];
}

export interface AutomationRunFigures extends RunFigures {
  /** Not over yet: at work, waiting for something, or for its turn. */
  running: number;
  waiting: number;
  queued: number;
  averageMs: number | null;
}

export interface AutomationRow extends AutomationRunFigures {
  name: string;
  lastRunAt: number;
}

export interface AutomationRunMetrics {
  summary: AutomationRunFigures;
  previous: AutomationRunFigures;
  /** Every day of the range, oldest first. */
  series: RunPoint[];
  automations: AutomationRow[];
}

export interface RunMetrics {
  range: MetricsRange;
  previousRange: MetricsRange;
  agents: AgentRunMetrics;
  /** `null` while the page is narrowed to something an automation's run has
   * none of: a provider, a model, an agent runtime. */
  automations: AutomationRunMetrics | null;
}

/**
 * The share of the runs that succeeded, of those that ended on their own: one
 * a person stopped says nothing about it, and one still running nothing yet.
 * `null` when none did.
 */
export function successShare(figures: RunFigures): number | null {
  const ended = figures.succeeded + figures.failed + figures.timedOut;
  return ended === 0 ? null : figures.succeeded / ended;
}
