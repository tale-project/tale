import { createHash } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import {
  isAutomationSubject,
  type UsageSource,
} from '../../../lib/shared/constants/usage.ts';
import {
  summedTokenCostCents,
  tokenCostCents,
  type TokenCounts,
} from '../../../lib/shared/pricing/token-cost.ts';
import { findActingMember, getUserTeamIds } from '../../auth/membership.ts';
import {
  evaluateFeatureFlags,
  type ResolvedFeatureFlags,
} from '../../core/governance/feature_enforcement.ts';
import { buildPeriodKeyFromTimestamp } from '../../core/governance/helpers.ts';
import {
  evaluateModelAccess,
  filterAccessibleModels,
  type ModelAccessCheckResult,
} from '../../core/governance/model_access_enforcement.ts';
import { findApplicableModelRule } from '../../core/governance/resolve_default_model.ts';
import {
  OPENROUTER_PROVIDER,
  openRouterPriceOf,
} from '../../core/lib/providers/price_overlay.ts';
import { readGovernancePolicyForOrg } from '../../lib/org-config.ts';

/**
 * Governance enforcement over policy FILES — the 0.5 host for the REUSED
 * pure evaluators (`evaluateModelAccess`, `evaluateFeatureFlags`): the
 * configCache mirror died with the V8 runtime, so policies are read
 * straight from the org's governance config tree (the same reader every
 * other 0.5 policy consumer uses), and the verdicts are byte-identical to
 * 0.4's. Usage metering lands in `app.usage_ledger` — the same three
 * period buckets (daily/weekly/monthly) the 0.4 upsert maintained, one
 * atomic `ON CONFLICT` increment per bucket.
 */

async function whoIs(
  sql: Sql,
  organizationId: string,
  userId: string,
): Promise<{ userId: string; teamIds: string[]; role: string | undefined }> {
  const member = await findActingMember(sql, organizationId, userId);
  const teamIds = await getUserTeamIds(sql, organizationId, userId);
  return { userId, teamIds, role: member?.role };
}

/**
 * The Auto picker's one identity-explicit governance read — the 0.5 twin of
 * `governance/internal_queries.resolveModelGovernanceInternal`: the admin's
 * `default_models` pin (dropped when the org's `model_access` policy would
 * refuse it) plus the accessible subset of the catalog the picker offers.
 * The explicit-modelId path short-circuits to the single-model check.
 */
export async function resolveModelGovernanceForUser(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    supportedModels: string[];
    explicitModelId?: string;
  },
): Promise<{
  defaultModel?: { providerName: string; modelId: string };
  accessibleModelRefs: string[];
  explicitAllowed?: { allowed: boolean; reason?: string };
}> {
  if (args.explicitModelId !== undefined) {
    const verdict = await checkModelAccessForUser(sql, {
      organizationId: args.organizationId,
      userId: args.userId,
      modelId: args.explicitModelId,
    });
    return { accessibleModelRefs: [], explicitAllowed: verdict };
  }
  const who = await whoIs(sql, args.organizationId, args.userId);
  const accessConfig = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'model_access',
  );
  const whoFacts = {
    userId: who.userId,
    teamIds: who.teamIds,
    userRole: who.role,
  };

  let defaultModel: { providerName: string; modelId: string } | undefined;
  const defaults = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'default_models',
  );
  if (defaults?.enabled === true && defaults.rules.length > 0) {
    const rule = findApplicableModelRule(defaults.rules, who.teamIds, who.role);
    if (rule) {
      const pinAllowed = evaluateModelAccess(
        accessConfig,
        whoFacts,
        rule.modelId,
      );
      if (pinAllowed.allowed) {
        defaultModel = {
          providerName: rule.providerName,
          modelId: rule.modelId,
        };
      }
    }
  }

  // The candidates are the catalog's own ids (`z-ai/glm-5.1`, `glm-5.2`,
  // `claude-sonnet-4-6`): a vendor slash is PART of the id, never a
  // qualifier. The evaluator normalizes both the rule lists and the
  // candidates through the one ref grammar (`stripModelRefQualifier` —
  // the optional `provider:` prefix and `@quant` suffix), so the ids go in
  // unmodified — exactly what the composer's picker filter
  // (`getAccessibleModelsForUser`) does, which is what keeps Auto and the
  // picker agreeing on the accessible set.
  const accessibleModelRefs = filterAccessibleModels(
    accessConfig,
    whoFacts,
    args.supportedModels,
  );
  return {
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    accessibleModelRefs,
  };
}

