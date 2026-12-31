import { setImmediate } from 'node:timers/promises';

import {
  granularityOf,
  previousRange,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type { ChatMetrics } from '../../../../lib/shared/chat-metrics.ts';
import { attachmentDisposition } from '../../../../lib/shared/http/content-disposition.ts';
import {
  AGENT_RUN_FACETS,
  CHAT_FACETS,
  METRICS_FACETS,
  narrowsBeyond,
  pickFacets,
  PROJECT_FACETS,
  USAGE_FACETS,
  type MetricsFacet,
  type MetricsFilter,
} from '../../../../lib/shared/metrics-filter.ts';
import {
  chatCards,
  chatCharts,
  chatTables,
} from '../../../../lib/shared/metrics-views/chats.ts';
import {
  overviewCards,
  troublesOf,
} from '../../../../lib/shared/metrics-views/overview.ts';
import {
  deliveryCards,
  deliveryChart,
  projectCards,
  projectCharts,
  projectTable,
} from '../../../../lib/shared/metrics-views/projects.ts';
import {
  agentRunCards,
  automationRunCards,
  runCharts,
  runTables,
} from '../../../../lib/shared/metrics-views/runs.ts';
import {
  tableView,
  type MetricsCard,
  type MetricsChartView,
  type MetricsNames,
  type MetricsTableView,
  type MetricsWords,
} from '../../../../lib/shared/metrics-views/types.ts';
import {
  assistantName,
  priceNote,
  sourceName,
  usageCards,
  usageCharts,
  usageNotes,
  usageTables,
} from '../../../../lib/shared/metrics-views/usage.ts';
import type {
  ProjectListMetrics,
  ProjectMetrics,
} from '../../../../lib/shared/project-metrics.ts';
import type { RunMetrics } from '../../../../lib/shared/run-metrics.ts';
import type { UsageReportResponse } from '../../../../lib/shared/usage-metrics.ts';
import { getOrgUsageMetricsPg } from '../../governance/usage-metrics.ts';
import type { ProjectAuthContext } from '../../projects/service.ts';
import { modelPriceStatus } from '../../providers/model-prices.ts';
import { getProjectTaskMetrics } from '../../tasks/metrics.ts';
import { getProjectListMetrics } from '../../tasks/project-list-metrics.ts';
import { readChatMetrics } from '../chats.ts';
import { readFilterNames } from '../options.ts';
import type { ReportQuery, ReportSection } from '../query.ts';
import { readRunMetrics } from '../runs.ts';
import { drawCards } from './cards.ts';
import { drawChart } from './chart.ts';
import { INK, Sheet, type TextStyle } from './sheet.ts';
import { drawTable } from './table.ts';
import { reportLocale, reportWords, type ReportLocale } from './words.ts';

/** What each part of the metrics can be narrowed by. */
const FACETS: Record<ReportSection, readonly MetricsFacet[]> = {
  usage: USAGE_FACETS,
  chats: CHAT_FACETS,
  runs: AGENT_RUN_FACETS,
  projects: PROJECT_FACETS,
};

const TITLE: TextStyle = { size: 20, weight: 'strong' };
const SECTION: TextStyle = { size: 14, weight: 'strong' };
const PART: TextStyle = { size: 10, weight: 'strong' };
const TEXT: TextStyle = { size: 8.5 };
const QUIET: TextStyle = { size: 8.5, color: INK.muted };
const NOTE: TextStyle = { size: 7, color: INK.muted };

const TROUBLES = 8;

/** What a report prints: the reads of the pages it is about, `null` for a
 * page it leaves out. */
export interface ReportData {
  usage: UsageReportResponse | null;
  chats: ChatMetrics | null;
  runs: RunMetrics | null;
  projects: ProjectListMetrics | null;
  /** Instead of the projects side by side, where the filter names one. */
  project: ProjectMetrics | null;
}

export interface ReportInput {
  organization: string;
  range: MetricsRange;
  filter: MetricsFilter;
  /** The names behind the filter's values. */
  filterNames: Awaited<ReturnType<typeof readFilterNames>>;
  sections: readonly ReportSection[];
  data: ReportData;
  locale: ReportLocale;
  /** When it was made. */
  now: number;
}

/**
 * Which parts to print. Several at once step aside where the filter names
 * something they cannot be narrowed to, as they do on the overview; one that
 * was asked for by itself is printed with a word about it, as its page is.
 */
export function sectionsFor(
  sections: readonly ReportSection[],
  filter: MetricsFilter,
): { shown: ReportSection[]; leftOut: ReportSection[] } {
  const leftOut =
    sections.length === 1
      ? []
      : sections.filter((name) => narrowsBeyond(filter, FACETS[name]));
  // With nothing left there would be no report to say it in.
  if (leftOut.length === sections.length) {
    return { shown: [...sections], leftOut: [] };
  }
  return {
    shown: sections.filter((name) => !leftOut.includes(name)),
    leftOut,
  };
}

/** `AI provider: OpenAI, Anthropic`, for every facet in use. */
function filterLines(
  words: MetricsWords,
  { filter, filterNames }: Pick<ReportInput, 'filter' | 'filterNames'>,
): string[] {
  const { t } = words;
  const nameOf = (facet: MetricsFacet, value: string): string => {
    if (facet === 'source') return sourceName(words, value);
    if (facet === 'billing') return t(`billing.${value}`);
    const known = filterNames[facet]?.get(value);
    if (known !== undefined) return known;
    if (facet === 'agent') return assistantName(words, value);
    return facet === 'team' || facet === 'project' || facet === 'person'
      ? t(`filter.gone.${facet}`)
      : value;
  };
  return METRICS_FACETS.flatMap((facet) => {
    const values = filter[facet] ?? [];
    return values.length === 0
      ? []
      : [
          t('filter.chip', {
            facet: t(`filter.facets.${facet}`),
            values: values.map((value) => nameOf(facet, value)).join(', '),
          }),
        ];
  });
}

/** Everything a report prints, set on paper. */
export async function printReport(input: ReportInput): Promise<Buffer> {
  const { organization, range, filter, locale } = input;
  const words = reportWords(locale);
  const { t, format } = words;
  const granularity = granularityOf(range);
  const { shown, leftOut } = sectionsFor(input.sections, filter);
  const wanted = <T>(section: ReportSection, part: T): T | null =>
    shown.includes(section) ? part : null;
  const data: ReportData = {
    usage: wanted('usage', input.data.usage),
    chats: wanted('chats', input.data.chats),
    runs: wanted('runs', input.data.runs),
    projects: wanted('projects', input.data.projects),
    project: wanted('projects', input.data.project),
  };
  const names: MetricsNames = {
    provider: (slug) => input.filterNames.provider?.get(slug) ?? slug,
    runtime: (slug) => input.filterNames.runtime?.get(slug) ?? slug,
  };
  const title = t('report.title');
  const days = format.range(range);
  const sheet = new Sheet({
    title: `${title} · ${organization} · ${days}`,
    author: organization,
    locale,
  });

  sheet.group('Sect', () => {
    sheet.paragraph(organization, { ...QUIET, size: 9.5 }, { after: 1 });
    sheet.paragraph(title, TITLE, { kind: 'H1', after: 3 });
    sheet.paragraph(
      t('compared', {
        range: days,
        previous: format.range(previousRange(range)),
      }),
      TEXT,
    );
    const filters = filterLines(words, input);
    sheet.paragraph(
      t('filter.chip', {
        facet: t('report.filter'),
        values:
          filters.length === 0 ? t('report.noFilter') : filters.join(' · '),
      }),
      TEXT,
    );
    if (leftOut.length > 0) {
      sheet.paragraph(
        t('report.leftOut', {
          facets: METRICS_FACETS.filter(
            (facet) => (filter[facet]?.length ?? 0) > 0,
          )
            .filter((facet) =>
              leftOut.some((name) => !FACETS[name].includes(facet)),
            )
            .map((facet) => t(`filter.facets.${facet}`))
            .join(', '),
          sections: leftOut.map((name) => t(`groups.${name}`)).join(', '),
        }),
        QUIET,
      );
    }
    sheet.paragraph(
      t('report.created', { date: format.day(utcDay(input.now)) }),
      QUIET,
      { after: 6 },
    );
    sheet.decorate(() => sheet.rule(sheet.y));
    sheet.y += 14;
  });

  let started = false;
  /** A part of the report, on a page of its own but for the first, which
   * starts under the report's head. */
  const section = async (
    heading: string,
    name: ReportSection | null,
    draw: () => void,
  ) => {
    if (started) sheet.turn();
    started = true;
    sheet.group('Sect', () => {
      sheet.paragraph(heading, SECTION, { kind: 'H2', after: 8 });
      const beyond =
        name === null || !narrowsBeyond(filter, FACETS[name])
          ? []
          : METRICS_FACETS.filter(
              (facet) =>
                (filter[facet]?.length ?? 0) > 0 &&
                !FACETS[name].includes(facet),
            );
      if (beyond.length > 0) {
        sheet.paragraph(
          t('filter.notApplied', {
            facets: beyond
              .map((facet) => t(`filter.facets.${facet}`))
              .join(', '),
          }),
          QUIET,
          { after: 8 },
        );
      }
      draw();
    });
    // A long report is drawn in one go per part, so others get their turn.
    await setImmediate();
  };
  const cards = (figures: readonly MetricsCard[]) =>
    drawCards(sheet, figures, words, locale);
  const charts = (heading: string, views: readonly MetricsChartView[]) => {
    const per = {
      day: t('report.perDay'),
      week: t('report.perWeek'),
      month: t('report.perMonth'),
    }[granularity];
    for (const view of views) {
      drawChart(
        sheet,
        t('report.chart', { title: heading, shown: view.label, per }),
        view,
        granularity,
        words,
      );
    }
  };
  const tables = (views: readonly MetricsTableView[]) => {
    for (const view of views) {
      if (view.rows.length > 0) drawTable(sheet, view, words);
    }
  };
  const part = (heading: string) => {
    sheet.reserve(100);
    sheet.paragraph(heading, PART, { kind: 'H3', after: 4 });
  };

  if (shown.length > 1) {
    await section(t('groups.overview'), null, () => {
      cards(overviewCards(words, data));
      const troubles = troublesOf(words, data, TROUBLES);
      if (troubles.length > 0) {
        drawTable(
          sheet,
          tableView({
            value: 'attention',
            label: t('overview.attention.title'),
            nameHeader: t('overview.attention.name'),
            rows: troubles,
            describe: ({ key, name }) => ({ id: key, name }),
            weight: (row) => row.failures,
            columns: [
              {
                id: 'failures',
                header: t('overview.attention.failures'),
                text: (row) => row.detail,
              },
            ],
            empty: { title: '', description: '' },
          }),
          words,
        );
      }
    });
  }
  const { usage, chats, runs, projects, project } = data;
  if (usage !== null) {
    await section(t('groups.usage'), 'usage', () => {
      cards(usageCards(words, usage));
      const [tokens, cost] = usageCharts(words, usage.series);
      charts(t('usage.chart.title'), [tokens, cost]);
      tables(
        usageTables(words, usage, {
          filter: pickFacets(filter, USAGE_FACETS),
          names,
        }),
      );
      sheet.paragraph(t('usage.notes.title'), PART, { kind: 'H3', after: 2 });
      for (const note of [
        ...usageNotes(words, usage),
        priceNote(words, usage.prices),
      ]) {
        sheet.paragraph(note, NOTE, { after: 2 });
      }
    });
  }
  if (chats !== null) {
    await section(t('groups.chats'), 'chats', () => {
      cards(chatCards(words, chats));
      charts(t('chats.chart.title'), chatCharts(words, chats));
      tables(chatTables(words, chats, names));
    });
  }
  if (runs !== null) {
    await section(t('groups.runs'), 'runs', () => {
      part(t('runs.agents.title'));
      cards(agentRunCards(words, runs.agents));
      if (runs.automations !== null) {
        part(t('runs.automations.title'));
        cards(automationRunCards(words, runs.automations));
      }
      charts(t('runs.chart.title'), runCharts(words, runs));
      tables(runTables(words, runs, names));
    });
  }
  if (project !== null) {
    await section(project.project.name, 'projects', () => {
      if (project.capped) {
        sheet.paragraph(t('projects.capped'), QUIET, { after: 8 });
      }
      cards(projectCards(words, project));
      charts(t('projects.chart.title'), projectCharts(words, project));
      sheet.paragraph(t('projects.note'), NOTE);
    });
  } else if (projects !== null) {
    await section(t('groups.projects'), 'projects', () => {
      cards(deliveryCards(words, projects.summary, projects.previous));
      charts(t('projects.chart.title'), [
        deliveryChart(words, projects.series),
      ]);
      tables([projectTable(words, projects)]);
    });
  }

  if (!sheet.complete) {
    sheet.paragraph(t('report.missingLetters'), NOTE);
  }
  sheet.footer(`${organization} · ${title} · ${days}`, (page, pages) =>
    t('report.page', { page, pages }),
  );
  return sheet.close();
}

/** Read what the asked-for parts of the metrics show and answer with the PDF
 * of it. */
export async function sendMetricsReport(
  sql: Sql,
  auth: ProjectAuthContext,
  query: ReportQuery,
): Promise<Response> {
  const { organizationId } = auth;
  const { range, filter } = query;
  const { shown } = sectionsFor(query.sections, filter);
  const [onlyProject, ...otherProjects] = filter.project ?? [];
  const single = otherProjects.length === 0 ? onlyProject : undefined;
  const wants = (section: ReportSection) => shown.includes(section);
  const [
    organizations,
    filterNames,
    usage,
    prices,
    chats,
    runs,
    projects,
    project,
  ] = await Promise.all([
    sql<{ name: string }[]>`
        SELECT "name" FROM "organization" WHERE "id" = ${organizationId}
      `,
    readFilterNames(sql, organizationId, filter),
    wants('usage')
      ? getOrgUsageMetricsPg(sql, organizationId, { range, filter })
      : null,
    modelPriceStatus(sql),
    wants('chats')
      ? readChatMetrics(sql, organizationId, {
          range,
          filter: pickFacets(filter, CHAT_FACETS),
        })
      : null,
    wants('runs')
      ? readRunMetrics(sql, organizationId, {
          range,
          filter: pickFacets(filter, AGENT_RUN_FACETS),
        })
      : null,
    // The overview counts the projects the way their list does; by itself, one
    // project needs no list.
    wants('projects') && (single === undefined || shown.length > 1)
      ? getProjectListMetrics(sql, auth, range, filter.project)
      : null,
    wants('projects') && single !== undefined
      ? getProjectTaskMetrics(sql, auth, single, range)
      : null,
  ]);
  const pdf = await printReport({
    organization: organizations[0]?.name ?? '',
    range,
    filter,
    filterNames,
    sections: query.sections,
    data: {
      usage: usage === null ? null : { ...usage, prices },
      chats,
      runs,
      projects,
      project,
    },
    locale: reportLocale(query.locale),
    now: Date.now(),
  });
  const [section] = query.sections;
  const about =
    query.sections.length === 1 && section !== undefined ? `-${section}` : '';
  return new Response(new Uint8Array(pdf), {
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(pdf.byteLength),
      'content-disposition': attachmentDisposition(
        `tale-metrics${about}-${range.from}_${range.to}.pdf`,
      ),
      'cache-control': 'private, no-store',
    },
  });
}
