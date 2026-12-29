/**
 * What the usage page is told: the payload of `GET /governance/usage-metrics`,
 * as the backend folds it out of the usage ledger
 * (`backend/domains/governance/usage-metrics.ts`) and the page shows it.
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

export interface UsageSeriesPoint extends UsageFigures {
  periodKey: string;
}

export interface UsageTopAgent extends UsageFigures {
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

export interface UsageTopModel extends UsageFigures {
  provider: string;
  model: string;
}

export interface UsageTopVoiceModel {
  provider: string;
  model: string;
  requests: number;
  characters: number;
  costCents: number;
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
  /** The window of the same length before it. */
  previous: UsageFigures;
}

/** An API key that is not a person, booking under its own identity
 * (`domains/api_keys/owners.ts`): the team, project or organization it
 * belongs to. */
export interface UsageApiKeyIdentity {
  kind: 'team' | 'project' | 'organization';
  teamName: string | null;
  projectName: string | null;
}

export interface UsageUserRow extends UsageFigures {
  userId: string;
  displayName: string;
  /** Set when the row is an API key's own identity, not a person. */
  apiKey?: UsageApiKeyIdentity;
}

export interface UsageSummary {
  totalRequests: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalCostCents: number;
  totalListCostCents: number;
  activeUsers: number;
  /** Tokens on a subscription or a device's own sign-in, which cost nothing
   * per call, and what they would have cost at OpenRouter's prices. */
  subscriptionTokens: number;
  subscriptionListCostCents: number;
  /** Tokens of models OpenRouter offers no price for: what
   * `totalListCostCents` leaves out. */
  unpricedTokens: number;
  /** Tokens Tale counted itself, because the call ended before its provider
   * reported any. */
  estimatedTokens: number;
}

/** Prior equal-length window totals — drives the summary-card deltas. */
export interface UsagePrevSummary {
  totalRequests: number;
  totalTokens: number;
  totalCostCents: number;
  totalListCostCents: number;
  activeUsers: number;
}

export interface OrgUsageMetrics {
  summary: UsageSummary;
  previousSummary: UsagePrevSummary;
  series: UsageSeriesPoint[];
  teams: UsageTeamRow[];
  projects: UsageProjectRow[];
  topAgents: UsageTopAgent[];
  topModels: UsageTopModel[];
  topVoiceModels: UsageTopVoiceModel[];
  users: UsageUserRow[];
  /** The names behind a team or project filter; `null` for one that is gone. */
  narrowedTo?: { teamName?: string | null; projectName?: string | null };
  /**
   * Set while the window reaches back before the ledger knew cached tokens,
   * teams, projects and OpenRouter's prices: the first day it did, or `null`
   * when it knows none yet. Older usage counts under today's teams, and at
   * what it cost; the project breakdowns start on that day.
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

/** The usage page's whole read. A backend of the release before this one,
 * which can still answer during an upgrade, says nothing of prices. */
export type UsageReportResponse = OrgUsageMetrics & { prices?: UsagePrices };
