# Metrics

> **Prefix** `MET-` · **Reset** none · **Cost** 28 boxes

Exercise the org metrics section under Settings: five pages (Overview, Usage,
Chats, Runs, Projects) that share one period, one filter and one PDF report,
each with cards, a chart and tables. Admin/owner-only (`orgSettings` read).
Replaces settings.md F31's smoke case with depth.

## Scope & routes

The pages come from one nav registry (labels `metrics.groups.*` — Overview /
Usage / Chats / Runs / Projects); on desktop they render as the rail's
**Metrics** disclosure group, on mobile as a tab strip on the section route.

| Surface       | Route                                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| Metrics index | `/dashboard/{org}/settings/metrics` (redirects to `…/overview`)                |
| Overview      | `/dashboard/{org}/settings/metrics/overview`                                   |
| Usage         | `/dashboard/{org}/settings/metrics/usage`                                      |
| Chats         | `/dashboard/{org}/settings/metrics/chats`                                      |
| Runs          | `/dashboard/{org}/settings/metrics/runs`                                       |
| Projects      | `/dashboard/{org}/settings/metrics/projects` (`?project={id}` opens one alone) |

The addresses of the pages these replaced still lead here; MET-B2 lists them.

## Preconditions

Bring the stack up and sign in per [SETUP.md](../setup.md) as an **owner** (or
admin — developers and members are refused, MET-B1). A brand-new org
legitimately shows every empty state. Two ways to fill the pages in **mode A**:

- **Your own traffic, all of it today**: send a few chat turns, rate a reply
  thumbs up and one down with a comment, run an arena comparison with a verdict
  (see [chat.md](chat.md)), start a live automation run (see
  [automations.md](automations.md)) and work a task to **Done** (see
  [projects.md](projects.md)). Agent runs need a sandbox — mark the populated
  half of MET-F22 **ENVIRONMENT** without one.
- **Two months at once**, in a disposable stack that holds the docs demo
  workspace: call `writeMetricsHistory` of
  `tests/docs-screenshots/metrics-history.ts` with the org id and
  `TALE_SCREENSHOT_DATABASE_URL`, and `removeMetricsHistory` when you are done.

> **Agent note**: every page is read-only — nothing to save. The period, the
> filter and what the page shows land in the URL (`?period=`, `?from=&to=`,
> `?team=` … `?show=`, `?by=`, `?bars=`): assert state by URL + re-rendered
> figures, never by timing. While a page reads, its figures carry
> `aria-busy="true"`. Expected cards and columns assert _labels_; the values
> depend on your traffic, so assert presence and plausibility (counts ≥ what
> you generated), not exact numbers.

## Functional tests

- [ ] `MET-F1` · **Rail group & index redirect** — Expand the settings rail's
  **Metrics** group; open `/dashboard/{org}/settings/metrics` → The group lists
  the five children in registry order — Overview / Usage / Chats / Runs /
  Projects (`metrics.groups.overview` … `metrics.groups.projects`); the bare
  index replaces the URL with `…/settings/metrics/overview`; on a narrow
  viewport the same five render as a tab strip on the section route.
- [ ] `MET-F2` · **Usage page renders** —
  `/dashboard/{org}/settings/metrics/usage` → six cards **Tokens / Cost / At
  OpenRouter prices / Requests / Input from cache / Active people**
  (`metrics.usage.cards.*`), three to a row on a wide window, each with its
  change against the days named under the toolbar (`metrics.compared`); the
  chart **Usage over time** (`metrics.usage.chart.title`); under **Who and what
  used it** (`metrics.usage.tabs.title`) the tables **Teams**, **Projects**,
  **People**, **AI providers**, **Models**, **Sources** and **Assistants**
  (`metrics.usage.tabs.team.label` …), and **Voice** once speech was used; at the
  end **About these figures** (`metrics.usage.notes.title`) with the day the
  prices were read (`metrics.usage.prices.asOf`) and **Update prices**
  (`metrics.usage.prices.update`). Without usage every table says **No usage**
  (`metrics.usage.empty.title`).
- [ ] `MET-F3` · **What the chart shows** — On usage switch the chart between
  **Tokens**, **Cost** and **Requests** (`metrics.usage.show.*`), then its bars
  between **Day** and **Week** (`metrics.chart.bars.day` / `…week`) → **Tokens**
  stacks **New input** / **Input from cache** / **Output**
  (`metrics.usage.chart.*`), **Cost** sets **Cost** beside **At OpenRouter
  prices**; pointing at a bar names its day or week and every part, with the
  total under a stack; the picks land in `?show=` and `?bars=`, survive a
  reload, and do not follow you to another page.
