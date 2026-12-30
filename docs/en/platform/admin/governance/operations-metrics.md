---
title: Runs and projects
description: See whether agents and automations finish their runs, and what each project completed, how long it took, and how much AI it used.
---

**Settings > Metrics** has two pages for the work that runs without a chat: **Runs** shows how the runs of agents and automations ended, and **Projects** how the tasks of your projects move. Both are for Admins and Owners. [Metrics](/platform/admin/governance/metrics) explains the period, the filter, and the PDF report, which work alike on every metrics page.

<Frame caption="Settings > Metrics > Runs: the runs of agents and of automations with their success rate and duration, the runs per day, and the figures of each agent.">

![The Runs page for the last 30 days. One row of cards shows the agents' runs with their success rate, timeouts and typical duration, a second row the same for the automations. The chart splits each day's runs by how they ended, and the table under it lists the agents.](/images/platform/metrics-runs.webp)

</Frame>

## Watch agent runs {#watch-harness-turns}

An agent run is one piece of work an agent runtime, such as Claude Code or Codex, carries out in the sandbox: a [project agent](/platform/projects/project-agents) working on a task, or an agent step in an automation. It counts on the day it started, once it has ended. A run that waits for an answer or for room in the sandbox is not counted yet.

| Figure | What it measures |
| --- | --- |
| **Runs** | The runs that ended, with how many of them Tale resumed after an interruption. |
| **Success rate** | The share of the runs that succeeded. Runs somebody stopped do not count. |
| **Timed out** | The runs that ended because they reached their time limit, with how many somebody stopped. |
| **Typical duration** | Half of the runs were faster than this. The line below names the time within which 95% of them ended. |

Under **Behind the figures**, **Agents** shows which agent fails, and **Agent runtimes** whether the runs of one runtime time out more often than those of another. Select a row to narrow the page to it. [Agent runtimes](/platform/agents/harnesses) explains how each one runs, and [Sandboxes](/platform/admin/sandboxes) where their capacity is set.

## Follow automation runs

The second row of cards counts the live runs of your automations. Test runs appear on each automation's **Runs** tab but not here. Runs that have not ended are counted under **Runs** and left out of the **Success rate**.

Switch the chart to **Automations** to see the days on which runs failed. In the table **Automations**, sort by **Failed** and select an automation to open it, then find the node that failed on its **Runs** tab; [Read automation runs](/platform/automations/execution-logs) walks through it.

An automation's run has no agent runtime, AI provider, or model of its own. When you filter by one of them, the figures of the automations step aside. To see what an automation used from one provider, narrow the [Usage](/platform/admin/governance/usage-analytics) page to both.

## Review a project's delivery

**Projects** lists every project with the tasks it completed, how long they took, and how much AI it used. Select a project to see its own figures; **All projects** leads back.

<Frame caption="One project under Settings > Metrics > Projects: its tasks, how often people stepped in, what it used of AI, and the tasks created and completed.">

![The figures of one project for the last 30 days. Eight cards show the tasks completed and created, the average cycle time, the agent runs, how often people stepped in, the tokens, the cost and the cost at OpenRouter prices. The chart below shows the tasks created and completed on each day.](/images/platform/metrics-project.webp)

</Frame>

| Figure | What it measures |
| --- | --- |
| **Tasks completed** | Tasks that moved to Done in the period, with how many of them were assigned to an agent. |
| **Tasks created** | Tasks created in the period. |
| **Average cycle time** | The time from the moment work on a task began until it was done. A task that skipped In progress has no cycle time. |
| **Agent runs** | The runs of the project's agents that started in the period, with how many of them failed. |
| **People stepped in** | Reviews that sent a task back and questions an agent asked, per agent run. |
| **Tokens**, **Cost**, **At OpenRouter prices** | What every chat, agent run, and automation in the project used. [Read cost alongside tokens](/platform/admin/governance/usage-analytics#read-cost-alongside-tokens) explains the two costs. |

The chart shows the tasks created and completed; switch it to **Open tasks** for the board at the end of each day, to **Cycle time**, or to **AI tokens**.

Whether a completed task counts for agents depends on whom it is assigned to now, not on who moved it to Done. Past days change too when somebody assigns a task to an agent later. A task created directly in Done counts as created, not as completed.

When **People stepped in** rises while the number of runs stays the same, people send more work back or agents ask more questions. For work sent back, read the tasks in review before you change an agent's instructions under [Project agents](/platform/projects/project-agents). For questions, read the runs of the automation that asked them.

If a project has more history than Tale can add up at once, a notice says that its figures are at least this high. Choose a shorter period then.
