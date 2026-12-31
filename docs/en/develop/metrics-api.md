---
title: Read metrics through the API
description: Get usage, cost, chats, runs, and project figures as plain data for any days, narrowed by team, project, source, or AI provider, and download the PDF report.
---

The REST API returns what [Settings > Metrics](/platform/admin/governance/metrics) shows as plain data. Use it to fill a spreadsheet, bill departments, or feed a dashboard of your own. The figures are the same as on the pages, for the same days and filters.

You need the API key of an Owner or Admin, or a key made for the organization or a team that acts as an Admin. Any key that can read a project can read that project's metrics. Set `TALE_URL`, `TALE_API_KEY`, and `TALE_ORG_SLUG` as in [a worked request](/develop/api-reference#a-worked-request).

## Get a team's usage for a month

Read the team's ID from `GET /api/v1/teams`, put it into `TEAM_ID`, then ask for its usage by AI provider and model:

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "groupBy=provider,model"
```

The answer names the days, the total, and one row for each provider and model. This excerpt leaves out two of the three rows:

```json
{
  "range": { "from": "2026-11-01", "to": "2026-11-30" },
  "groupBy": ["provider", "model"],
  "total": {
    "requests": 295,
    "inputTokens": 2106974,
    "cachedInputTokens": 1011346,
    "cacheWriteTokens": 0,
    "outputTokens": 224744,
    "reasoningTokens": 0,
    "tokens": 2331718,
    "costCents": 848.98188,
    "listCostCents": 848.98188,
    "unpricedTokens": 0,
    "estimatedTokens": 0
  },
  "page": [
    {
      "provider": "anthropic",
      "providerName": "Anthropic",
      "model": "claude-sonnet-5-5",
      "requests": 124,
      "inputTokens": 842789,
      "cachedInputTokens": 280928,
      "cacheWriteTokens": 0,
      "outputTokens": 126418,
      "reasoningTokens": 0,
      "tokens": 969207,
      "costCents": 241.59948,
      "listCostCents": 241.59948,
      "unpricedTokens": 0,
      "estimatedTokens": 0
    }
  ],
  "isDone": true,
  "continueCursor": ""
}
```

Costs are in US cents, with fractions. `costCents` is what the work cost your organization, and `listCostCents` what the same tokens cost at OpenRouter's prices; [Read cost alongside tokens](/platform/admin/governance/usage-analytics#read-cost-alongside-tokens) explains the difference. `inputTokens` includes the tokens from the cache, and `unpricedTokens` counts those `listCostCents` leaves out because OpenRouter has no price for them.

## Choose the days and the filter

`from` and `to` are whole UTC days, and both count. A range holds up to 366 days. Without either, you get the last 30 days; one without the other is refused. If `to` lies ahead, the answer ends today, and its `range` says which days it covers.

Each filter takes one value or several, separated by commas. Several values of one filter add up, and different filters narrow each other:

| Parameter | Value |
| --- | --- |
| `team`, `project`, `person` | IDs. Read those of teams from `GET /api/v1/teams` and those of projects from `GET /api/v1/projects`. |
| `source` | The part of Tale that asked for the AI: `chat`, `agent`, `automation`, `api`, `knowledge`, `voice`, or `inbox`. |
| `runtime` | The agent runtime, such as `claude-code` or `codex`. |
| `provider`, `model` | The provider's slug, such as `anthropic`, and the model ID as the provider names it. |
| `agent` | `assistant` for Tale's own chat assistant, a project agent's ID, or an automation's name. |
| `billing` | `metered` for what you pay per use, `subscription` for work on a plan or a device's own sign-in. |

A misspelled parameter is refused, so you never get unfiltered figures by accident.

## Break usage down

`groupBy` names what the rows stand for: up to five of `day`, `week`, `month`, `team`, `project`, `person`, `source`, `runtime`, `provider`, `model`, `agent`, and `billing`, with one of the three times at most. Without it, you get one row for each day. An ID comes with the name people know it by, such as `teamName` beside `team`.

A page holds 100 rows, or up to 1,000 with `limit`. While `isDone` is `false`, send `continueCursor` back as `cursor` and leave every other parameter unchanged. `total` always covers the whole range, whatever the page. Use it instead of adding up rows by team or project: a request counts for every team its person was in, so those rows can add up to more.

This command uses `jq` to write the usage of every team in November to a CSV file, with the cost in US dollars:

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "groupBy=team" \
  | jq -r '["team", "tokens", "cost_usd"], (.page[] | [.teamName // "No team", .tokens, .costCents / 100]) | @csv' \
  > usage-by-team.csv
```

## Read chats, runs, and projects

| Request | What it returns | Filters |
| --- | --- | --- |
| `GET /api/v1/metrics/usage` | Tokens, requests, and cost in rows. | All |
| `GET /api/v1/metrics/chats` | Replies, failures, ratings, guardrail events, and model comparisons. | `team`, `project`, `person`, `provider`, `model`, `agent` |
| `GET /api/v1/metrics/runs` | How the runs of agents and automations ended, and how long they took. | The same, and `runtime` |
| `GET /api/v1/metrics/projects` | The delivery and the AI use of every project. | `project` |
| `GET /api/v1/projects/{id}/metrics` | One project, day by day. | None |

Each answer but the first carries `summary` for the days you asked for, `previous` for as many days before them, and a daily `series`. For runs, `agents` and `automations` each have their own three; `automations` is `null` when you filter by something its runs do not have, such as a provider. A filter that a request does not take is refused. The fields of every answer are in the OpenAPI schema of your instance, at `/docs`.

## Download the PDF report

`GET /api/v1/metrics/report` returns the report that **Download PDF** saves in the app:

```bash
curl --fail-with-body --get "$TALE_URL/api/v1/metrics/report" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "locale=de" \
  --output metrics-november.pdf
```

It takes the days and every filter. `sections` chooses the parts, any of `usage`, `chats`, `runs`, and `projects`; without it, the report has all of them and leaves out those the filter cannot narrow. `locale` is the language of the report: `en`, `de`, `de-CH`, or `fr`, English by default. A key holder can get ten reports a minute, those downloaded in the app included.

## Handle a refusal

| Answer | What to do |
| --- | --- |
| `400 INVALID_QUERY` | Correct the parameter that `data.issues` names. |
| `403 ROLE_FORBIDDEN` | Use a key that acts as an Owner or Admin, or read a single project's metrics instead. |
| `403 API_KEY_SCOPE_FORBIDDEN` | The key belongs to a project. It reads `GET /api/v1/projects/{id}/metrics` of its own project. |
| `404 PROJECT_NOT_FOUND` | The project does not exist, or the key cannot see it. |
| `429 RATE_LIMITED` | Wait as long as `Retry-After` says. [Handle rate limits](/develop/rate-limits) explains the budgets. |
