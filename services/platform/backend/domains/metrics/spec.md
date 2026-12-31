# Metrics — which days, whose work, and who can read the figures

> **Prefix** `MET-` · **Suite** [`metrics`](../../../tests/manual/suites/metrics.md) · **Docs** [`admin/governance/metrics`](../../../../../docs/en/platform/admin/governance/metrics.md)

**Settings > Metrics** shows what an organization's AI work used and cost, how its chats and
runs went and what its projects completed. The same figures come as a PDF report and as plain
data over the API. These rules cover the days and the filter all of them share, what counts,
who can read the figures, and what the report contains. How usage and cost add up is not
covered; see Not yet.

## Days and filter

### MET-R1 · The figures cover whole days, from midnight to midnight UTC

The first and the last day both count, and a range holds at most a year. Without a range it is
the last 30 days, today included. A range that ends in the future ends today. Every figure is
compared with as many days right before.

- **Example**: Ada picks November 1 to 30 → the page, the report and the API all count from
  the start of November 1 to the end of November 30, UTC, and compare with October 2 to 31.

### MET-R2 · Values of one filter add up, and different filters narrow each other

The filters are team, project, person, source, agent runtime, AI provider, model, assistant or
agent, and billing. A request that names a value or a filter the figures do not know is
refused (`INVALID_QUERY`); it never gets unfiltered figures.

- **Example**: Ada filters by the providers OpenAI and Anthropic and by the team Growth → she
  sees what Growth used of either.

### MET-R5 · The filter offers every team and project, and of the rest what was used

People, sources, agent runtimes, providers, models and assistants are offered when they have
usage in the chosen days. An API key that belongs to no person is not offered as one.

- **Example**: Nobody used Gemini in November, and the team Legal used nothing. Ada picks
  November → the filter offers Legal, and not Gemini.

## What counts

### MET-R3 · An agent run counts once it has ended, by how it ended

It succeeded, failed, reached its time limit, or was stopped by somebody. A run that waits for
an answer or for room in the sandbox has not ended.

- **Example**: An agent asks Mia a question and waits → its run is not counted. She answers and
  the agent finishes → the run counts as succeeded.

### MET-R8 · Comparisons count between two different models only

A verdict counts for the model, whichever side it was shown on. A verdict on two copies of one
model compares nothing: it is counted apart and stays out of every total.

- **Example**: Mia prefers the left answer, and in the next round the right one, both written
  by the same model → that model has two wins over the other.

## Who can read them

### MET-R4 · Only owners and admins can read the organization's metrics

Anyone else is refused (`ROLE_FORBIDDEN`), on the pages, for the report and over the API,
before anything is read. The figures of one project can be read by whoever can read that
project; a project they cannot see is answered as not found (`PROJECT_NOT_FOUND`).

- **Example**: Mia, a member, asks the API for the organization's usage → refused. She asks for
  the figures of a project she works in → she gets them.

## The report

### MET-R6 · The PDF report prints what the pages show, for the same days and filter

Its first page names the organization, the days and the filter. Parts the filter cannot narrow
are left out, and the first page says which. A part that was asked for by itself is printed all
the same, with a word that the filter does not fit it.

- **Example**: Ada narrows the overview to the provider Anthropic and downloads the report → it
  has usage, chats and runs, and its first page says that the projects are missing.

### MET-R7 · A figure has the same name and format on its page and in the report

That holds in every language Tale speaks. No name is missing, and none is left with a gap.

- **Example**: Ada reads a **Typical duration** of 14m 47s on the runs page → her report says
  **Typical duration** and 14m 47s.

## Not yet

- **What counts as a reply**: a reply of an assistant in a chat, once it has ended, and once
  only: the copies a forked chat starts with do not count again, and a task's discussion is no
  chat. An arena verdict is no rating of a reply. Only the real-database check proves it
  (`metrics.integration.ts`), so no test title can name it.
- **A filter that names another organization's team, project or person** shows no name. The
  same check proves it (`options.ts`).
- **How usage and cost add up**: whom a piece of work is booked under, and older usage
  ([`README.md`](../governance/README.md) of the governance domain, `usage-rows.ts`).
- **The figures of a project**: cycle time, reviews that sent a task back, questions
  (`backend/domains/tasks/metrics.ts`).
- **Automation runs**: the live ones that started in the days, unfinished ones apart
  (`runs.ts`).
- **What a page does when a read fails**, and the changes shown in green and red
  (`app/features/metrics/`).
