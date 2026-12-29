# Metrics

> **Prefix** `MET-` · **Reset** none · **Cost** 26 boxes

Exercise the org metrics section under Settings — six tabs (Usage, Feedback,
Chat health, Harness turns, Automations, Projects), each with the shared
period filter, KPI cards, charts, tables, and fresh-org empty states.
Admin/owner-only (`orgSettings` read). Replaces settings.md F31's smoke case
with depth.

## Scope & routes

The tabs come from one nav registry (labels `metrics.groups.*` — Usage /
Feedback / Chat health / Harness turns / Automations / Projects); on desktop
they render as the rail's **Metrics** disclosure group, on mobile as a tab
strip on the section route.

| Surface       | Route                                                        |
| ------------- | ------------------------------------------------------------ |
| Metrics index | `/dashboard/{org}/settings/metrics` (redirects to `…/usage`) |
| Usage         | `/dashboard/{org}/settings/metrics/usage`                    |
| Feedback      | `/dashboard/{org}/settings/metrics/feedback`                 |
| Chat health   | `/dashboard/{org}/settings/metrics/chat-health`              |
| Harness turns | `/dashboard/{org}/settings/metrics/external-turns`           |
| Automations   | `/dashboard/{org}/settings/metrics/automations`              |
| Projects      | `/dashboard/{org}/settings/metrics/projects`                 |

**Legacy redirects** (MET-B2 asserts them):
`/dashboard/{org}/automations/metrics` → `…/settings/metrics/automations`,
`/dashboard/{org}/settings/governance/usage` → `…/settings/metrics/usage`,
`/dashboard/{org}/settings/governance/feedback` →
`…/settings/metrics/feedback` — each preserves the query string.

## Preconditions

Bring the stack up and sign in per [SETUP.md](../setup.md) as an **owner** (or
admin — developers and members are refused, MET-B1). A brand-new org
legitimately shows every empty state; to populate the tabs in **mode A**,
first send a few chat turns (usage + chat health), rate a reply thumbs up/down
and run an arena comparison with a verdict (feedback — see
[chat.md](chat.md)), and start an automation **Test run** (see
[automations.md](automations.md)). Harness-turn data needs a sandboxed agent
run (env-gated — mark AUTO-F7's populated branch **ENVIRONMENT** if
unavailable). The Projects tab needs a project with tasks and reads **daily
rollups**, so figures may legitimately lag same-day activity.

> **Agent note**: every tab is read-only — nothing to save. The period picker
> is not a standalone select: it lives inside the toolbar **Filter** button
> (`common.labels.filter`) as a **Period** section (`metrics.period.label`);
> open the popover to change it. The chosen period lands in the URL
> (`?period=…`) — assert state by URL + re-rendered figures, never by timing.
> Expected columns/cards below assert _labels_; the values depend on your seed
> traffic, so assert presence and plausibility (counts ≥ what you generated),
> not exact numbers.

## Functional tests

- [ ] `MET-F1` · **Rail group & index redirect** — Expand the settings rail's
  **Metrics** group; open `/dashboard/{org}/settings/metrics` → The group
  lists the six children in registry order — Usage / Feedback / Chat health /
  Harness turns / Automations / Projects (`metrics.groups.usage` …
  `metrics.groups.projects`); the bare index replaces the URL with
  `…/settings/metrics/usage`; on a narrow viewport the same six render as a
  tab strip on the section route.
- [ ] `MET-F2` · **Usage tab renders** —
  `/dashboard/{org}/settings/metrics/usage` → Header **Usage metrics**
  (`analytics.usage.title`); six KPI cards **Total requests / Total tokens /
  Cached input / Total cost / At OpenRouter prices / Active users**
  (`analytics.usage.cards.*`), three to a row on a wide window; under them the
  line that names the day the prices were read (`analytics.usage.prices.asOf`)
  with **Update prices** (`analytics.usage.prices.update`); a trend chart
  section titled by the active metric; tables **Usage by team**
  (`analytics.usage.tables.teams.title`), **Usage by project**
  (`analytics.usage.tables.projects.title`), **Top assistants**
  (`analytics.usage.tables.topAgents.title`), **Top models**, **Top voice
  models**, **Per-user usage** (`analytics.usage.tables.users.title`) — each
  showing rows or its empty state (`analytics.usage.empty.title` /
  `…emptyModels.title` / `…emptyVoiceModels.title`)