/** The picker's accessible subset of a candidate list — the pure filter over
 * the org's `model_access` file for one member. */
export async function getAccessibleModelsForUser(
  sql: Sql,
  args: { organizationId: string; userId: string; modelIds: string[] },
): Promise<string[]> {
  const config = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'model_access',
  );
  const who = await whoIs(sql, args.organizationId, args.userId);
  return filterAccessibleModels(
    config,
    { userId: who.userId, teamIds: who.teamIds, userRole: who.role },
    args.modelIds,
  );
}

/** The accessible subset of a candidate list for the organization's members
 * as a whole — a member of no team, under the rules every member is under —
 * for a choice made for the organization rather than for one person: the
 * model a shipped pack is given when its own is not served. */
export async function getAccessibleModelsForMembers(
  sql: Sql,
  args: { organizationId: string; modelIds: string[] },
): Promise<string[]> {
  const config = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'model_access',
  );
  return filterAccessibleModels(
    config,
    { userId: '', teamIds: [], userRole: 'member' },
    args.modelIds,
  );
}

/** The turn-boundary model-access verdict (the picker filter's server twin). */
export async function checkModelAccessForUser(
  sql: Sql,
  args: { organizationId: string; userId: string; modelId: string },
): Promise<ModelAccessCheckResult> {
  const config = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'model_access',
  );
  const who = await whoIs(sql, args.organizationId, args.userId);
  return evaluateModelAccess(
    config,
    { userId: who.userId, teamIds: who.teamIds, userRole: who.role },
    args.modelId,
  );
}

async function resolveFeatureFlagsForUser(
  sql: Sql,
  args: { organizationId: string; userId: string },
): Promise<ResolvedFeatureFlags> {
  const config = await readGovernancePolicyForOrg(
    sql,
    args.organizationId,
    'feature_flags',
  );
  const who = await whoIs(sql, args.organizationId, args.userId);
  return evaluateFeatureFlags(config, who);
}

/** The turn lane's context cap. Null = no cap applies. */
export async function getContextCapForUser(
  sql: Sql,
  args: { organizationId: string; userId: string },
): Promise<number | null> {
  const flags = await resolveFeatureFlagsForUser(sql, args);
  return flags.maxContextTokens ?? null;
}

/** How a call was paid for: by what it used, or by a plan the organization
 * pays its provider for apart from Tale — a coding agent's subscription, a
 * device's own sign-in — which costs nothing per call. */
export type UsageBilling = 'metered' | 'subscription';

export interface UsageLedgerEntryInput extends TokenCounts {
  organizationId: string;
  userId: string;
  /** What the call cost the organization: the provider's own charge where it
   * reports one, else its price for these tokens; 0 on a subscription. */
  costEstimateCents: number;
  /** The calls the counts add up, when the lane knows them: a long prompt is
   * dearer, so what they cost through OpenRouter is worked out call by call.
   * Without them the sum is priced as short prompts. */
  calls?: readonly TokenCounts[];
  billing?: UsageBilling;
  /** What asked for the call; `null` for a connector's, which is counted
   * apart and is no part of any usage figure. */
  source: UsageSource | null;
  /** The agent runtime it ran on (`claude-code`, `codex`, …), if on one. */
  runtime?: string;
  /** The counts are the platform's own: the call ended before its provider
   * reported any. */
  estimated?: boolean;
  timestamp: number;
  agentSlug?: string;
  model?: string;
  provider?: string;
  apiKeyId?: string;
  connectorName?: string;
  connectorOperation?: string;
  connectorCallCount?: number;
  /** The model requests this row is: one by default. A connector call is
   * none — it is counted on `connector_call_count`, and a request cap
   * counts model requests only. */
  requestCount?: number;
  /** TTS lane: synthesized characters, accumulated on the bucket. */
  characterCount?: number;
  /** Transcription lane: audio seconds, accumulated on the bucket. */
  audioDurationSec?: number;
  /** The projects the spend belongs to: named on the ledger row, and booked
   * on each project's own buckets (`app.project_usage`), which a `project`
   * budget rule reads — a run of an automation bound to several projects
   * belongs to each. */
  projectIds?: readonly string[];
}

