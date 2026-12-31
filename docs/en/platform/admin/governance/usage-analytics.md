---
title: Usage and cost
description: See how many tokens your teams, projects, people, and AI providers used and what it cost, and find out what raised the cost.
---

Open **Settings > Metrics > Usage** as an Admin or Owner to see what your organization's AI use adds up to, where it comes from, and what it cost. [Metrics](/platform/admin/governance/metrics) explains the period, the filter, and the PDF report, which work alike on every metrics page.

<Frame caption="Settings > Metrics > Usage: the totals beside those of the 30 days before, the tokens per day, and what each team used.">

![The Usage page for the last 30 days. Six cards show the tokens, the cost, the cost at OpenRouter prices, the requests, the input from cache and the active people. The chart splits each day's tokens into new input, input from cache and output, and the table under it lists the tokens and the cost of each team.](/images/platform/metrics-usage.webp)

</Frame>

## Find out what changed

1. Choose the period. Each card compares its figure with the days before, so you see at once whether tokens, cost, or requests grew.
2. Switch the chart between **Tokens**, **Cost**, and **Requests** to see when it happened. **Tokens** splits each bar into new input, input from cache, and output; **Cost** shows what you paid beside the cost at OpenRouter prices.
3. Under **Who and what used it**, open **Teams**, **Projects**, **People**, **AI providers**, **Models**, **Sources**, or **Assistants**. Select a column header to sort by it.
4. Select a row to narrow the whole page to it, then look at the other tables: a team's row leads to the models, people, and projects behind its usage.

More requests and longer replies have different causes, so compare both. **Assistants** can include supporting work such as naming new chats, which is why the number of requests does not always equal the number of messages people sent. Voice output is counted in characters and appears under **Voice** when it was used.

**People** attributes each request to a person: whoever sent the chat message or started the agent run, also through the REST API or the MCP endpoint. An API key that belongs to a team, a project, or the organization has a row of its own under the key's name and does not count as an active person. Runs that a schedule, a webhook, or an event started have no person behind them; they share the row **Automations (triggers)**. In **Assistants**, a project agent and an automation each appear under their name. [How usage is counted](/platform/admin/governance/usage-attribution) explains the rule for every kind of work.

## See what a team or a project used {#team-and-project-usage}

**Teams** and **Projects** list the tokens, the cost, and the requests of each one. Select a row to see the whole page for that team or project alone. The page's address keeps the choice, so you can send the link to another admin, and **Download PDF** saves it as a report on that team or project.

- **A team's row** counts what its members used while they were in the team. What someone used before changing teams stays with the earlier team. Someone in several teams counts in each, so the rows can add up to more than the total. **No team** holds the usage of people in no team and of work nobody started, such as scheduled runs.
- **A project's row** counts the project's chats, agent runs, and automations, whoever asked for them. An automation that serves several projects counts in each. **Not in a project** holds everything else.

**Settings > Metrics > Projects** shows a project's usage beside its delivery, as [Runs and projects](/platform/admin/governance/operations-metrics#review-a-projects-delivery) explains.

## See which source and AI provider the work used {#sources-and-providers}

**Sources** tells you which part of Tale asked for the AI, and **AI providers** who answered:

| Source | What it counts |
| --- | --- |
| **Chat** | Chat replies, and the titles of new chats. |
| **Agents on tasks** | Project agents working on a task. The agent runtime, such as Claude Code or Codex, stands below the source. |
| **Automations** | The agent and `llm` steps of automations. |
| **API** | Calls to the [model endpoints](/develop/use-tale-from-your-editor#model-endpoints) with an API key. |
| **Knowledge** | Indexing files and websites, and searching them. |
| **Voice** | Voice output and transcriptions. |
| **Inbox** | Rewrites with **Improve with AI**. |

To check a provider's bill, open **AI providers** and select the provider. The page and its PDF report then cover that provider alone, for the days of the bill. **Not recorded** stands for usage from before Tale recorded sources.

## Read cost alongside tokens

Two figures stand side by side because they answer different questions:

| Figure | What it tells you |
| --- | --- |
| **Cost** | What the work cost your organization: the charge the provider reported with its answer, otherwise the tokens at the model's price at that moment. Work on a subscription or a device's own sign-in costs nothing per call. |
| **At OpenRouter prices** | What the same tokens cost at OpenRouter's prices at that moment, whichever provider served them. Work on subscriptions and devices counts too, so you see what it would have cost. |

For example, a Claude Code agent that works on your Claude subscription adds tokens but no cost, and **At OpenRouter prices** shows what its work would have cost without the subscription. The line below that figure says how much of it ran on subscriptions.

Input and output have different prices, and so does input that the provider read from its prompt cache or wrote to it. Tale prices each part on its own, and each model call by the length of its own prompt, because some models cost more for long prompts. **Input from cache** shows how much of the input came from the cache: a run that reuses a long prompt can show many input tokens for a small cost.

**About these figures**, at the end of the page, says what they leave out: the tokens OpenRouter has no price for, and those Tale counted itself because a call ended before the provider reported them. Each line appears only when it applies.

An image an agent generated appears under its image model in **Models** and under the agent or automation in **Assistants**, as one request per image and without tokens. Its cost is the charge OpenRouter reported, or for OpenAI the list price of the image tokens OpenAI reported. A request the provider billed without returning a usable image counts the same way.

Treat the cost as recorded usage, not as an invoice from your provider. Discounts, credits, taxes, and calls made outside Tale can affect how it compares with the bill. A cost of zero does not prove that a provider charged nothing: a gateway or model server that publishes no prices and reports no charge is recorded at no cost. Its models still have a figure at OpenRouter prices when OpenRouter offers them.

## Keep the prices current {#openrouter-prices}

The last line of the page says when the prices were read. Tale reads them from OpenRouter once a day and applies them to every call from then on, including the check against [cost limits](/platform/admin/governance/policies-and-limits). A model is priced as its own vendor sells it, not as the cheapest host does. Usage that is already recorded keeps the figures it was recorded with.

- To read the prices at once, for example after a vendor changed them, select **Update prices**.
- When a reading fails, the prices you have stay in use. The line says so, and Tale tries again every hour.
- When the line says that automatic updates are switched off, Tale reads no prices by itself, and newer ones arrive with a new version of Tale. The operator decides this with [`MODEL_PRICE_REFRESH`](/self-hosted/configuration/environment-reference#model-prices).

## Respond to a budget warning

Choose the period of the budget and narrow the page to what it covers: a team, a project, a person, or one API key's row under **People**. Find the assistant or model behind the increase, then decide whether to change the workflow, choose another model, or adjust the cap under [Policies and limits](/platform/admin/governance/policies-and-limits).

Compare the [ratings](/platform/admin/governance/chat-metrics#ratings) before you change a model only to save cost: spending less helps only if the results still do the job.

## Understand older usage

Input from cache, teams, projects, sources, agent runtimes, and OpenRouter prices are recorded only since the version of Tale that introduced them. When the period reaches further back, **About these figures** names the date. Older usage counts toward the teams each person is in today, and at OpenRouter prices with what it cost; a filter by project, source, or agent runtime leaves it out.