- [ ] `MET-F3` · **Usage granularity & metric** — On usage, open **Filter** →
  **Granularity** (`analytics.usage.granularity.label`: Daily/Weekly/Monthly)
  and **Metric** (`analytics.usage.metric.label`: Requests/Tokens/Cost) →
  Switching the metric re-titles the chart section; **Tokens** stacks **New
  input** / **Cached input** / **Output** (`analytics.usage.chart.newInputTokens`
  / `…cachedInputTokens` / `…outputTokens`), and **Cost** sets **Cost** beside
  **At OpenRouter prices** (`analytics.usage.cards.listCost`); the picks land in
  the URL search and survive reload;
  active drill-down filters render as chips
  (`analytics.usage.filterChips.agent` etc.) with **Clear filters**
  (`analytics.usage.filterChips.clear`)
- [ ] `MET-F4` · **Feedback tab** —
  `/dashboard/{org}/settings/metrics/feedback` — after rating at least one
  canned reply thumbs-down with a comment (mode A) → With zero feedback ever,
  the whole body is the teaching panel (`analytics.feedback.empty.title`);
  with data: cards **Sentiment / Helpful / Not helpful**
  (`analytics.feedback.cards.*`), the **Recent feedback** table
  (`analytics.feedback.recent.title`, columns
  Time/User/Type/Rating/Assistant/Model/Comment) filterable by **Type**
  (`analytics.feedback.kind.label`) and the **Comments only** switch
  (`analytics.feedback.commentsOnly`); your rating row is present with its
  comment.
- [ ] `MET-F5` · **Arena verdicts** — Same page, after an arena comparison
  with a decisive verdict and one tie (mode A, see [chat.md](chat.md)) → The
  **Arena verdicts** section (`analytics.feedback.arena.title`) shows
  **Decisive / Tie / Both bad** (`analytics.feedback.arena.cells.*`) matching
  what you cast; **Top Model Matchups**
  (`analytics.feedback.tables.topMatchups.title`) lists the pairing with its
  score; the recent table shows the verdict rows typed **Arena**
  (`analytics.feedback.recent.types.arena`)
- [ ] `MET-F6` · **Chat health tab** —
  `/dashboard/{org}/settings/metrics/chat-health` — after a few mode-A turns
  (include one `e2e:error` turn, see [chat.md](chat.md)) → Cards **Assistant
  turns / Error rate / Blocked rate / Guardrail events**
  (`analytics.chatHealth.cards.messages` / `…errorRate` / `…blockedRate` /
  `…guardrailEvents`); the **Turns over time** chart
  (`analytics.chatHealth.chart.trendTitle`); **Breakdown**
  (`analytics.chatHealth.breakdown.title`) by agent and model; **Errors**
  (`analytics.chatHealth.errorBreakdown.title`) listing the induced error;
  **Guardrails** (`analytics.chatHealth.guardrails.title`); a virgin org shows
  `analytics.chatHealth.empty.title`
- [ ] `MET-F7` · **Harness turns tab** —
  `/dashboard/{org}/settings/metrics/external-turns` → Header **Harness
  turns** (`analytics.externalTurns.title`); six KPI cards **Total turns /
  Success rate / Timeout rate / p95 duration / Stopped by user / Recovered**
  (`analytics.externalTurns.cards.*`, rates render `—` with no data); the **By
  harness** table (`analytics.externalTurns.byHarness.title`) or its empty
  line (`analytics.externalTurns.byHarness.empty`); populated figures need a
  sandboxed agent run — mark **ENVIRONMENT** if none is available.
- [ ] `MET-F8` · **Automations tab** —
  `/dashboard/{org}/settings/metrics/automations` — after an automation Test
  run ([automations.md](automations.md)) → Cards **Total runs / Success rate /
  Avg duration / Failed runs** (`analytics.automations.cards.*`); **Runs over
  time** (`analytics.automations.chart.trendTitle`) beside the **Status
  breakdown** donut (`analytics.automations.chart.statusTitle`); the **Top
  automations** table (`analytics.automations.table.title`) — clicking a row
  navigates to that automation's detail page; with no runs,
  `analytics.automations.empty.title`
- [ ] `MET-F9` · **Projects tab** —
  `/dashboard/{org}/settings/metrics/projects` → open **Filter** → **Project**
  (`metrics.projects.selectLabel`) → pick a project → Without a pick the empty
  state reads **Select a project** (`metrics.projects.emptyTitle`); with one,
  the header stays **Project metrics** (`tasks.metrics.title`) and KPI cards
  **Completed / Avg cycle time / Intervention rate / Spend**
  (`tasks.metrics.completed` / `…cycleTime` / `…intervention` / `…cost`)
  render with the charts (cumulative flow, throughput, cycle-time trend, agent
  vs. human, daily spend) from the project's own rows — after a task round
  ([projects.md](projects.md): file a task, move it to In progress, then to
  Done) **Completed** reads `1`, the throughput bars carry the day, and the
  cumulative flow shows the open tasks per status at each day's end; a
  task archived on an earlier day remains excluded for that archive interval
  after restoring it today — restoring or archiving today changes today's
  flow, never earlier days; a
  project with no task activity in the period shows `tasks.metrics.noData`
  on every chart, and every KPI card reads zero — never a dash for a count.
  The pick lands in `?project=` and survives reload.