- [ ] `MET-F9` · **One project** — `/dashboard/{org}/settings/metrics/projects`
  → the list names every project, archived ones marked
  (`metrics.projects.archived`), with its completed tasks, cycle time and AI use.
  Select a row → `?project=` lands in the URL, the page starts at its top with
  the app's header still in view, names the project and shows eight cards
  (`metrics.projects.cards.*`, then **Tokens**, **Cost** and **At OpenRouter
  prices**) and the chart **Work over time** (`metrics.projects.chart.title`)
  with **Tasks**, **Open tasks**, **Cycle time** and **AI tokens**. After a task
  round ([projects.md](projects.md): file a task, move it to In progress, then to
  Done) **Tasks completed** and **Tasks created** each grow by one, and the bar of
  the day carries both; a task archived on an earlier day stays out of **Open
  tasks** for that interval after restoring it today. **All projects**
  (`metrics.projects.back`) leads back to the list, at its top.
- [ ] `MET-F10` · **The period is shared** — On any page open the period button
  (named `metrics.range.label` with the days) → eight ready-made periods, from
  **Today** to **Last 12 months** (`metrics.range.presets.*`), the current one
  checked. Choose **Last month** → `?period=last-month`, the line under the
  toolbar names that month and as many days before it, and every figure follows.
  Open the other four pages from the rail → each shows the same period. The
  **Filter** button carries no active dot for a period.
- [ ] `MET-F14` · **A team or a project narrows the whole page** — With usage in
  two teams and two projects, click a row of **Teams**, then a row of
  **Projects** → the URL gains `team=`, then `project=`, and a chip names each
  (`metrics.filter.chip`); the cards, the chart and the other tables show that
  team's figures, then only what it used in that project; the table a filter
  comes from leaves the page. A reload, and the copied URL opened by a second
  admin, show the same page; removing a chip brings its table back. The rows
  **No team** (`metrics.usage.tabs.team.none`) and **Not in a project**
  (`metrics.usage.tabs.project.none`) do nothing when clicked.
- [ ] `MET-F15` · **Usage stays with the team it happened in** — Note the rows
  of two teams under **Teams**; move a member who has usage from the first to
  the second (**Settings → Teams**), then send one chat message as them → the
  first team's row is unchanged, the second's grows by that message alone, and
  **Requests** by one.
- [ ] `MET-F16` · **A subscription run shows what it would have cost** — With a
  project agent on a Claude or ChatGPT subscription, or on a sandbox device's
  own sign-in, start it on a task that has it launch a second agent of its own →
  within about a minute of its end **Tokens** rises, **Cost** does not and **At
  OpenRouter prices** does; the line on that card
  (`metrics.usage.cards.subscriptionDetail`) names the amount that ran on
  subscriptions, and **Models** carries both on the model's row. Stop a second
  run halfway → its tokens are counted too — env-gated: mark **ENVIRONMENT**
  without a subscription.
- [ ] `MET-F17` · **Update prices** — More than five minutes after the last
  reading, click **Update prices** (`metrics.usage.prices.update`) → the button
  is busy, then the toast **Prices are up to date**
  (`metrics.usage.prices.updated`) and the line names today; no figure of the
  days before changes. Keep the backend from reaching `openrouter.ai` and click
  again after five minutes → `metrics.usage.prices.updateFailed`, once, and the
  line adds `metrics.usage.prices.failed` with the old date. Restart the
  backend with `MODEL_PRICE_REFRESH=off` → the button is gone and the line ends
  in `metrics.usage.prices.off`.
- [ ] `MET-F18` · **A project's AI usage** — Open a project with chats and a
  finished agent run on the Projects page → its **Tokens**, **Cost** and **At
  OpenRouter prices** equal, for the same period, the project's row under
  **Projects** on the Usage page, and its row in the list of projects.
- [ ] `MET-F19` · **Overview** — `/dashboard/{org}/settings/metrics/overview` →
  eight cards (**Tokens**, **Cost**, **Chat replies**, **Rated helpful**,
  **Agent runs**, **Automation runs**, **Tasks completed**, **Active people**);
  each opens the page that says more, and that page shows the same figure for
  the same period. **Top teams**, **Top projects** and **Top AI providers**
  (`metrics.overview.top.*`) rank by the worth at OpenRouter prices, and **Show
  all** opens the matching table. **Needs attention**
  (`metrics.overview.attention.title`) lists what failed most and opens the
  table it comes from; with no failure it says so
  (`metrics.overview.attention.none`).
