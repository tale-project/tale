---
title: Usage analytics
description: See what teams, projects, models, and people used and what it cost, and investigate a change in tokens, requests, or cost.
---

Open **Settings > Metrics > Usage** as an Admin or Owner to see what your organization's AI use adds up to, which teams, projects, models, and people it comes from, and what it cost. Start with the reporting period, then use the breakdowns to investigate a change in cost or volume.

<Frame caption="Settings > Metrics > Usage: the totals, the age of the prices, the token chart, and what each team used in the last 30 days.">

![The Usage metrics page for the last 30 days, reporting 19 requests, 392 tokens, no cached input, a total cost of $0.00, $0.0009614 at OpenRouter prices, and one active user. A line says that the prices were read on December 29, 2026, beside the Update prices button. The only bar of the token chart is the current day, split into new input and output, above a Usage by team table with the same figures for three teams, since the one active person is in all of them.](/images/platform/metrics-usage.webp)

</Frame>

## Investigate a usage increase

1. Open **Filter** and choose a **Period** of 7, 30, or 90 days. The initial view covers 30 days.
2. Compare total requests, total tokens, total cost, and active users. More requests and larger replies have different causes.
3. Choose the chart's metric and granularity in the filter menu to see when the change happened. **Tokens** splits each bar into new input, cached input, and output; **Cost** shows the recorded cost beside the cost at OpenRouter prices.
4. Inspect **Usage by team**, **Usage by project**, **Top assistants**, **Top models**, and **Per-user usage**. Select a team, project, assistant, or model to narrow the whole page to it; remove its filter chip to return to the wider view.

Assistant names can include supporting work such as chat-title generation. A request count therefore does not always equal the number of messages members sent. Voice synthesis has its own **Top voice models** table.

**Per-user usage** attributes every request to a person: the member who sent the chat message or started the agent run, including runs started through the REST API or the MCP endpoint. An API key that belongs to a team, a project, or the organization has a row of its own, under the key's name, and does not count as an active user. Runs that a schedule, a webhook, or an event started have no person behind them. Their usage appears as one row named **Automations (triggers)**, which does not count as an active user. In **Top assistants**, a project agent and an automation each appear under their name. [How usage is counted](/platform/admin/governance/usage-attribution) explains the rule for every kind of work.

## See what a team or a project used {#team-and-project-usage}

**Usage by team** and **Usage by project** list the requests, the input and output tokens, the cost, and the cost at OpenRouter prices of each team and project. Select a row to see the whole page for that team or project alone, with the assistants, models, and people behind its usage. The page's address keeps the team or project, so you can send the link to another admin.

- **A team's row** counts what its members used while they were in the team. What someone used before changing teams stays with the earlier team. Someone in several teams counts in each, so the rows can add up to more than the total. **No team** holds the usage of people in no team and of work nobody started, such as scheduled runs.
- **A project's row** counts the project's chats, agent runs, and automations, whoever asked for them. An automation that serves several projects counts in each. **Not in a project** holds everything else.

**Settings > Metrics > Projects** shows a project's usage beside its delivery, as [Operations metrics](/platform/admin/governance/operations-metrics#review-a-projects-delivery) explains.

## Read cost alongside tokens

Two figures stand side by side because they answer different questions:

| Figure | What it tells you |
| --- | --- |
| **Total cost** | What the work cost your organization: the charge the provider reported with its answer, otherwise the tokens at the model's price at that moment. Work on a subscription or a device's own sign-in costs nothing per call. |
| **At OpenRouter prices** | What the same tokens cost at OpenRouter's prices at that moment, whichever provider served them. Work on subscriptions and devices counts too, so you see what it would have cost. |

For example, a Claude Code agent that works on your Claude subscription adds tokens but no cost, and **At OpenRouter prices** shows what its work would have cost without the subscription. A line under the cards sums up that part of the usage.

Input and output have different prices, and so does input that the provider read from its prompt cache or wrote to it. Tale prices each part on its own, and each model call by the length of its own prompt, because some models cost more for long prompts. **Cached input** shows how much of the input came from the cache: a run that reuses a long prompt can show many input tokens for a small cost.

Two more lines appear under the cards when they apply. One counts the tokens OpenRouter has no price for, which the figures at OpenRouter prices leave out. The other counts the tokens Tale estimated itself, because a call ended before the provider reported them.

Services such as voice output or image generation may have different billing units, so a token total alone cannot explain every cost.

An image an agent generated appears under its image model in **Top models** and under the agent or automation in **Top assistants**, as one request per image and without tokens. Its cost is the charge OpenRouter reported, or for OpenAI the list price of the image tokens OpenAI reported. A request the provider billed without returning a usable image counts the same way.

Treat the displayed cost as recorded application usage, not an invoice from your provider. Discounts, credits, taxes, and calls made outside Tale can affect how it compares with the bill. A displayed zero does not prove that a provider charged nothing: a gateway or model server that publishes no prices and reports no charge is recorded at no cost. Its models still have a figure at OpenRouter prices when OpenRouter offers them.

## Keep the prices current {#openrouter-prices}

The last line under the cards says when the prices were read. Tale reads them from OpenRouter once a day and applies them to every call from then on, including the check against [cost limits](/platform/admin/governance/policies-and-limits). A model is priced as its own vendor sells it, not as the cheapest host does. Usage that is already recorded keeps the figures it was recorded with.

- To read the prices at once, for example after a vendor changed them, select **Update prices**.
- When a reading fails, the prices you have stay in use. The line says so, and Tale tries again every hour.
- When the line says that automatic updates are switched off, Tale reads no prices by itself, and newer ones arrive with a new version of Tale. The operator decides this with [`MODEL_PRICE_REFRESH`](/self-hosted/configuration/environment-reference#model-prices).

## Respond to a budget warning

Use the same period and affected workload when investigating a budget notice. Find the team, project, user, assistant, or model behind the increase, then decide whether to change the workflow, choose another model, or adjust a cap under [Policies and limits](/platform/admin/governance/policies-and-limits).

Compare [feedback analytics](/platform/admin/governance/feedback-analytics) before making a model change solely for cost: lower spend is useful only if the results still meet the task.

## Understand missing history

Charts reflect the usage records Tale still retains. The organization and deployment retention settings determine the available history; there is no universal 365-day guarantee. Check the selected period, filters, and usage-ledger retention if expected activity is missing. An agent's turn appears within about a minute of its end.

Cached input, teams, projects, and OpenRouter prices are recorded only since the version of Tale that introduced them. When the period reaches further back, a line under the cards names the date. Older usage counts toward the teams each person is in today, and at OpenRouter prices with what it cost; a project filter leaves it out.

If the metrics cannot be loaded, the page says so and offers **Try again** instead of showing zeros or empty tables. The period and filters you chose stay as they are. If a refresh fails, the figures already shown stay, with a note that they may be out of date. If **Try again** keeps failing, ask the deployment operator to check that Tale's services are running.