- [ ] `MET-F10` · **Shared period filter** — On any tab open **Filter** →
  **Period** (`metrics.period.label`) → switch between e.g. **Last 7 days**
  and **Last 30 days** (`metrics.period.last7Days` / `…last30Days`) → The pick
  updates `?period=` and re-renders the figures; the option set varies by tab
  — feedback adds **Last 24 hours** and **All time**
  (`metrics.period.last24Hours` / `…allTime`), chat health caps at 30 days —
  and the choice does **not** leak across tabs (each tab keeps its own search
  params). On a fresh visit (no `?period=`) no tab's **Filter** button shows
  the active dot — its resting window (the last 7 days on feedback and chat
  health, 30 elsewhere) is not a filter — and **Clear all** returns a tab to
  that window
- [ ] `MET-F11` · **Feedback narrowing states** — On feedback with data: pick
  a period window that predates all feedback; then apply a filter matching
  nothing → The period-empty alert (`analytics.feedback.periodEmpty.title`)
  offers **Show all time** (`analytics.feedback.periodEmpty.expand`) which
  widens the window in place; the filter-empty alert
  (`analytics.feedback.filterEmpty.title`) offers **Clear filters** — each
  recovers to the populated view without a reload.
- [ ] `MET-F12` · **Feedback is attributed by the reply** — In a chat under a
  named assistant rate one reply thumbs-up, and in a plain chat (no
  assistant) rate one reply thumbs-down → on `feedback` the **Top Assistants
  by feedback** table (`analytics.feedback.tables.topAgents.title`) lists the
  assistant's slug with 1 helpful and **Unattributed** with 1 not helpful;
  **Top Models by feedback** lists the model that answered each — never the
  empty **No model feedback yet** state while ratings exist. On
  `chat-health` the **By model** breakdown lists each model **once**, under
  its provider, even after a cancelled turn (which stores the model alone).
  Cast one arena verdict on two copies of the same model → **Arena verdicts**
  gains a **Same model** cell (`analytics.feedback.arena.cells.sameModel`)
  counting it, and **Decisive + Tie + Both bad** equals the row sum of **Top
  Model Matchups**.
- [ ] `MET-F13` · **Harness turns add up and are named** — After one
  sandboxed agent run per harness you can start (a task agent on
  `claude-code`, an automation agent on `codex`), open `external-turns` → the
  rail entry (`metrics.groups.external-turns`), the header
  (`analytics.externalTurns.title`) and the table heading
  (`analytics.externalTurns.byHarness.title`) all say **Harness**; the **By
  harness** table names each harness slug — never `unknown` for a run that
  started on this version, and after you switch the task agent to another
  harness (`pi`) and run it once more, that turn adds a `pi` row instead of
  raising the `claude-code` count; **Total turns** equals the sum of the rows'
  **Turns**, the summary **Success rate** / **Timeout rate** equal what the
  rows imply, and a turn that ended on the harness's own error or its turn
  limit counts as failed in both.
- [ ] `MET-F14` · **A team or a project narrows the whole page** — With usage in
  two teams and two projects, click a row of **Usage by team**
  (`analytics.usage.tables.teams.title`), then a row of **Usage by project**
  (`analytics.usage.tables.projects.title`) → the URL gains `team=`, then
  `project=`, and a chip names each (`analytics.usage.filterChips.team` /
  `…project`); the cards, the chart and the other tables show that team's
  figures, then only what it used in that project; the table a filter comes from
  leaves the page. A reload, and the copied URL opened by a second admin, show
  the same page; removing a chip brings its table back. The rows **No team**
  (`analytics.usage.tables.teams.none`) and **Not in a project**
  (`…projects.none`) do nothing when clicked.
- [ ] `MET-F15` · **Usage stays with the team it happened in** — Note the rows
  of two teams in **Usage by team**; move a member who has usage from the first
  to the second (**Settings → Teams**), then send one chat message as them → the
  first team's row is unchanged, the second's grows by that message alone, and
  **Total requests** by one.
- [ ] `MET-F16` · **A subscription run shows what it would have cost** — With a
  project agent on a Claude or ChatGPT subscription, or on a sandbox device's
  own sign-in, start it on a task that has it launch a second agent of its own →
  within about a minute of its end **Total tokens** rises, **Total cost** does
  not and **At OpenRouter prices** does; the line under the cards
  (`analytics.usage.notes.subscription`) names the tokens and that amount, and
  **Top models** carries both on the model's row. Stop a second run halfway → its
  tokens are counted too — env-gated: mark **ENVIRONMENT** without a
  subscription.
