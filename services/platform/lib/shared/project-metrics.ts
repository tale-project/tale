import type { MetricsRange } from '@tale/ui/metrics/metrics-range';

import type { ProjectUsage, UsageFigures } from './usage-metrics.ts';

/**
 * What the projects page is told: the payloads of `GET /metrics/projects` (one
 * row per project) and `GET /metrics/projects/:id` (one project's days), as
 * the backend adds them up (`backend/domains/tasks/metrics.ts` and
 * `project-list-metrics.ts`), the page shows them and the report prints them.
 */

/** What was delivered. A task counts on the day it moved. */
export interface DeliveryFigures {
  created: number;
  completed: number;
  /** The completed tasks an agent was assigned to. */
  completedByAgents: number;
  cancelled: number;
  /** The time from a task's first move into In progress, or its claim, to
   * Done, added up over `cycleCount` tasks: one that was never in progress
   * has none. */
  cycleMs: number;
  cycleCount: number;
  agentRuns: number;
  agentRunsFailed: number;
}

/** What one project's page adds. */
export interface ProjectFigures extends DeliveryFigures {
  reviewsPassed: number;
  /** Reviews that sent a task back. */
  changesRequested: number;
  /** Questions agents asked people. */
  questions: number;
}

export type OpenTasks = Record<
  'backlog' | 'todo' | 'in_progress' | 'in_review',
  number
>;

/** One UTC day of a project. */
export interface ProjectDay extends ProjectFigures {
  day: string;
  /** The board as the day ended. */
  open: OpenTasks;
  overdue: number;
  /** In progress, and not moved for a day. */
  stale: number;
}

export interface ProjectMetrics {
  range: MetricsRange;
  previousRange: MetricsRange;
  project: { id: string; name: string };
  summary: ProjectFigures;
  previous: ProjectFigures;
  /** Every day of the range, oldest first. */
  series: ProjectDay[];
  /** What the project used of AI. */
  usage: ProjectUsage;
  /** The project's history is longer than one read holds: the figures are at
   * least these. */
  capped: boolean;
}

export interface ProjectListRow extends DeliveryFigures {
  projectId: string;
  name: string;
  archived: boolean;
  usage: UsageFigures;
}

export interface ProjectListMetrics {
  range: MetricsRange;
  previousRange: MetricsRange;
  summary: DeliveryFigures;
  previous: DeliveryFigures;
  series: (Pick<DeliveryFigures, 'created' | 'completed' | 'cancelled'> & {
    day: string;
  })[];
  /** Every project in use, and an archived one that had work in the range. */
  projects: ProjectListRow[];
}

/** How long a completed task took on average; `null` when none was timed. */
export function averageCycleMs(
  figures: Pick<DeliveryFigures, 'cycleMs' | 'cycleCount'>,
): number | null {
  return figures.cycleCount === 0 ? null : figures.cycleMs / figures.cycleCount;
}

/** How often people had to step in, per agent run: reviews that sent a task
 * back, and questions the agent asked. `null` without a run. */
export function interventionShare(
  figures: Pick<ProjectFigures, 'changesRequested' | 'questions' | 'agentRuns'>,
): number | null {
  return figures.agentRuns === 0
    ? null
    : (figures.changesRequested + figures.questions) / figures.agentRuns;
}
