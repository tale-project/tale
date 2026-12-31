---
title: Chat metrics
description: Find failed and withheld replies, see how people rated them, and read what your guardrails caught.
---

Open **Settings > Metrics > Chats** as an Admin or Owner when people report failed or refused replies, or when you want to know which assistant and which model help them most. [Metrics](/platform/admin/governance/metrics) explains the period, the filter, and the PDF report, which work alike on every metrics page.

<Frame caption="Settings > Metrics > Chats: replies, failures, ratings and guardrail events, the replies per day, and the figures of each assistant.">

![The Chats page for the last 30 days. Four cards show the replies, the share that failed, the share of ratings that were helpful and the guardrail events. The chart splits each day's replies into answered, failed and withheld ones, and the table under it compares the assistants.](/images/platform/metrics-chats.webp)

</Frame>

## Find failed and withheld replies {#failed-replies}

**Replies** counts every reply an assistant produced in the period, and **Failed replies** the share that ended in an error. The chart splits each bar into **Answered**, **Failed**, and **Withheld by a guardrail**, so you see when a problem started.

1. Open **Errors** under **Behind the figures**. It groups the failures by their cause, such as **Rate limited**, **Model not found**, **Credit exhausted**, or **Usage limit reached**.
2. Open **Models** and **Assistants** to see whether the failures belong to one of them. Select a row to narrow the page to it.
3. Read **Latest errors** for the most recent failures, each with its model and assistant.

The cause points to the next check: a provider's credential or quota under [AI providers](/platform/admin/providers), a model's availability under [Models](/platform/admin/governance/content-models), or a budget rule under [Policies and limits](/platform/admin/governance/policies-and-limits).

**Chat assistant** stands for the replies of Tale's own assistant; a project agent that answers in a project's chats has a row of its own.

## See what the guardrails caught {#guardrails}

**Guardrail events** counts what your [guardrails](/platform/admin/governance/guardrails) detected, blocked, or could not check, and says how many of the events blocked a message. One message can cause several events. Switch the chart to **Guardrails** to see detections, blocks, and failed checks over time, and open **Guardrails** under **Behind the figures** to see which guardrail they came from.

A guardrail event does not record the AI provider or the model. When you filter by one of them, the guardrail figures step aside.

## Read the ratings {#ratings}

People rate a reply with a thumbs up or down and can add a comment. **Rated helpful** is the share of the ratings that were a thumbs up. Look at how many ratings stand behind it: one thumbs up is weaker evidence than many across the tasks a model really handles. Rating is voluntary, so an unrated reply is neither good nor bad.

- Switch the chart to **Ratings** to see when opinions changed, for example after you chose another model.
- Compare **Helpful** in the tables of assistants and models.
- Read **Latest ratings** for the comments. **With a comment** hides the ratings without one.

Tale attributes each rating to the reply itself: the model and provider that answered, and the assistant the conversation ran under when the rating was given. After a conversation switched assistants, a rating on an earlier reply counts for the new one. People can change or withdraw a rating, and the page shows how things stand now, not every click.

## Compare two models {#comparisons}

In [Arena mode](/platform/chat/arena-mode), people see two answers side by side and say which one is better. **Comparisons** under **Behind the figures** lists every pair of models with its score, the ties, and the rounds in which both answers were bad. Compare like with like: a win against one model does not make a model better than all others. Verdicts on two copies of the same model are left out, and a line under the table counts them.

<Tip>

Look at [usage and cost](/platform/admin/governance/usage-analytics) as well before you change a model. A model can cost less per request and still need more attempts until a reply is useful.

</Tip>