- [ ] `MET-F20` · **Chats: what failed** — After a few mode-A turns, one of them
  `e2e:error` (see [chat.md](chat.md)), open
  `/dashboard/{org}/settings/metrics/chats` → **Replies** counts every ended
  reply and **Failed replies** the share that failed
  (`metrics.chats.cards.failed`); the chart splits the day into **Answered** /
  **Failed** / **Withheld by a guardrail** (`metrics.chats.chart.*`); **Errors**
  under **Behind the figures** names the induced error and **Latest errors**
  (`metrics.chats.recentErrors.title`) lists it with its model. **Models** lists
  each model once, under its provider, even after a cancelled turn. Forking a
  chat adds nothing until somebody answers in the fork.
- [ ] `MET-F21` · **Chats: ratings and comparisons** — Rate one reply of a plain
  chat thumbs up and one of a chat with a project agent thumbs down with a
  comment; cast one arena verdict, one tie, and one verdict on two copies of the
  same model → **Rated helpful** reads 50% of 2; **Assistants** lists **Chat
  assistant** (`metrics.usage.assistants.chat`) and the agent by its name, each
  with its rating; **Comparisons** lists the pair with its score and the tie, and
  the line below counts the verdict on one model
  (`metrics.chats.comparisons.sameModel`); **Latest ratings** shows all five,
  **Comparisons** there only the three verdicts, and **With a comment** only the
  one with a comment. Withdraw a rating → it is gone after a reload.
- [ ] `MET-F22` · **Runs** — After one sandboxed run of a project agent per
  agent runtime you can start, and live runs of two automations, one of which
  fails, open `/dashboard/{org}/settings/metrics/runs` → two rows of cards,
  **Agents** and **Automations** (`metrics.runs.agents.title` /
  `…automations.title`); **Agent runs** equal the sum of the rows under
  **Agents** and under **Agent runtimes**, each runtime by its name, and a task
  agent switched to another runtime counts its next run there; a run that waits
  for an answer counts only once it has ended. The failed automation leads
  **Automations** when sorted by **Failed**, and its row opens the automation.
  Test runs appear nowhere here.
- [ ] `MET-F23` · **Days of your own** — Open the period, click a day in the
  calendar and then a later one → between the two clicks the panel stays open
  and marks the days under the pointer; the second click applies them:
  `?from=…&to=…`, the button names the days, and both are in the chart. Days
  after today and more than a year apart cannot be picked. A reload and the
  copied link show the same days; a ready-made period replaces them.
- [ ] `MET-F24` · **Filter by source and AI provider** — With usage of two
  providers from a chat and from an agent on a task, open **Filter** and choose
  an **AI provider** (`metrics.filter.facets.provider`) → only what it served
  remains, in the cards, the chart, every table and the chip. Add the second
  provider → both together. Add the **Source** **Agents on tasks**
  (`metrics.sources.agent`) → only what agents used of either. Open **Chats**
  and **Runs** → the provider still applies there. The filter offers only
  providers, models, people and sources used in the period, and every team and
  project there is.
- [ ] `MET-F25` · **PDF report** — On the Overview choose **Last month** and a
  team, then **Download PDF** (`metrics.report.download`) → within a few seconds
  a file `tale-metrics-<from>_<to>.pdf` arrives. Its first page names the
  organization, the days, the days before and the filter; its figures, charts
  and tables are those of the pages; every page carries its number. On **Usage**
  the same button saves that page alone. With an **AI provider** filter the
  overview's report names **Projects** as left out. In German, French and with
  the Swiss region the report is in that language, `ß` and quotation marks
  included. Read it with a screen reader or check its tags: headings, tables and
  a text for every chart.
- [ ] `MET-F26` · **The same figures over the API** — With an admin's API key
  call `GET /api/v1/metrics/usage?from=…&to=…&team=…&groupBy=provider,model` for
  the days and the team of an open Usage page → `total` equals its cards and the
  rows equal its **Models** table; `GET /api/v1/metrics/report` with the same
  days saves the same PDF. A misspelled parameter answers 400 `INVALID_QUERY`
  naming it; a member's key answers 403 `ROLE_FORBIDDEN`, and reads
  `GET /api/v1/projects/{id}/metrics` of a project it can see.
- [ ] `MET-F27` · **Every page on a phone** — At 390×844 open all five pages and
  one project → nothing scrolls sideways; the period fills the row beside
  **Filter** and the download icon; cards stand two to a row with nothing cut
  off; the chart's switches fit or scroll in their own row; a table keeps its
  name and first figures and shows the rest under **Show more** of its row; the
  period panel fits the screen with both the periods and the calendar in reach.
  Repeat at 768 px and 1024 px.

