---
title: Automation concepts
description: Understand workflow steps, saved versions, deployment, triggers, and the history of each run.
---

Use an automation for work that follows a repeatable process. Its workflow describes the steps; saved versions preserve each revision, deployment chooses the version used for live runs, and a trigger can start it on a schedule or event. You can inspect each run to see its input, results, and operations.

Prefer to watch first? Episode 5 opens the triage automation end to end and decides an approval card on camera, captions included — recorded on the earlier version, where the card sat in chat; in this version it sits on the run's detail page.

<Video src="/videos/en/tutorials/ep5-automations/ep5-automations.en.mp4" poster="/videos/en/tutorials/ep5-automations/ep5-automations.en.webp" captions="/videos/en/tutorials/ep5-automations/ep5-automations.en.vtt" lang="en" title="Episode 5 — Automations & approvals" caption="Episode 5 — Automations & approvals (2:42)">

</Video>

## The workflow document

An automation’s `name` identifies it. Use lowercase slug segments separated by dashes; `/` groups related automations into folders, as in `billing/dunning-reminder`. The first segment must not be a reserved page name: `asks`, `builder`, `catalog`, `listing`, `metrics`, `runs`, `serving-preview`, or `upload`.

The document also contains a `description`, an `inputs` JSON Schema for the data a run receives, `nodes` for the steps, and an `output` expression for the result. Its `tests` describe examples and expected outcomes that are checked before deployment.

```yaml
name: billing/dunning-reminder
description: Remind a customer about an overdue invoice.
inputs:
  type: object
  properties:
    invoiceId: { type: string }
  required: [invoiceId]
nodes:
  - id: invoice
    type: transform
    input:
      id: '{{ input.invoiceId }}'
    code: 'return { id: input.id, daysLate: 14 };'
  - id: message
    type: llm
    model: openai/gpt-4o-mini
    prompt: 'Write a polite reminder for invoice {{ nodes.invoice.output.id }}.'
output:
  text: '{{ nodes.message.output.text }}'
tests:
  - name: builds a reminder
    input: { invoiceId: 'inv-1' }
```

Tale lays out the canvas from the references between nodes, so nobody places a node. A `ui` block is free metadata: Tale keeps it as written and ignores it.

### Edges are derived, not declared

There is no edge list. One node reads another by referencing it — `{{ nodes.invoice.output.id }}` — and that reference _is_ the edge the canvas draws. Execution order is a topological sort over those derived edges, which is why deleting a reference also removes a line, and why two nodes that read each other are refused as a cycle.

Templates use a single `{{ }}` JavaScript-expression grammar over `input`, `nodes.<id>.output`, and, inside an iterating node, `item` and `index`.

### Control flow rides on the node

Branching and looping are fields on a node rather than separate step types. The canvas draws each one where it acts: a `when` becomes a condition above its node, an `elseOf` alternative hangs from that condition as its **No** branch, `forEach` and `repeatUntil` put the node in a frame, and `onError: continue` adds a chip to the node.

| Field                        | What it does                                                             |
| ---------------------------- | ------------------------------------------------------------------------ |
| `when`                       | Run the node only when the expression is truthy; dependents skip with it |
| `elseOf`                     | Run exactly when the named node was skipped by its own `when`            |
| `forEach`                    | Run once per item of a collection, with `item` and `index` in scope      |
| `repeatUntil` / `maxRepeats` | Re-run until the expression is truthy, capped (default 5, maximum 20)    |
| `onError`                    | `fail` halts the run; `continue` records the error and skips dependents  |
| `onItemError`                | With `forEach`: `continue` leaves a failed item's result null and runs the next item; the node fails only when every item failed |

### Node types

Four types are built in, and every connector action and platform native — knowledge search, document operations — joins the same table alongside them.

**`transform`** runs pure JavaScript to reshape data. It has no network and no imports: the body reads the node's resolved `input` and must return a value.

