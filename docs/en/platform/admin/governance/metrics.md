---
title: Metrics
description: Choose the days, narrow every figure by team, project, source, or AI provider, and save the result as a PDF report.
---

Open **Settings > Metrics** as an Admin or Owner to see what your organization's AI work used and cost, how its chats and runs went, and what its projects completed. All five pages share one period and one filter: set them once, and they stay while you move from page to page.

<Frame caption="Settings > Metrics > Overview: the main figures of the last 30 days beside the 30 days before, the tokens per day, and who and what used the most.">

![The Overview page for the last 30 days. Eight cards show tokens, cost, chat replies, replies rated helpful, agent runs, automation runs, completed tasks and active people, each with its change against the 30 days before. A bar chart below shows the tokens of each day, and the lists under it rank the teams, the projects and the AI providers and name what failed.](/images/platform/metrics-overview.webp)

</Frame>

| Page | What it answers |
| --- | --- |
| **Overview** | What happened in these days, who and what used the most, and what needs attention. |
| **Usage** | How many tokens and requests were used and what they cost, by team, project, person, AI provider, model, and source. [Usage and cost](/platform/admin/governance/usage-analytics) explains the figures. |
| **Chats** | Which replies failed or were withheld, how people rated them, and what the guardrails caught. [Chat metrics](/platform/admin/governance/chat-metrics) helps you find the cause. |
| **Runs** | Whether agents and automations finished, and how long they took. [Runs and projects](/platform/admin/governance/operations-metrics) shows how to follow a failure. |
| **Projects** | What each project completed, how long its tasks took, and how much AI it used. [Review a project's delivery](/platform/admin/governance/operations-metrics#review-a-projects-delivery) explains each figure. |

## Choose the days {#period}

The button at the top left names the period, **Last 30 days** at first. Select it, then choose a ready-made period such as **This month** or **Last month**, or pick the first and the last day in the calendar under **Other days**. A period holds up to a year.

<Frame caption="The period menu: ready-made periods, and Other days for a first and a last day of your own.">

![The open period menu on the Usage page. It lists Today, the last 7, 30 and 90 days, This month, Last month, This year and the last 12 months, with a check mark beside Last 30 days. Beside the list, under Other days, a calendar has the first and the last of these days selected.](/images/platform/metrics-period.webp)

</Frame>

Every page counts whole days from midnight to midnight UTC, the first and the last day included. The line under the period names the days it compares with: just as many, right before the ones you chose. **Last month** therefore compares a month of 31 days with the 31 days before it, not with the calendar month before.

A change is green or red only where one direction is clearly better, such as fewer failed replies or a lower cost. More tokens or more chats are neither good nor bad, so their change stays gray.

The page's address keeps the period and the filter, so you can bookmark a view or send it to another admin. A ready-made period moves along with time: a link to **Last month** opened in March shows February. Days you picked yourself stay the same.

## Narrow the figures {#filter}

Open **Filter** to see only a part of the work:

| Filter by | What it leaves |
| --- | --- |
| **Team**, **Project**, **Person** | The work of one team, in one project, or for one person. |
| **Source** | The part of Tale that asked for the AI: **Chat**, **Agents on tasks**, **Automations**, **API**, **Knowledge**, **Voice**, or **Inbox**. |
| **Agent runtime** | What ran on one agent runtime, such as Claude Code or Codex. |
| **AI provider**, **Model** | What one provider served, or one model. |
| **Assistant or agent** | The work of one chat assistant, project agent, or automation. |
| **Billing** | What you pay for per use, or what ran on a subscription or a device's own sign-in. |

Several values of one kind add up, and different kinds narrow each other: the AI providers OpenAI and Anthropic together with the team Growth show what Growth used of either. Selecting a row in a table adds it to the filter as well. A chip above the figures stands for each filter in use; remove it there, or select **Clear filters**.

On **Usage**, a team stands for what its members used while they were in it. **Chats** and **Runs** do not record the team, so there it stands for the people who are in the team today.

Some pages cannot apply every filter, because a chat has no billing, for example, and a task has no AI provider. Such a page says so, and its figures cover everything. The **Overview** leaves those figures out instead.

## Save a PDF report {#pdf-report}

**Download PDF** saves what you see as a report: the same days, the same filter, the cards with their change, the charts, and the tables. On the **Overview**, the report covers all pages; on any other page, only that page. It is written in the language you use Tale in.

For a monthly report on one team, choose **Last month** on the **Overview**, choose the team under **Filter**, and select **Download PDF**. The first page names your organization, the days, and the filter, and says which parts are missing because the filter does not apply to them. Each table prints its first 25 rows and says how many more there are.

## Get the figures through the API {#api}

The REST API returns the same figures as plain data, for the same days and filters, and the PDF report too. Use it to fill a spreadsheet, bill departments, or feed a dashboard of your own; [Read metrics through the API](/develop/metrics-api) shows how.

## Find missing figures {#missing-figures}

The metrics come from the records Tale still keeps. [Retention settings](/platform/admin/governance/policies-and-limits) and deletions shorten the history, so an empty period can mean that its records are gone rather than that nothing happened. An agent run appears within about a minute of its end.

If a page cannot load its figures, it says so and offers **Try again** instead of showing zeros; the period and the filter stay as they are. If a refresh fails, the figures already shown stay, with a note that they may be out of date. When **Try again** keeps failing, ask the operator of your deployment to check that Tale's services are running.

Members do not see these pages. Their own usage and limits are under [Settings > Usage](/platform/member/preferences#usage-limits).
