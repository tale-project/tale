import {
  daysOf,
  previousRange,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';

import {
  bucketAgentSlug,
  classifyUsageRow,
  isAutomationSubject,
  usageLedgerSubject,
  type UsageSource,
} from '../../../lib/shared/constants/usage';
import type {
  OrgUsageMetrics,
  UsageApiKeyIdentity,
  UsageAssistantRow,
  UsageFigures,
  UsageModelRow,
  UsagePersonRow,
  UsagePoint,
  UsageProjectRow,
  UsageProviderRow,
  UsageSourceRow,
  UsageTeamRow,
  UsageVoiceModelRow,
} from '../../../lib/shared/usage-metrics';

/** One aggregate of the ledger, as SQL answers it: a window's rows added up
 * over the one dimension its section shows, and over what kind of row it is
 * (`classifyUsageRow`), which no aggregate may mix. */
export interface UsageAggregate extends UsageFigures {
  section:
    | 'series'
    | 'user'
    | 'agent'
    | 'model'
    | 'source'
    | 'team'
    | 'project';
  /** The range asked for; `false` is the days before it. */
  current: boolean;
  /** The dimension's value: the day, the subject, the slug, the model, the
   * source, the team, the project. */
  key: string | null;
  provider: string | null;
  runtime: string | null;
  connector: boolean;
  audio: boolean;
  speech: boolean;
  characters: number;
  subscriptionTokens: number;
  subscriptionListCostCents: number;
  unpricedTokens: number;
  estimatedTokens: number;
  /** Some of it was booked before the ledger had its newer measures. */
  older: boolean;
}

export interface UsageNameResolvers {
  users(ids: string[]): Promise<Map<string, string>>;
  agents(slugs: string[]): Promise<Map<string, string>>;
  teams(ids: string[]): Promise<Map<string, string>>;
  projects(ids: string[]): Promise<Map<string, string>>;
  /** Which of the subjects are API keys rather than people: no active user,
   * and a row the table labels as a key. */
  apiKeys(userIds: string[]): Promise<Map<string, UsageApiKeyIdentity>>;
}

const FIGURES = [
  'requests',
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens',
  'tokens',
  'costCents',
  'listCostCents',
] as const satisfies readonly (keyof UsageFigures)[];

function noFigures(): UsageFigures {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    tokens: 0,
    costCents: 0,
    listCostCents: 0,
  };
}

function add(to: UsageFigures, from: UsageFigures): void {
  for (const figure of FIGURES) to[figure] += from[figure];
}

/** Cents to the millionth: what adding up floating point leaves behind that is
 * noise. */
const tidyCents = (cents: number): number => Math.round(cents * 1e6) / 1e6;

export function sumFigures(rows: readonly UsageFigures[]): UsageFigures {
  const total = noFigures();
  for (const row of rows) add(total, row);
  total.costCents = tidyCents(total.costCents);
  total.listCostCents = tidyCents(total.listCostCents);
  return total;
}

/** The rows of one table, one per value of its dimension. */
class Buckets<Row extends UsageFigures> {
  private readonly rows = new Map<string, Row>();

  add(key: string, from: UsageFigures, create: () => Row): Row {
    let row = this.rows.get(key);
    if (row === undefined) {
      row = create();
      this.rows.set(key, row);
    }
    add(row, from);
    return row;
  }

  /**
   * The dearest first, by what they cost at OpenRouter's prices: the one
   * figure that compares work on a subscription, which costs nothing per
   * call, with metered work, and speech and images, which use few tokens or
   * none, with text. A model OpenRouter has no price for counts at what it
   * cost. Tokens and the key break ties, so the order never moves between
   * two reads. A row nothing was used in is left out: connector calls alone
   * are counted apart, never as a model request.
   */
  ranked(): Row[] {
    const worth = (row: Row) => Math.max(row.listCostCents, row.costCents);
    return [...this.rows]
      .filter(([, row]) => row.requests > 0 || row.tokens > 0 || worth(row) > 0)
      .toSorted(
        ([aKey, a], [bKey, b]) =>
          worth(b) - worth(a) ||
          b.tokens - a.tokens ||
          aKey.localeCompare(bKey),
      )
      .map(([, row]) => row);
  }
}

/** The usage page's payload out of the ledger's aggregates — pure, but for
 * the names it asks for. */