**`llm`** calls a language model with a templated prompt. `model` is required and always explicit — an automation never picks one on your behalf (the chat composer's Auto is a chat-only affordance). The output is `{text}`, or the schema-shaped object when the node declares an `outputSchema`. A call may take up to 10 minutes, including any time it waits at the provider; after that, the node fails with `provider_error`. Each live call is usage of the run: it is checked against the [budget limits](/platform/admin/governance/policies-and-limits) before it is made, and a call a limit refuses fails the node with `budget_exceeded`, which halts the run unless its `onError` is `continue`. Before calling the provider, each attempt reserves the estimated prompt cost and the maximum reply allowance in every project admitted for that attempt. The model needs catalog pricing. Reported usage replaces the hold when the call finishes. If a timeout, lost connection or missing usage leaves the cost unknown, the hold remains until the request deadline and is then booked as the reserved estimate; this is an estimate, not a provider bill. Changing project bindings during the call does not move its spend.

**`agent`** runs one turn of a coding agent (Claude Code, Codex, and the other agent runtimes) in the sandbox. It reads staged `files`, uses `skills`, brokered `connectors`, granted platform `tools`, and injected `secrets`, and returns `{text, files, status}`; `model` is required. Its `input` is resolved like any other node's and reaches the agent as JSON in `/agent/workspace/input.json`; the agent's instructions name that file. In a live run, the node fails before the agent starts when that JSON is larger than 1 MiB, or when its `files` also has an entry named `input.json`. When an admin has turned on [image generation](/platform/admin/governance/content-models#let-agents-generate-images), it can also create images, which come back among its `files`. Reach for `llm` when a one-shot completion is enough, and for `agent` only when the step needs tools, files, or several turns — a live agent node runs as an asynchronous turn, so it sits at the top level rather than inside a `subautomation` and does not iterate with `forEach`.

**`subautomation`** runs another saved automation as a single node, its `automation` field naming `"name"` or `"name@version"`. Without a version it uses the deployed one, and nesting is capped at three levels.

**`http.get`** and **`http.send`** call any HTTPS API that has no connector of its own, with a stored credential or without one. See [Call an API from an automation](/platform/automations/http).

**`knowledge.search`** searches your documents and indexed websites and returns the passages that match a query best, for a later step to use. It reads what its run may read. See [Search your knowledge from an automation](/platform/automations/knowledge-search).

**`task.create`** creates a task in a project the automation is installed in, once each time the step runs. See [Add tasks from an automation](/platform/automations/add-tasks).

**`task.list`** lists a project's tasks, newest or oldest first, narrowed to statuses and a window of creation moments, for a later step to report on. It reads the project as a create there may. See [Add tasks from an automation](/platform/automations/add-tasks#list-a-projects-tasks).

**`automation.read_position`** and **`automation.save_position`** keep the place a scheduled automation carries on from between its runs — a digest's window, the last change a triage read — under a key of the step's own. A run reads the place at its start and saves the next one at its end, so a run that fails before its end leaves it where it was; a save from a run that overlapped another changes nothing. The place belongs to the automation and the run's project: deleting the automation deletes it, and removing runs leaves it as it is.

**`notify.member`** tells members of the organization something — a title, words and a link — in their notifications and by email, once each time the step runs. See [Notify members from an automation](/platform/automations/notify-members).

**`folder-projects.sync`** keeps projects in step with the folders of a WebDAV server such as a NAS: one project for each folder directly inside a base folder, named after it, with a sync of its own folder. It works under the NAS connection of one member. See [Turn every folder of your NAS into a project](/platform/automations/projects-from-folders).

**`folder-projects.preview`** lists the same folders with the id the server gives each and the project each already has, and changes nothing. Add it to an automation of your own to see what a server answers before you rely on it.

### Structured and unstructured output

A **structured** output has named fields that you can reference with `nodes.<id>.output.<field>`. An **unstructured** output is free text. Reference it through `nodes.<id>.output.text` in a string expression; do not treat it as an object with additional fields.

A tool without an output schema is unstructured. To turn its text into structured data for later steps, use an `llm` node with an `outputSchema`. Validation errors identify the invalid reference and the fields or context that are allowed. Correct that reference before saving again.

## Paths a run can take {#paths}

Each condition, and each node that may fail while the run goes on, gives a run two ways to continue. Tale tries every combination of them and keeps the distinct ways a successful run can go; each one is a path. A path names the conditions that decide it, such as which nodes run, which are skipped and which fail while the run goes on, and the nodes that run on it. A node that runs on every path always runs; a node that runs on none can never run, and Tale warns about it.

Tale lists up to 32 paths and counts the rest. With more than 12 conditions and tolerated failures, the combinations are too many to go through, so Tale lists no path; it still says for each node when it runs. Separately, Tale names the nodes whose failure ends the run and what can make each one fail. The editor shows the paths on the canvas, as [Follow the possible paths](/platform/automations/editor#paths) describes; a client of the [MCP endpoint](/develop/mcp-endpoint) reads the same paths from `analysis.paths`.

## What Tale checks before a run {#checks}

Tale checks the whole document when you save it, when you deploy a version, and whenever a client calls `validate_automation`. An **error** describes a definite failure or code that exceeds the analysis limits, and it stops both saving and deploying. A **warning** points at something that can fail or does no useful work; it never stops a save or a deployment, so you decide whether to act on it. Each problem names its node and field and, inside a template, a condition, or code, the exact expression.

To keep checks responsive, each expression is limited to 8192 UTF-16 code units and 512 JavaScript tokens. A `transform` body may contain up to 16384 code units and 4096 tokens. Both retain a limit of 64 levels of syntax or syntax-tree nesting. Whitespace around a template expression does not count toward its size; whitespace in a transform body does. Plain text outside templates is not code. These limits can reject previously valid code: shorten it or split the work across nodes before saving or deploying again.

### References and names {#checks-references}

Every `nodes.<id>` must name an existing node, read its result through `.output`, and must not close a circle of nodes that read each other. A reference to a field its source does not have, such as the typo `nodes.calc.output.cuont`, gets a warning that suggests the closest field. Tale also reports a name an expression cannot see, such as `item` outside `forEach` or a misspelled `input`, and an `input.<key>` that `inputs` does not declare.

### Types {#checks-types}

Tale knows the shape of most values: the run input from `inputs`, a capability's output from its signature in the catalog, an `llm` node's output from its `outputSchema`, and a `transform` node's output from the object its code returns. It warns when a value reaches a place that needs another type, such as a number where a capability input takes text, or an object where `forEach` needs a list. It also warns when a value placed inside text can be missing, because a missing value there fails the node.

### Skipped and failed nodes {#checks-skips}

A node is skipped when its `when` is false, when its `elseOf` partner runs, or when a node it reads in its `input`, `prompt`, `system`, `files`, `code` or `forEach` is skipped. A node with `onError: continue` is skipped when it fails. The output of a skipped node is `null`, and a node that reads a skipped node in one of those fields is skipped too. A read in `when` or `repeatUntil` does not skip the node: the condition runs and reads `null`.

So when a condition or the automation's `output` reads a field of a node that may be skipped, the read fails on the runs where that node did not run. The same happens when the value of such a node stands inside text, as in `Summary: {{ nodes.summary.output?.text }}`: `?.` leaves no value there, and text refuses a missing value. Tale warns about each such read, and says so separately when the cause is a failure that `onError: continue` tolerates. Guard the read with `?.` and a fallback: `{{ nodes.check.output?.ok ?? false }}` in a condition, `{{ nodes.summary.output?.text ?? null }}` in the output. Alternative branches meet in the automation's `output`, not in a node that reads both:

```yaml
output:
  message: '{{ nodes.summary.output?.text ?? nodes.summary_empty.output?.text }}'
```

### Nodes that can never run {#checks-unreachable}

Some nodes can never run: one whose condition is always false, the alternative of a node that always runs, or a node that reads two branches that never run together. Tale warns about each of them. A node whose output nothing reads, and which has no effect, is reported as unused.

### Conditions and loops {#checks-conditions}

A condition that always gives the same answer decides nothing. Text around a template, for example, turns `when` into a non-empty string, which always counts as true. A `repeatUntil` that is always false runs all `maxRepeats` passes, and one that never reads the result of the pass (`output`) gives the same answer after every pass.

### Iteration {#checks-iteration}

`forEach` must be one template that gives a list. Plain text, text around a template, or a constant that is not a list is an error, because the node fails every time it runs. `when` and `forEach` are read once, before the node goes through its items, so `item` and `index` do not exist there; using them is an error too. An `agent` node cannot use `forEach` or `repeatUntil` yet.

### Called automations {#checks-called-automations}

A `subautomation` node is checked against the version a run would call: the version it names, otherwise the deployed one, otherwise the latest. That version must exist and contain no `agent` node. Tale warns when the input does not fit its `inputs`, and when it performs a write that an approval could hold, because a called automation cannot wait. A schedule trigger whose start input the automation's `inputs` refuses is reported as well.

### What the organization has {#checks-organization}

Tale also compares an `agent` node with your organization. It warns when the node asks for a skill that no run of the automation can use, a connector nobody has connected, a secret nobody has stored, or an agent runtime this deployment can't run. A node that runs a connector action nobody has connected gets the same warning, and so does an event trigger that waits for an event Tale doesn't raise. When the automation runs, a missing skill or agent runtime fails the node, a node without its connector can't reach that app, and a missing secret is simply not there. A connector node that names a credential its connector doesn't hold in service gets a warning too; a live run fails at that node.

These stay warnings because your organization can change before the run: connect the connector or add the skill, and the next check no longer reports it. Only Owners, Admins and Developers are told about secrets, because only they can see which secrets exist.

### HTTP steps {#checks-http}

An `http.get` or `http.send` node without a credential gets a warning for a plain `http://` address, which its run would refuse. A credential written into its address, such as a token in a query parameter, and an `Authorization` or `Cookie` header set by the node are errors: store the credential in **Settings › Connectors** and name it in the node's `credential` field instead. See [Call an API from an automation](/platform/automations/http).

### Tests {#checks-tests}

A test's input must fit `inputs`, each expected effect must come from a node that performs it, and an expected output value must have a type the automation can return. A test that breaks one of these rules can never pass, so Tale warns before you run it.

## Versions never change

Saving creates a new version instead of overwriting the previous one. Versions are numbered from 1 for each automation and carry the author’s change message. An existing version’s workflow stays unchanged.

A running automation keeps the version it started with, so later edits do not alter its steps. When inspecting an older run, open its recorded version to compare the input and workflow. This immutability is distinct from retention: deleting an automation or its history can remove the records.

## Deploying is a separate act

One version per automation is the deployed one, and that is the version triggers run. Promoting a version, or rolling back to an earlier one, is a single act that overwrites no history — the version list stays exactly as it was and only the pointer moves. An automation may also have no deployment at all and live purely as drafts.

A version with a failing test cannot be deployed; a version whose tests pass, or that carries no tests at all, can. Tests are stored with the document: each has a name, an input, and expectations about the output and about the effects the run should produce. Tale runs a version's tests when it is saved and again when it is deployed, and keeps the latest result with the version. [Test an automation](/platform/automations/testing) shows how to write and run them.

<Note>

A live run needs a deployed version. You can still test a saved draft with **Test run** before deployment.

</Note>

## What starts a run

Start a saved version manually in test mode, or run the deployed version live. For automatic starts, configure one of three trigger kinds: a schedule that repeats at times of day or at an interval in its time zone, a webhook URL protected by a token, or a named platform event. Any of them can add a fixed input that every run receives.

The trigger belongs to the automation’s name. Deploying another version keeps its trigger configuration and webhook URL while changing the version used by subsequent starts. Disable the trigger when you need to pause automatic runs. [Workflow triggers](/platform/automations/triggers) explains timing, authentication, and the input each kind supplies.

## What a run records

A run records its status (`queued`, `running`, `waiting`, `success`, `failed`, or `cancelled`), mode, starting event, input, output, and a checkpoint for each completed node. Its trace explains the steps the engine attempted.

If processing yields before the workflow finishes, the same run resumes from its checkpoints without repeating completed nodes. The effects list records connector writes; it is not a complete inventory of changes made through a sandbox or other direct tools. Run history remains subject to deletion and retention settings.

**Mock** mode simulates external operations for authoring feedback. **Live** mode can perform them and requires developer-level permissions to start. Use [Execution logs](/platform/automations/execution-logs) to inspect the saved version, resolved inputs, errors, and recorded effects.

## Where a human decides

An approval pauses the run in `waiting` before a protected write. Approving permits the engine to attempt that write; it does not guarantee success. Rejecting blocks it and fails the run. A question also pauses the run, but asks for information rather than permission.

A `waiting` status can also mean that an agent is still working, that an agent step waits for a sandbox slot to start, or that a node is polling a condition. Check `waitingFor`: `approval`, `ask` and `in_doubt` require a person, while `agent`, `room` and `repeat` normally resume automatically. `in_doubt` means a step was sending something to an outside service when the run was interrupted, and Tale cannot tell whether the service received it; nobody is notified, so decide it on the run page as [Read automation runs and recover from failures](/platform/automations/execution-logs) describes. [Approvals in workflows](/platform/automations/approvals-in-workflows) explains how to inspect and answer each human request.

## Choose a chat, task, or automation

| Need | Use |
| --- | --- |
| Ask a question and discuss the answer | Chat |
| Produce a reviewed result with an owner | A project task, optionally assigned to an agent |
| Run several dependent steps or react to a schedule, webhook, or event | An automation |

Check the [automation templates](/platform/automations/templates) before building. A webhook starts an automation; it is not a separate kind of project agent.

## Putting the model to work

The workflow, versions, deployment, and trigger are separate parts of one automation. Follow [The workflow editor](/platform/automations/editor) to test and deploy a change; use [Execution logs](/platform/automations/execution-logs) to inspect what happened.