const ALL_PERIODS = ['daily', 'weekly', 'monthly'] as const;

/**
 * What a call cost through OpenRouter, or would have. A call OpenRouter
 * served cost what it cost; one that is not measured in tokens — speech,
 * audio, an image — is taken at its own price. Every other is priced from
 * the price book, whoever served it and however it was paid for. A model
 * OpenRouter does not offer has no such figure: its tokens are counted as
 * unpriced, so a total can say what it leaves out.
 */
function listCostOf(entry: UsageLedgerEntryInput): {
  listCostCents: number;
  unpricedTokens: number;
} {
  const tokens = entry.inputTokens + entry.outputTokens;
  if (tokens === 0 || entry.provider === OPENROUTER_PROVIDER) {
    return { listCostCents: entry.costEstimateCents, unpricedTokens: 0 };
  }
  const pricing = openRouterPriceOf(entry.provider, entry.model);
  if (pricing === undefined) {
    return { listCostCents: 0, unpricedTokens: tokens };
  }
  return {
    listCostCents:
      entry.calls === undefined
        ? summedTokenCostCents(entry, pricing)
        : entry.calls.reduce(
            (sum, call) => sum + tokenCostCents(call, pricing),
            0,
          ),
    unpricedTokens: 0,
  };
}

/**
 * The teams a call counts toward: the ones its person is in as it is booked,
 * or the team a team's own API key belongs to — the same work a team's budget
 * counts (`budget-gate.ts`). A run nobody started counts toward none.
 */
async function teamsOf(
  sql: Sql | TransactionSql,
  organizationId: string,
  userId: string,
): Promise<string[]> {
  if (isAutomationSubject(userId)) return [];
  const rows = await sql<{ teamId: string }[]>`
    SELECT tm."teamId" AS "teamId"
    FROM "teamMember" tm
    JOIN "team" t ON t."id" = tm."teamId"
    WHERE tm."userId" = ${userId} AND t."organizationId" = ${organizationId}
    UNION
    SELECT o.team_id
    FROM app.api_key_owners o
    WHERE o.principal_user_id = ${userId} AND o.org_id = ${organizationId}
      AND o.owner_kind = 'team' AND o.team_id IS NOT NULL
  `;
  return rows.map((row) => row.teamId).toSorted();
}

/** One billable call → three period buckets, each an atomic upsert — and,
 * for spend that belongs to projects, each project's three as well. */