- [ ] `MET-F17` · **Update prices** — More than five minutes after the last
  reading, click **Update prices** (`analytics.usage.prices.update`) → the
  button is busy, then the toast **Prices are up to date**
  (`analytics.usage.prices.updated`) and the line names today; no figure of the
  days before changes. Keep the backend from reaching `openrouter.ai` and click
  again after five minutes → `analytics.usage.prices.updateFailed`, once, and the
  line adds `analytics.usage.prices.failed` with the old date. Restart the
  backend with `MODEL_PRICE_REFRESH=off` → the button is gone and the line ends
  in `analytics.usage.prices.off`.
- [ ] `MET-F18` · **A project's AI usage** — On the Projects tab pick a project
  with chats and a finished agent run → the page ends in **AI usage**
  (`tasks.metrics.usage.title`) with **Input tokens**, **Output tokens**,
  **Cost** and **At OpenRouter prices**; for the same period they equal the
  project's row under **Usage by project** on the Usage tab, and the note
  (`tasks.metrics.usage.note`) tells them from the **Spend** card.

## Boundary & error tests

- [ ] `MET-B1` · **Role gating** — Sign in as a **developer** or **member**
  account; hit `/dashboard/{org}/settings/metrics/usage` directly (then
  `…/metrics/feedback`, `…/metrics/chat-health`, `…/metrics/external-turns`)
  → The rail shows no **Metrics** group; the direct URL renders the
  access-denied message (`accessDenied.organization`) **within 2 s** of the
  navigation — never a partial page, a raw error, or a longer skeleton; the
  network log shows each admin read refused once (no retried 403s), and the
  shell asks neither the embedding-model nor the provider-credentials door.
- [ ] `MET-B2` · **Legacy redirects & bad params** — Open
  `/dashboard/{org}/automations/metrics?period=90`,
  `/dashboard/{org}/settings/governance/usage`,
  `/dashboard/{org}/settings/governance/feedback`; then a tab with
  `?period=999` → The first lands on `…/settings/metrics/automations`
  **keeping** `?period=90`; the governance pair land on `…/metrics/usage` /
  `…/metrics/feedback`; an out-of-range `period` value falls back to the tab's
  default (the page renders normally, no crash) — never a 404.
- [ ] `MET-B3` · **A usage read that fails is not zero usage** — Block
  `*/api/app/governance/usage-metrics*` in DevTools (Network → request
  blocking) and reload `/dashboard/{org}/settings/metrics/usage` → after the
  retries (a few seconds) an alert reads **Couldn't load usage metrics.**
  (`analytics.usage.errors.loadFailed`, then why when the failure says, e.g.
  `common.errors.connectionLost`) with **Try again**
  (`common.actions.tryAgain`) where the cards, chart and tables were — no
  zero card and no empty table (`analytics.usage.empty.title`); the heading,
  **Filter** and any filter chips stay. Unblock → **Try again** → the figures
  appear without a reload, and `document.activeElement` is the region named
  **Usage metrics**, not the page body. At a 375 px viewport the alert wraps
  inside the page with **Try again** fully visible. No toast.
- [ ] `MET-B4` · **A project metrics read that fails is not an idle project** —
  Pick a project with tasks on `/dashboard/{org}/settings/metrics/projects`,
  block `*/api/app/tasks/metrics/by-project/*` in DevTools (Network → request
  blocking) and reload → after the retries (a few seconds) an alert reads
  **Couldn't load project metrics.** (`tasks.metrics.errors.loadFailed`, then
  why when the failure says, e.g. `common.errors.connectionLost`) with **Try
  again** (`common.actions.tryAgain`) where the cards and charts were — no
  **Completed** card reading `0`, no `—` for the cycle time and no chart
  saying `tasks.metrics.noData`; the heading, the project picker and
  **Filter** stay. Unblock → **Try again** → the figures appear without a
  reload, and `document.activeElement` is the region named **Project
  metrics**, not the page body. At a 375 px viewport the alert wraps inside
  the page with **Try again** fully visible. No toast.

## Accessibility (WCAG 2.1 AA)

- [ ] `MET-A1` · **Filter popover** → The toolbar **Filter** button is
  keyboard reachable; the popover's Period/Granularity/Project sections are
  operable by keyboard and Escape closes returning focus; each tab page titles
  itself with a real heading (the `h3` the spec asserts)
- [ ] `MET-A2` · **Charts & cards** → KPI trend indicators are conveyed by
  text/number, not color alone; chart empty states render text
  (`analytics.automations.chart.noData` etc.); data tables are real tables
  with column headers (axe-clean per the component tests)

## Performance

- [ ] `MET-P1` · **Tab first render** → Each tab renders content or its empty
  state in < 3 s on the mock stack — no unbounded skeleton.
- [ ] `MET-P2` · **Period switch** → Re-render after a period change in < 2 s
  on seeded mock data.
