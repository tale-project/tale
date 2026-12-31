import type { MetricsRange } from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import {
  AUTOMATION_SUBJECT_ID,
  isSyntheticAgentSlug,
  USAGE_SOURCES,
} from '../../../lib/shared/constants/usage.ts';
import type {
  MetricsFacet,
  MetricsFilter,
  MetricsOption,
  MetricsOptions,
} from '../../../lib/shared/metrics-filter.ts';
import { loadHarnesses } from '../../core/lib/providers/load_system_config.ts';
import { resolveProvidersForOrg } from '../../core/lib/providers/org_providers.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import { usageLedgerRows } from '../governance/usage-rows.ts';
import { agentNames } from './scope.ts';

/** The facets whose choices are what the range has. */
type UsedFacet = 'sources' | 'runtimes' | 'providers' | 'models' | 'agents';

function byLabel(options: MetricsOption[]): MetricsOption[] {
  return options.toSorted((a, b) => a.label.localeCompare(b.label));
}

/** An AI provider's name, the organization's own ones included; one that is
 * gone keeps its slug. */
async function providerNames(
  sql: Sql,
  organizationId: string,
): Promise<Map<string, string>> {
  const slug = await resolveOrgSlug(sql, organizationId);
  if (slug === null) return new Map();
  return new Map(
    resolveProvidersForOrg(slug).map((provider) => [
      provider.name,
      provider.displayName,
    ]),
  );
}

function runtimeNames(): Map<string, string> {
  return new Map(
    loadHarnesses().map((runtime) => [runtime.slug, runtime.displayName]),
  );
}

/**
 * What the filter offers for a range: every team and project there is — an
 * empty one answers "nothing", which is worth knowing — and of people,
 * providers, models, agents and sources the ones that used something in it.
 */
export async function readMetricsOptions(
  sql: Sql,
  organizationId: string,
  range: MetricsRange,
): Promise<MetricsOptions> {
  const [teams, projects, [used], providers] = await Promise.all([
    sql<MetricsOption[]>`
      SELECT "id" AS value, "name" AS label FROM "team"
      WHERE "organizationId" = ${organizationId} ORDER BY lower("name"), "id"
    `,
    sql<MetricsOption[]>`
      SELECT id AS value, name AS label FROM app.projects
      WHERE org_id = ${organizationId}
      ORDER BY archived_at_ms IS NOT NULL, lower(name), id
    `,
    sql<Record<'people' | UsedFacet, string[] | null>[]>`
      WITH ${usageLedgerRows(sql, organizationId, { ...range, filter: {} })}
      SELECT array_agg(DISTINCT person_id) AS people,
             array_agg(DISTINCT source) FILTER (WHERE source <> '') AS sources,
             array_agg(DISTINCT runtime) FILTER (WHERE runtime <> '')
               AS runtimes,
             array_agg(DISTINCT provider) FILTER (WHERE provider <> '')
               AS providers,
             array_agg(DISTINCT model) FILTER (WHERE model <> '') AS models,
             array_agg(DISTINCT agent_slug) FILTER (WHERE agent_slug <> '')
               AS agents
      FROM ledger
      WHERE NOT connector AND (requests > 0 OR total_tokens > 0 OR cost_cents > 0)
    `,
    providerNames(sql, organizationId),
  ]);
  const people = (used?.people ?? []).filter(
    (id) => id !== AUTOMATION_SUBJECT_ID,
  );
  const agents = (used?.agents ?? []).filter(
    (slug) => !isSyntheticAgentSlug(slug),
  );
  const [users, keys, agentLabels] = await Promise.all([
    sql<{ id: string; name: string | null }[]>`
      SELECT "id", "name" FROM "user" WHERE "id" = ANY(${people})
    `,
    // A team's, a project's or the organization's own key spends under an
    // identity of its own; the page filters it by its team or project.
    sql<{ id: string }[]>`
      SELECT principal_user_id AS id FROM app.api_key_owners
      WHERE org_id = ${organizationId} AND owner_kind <> 'member'
        AND principal_user_id = ANY(${people})
    `,
    agentNames(sql, organizationId, agents),
  ]);
  const impersonal = new Set(keys.map((key) => key.id));
  const runtimes = runtimeNames();
  const named = (values: string[], names: Map<string, string>) =>
    byLabel(
      values.map((value) => ({ value, label: names.get(value) ?? value })),
    );
  const sources = used?.sources ?? [];
  return {
    team: [...teams],
    project: [...projects],
    person: byLabel(
      users
        .filter((user) => !impersonal.has(user.id))
        .map((user) => ({ value: user.id, label: user.name ?? user.id })),
    ),
    source: USAGE_SOURCES.filter((source) => sources.includes(source)),
    runtime: named(used?.runtimes ?? [], runtimes),
    provider: named(used?.providers ?? [], providers),
    model: named(used?.models ?? [], new Map()),
    agent: named(agents, agentLabels),
  };
}

/**
 * The names behind a filter's values, for a reader that has no page to look
 * them up in: the report's cover. A team, a project or a person that is gone
 * has none and is left out of the map.
 */
export async function readFilterNames(
  sql: Sql,
  organizationId: string,
  filter: MetricsFilter,
): Promise<Partial<Record<MetricsFacet, Map<string, string>>>> {
  const ids = (facet: MetricsFacet): string[] => [...(filter[facet] ?? [])];
  const namesOf = (rows: readonly { id: string; name: string | null }[]) =>
    new Map(rows.map((row) => [row.id, row.name ?? row.id]));
  const [teams, projects, people, providers, agents] = await Promise.all([
    sql<{ id: string; name: string }[]>`
      SELECT "id", "name" FROM "team"
      WHERE "organizationId" = ${organizationId} AND "id" = ANY(${ids('team')})
    `,
    sql<{ id: string; name: string }[]>`
      SELECT id, name FROM app.projects
      WHERE org_id = ${organizationId} AND id = ANY(${ids('project')})
    `,
    // Members alone: a filter names an id anybody may type.
    sql<{ id: string; name: string | null }[]>`
      SELECT u."id", u."name" FROM "user" u
      JOIN "member" m ON m."userId" = u."id"
      WHERE m."organizationId" = ${organizationId}
        AND u."id" = ANY(${ids('person')})
    `,
    providerNames(sql, organizationId),
    agentNames(sql, organizationId, ids('agent')),
  ]);
  return {
    team: namesOf(teams),
    project: namesOf(projects),
    person: namesOf(people),
    provider: providers,
    runtime: runtimeNames(),
    agent: agents,
  };
}