export async function incrementUsageLedger(
  sql: Sql | TransactionSql,
  entry: UsageLedgerEntryInput,
): Promise<void> {
  const totalTokens = entry.inputTokens + entry.outputTokens;
  const cachedTokens = entry.cachedInputTokens ?? 0;
  const cacheWriteTokens = entry.cacheWriteInputTokens ?? 0;
  const reasoningTokens = entry.reasoningTokens ?? 0;
  const estimatedTokens = entry.estimated === true ? totalTokens : 0;
  const requests = entry.requestCount ?? 1;
  const billing = entry.billing ?? 'metered';
  const { listCostCents, unpricedTokens } = listCostOf(entry);
  const teamIds = await teamsOf(sql, entry.organizationId, entry.userId);
  const projectIds = [...new Set(entry.projectIds ?? [])].toSorted();
  const runtime = entry.runtime ?? null;
  // The dimensions a bucket key cannot hold as they are: the sets can outgrow
  // an index entry.
  const scopeKey = createHash('sha256')
    .update(
      JSON.stringify([billing, teamIds, projectIds, entry.source, runtime]),
    )
    .digest('hex')
    .slice(0, 32);
  const now = Date.now();
  for (const period of ALL_PERIODS) {
    const periodKey = buildPeriodKeyFromTimestamp(period, entry.timestamp);
    await sql`
      INSERT INTO app.usage_ledger_scoped AS ledger (
        org_id, user_id, period_key, granularity, agent_slug, model,
        provider, api_key_id, connector_name, connector_operation,
        billing, team_ids, project_ids, source, runtime, scope_key,
        input_tokens, output_tokens, total_tokens, cached_input_tokens,
        cache_write_tokens, reasoning_tokens, estimated_tokens,
        unpriced_tokens, cost_estimate_cents, list_cost_cents,
        request_count, connector_call_count, character_count,
        audio_duration_sec, updated_at_ms
      ) VALUES (
        ${entry.organizationId}, ${entry.userId}, ${periodKey}, ${period},
        ${entry.agentSlug ?? null}, ${entry.model ?? null},
        ${entry.provider ?? null}, ${entry.apiKeyId ?? null},
        ${entry.connectorName ?? null}, ${entry.connectorOperation ?? null},
        ${billing}, ${teamIds}, ${projectIds}, ${entry.source}, ${runtime},
        ${scopeKey},
        ${entry.inputTokens}, ${entry.outputTokens}, ${totalTokens},
        ${cachedTokens}, ${cacheWriteTokens}, ${reasoningTokens},
        ${estimatedTokens}, ${unpricedTokens},
        ${entry.costEstimateCents}, ${listCostCents}, ${requests},
        ${entry.connectorCallCount ?? 0},
        ${entry.characterCount ?? null}, ${entry.audioDurationSec ?? null},
        ${now}
      )
      ON CONFLICT (
        org_id, user_id, period_key,
        coalesce(agent_slug, ''), coalesce(model, ''), coalesce(provider, ''),
        coalesce(api_key_id, ''), coalesce(connector_name, ''),
        coalesce(connector_operation, ''), scope_key
      ) DO UPDATE SET
        input_tokens = ledger.input_tokens + EXCLUDED.input_tokens,
        output_tokens =
          ledger.output_tokens + EXCLUDED.output_tokens,
        total_tokens = ledger.total_tokens + EXCLUDED.total_tokens,
        cached_input_tokens =
          ledger.cached_input_tokens + EXCLUDED.cached_input_tokens,
        cache_write_tokens =
          ledger.cache_write_tokens + EXCLUDED.cache_write_tokens,
        reasoning_tokens =
          ledger.reasoning_tokens + EXCLUDED.reasoning_tokens,
        estimated_tokens =
          ledger.estimated_tokens + EXCLUDED.estimated_tokens,
        unpriced_tokens = ledger.unpriced_tokens + EXCLUDED.unpriced_tokens,
        cost_estimate_cents =
          ledger.cost_estimate_cents
            + EXCLUDED.cost_estimate_cents,
        list_cost_cents = ledger.list_cost_cents + EXCLUDED.list_cost_cents,
        request_count = ledger.request_count + EXCLUDED.request_count,
        connector_call_count =
          ledger.connector_call_count
            + EXCLUDED.connector_call_count,
        character_count =
          CASE
            WHEN ledger.character_count IS NULL
              AND EXCLUDED.character_count IS NULL THEN NULL
            ELSE coalesce(ledger.character_count, 0)
              + coalesce(EXCLUDED.character_count, 0)
          END,
        audio_duration_sec =
          CASE
            WHEN ledger.audio_duration_sec IS NULL
              AND EXCLUDED.audio_duration_sec IS NULL THEN NULL
            ELSE coalesce(ledger.audio_duration_sec, 0)
              + coalesce(EXCLUDED.audio_duration_sec, 0)
          END,
        updated_at_ms = ${now}
    `;
    // A project's buckets count requests, tokens and cost alone: a row that
    // adds none of them — a connector call — leaves them as they are.
    const countsInProjects =
      requests > 0 || totalTokens > 0 || entry.costEstimateCents > 0;
    for (const projectId of countsInProjects ? projectIds : []) {
      await sql`
        INSERT INTO app.project_usage (
          org_id, project_id, granularity, period_key, input_tokens,
          output_tokens, total_tokens, cached_input_tokens,
          cache_write_tokens, reasoning_tokens, estimated_tokens,
          unpriced_tokens, cost_estimate_cents, list_cost_cents,
          request_count, updated_at_ms
        ) VALUES (
          ${entry.organizationId}, ${projectId}, ${period},
          ${periodKey}, ${entry.inputTokens}, ${entry.outputTokens},
          ${totalTokens}, ${cachedTokens}, ${cacheWriteTokens},
          ${reasoningTokens}, ${estimatedTokens}, ${unpricedTokens},
          ${entry.costEstimateCents}, ${listCostCents}, ${requests}, ${now}
        )
        ON CONFLICT (org_id, project_id, period_key) DO UPDATE SET
          input_tokens = app.project_usage.input_tokens + EXCLUDED.input_tokens,
          output_tokens =
            app.project_usage.output_tokens + EXCLUDED.output_tokens,
          total_tokens = app.project_usage.total_tokens + EXCLUDED.total_tokens,
          cached_input_tokens =
            app.project_usage.cached_input_tokens
              + EXCLUDED.cached_input_tokens,
          cache_write_tokens =
            app.project_usage.cache_write_tokens
              + EXCLUDED.cache_write_tokens,
          reasoning_tokens =
            app.project_usage.reasoning_tokens + EXCLUDED.reasoning_tokens,
          estimated_tokens =
            app.project_usage.estimated_tokens + EXCLUDED.estimated_tokens,
          unpriced_tokens =
            app.project_usage.unpriced_tokens + EXCLUDED.unpriced_tokens,
          cost_estimate_cents =
            app.project_usage.cost_estimate_cents
              + EXCLUDED.cost_estimate_cents,
          list_cost_cents =
            app.project_usage.list_cost_cents + EXCLUDED.list_cost_cents,
          request_count =
            app.project_usage.request_count + EXCLUDED.request_count,
          updated_at_ms = ${now}
      `;
    }
  }
}

/**
 * One connector call, counted as such: on `connector_call_count`, never as
 * a model request — a request cap counts model requests only — under whoever
 * made it, the API key it came with and the projects it was made in.
 */
export async function recordConnectorUsage(
  sql: Sql | TransactionSql,
  args: {
    organizationId: string;
    userId: string;
    agentSlug?: string;
    apiKeyId?: string;
    connectorName: string;
    connectorOperation: string;
    costEstimateCents: number;
    timestamp: number;
    /** The projects the call was made in: a project chat's, a run's. */
    projectIds?: readonly string[];
  },
): Promise<void> {
  await incrementUsageLedger(sql, {
    organizationId: args.organizationId,
    userId: args.userId,
    ...(args.projectIds !== undefined && args.projectIds.length > 0
      ? { projectIds: args.projectIds }
      : {}),
    inputTokens: 0,
    outputTokens: 0,
    costEstimateCents: args.costEstimateCents,
    timestamp: args.timestamp,
    ...(args.agentSlug !== undefined ? { agentSlug: args.agentSlug } : {}),
    ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    connectorName: args.connectorName,
    connectorOperation: args.connectorOperation,
    source: null,
    connectorCallCount: 1,
    requestCount: 0,
  });
}
