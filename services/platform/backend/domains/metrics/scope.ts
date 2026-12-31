import {
  dayStart,
  previousRange,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import { CHAT_ASSISTANT_SLUG } from '../../../lib/shared/constants/usage.ts';
import type {
  MetricsFacet,
  MetricsFilter,
} from '../../../lib/shared/metrics-filter.ts';

/** What every read of the metrics takes: whole UTC days, and what they are
 * narrowed to. */
export interface MetricsQuery {
  range: MetricsRange;
  filter?: MetricsFilter;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The moments a read scans: from the first day of the days before, with the
 * range's first moment between the two and its last day whole. */
export function scanWindow(range: MetricsRange): {
  scanStart: number;
  start: number;
  end: number;
} {
  return {
    scanStart: dayStart(previousRange(range).from),
    start: dayStart(range.from),
    end: dayStart(range.to) + DAY_MS,
  };
}

/** The day a database counted since 1970 (`created_at_ms / DAY_MS`). */
export function dayOfEpoch(epochDay: number): string {
  return utcDay(epochDay * DAY_MS);
}

/** A facet's values as a query parameter: `null` narrows nothing. */
export function facetValues(
  filter: MetricsFilter,
  facet: MetricsFacet,
): string[] | null {
  const values = filter[facet];
  return values === undefined || values.length === 0 ? null : [...values];
}

/**
 * Whose work a filter by person and team leaves: the people named, those of
 * them who are in a named team, or `null` for everybody. Chats and runs do not
 * record the team of their moment the way the usage ledger does, so a team is
 * its people of today — and the identities of the team's own API keys.
 */
export async function peopleOf(
  sql: Sql,
  organizationId: string,
  filter: MetricsFilter,
): Promise<string[] | null> {
  const people = facetValues(filter, 'person');
  const teams = facetValues(filter, 'team');
  if (teams === null) return people;
  const members = await sql<{ id: string }[]>`
    SELECT tm."userId" AS id
    FROM "teamMember" tm JOIN "team" t ON t."id" = tm."teamId"
    WHERE t."organizationId" = ${organizationId} AND t."id" = ANY(${teams})
    UNION
    SELECT o.principal_user_id FROM app.api_key_owners o
    WHERE o.org_id = ${organizationId} AND o.owner_kind = 'team'
      AND o.team_id = ANY(${teams})
  `;
  const ids = members.map((member) => member.id);
  return people === null ? ids : ids.filter((id) => people.includes(id));
}

/**
 * Who a chat is with, as SQL over its thread (`tm`): the project agent that
 * answers in it now, else the assistant its own row recorded (`recorded`) or
 * the thread names. A chat that names none is with the workspace's assistant,
 * under the slug its usage is booked under, so one filter finds both. What is
 * left of a chat that is gone has nobody.
 */
export function chatAssistant(sql: Sql, recorded?: ReturnType<Sql>) {
  return sql`coalesce(tm.chat_agent_id, ${recorded ?? sql`NULL`}, tm.agent_slug,
    CASE WHEN tm.thread_id IS NOT NULL THEN ${CHAT_ASSISTANT_SLUG}::text END)`;
}

/** The names of project agents among the slugs work is recorded under; a chat
 * assistant's slug and an automation's name are names already. */
export async function agentNames(
  sql: Sql,
  organizationId: string,
  slugs: readonly (string | null)[],
): Promise<Map<string, string>> {
  const ids = [...new Set(slugs.filter((slug) => slug !== null))];
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; name: string }[]>`
    SELECT id, name FROM app.project_agents
    WHERE org_id = ${organizationId} AND id = ANY(${ids})
  `;
  return new Map(rows.map((row) => [row.id, row.name]));
}