## Boundary & error tests

- [ ] `MET-B1` · **Role gating** — Sign in as a **developer** or **member**
  account; hit `/dashboard/{org}/settings/metrics/overview` directly (then
  `…/metrics/usage`, `…/metrics/chats`, `…/metrics/runs`, `…/metrics/projects`)
  → The rail shows no **Metrics** group; the direct URL renders the
  access-denied message (`accessDenied.organization`) **within 2 s** of the
  navigation — never a partial page, a raw error, or a longer skeleton; the
  network log shows no figure read, and the shell asks neither the
  embedding-model nor the provider-credentials door.
- [ ] `MET-B2` · **Old addresses & bad params** — Open
  `/dashboard/{org}/automations/metrics?period=90`,
  `/dashboard/{org}/settings/governance/usage`,
  `/dashboard/{org}/settings/governance/feedback`,
  `/dashboard/{org}/settings/metrics/feedback`,
  `/dashboard/{org}/settings/metrics/chat-health`,
  `/dashboard/{org}/settings/metrics/external-turns` and
  `/dashboard/{org}/settings/metrics/automations`; then a page with
  `?period=999&source=nowhere` → The automations ones land on `…/metrics/runs`
  with the automations' chart and table, the first **keeping** `?period=90`;
  usage lands on `…/metrics/usage`, both feedback ones on `…/metrics/chats` with
  the ratings in the chart, chat health there too, and external turns on
  `…/metrics/runs`; a value a page does not know falls back to the default (the
  page renders normally, no crash) — never a 404.
- [ ] `MET-B3` · **A usage read that fails is not zero usage** — Block
  `*/api/app/metrics/usage*` in DevTools (Network → request blocking) and
  reload `/dashboard/{org}/settings/metrics/usage` → after the retries (a few
  seconds) an alert reads **Couldn't load these metrics.**
  (`metrics.errors.load`, then why when the failure says, e.g.
  `common.errors.connectionLost`) with **Try again** (`common.actions.tryAgain`)
  where the cards, chart and tables were — no zero card and no empty table; the
  period, **Filter** and any chips stay. Unblock → **Try again** → the figures
  appear without a reload, and `document.activeElement` is the region named
  **Usage**, not the page body. Block it again and switch the period → the
  figures stay under **Couldn't refresh these metrics…**
  (`metrics.errors.refresh`). At a 375 px viewport the alert wraps inside the
  page with **Try again** fully visible. No toast.
- [ ] `MET-B4` · **A project read that fails is not an idle project** — Open a
  project with tasks on `/dashboard/{org}/settings/metrics/projects`, block
  `*/api/app/metrics/projects/*` in DevTools (Network → request blocking) and
  reload → the same alert (`metrics.errors.load`) with **Try again** where the
  cards and the chart were — no **Tasks completed** card reading `0`; **All
  projects**, the period and **Filter** stay. Unblock → **Try again** → the
  figures appear without a reload, and `document.activeElement` is the region
  named **Projects**.
- [ ] `MET-B5` · **A filter a page cannot apply** — Filter by **Billing**
  (`metrics.filter.facets.billing`) on Usage, then open the other pages → Chats,
  Runs and Projects each say that their figures cover everything
  (`metrics.filter.notApplied`, naming **Billing**), with the chip still in
  place; the Overview leaves out the cards that cannot follow the filter instead
  of showing everybody's figures beside narrowed ones.

## Accessibility (WCAG 2.1 AA)

- [ ] `MET-A1` · **Period and filter by keyboard** → Both toolbar buttons are
  keyboard reachable and say what is chosen; in the period panel the ready-made
  periods and the days are operable by keyboard, a day says its date, and Escape
  closes returning focus; the filter's sections open, choose and close by
  keyboard; each filter chip's button says which filter it removes
  (`metrics.filter.remove`).
- [ ] `MET-A2` · **Charts & cards** → A change is conveyed by text and an arrow,
  not color alone; each chart has a table of its figures for a screen reader and
  is reachable with Tab and the arrow keys; data tables are real tables with
  column headers, and a row that narrows the page or opens something carries a
  button in its first cell (axe-clean per the component tests); both color
  themes keep AA contrast.

## Performance

- [ ] `MET-P1` · **First render** → Each page renders content or its empty state
  in < 3 s on the mock stack — no unbounded skeleton; a page opened from the
  Overview shows its figures at once.
- [ ] `MET-P2` · **Period switch** → Re-render after a period change in < 2 s
  on seeded mock data; a year of days takes no longer.