export async function foldOrgUsageMetrics(
  aggregates: readonly UsageAggregate[],
  range: MetricsRange,
  names: UsageNameResolvers,
): Promise<OrgUsageMetrics> {
  const total = noFigures();
  const previous = noFigures();
  const apart = {
    subscriptionTokens: 0,
    subscriptionListCostCents: 0,
    unpricedTokens: 0,
    estimatedTokens: 0,
  };
  const series = new Map<string, UsagePoint>(
    daysOf(range).map((day) => [day, { day, ...noFigures() }]),
  );
  const assistants = new Buckets<UsageAssistantRow>();
  const models = new Buckets<UsageModelRow>();
  const providers = new Buckets<UsageProviderRow>();
  const voices = new Buckets<UsageFigures & UsageVoiceModelRow>();
  const sources = new Buckets<UsageSourceRow>();
  const people = new Buckets<UsagePersonRow>();
  const teams = new Buckets<UsageTeamRow>();
  const projects = new Buckets<UsageProjectRow>();
  const active = { current: new Set<string>(), previous: new Set<string>() };
  let older = false;

  for (const row of aggregates) {
    const kind = classifyUsageRow({
      ...(row.connector ? { connectorName: 'connector' } : {}),
      ...(row.audio ? { audioDurationSec: 1 } : {}),
      ...(row.speech ? { characterCount: 1 } : {}),
    });
    switch (row.section) {
      case 'series': {
        if (!row.current) {
          add(previous, row);
          break;
        }
        add(total, row);
        apart.subscriptionTokens += row.subscriptionTokens;
        apart.subscriptionListCostCents += row.subscriptionListCostCents;
        apart.unpricedTokens += row.unpricedTokens;
        apart.estimatedTokens += row.estimatedTokens;
        older ||= row.older;
        const point = series.get(row.key ?? '');
        if (point !== undefined) add(point, row);
        break;
      }
      case 'user': {
        // The PERSON the row books under. Rows written before the workflow
        // lane derived the subject from the run's starter carry a door form
        // (`user:<id>`, `api-key:<id>`, `trigger:<id>`); they are the same
        // member's spend (or the automation bucket's) and fold onto one row.
        const userId = usageLedgerSubject(row.key ?? '');
        // The automation sentinel is a bucket, not a member — it holds the
        // spend of trigger-started runs and never counts as an active user.
        if (row.requests > 0 && !isAutomationSubject(userId)) {
          active[row.current ? 'current' : 'previous'].add(userId);
        }
        if (row.current) {
          people.add(userId, row, () => ({
            userId,
            displayName: userId,
            ...noFigures(),
          }));
        }
        break;
      }
      case 'agent': {
        if (!row.current) break;
        const agentSlug = bucketAgentSlug(
          row.key === null ? {} : { agentSlug: row.key },
          kind,
        );
        assistants.add(agentSlug, row, () => ({ agentSlug, ...noFigures() }));
        break;
      }
      case 'model': {
        if (!row.current || row.key === null || row.provider === null) break;
        const id = { provider: row.provider, model: row.key };
        const key = `${id.provider}::${id.model}`;
        // Whatever it served — text, speech, a transcription — is the
        // provider's.
        providers.add(id.provider, row, () => ({
          provider: id.provider,
          ...noFigures(),
        }));
        // Transcription rows stay out of the models: they are billed per
        // minute and have no section of their own. Speech is counted in
        // characters, apart.
        if (kind === 'llm') {
          models.add(key, row, () => ({ ...id, ...noFigures() }));
        } else if (kind === 'tts') {
          voices.add(key, row, () => ({
            ...id,
            characters: 0,
            ...noFigures(),
          })).characters += row.characters;
        }
        break;
      }
      case 'source': {
        if (!row.current) break;
        const { runtime } = row;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the ledger's one writer takes a UsageSource
        const source = row.key as UsageSource | null;
        sources.add(`${source ?? ''}::${runtime ?? ''}`, row, () => ({
          source,
          runtime,
          ...noFigures(),
        }));
        break;
      }
      case 'team': {
        teams.add(row.key ?? '', row, () => ({
          teamId: row.key,
          name: null,
          ...noFigures(),
        }));
        break;
      }
      case 'project': {
        projects.add(row.key ?? '', row, () => ({
          projectId: row.key,
          name: null,
          ...noFigures(),
        }));
        break;
      }
    }
  }

  const personRows = people.ranked();
  const assistantRows = assistants.ranked();
  const teamRows = teams.ranked();
  const projectRows = projects.ranked();
  const [userNames, agentNames, teamNames, projectNames, apiKeys] =
    await Promise.all([
      names.users(personRows.map((row) => row.userId)),
      names.agents(assistantRows.map((row) => row.agentSlug)),
      names.teams(teamRows.flatMap((row) => row.teamId ?? [])),
      names.projects(projectRows.flatMap((row) => row.projectId ?? [])),
      names.apiKeys([
        ...new Set([
          ...personRows.map((row) => row.userId),
          ...active.previous,
        ]),
      ]),
    ]);
  for (const row of personRows) {
    row.displayName = userNames.get(row.userId) ?? row.userId;
    // A key that is not a person spends under an identity of its own: it is
    // no active user, and its row says which team, project or organization it
    // belongs to.
    const apiKey = apiKeys.get(row.userId);
    if (apiKey !== undefined) row.apiKey = apiKey;
  }
  for (const row of assistantRows) {
    // A project agent books under its id; the table shows its name.
    const displayName = agentNames.get(row.agentSlug);
    if (displayName !== undefined) row.displayName = displayName;
  }
  for (const row of teamRows)
    row.name = teamNames.get(row.teamId ?? '') ?? null;
  for (const row of projectRows)
    row.name = projectNames.get(row.projectId ?? '') ?? null;
  const countPeople = (subjects: Set<string>): number =>
    [...subjects].filter((subject) => !apiKeys.has(subject)).length;

  return {
    range,
    previousRange: previousRange(range),
    summary: { ...total, activeUsers: countPeople(active.current), ...apart },
    previous: { ...previous, activeUsers: countPeople(active.previous) },
    series: [...series.values()],
    teams: teamRows,
    projects: projectRows,
    // Everybody, not the first ten: an admin looks one person up here.
    people: personRows,
    sources: sources.ranked(),
    providers: providers.ranked(),
    models: models.ranked(),
    voiceModels: voices
      .ranked()
      .map(({ provider, model, requests, characters, costCents }) => ({
        provider,
        model,
        requests,
        characters,
        costCents,
      })),
    assistants: assistantRows,
    ...(older ? { olderUsage: { detailedSince: null } } : {}),
  };
}
