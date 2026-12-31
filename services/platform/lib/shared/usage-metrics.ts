import type { MetricsRange } from '@tale/ui/metrics/metrics-range';

import type { UsageSource } from './constants/usage.ts';

/**
 * What the usage page is told: the payload of `GET /metrics/usage`, as the
 * backend folds it out of the usage ledger
 * (`backend/domains/governance/usage-metrics.ts`), the page shows it and the
 * report prints it.
 */

/** What every row of the usage page adds up. */
export interface UsageFigures {
  /** Model requests; a connector call is none. */
  requests: number;
  /** All input, the shares below included. */
  inputTokens: number;
  /** The input the provider read from its prompt cache. */
  cachedInputTokens: number;
  /** The input it wrote to its cache. */
  cacheWriteTokens: number;
  /** All output, reasoning included. */
  outputTokens: number;
  reasoningTokens: number;
  tokens: number;
  /** What the calls cost the organization: nothing on a subscription. */
  costCents: number;
  /** What the same tokens cost at OpenRouter's prices, whoever served them
   * and however they were paid for. */
  listCostCents: number;
}

/** One UTC day. */
export interface UsagePoint extends UsageFigures {
  day: string;
}

export interface UsageAssistantRow extends UsageFigures {
  // Real agent slug, or one of DIRECT_API_SLUG / CONNECTOR_SLUG /
  // TRANSCRIPTION_SLUG when the row has no owning assistant (direct-model
  // API call, agentless connector call, or file-pipeline transcription).
  // Never null — every ledger row resolves to exactly one bucket via
  // bucketAgentSlug() so the UI can render a precise label.
  agentSlug: string;
  /** The name behind a slug that is an id the read side resolved — a
   * project agent books under its id (`governance/README.md`). Absent for a
   * chat assistant's slug, an automation's name and the sentinels. */
  displayName?: string;
}

export interface UsageProviderRow extends UsageFigures {
  provider: string;
}

export interface UsageModelRow extends UsageFigures {
  provider: string;
  model: string;
}

export interface UsageVoiceModelRow {
  provider: string;
  model: string;
  requests: number;
  characters: number;
  costCents: number;
}

/** What asked for the calls: a part of the product, and the agent runtime
 * they ran on, if on one. */
export interface UsageSourceRow extends UsageFigures {
  /** `null`: booked before the ledger recorded it. */
  source: UsageSource | null;
  runtime: string | null;
}

/** What a team's people used while they were in it. Somebody in two teams
 * counts in both, so the rows can add up to more than the total. */
export interface UsageTeamRow extends UsageFigures {
  /** `null`: people in no team, and automations nobody started. */
  teamId: string | null;
  /** `null` as well for a team that is gone. */
  name: string | null;
}

/** What was used in a project: its chats, tasks and automations. */
export interface UsageProjectRow extends UsageFigures {
  /** `null`: not in a project. */
  projectId: string | null;
  /** `null` as well for a project that is gone. */
  name: string | null;
}

/** What one project used, on its own metrics page. */
export interface ProjectUsage {
  current: UsageFigures;
  /** The days before it, as many. */
  previous: UsageFigures;
  /** Every day of the range, oldest first. */
  series: UsagePoint[];
}

/** An API key that is not a person, booking under its own identity
 * (`domains/api_keys/owners.ts`): the team, project or organization it
 * belongs to. */
export interface UsageApiKeyIdentity {
  kind: 'team' | 'project' | 'organization';
  teamName: string | null;
  projectName: string | null;
}

export interface UsagePersonRow extends UsageFigures {
  userId: string;
  displayName: string;
  /** Set when the row is an API key's own identity, not a person. */
  apiKey?: UsageApiKeyIdentity;
}

/** What a range adds up to. */
export interface UsageTotals extends UsageFigures {
  activeUsers: number;
}

export interface UsageSummary extends UsageTotals {
  /** Tokens on a subscription or a device's own sign-in, which cost nothing
   * per call, and what they would have cost at OpenRouter's prices. */
  subscriptionTokens: number;
  subscriptionListCostCents: number;
  /** Tokens of models OpenRouter offers no price for: what
   * `listCostCents` leaves out. */
  unpricedTokens: number;
  /** Tokens Tale counted itself, because the call ended before its provider
   * reported any. */
  estimatedTokens: number;
}

export interface OrgUsageMetrics {
  /** The days the figures are of, and the days before they compare with. */
  range: MetricsRange;
  previousRange: MetricsRange;
  summary: UsageSummary;
  previous: UsageTotals;
  /** Every day of the range, oldest first. */
  series: UsagePoint[];
  teams: UsageTeamRow[];
  projects: UsageProjectRow[];
  people: UsagePersonRow[];
  sources: UsageSourceRow[];
  providers: UsageProviderRow[];
  models: UsageModelRow[];
  voiceModels: UsageVoiceModelRow[];
  assistants: UsageAssistantRow[];
  /**
   * Set while the range reaches back before the ledger knew cached tokens,
   * teams, projects, sources and OpenRouter's prices: the first day it did,
   * or `null` when it knows none yet. Older usage counts under today's teams,
   * and at what it cost; the project breakdowns start on that day.
   */
  olderUsage?: { detailedSince: string | null };
}

/** The prices the OpenRouter figures come from. */
export interface UsagePrices {
  /** When they were read from OpenRouter; `null` for a deployment that has
   * none at all. */
  capturedAt: string | null;
  /** They came with the image, or the deployment read them itself. */
  origin: 'shipped' | 'refreshed';
  /** The last attempt to read newer ones failed. */
  failed: boolean;
  /** They are read once a day (`MODEL_PRICE_REFRESH` is not `off`). */
  automatic: boolean;
}

/** The usage page's whole read. */
export type UsageReportResponse = OrgUsageMetrics & { prices: UsagePrices };
