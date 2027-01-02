# Tasks — who may change a task, and what a task refuses

> **Prefix** `TASK-` · **Suite** [`tasks`](../../../tests/manual/suites/tasks.md) · **Docs** [`projects/tasks`](../../../../../docs/en/platform/projects/tasks.md)

The rules a task write is held to before anything is saved: who can create, change and delete
a task, what an archived task or project refuses, how long its text can be, how often
automations can start an agent on it, how one agent works several tasks at once, what a
deleted task leaves behind, and how an issue sync keeps tasks in step with their trackers. The
rest of agent runs, reviews beyond captured agent handoffs and a reviewer who loses access,
repeating tasks and the importers beyond the issue sync are not covered; see Not yet.

## Who can do what

Anyone who can read a project can create a task in it. What they can do with a task afterwards
depends on whether they are an editor of the project and whether the task is theirs:

| | Change the task | Delete the task | Stop or steer its agent run |
| --- | --- | --- | --- |
| An editor of the project | yes | only as an owner or admin | yes |
| A member, on their own task | yes | only as an owner or admin | yes |
| A member, on someone else's task | no | no | only a run they started |

A member here is someone who can read the project without being one of its editors.

### TASK-R1 · Anyone who can read a project can create a task in it

The task records them as its creator, which makes it their own task (`TASK-R2`).

- **Example**: Mia can read the project and is not one of its editors. She creates a task → it
  is created, with Mia as its creator.

### TASK-R2 · You can change a task if you are an editor, or the task is yours

Changing covers its fields, assignee, status, review decision, agent runs, attachments,
dependencies and archiving. A task is yours when you created it, when it is assigned to you,
or when it is a subtask of a task that is yours. A task an agent, an automation or an import
created belongs to nobody until it is assigned to a person. Anyone else is refused
(`RBAC_FORBIDDEN`) and nothing is saved.

- **Example**: Mia can read the project. She did not create the task and it is not assigned to
  her. She renames it → refused, and the title stays.
- **Example**: An agent added a subtask under Mia's own task. Mia marks the subtask Done → it
  is accepted.

### TASK-R3 · Whoever started an agent run can stop or steer it

This holds even when the task is no longer theirs, for as long as they can read the project.
Handing a task to an agent makes the agent its assignee; the person who started the run keeps
control of that run.

- **Example**: A task is assigned to Mia. She hands it to an agent, which becomes its assignee
  and starts working → Mia can still stop the run she started.

### TASK-R4 · Only owners and admins can delete a task

Being able to change a task is not enough to delete it. Anyone without the owner or admin role
is refused (`ROLE_FORBIDDEN`).

- **Example**: Mia created a task. She deletes it → refused, and the task stays.

## Archived tasks and projects

Archiving makes a task read-only for people. Archiving a project makes everything in it
read-only for everyone.

### TASK-R5 · People cannot change an archived task until it is restored

Editing its fields, moving it, assigning it, starting its agent, commenting on it and changing
its dependencies are all refused (`TASK_ARCHIVED`), and nothing is saved. Three things still
work: restoring it, deleting it, and stopping its running agent.
An opted-in custom source form may record a guarded reopening request while the
task stays archived; only the source's accepted projection changes its lifecycle.

- **Example**: Mia archived her task last week. Today she posts a comment on it → refused, and
  no comment appears.

### TASK-R6 · An agent run can still report on an archived task

The refusal in `TASK-R5` is for people. A run that is working the task can still post its
report to the task's discussion.

- **Example**: An agent is working a task when Mia archives it. The run finishes and posts its
  report → the report appears in the discussion.

### TASK-R7 · Nothing in an archived project can be changed

Creating a task, changing one and commenting on one are all refused (`PROJECT_ARCHIVED`), for
editors too.

- **Example**: The project was archived. Noah, one of its editors, comments on a task in it →
  refused, and no comment appears.

## Size limits

| What | Limit | Measured |
| --- | --- | --- |
| Title | 1 to 200 | after trimming spaces |
| Description | up to 20,000 | as sent |
| Comment | 1 to 10,000 | after trimming spaces |
| Label name | 1 to 50 | after trimming spaces |
| Labels on one task | up to 50 | |
| Attachments on one task | up to 50 | |

Length is counted the way a browser's `maxLength` counts it (UTF-16 code units), so most emoji
count as 2.

### TASK-R8 · Text over its limit is refused, never cut

This holds wherever a person or an agent writes the text: creating a task, editing it, and
posting or editing a comment. The refusal names the limit and the length it measured, and
tells an empty value from one that is too long.

- **Example**: Mia creates a task with a title 201 long → refused, with a message that names
  the limit of 200 and the length of 201.

### TASK-R9 · An import shortens text that is too long instead of failing

Nobody here wrote a title or a description that comes from outside, such as a GitHub issue, so
refusing it would fail the whole import. It is cut to the limit and ends in "…". The full text
stays reachable through the task's link to its source.

- **Example**: A GitHub issue whose title is 250 long is imported → the task is created with
  the title cut to fit, ending in "…".

### TASK-R10 · The limits in the user docs match the code

The task page of the user docs states the title and description limits in English, German and
French. A test reads the three pages and fails when a number differs from the code's.

- **Example**: The description limit moves from 20,000 to 30,000 in the code alone → the test
  fails until all three pages say 30,000.

### TASK-R11 · A task holds at most 50 attachments

A longer list is refused (`TASK_ATTACHMENTS_INVALID`).

- **Example**: A request saves a task with 51 attachments → refused, and the task keeps the
  attachments it had.

## Automatic agent starts

A person can start an agent on a task as often as they like. Starts that nobody clicked, by an
automation, by another agent or by an automatic retry, are limited so that a task cannot be
restarted in a loop.

### TASK-R12 · A task takes three automatic agent starts an hour, every retry included

Automatic retries count as starts, the retries of a run a person started included: a run that
keeps failing costs the same whoever began it. The next start within any 60 minutes is refused
(`paused`) and noted on the task's timeline. A refused retry ends the run's retries, and the
person the run answers to is told it failed. A start by a person is never counted and never
refused.

One wait is free: when a run hits the model provider's rate limit (HTTP 429) and waits before
trying again, that wait is not counted as a start. A second wait in a row is.

A run the provider refused because its model is at capacity is not counted either: its retry
waits on the model (`TASK-R40`), which spaces the attempts out and ends them, so it cannot
restart the task in a loop. Nor is a run that a new comment restarted and whose sandbox had no
room for the restart: only a comment ends a run so, and its retry waits for room like any start
(`TASK-R25`).

- **Example**: A schedule has started the agent on a task three times since 14:00. At 14:40
  another agent starts it again → refused as `paused`, with the time after which it may retry.
- **Example**: Since 14:00 the provider has refused three runs on the task because the model
  was at capacity. At 14:40 a schedule starts the agent → it is started.
- **Example**: Mia starts the agent on a task at 14:00, and every run fails after 16 minutes.
  It is retried at 14:16, 14:32 and 14:48, and the run of 14:48 fails at 15:04 → its retry is
  refused as `paused` and Mia is told the run failed. At 15:05 she starts the agent again → it
  is started.

### TASK-R84 · A run that keeps running out of memory is retried three times, then stops

A failure because the run's sandbox ran out of memory counts toward the run's three automatic
retries however long the run worked; any other failure after 15 minutes of work starts the count
again. The retries wait 2, 10 and 30 minutes. When the third retry runs out of memory too, the
run fails for good with the out-of-memory notice, and the person it answers to is told. An
automation's agent node that keeps running out of memory stops after three re-kicks the same way.

- **Example**: Noah starts the agent at 14:00 on a task whose build runs the sandbox out of
  memory after 20 minutes, every time → it is retried at 14:22, 14:52 and 15:42, and when the
  run of 15:42 runs out of memory at 16:02 it fails for good and Noah is told.

## Deleting a task

### TASK-R13 · Deleting a task removes everything it owned

In the same step as the delete, its running agent and automation runs are cancelled, its
discussion is deleted, and reviews still waiting on it are closed as rejected with the reason
`task_deleted`. They are kept for the audit trail, not removed. Its attachments and outputs
are deleted afterwards, except a file another task, document or file entry still uses.

- **Example**: A task is waiting for Noah's review. An admin deletes the task → the review
  leaves Noah's pending list and is recorded as rejected because the task was deleted.

## Accepted custom source status

### TASK-R14 · A source projection must match the task's exact custom reference

The caller must be able to change the task in its active project. The explicit
external-status API opts a custom task into source-validated lifecycle ownership.
GitHub and GlitchTip issue imports keep their independent Tale triage and cannot
use this lane. Source projection changes status and optional archival together;
title, assignee, discussions and other task fields stay intact.

- **Example**: A quality-system worker sends an accepted result for ticket 7 against
  the Tale task linked to ticket 8 → refused, and neither task changes.

### TASK-R15 · A source-approved result never claims a native Tale approval

A source validates its own business transitions before projecting them, including
Done. Tale records the result as external evidence. Leaving a pending human review
withdraws it, without recording a human approval. A captured native agent review
refuses projection until it is resolved or explicitly transferred. Entering In
review through source projection requests no second review and starts no agent.
The source owns recurrence; projecting completion creates no local repeat copy.

- **Example**: Noah approved ticket 7 in the quality system. Its worker projects
  Done → the card is Done with source evidence; Tale records no approval by Noah.

### TASK-R16 · A source projection cannot overwrite a newer native lifecycle change

Projection compares the task's lifecycle activity revision in the write
transaction. Status changes, archives, restores and native source-form requests advance that revision; comments
and unrelated edits do not. A lost-reply replay writes nothing while its receipt
is still the latest lifecycle activity. A later native move, even back to the same
column, must be read and validated at the source before projection can proceed.

- **Example**: Mia moves ticket 7 after the worker reads it. The worker sends its
  earlier revision → refused with `TASK_STATUS_CONFLICT`, and Mia's move remains.

### TASK-R17 · Older source lifecycle observations cannot replace newer ones

The source supplies a monotonically increasing lifecycle timestamp, including for
archival changes. An older timestamp, or a different status or archival state at
the same timestamp, is refused with `TASK_EXTERNAL_STATUS_STALE`. A new content
revision at the same timestamp may refresh the receipt when lifecycle is unchanged.
Routine intake refreshes leave the projected source lifecycle alone.

- **Example**: A delayed scan sends ticket 7's open state from before its accepted
  closure → refused, and the Done card stays Done.

### TASK-R18 · Status readback relays an actor's email only while actively verified

The snapshot carries the current status activity's immutable actor id and origin.
Later archive or restore activities advance its lifecycle revision without replacing
the status actor with the person who archived or restored it.
Its email is present only for an active, verified member of the task's organization.
An agent, removed or disabled member, or unverified account supplies no address
that a business system could accept as an authenticated human request.

- **Example**: Mia's account is disabled after her board move. The worker reads
  its actor → Mia's id remains, but no email can be relayed as a verified request.

### TASK-R19 · Source forms record a verified person's complete intent

The exact custom source declares actions using the maintained field controls.
Only a native authenticated, active, verified member with task work permission
can submit; neither a key nor the request body chooses their identity. Declared
required fields, types, choices and safe patterns are validated before saving.
The form compares both the native revision and its accepted source revision.
A request records intent and evidence, even when both stages map to In review;
it does not change status or approve a review. The source validates all business
guards and may explain a refusal. A native captured agent review stays protected.

- **Example**: Mia submits a first-verification result with its note. Both stages
  map to In review → one immutable request reaches the source with Mia's actual
  session identity and the note; the column changes only after source validation.

### TASK-R20 · A source request and its decision survive replay exactly once

Each submission has an immutable id, body, source binding, actor and activity
revision. An identical lost-response retry returns the current snapshot; changed
input under the same id conflicts. Only one request may await validation. Each
source decision belongs to its exact request and cannot later be contradicted.
An older accepted fact may be acknowledged under a fresh native CAS after newer
intent is reconciled; it never replaces or obsoletes a newer visible request.

- **Example**: The source accepts Mia's first verification but its reply is lost.
  Mia retries → the same decision returns; a later delayed reply cannot replace
  her newer pending closure request or submit either transition again.

## Captured agent review handoffs

### TASK-R21 · A granted manager delegates only the exact captured agent gate

The live manager needs an explicit project-only routing grant and project-wide
starter authority, and is never the captured source's implementation agent.
The recipient must already be an eligible independent agent of the same
project, distinct from the manager and implementation agent. The captured
approval, source run, reviewer and evidence must still match. A task of another
project, human or workflow gates, live work, archived tasks and policy failures
are refused. The task's implementation owner, status, source, future reviewer
configuration and permissions stay unchanged. The handoff starts no run.

- **Example**: A manager moves an agent review to an available qualified reviewer
  → one successor approval preserves the source and task owner; the old approval
  records its successor and a receipt attributed to the manager agent.
- **Example**: A verdict wins while a manager holds the old review identity
  → delegation is refused and no successor gate appears.
- **Example**: The implementation agent also holds the routing grant and names a
  reviewer it picked for its own work → refused with
  `TASK_REVIEWER_NOT_INDEPENDENT`, and the captured reviewer keeps the gate.

### TASK-R22 · A handoff receipt cannot replay a changed review

An identical retry needs the same still-authorized live issuer, the unchanged
pending successor and current source evidence. A newer handoff, decision or
source edit refuses the old intent. The native task read exposes the validated
historical handoff into its latest gate, separately from current pending ownership.

- **Example**: A handoff reply is lost and the same manager retries immediately
  → the same receipt returns without another approval or activity.
- **Example**: The recipient decides before that retry → the old handoff refuses;
  its historical receipt does not claim the review is still pending.

## A reviewer who loses access

### TASK-R39 · A review waiting on someone who can no longer edit the project goes on

A person is no longer the reviewer in a project once they are removed from the organization,
given a role that cannot edit it, or taken out of the last team that reaches it. Their choice
as reviewer is cleared on every task of the project, and a review that waited on them moves
to the task's creator or, when the creator cannot edit the project either, to the project's
creator, who is asked. A person who can still edit the project, through an admin role or
another team, keeps their reviews. A review that waits on an agent, a review already decided
and the tasks of other organizations stay as they are.

- **Example**: Mia created a task and Noor is its reviewer. An admin changes Noor's role to
  Member → the task no longer names Noor, and the review moves to Mia, who is asked.
- **Example**: Noor belongs to two teams that both reach the project. An admin takes her out
  of one → she keeps the review.

## Dates

### TASK-R23 · A start date that has already arrived raises no bell

A task's start date normally rings once, the day it arrives: the hourly sweep sends its
"starts today" bell. A start that is today or already past when someone writes it — the
default today of a task made in the app, or a start moved back — was set by someone looking
at the task, so it is written as already announced and rings nobody. A start still ahead rings
on its day, also after it is moved.

- **Example**: Lea creates "Ship the pricing page" in the morning; its start date reads today
  → no "starts today" bell reaches her or the assignee.
- **Example**: Lea moves the start of "Plan the launch" to next Monday → the bell comes on
  Monday.

## One agent on several tasks

An agent is a configuration; each of its runs works in a worker, a sandbox of its own. The
organization's limit of agent workers (`SBX-R18`) decides how many work at once.

### TASK-R24 · An agent works each of its running tasks in a worker of its own

Two runs of one agent never share a sandbox: each has its own memory, processes and files, as
far as the limit of agent workers allows.

- **Example**: Ada starts the agent Scribe on "Release notes" and on "Changelog". The
  organization allows 2 agent workers → both work at once, each in its own sandbox.

### TASK-R25 · A start that finds no free worker waits for one, for at most 12 hours

The run waits and says why: every agent worker is in use, the sandbox host is full, the
workspace it would use is being deleted, or its sandbox is still ending an earlier process.
A worker that frees goes to a waiting run, which starts by itself; a run the sandbox host
refused moves to another worker that can start (`TASK-R85`), or asks that host again until it
has room. A run the host put in its line keeps its place there until it asks again, also while
the platform is too busy to ask at once, so starts that asked after it do not overtake it. The
wait uses no attempt, and the run gets its full working time from the moment it starts. It waits at most 12 hours from the start request, then fails as having waited too long.
When several runs wait, a freed worker goes to the run of the agent with the fewest runs
working, among those to the one on the project with the fewest runs working, and among those to
the one that has waited longest. A start that has not waited never
takes the room freed for a waiting run: it waits behind that run.

- **Example**: Both of Scribe's workers are busy. Ada starts Scribe on a third task → it reads
  "Waiting for a worker". "Changelog" finishes → the third run starts by itself.
- **Example**: Scribe was handed thirty tasks at once and every worker is busy. Ada then starts
  Lector once → the next worker that frees goes to Lector's run, ahead of Scribe's waiting runs.
- **Example**: Lector's run waits. "Changelog" finishes and frees a worker, which goes to
  Lector's run. A manager agent starts Scribe on "Press kit" before Lector's run has started →
  "Press kit" waits, and Lector's run starts.
- **Example**: The sandbox host is full and puts Lector's run first in its line. The platform is
  busy starting other runs for three minutes before Lector's run can ask again, and Scribe's run
  on "Press kit" asks the host meanwhile → "Press kit" gets in line behind Lector's run, which
  starts first once the host has room.

A run that restarts to take a new comment (`TASK-R3`) and finds no room in its sandbox for the
restart ends, and its automatic retry, which uses no attempt, waits like any start: it starts by
itself once there is room, with the comment in its brief.

- **Example**: Scribe works "Changelog" in a sandbox with no room left for another process.
  Ada comments on the task, which restarts Scribe's run → the run ends, and its retry, which
  uses no attempt, starts by itself once the sandbox has room, with Ada's comment in its brief.

Until it starts, a waiting run can be taken back: stopping it cancels it, and handing the task to
someone else cancels it on the way. A run that has started is still stopped before the task
can pass to someone else.

- **Example**: Scribe's run on "Press kit" waits for a worker. Ada assigns "Press kit" to
  Lector → Scribe's waiting run is cancelled and the task is Lector's.

### TASK-R26 · Automations and agents can start an agent that is busy on another task

A start by an automation step, a schedule or a manager agent is answered `started` while the
agent works other tasks; when its run waits for a worker (`TASK-R25`) the answer says why. An
automatic retry starts at once, whatever else the agent is doing. An agent cannot start itself
on another task (`self_start`).

- **Example**: Scribe works "Changelog". A manager agent starts Scribe on "Press kit" → the
  answer is `started`, and Scribe works both.
- **Example**: Every agent worker of Ada's organization is busy. An automation starts Scribe on
  "Press kit" → the answer is `started` with `waitingReason: org_limit`, and the run starts by
  itself once a worker frees.

### TASK-R27 · A task's next run goes back to its worker when that worker is free

There the run continues the task's conversation, or begins a new one when it is a standing role's
next piece of work (`TASK-R112`), and finds the files it left. On another worker
it starts fresh from the task's description, discussion, attachments and deliverables; a run
the sandbox host refused in its worker may move to another (`TASK-R85`). A
worker whose run failed or was cancelled is kept for that task for 15 minutes, so a retry finds
what the run left there; another task's run takes it only when no other worker is free and no
new one can open.

- **Example**: "Release notes" finished in Scribe's worker 2. Ada asks for changes while
  worker 2 is free → the run continues there, in the same conversation.
- **Example**: Scribe's run on "Changelog" fails in worker 1, and its automatic retry is about
  to start. Ada starts Scribe on "Press kit" → it takes another worker, and the retry continues
  in worker 1.
- **Example**: "Release notes" last worked in Scribe's worker 1, which is free. Ada starts
  Scribe on "Changelog" and, a moment later, asks for changes on "Release notes" → "Release
  notes" continues in worker 1, and "Changelog" takes another worker: a run that has not
  started yet holds no worker.

### TASK-R85 · A run its sandbox host refused moves to a worker that can start elsewhere

When the sandbox host refuses to start the worker a run claimed (the host is full, or short of
memory, disk or CPU), the run waits for room (`TASK-R25`) and remembers that worker for as long
as it lives. Its next start passes over the workers it was refused in, unless one sits on a
connected device that has room now, and takes, in this order: its task's worker, another worker
of its agent that is already up, a stopped one on a device with room, or a new one while a
device has room. A device that runs its sandboxes directly on its machine (a raw device) has
room only for a run whose harness it found installed there. On a worker other than its task's it starts fresh (`TASK-R27`). When none of
these fits, it chooses as if it had not been refused, so mostly its task's worker, and waits for
that host. Nothing is deleted: the refused worker keeps its files for the task's later runs. A
run no host refused goes back to its task's worker first, as before.

- **Example**: "Changelog" last worked in Scribe's worker 3, on the Tale server. The server is
  full, and Scribe's worker 2 is stopped on Ada's laptop, which has a free slot. Ada asks for
  changes on "Changelog" → the server refuses worker 3, and the run starts in worker 2 on the
  laptop. Worker 3 keeps its files.
- **Example**: The same, but the laptop is full too → the run waits for the server, and starts
  in worker 3 once the server has room, or fails after waiting 12 hours.
- **Example**: Every agent worker of Ada's organization is busy → "Changelog" waits for a worker
  and remembers none: when a worker frees, it goes back to worker 3 first.
- **Example**: As in the first example, but Ada's laptop is a raw device with Claude Code
  installed and no Codex, and Scribe runs Codex → the laptop has no room for the run, which
  waits for the server.

### TASK-R40 · A model at capacity makes every run on it wait instead of failing

When the provider answers a run that its model is at capacity, the organization's runs on that
model wait for it: the run that was refused fails once and its automatic retry, which uses no
attempt, waits; a run started meanwhile waits before it takes a worker, reading "Waiting for
model capacity". The wait lasts 1 minute, then 2, 4, 8 and 15 minutes as the refusals go on.
When it ends one run goes first; the others follow once that run has worked for two minutes since
the provider last refused it, or as soon as any run on the model finishes. A refused call that the
run's harness retries itself counts: Claude Code retries one for about three minutes before it gives
up, and the others wait all that time. They then start in waves 15 seconds apart: one run, then two,
four and so on, never more than a sixteenth of them at once, so even 500 waiting runs have all
started within five minutes; new work dispatch starts on the model follows the same waves
(`TASK-R43`). A model at capacity for twelve hours is no longer waited for: its next refusal ends
the run, and a run that waited that long fails as having waited too long.

- **Example**: The provider refuses Scribe's run on "Changelog" at 10:00 because its model is
  at capacity. At 10:00:30 a schedule starts Lector, on the same model, on "Press kit" → it
  reads "Waiting for model capacity" and takes no worker. At 10:01 the retry of "Changelog"
  starts first; at 10:03 it is still working → "Press kit" starts. Had 256 runs been waiting,
  the last of them would have started at 10:07:45.
- **Example**: Scribe works on Claude Code through a gateway, and every account behind it is at
  its limit. The gateway answers the run on "Changelog" with 503 → the run fails as at capacity
  and its retry waits as above; so does a run Anthropic answers with 529 because it is
  overloaded. A run the gateway answers with 500 fails like any other failed run, and its
  retry uses an attempt.
- **Example**: As in the first example, but at 10:01 the gateway answers the retry of
  "Changelog" with 503 too, and Claude Code retries the call itself → at 10:03 "Press kit" still
  waits. At 10:04 Claude Code gives up: the run fails as at capacity again, and the wait is now
  2 minutes, until 10:06. The twelve hours still count from 10:00.

### TASK-R87 · A run on a device's sign-in moves to another device when its limit is reached

When the organization's credential for a provider is a sign-in on a sandbox device, a run starts
only in a worker on a connected device that holds that sign-in, runs the run's harness and whose
sign-in has not reached its usage limit: its task's worker, another worker of its agent that is
up, a stopped one on such a device, or a new one the sandbox hub places on such a device. It never
starts on the Tale server, which holds no sign-in. When the subscription answers that it reached
its usage limit, the device's sign-in is held until the limit resets (the reset the harness names,
or an hour when it names none), the run fails as at its limit, and its automatic retry, which uses
no attempt, starts on another device's sign-in. When every device that holds one is at its limit,
the run waits until the earliest resets ("Waiting for a sign-in to reset"); when none has room, it
waits for one ("Waiting for a device"), for up to 12 hours from its start. A pasted subscription
token at its limit is held the same way, and its runs wait for its reset.

- **Example**: Scribe runs Claude Code on the organization's device sign-in. "Changelog" works in
  worker 3 on Ada's laptop when the laptop's subscription hits its five-hour limit, which resets at
  15:45 → the run fails as at its limit, and its retry starts in worker 2 on Bo's desktop.
- **Example**: As above, but the desktop is at its limit too, until 17:00 → the retry waits until
  15:45, then starts on the laptop.
- **Example**: Nobody's machine holds a sign-in → Scribe's runs wait for a device and start once a
  device that holds one connects with a free slot.

### TASK-R86 · A worker deletes a task's directory once the task is closed or a week old

A run keeps its task's clones, checkouts and scratch in a directory of its own in the worker's
workspace, `/agent/workspace/tasks/<task id>`, which its instructions name. Each run's start
deletes the directories its worker holds for tasks that are done, cancelled, archived or
deleted, or that have not changed for 7 days: five at most, the oldest first, while the run
goes on. It never deletes the directory of the run's own task, of a task with a queued or
running run, or anything in the workspace not named like a task.

- **Example**: Scribe's worker 1 holds checkouts for "Release notes", done yesterday, and
  "Changelog", still in progress. Ada starts Scribe on "Press kit" in worker 1 → the "Release
  notes" directory is deleted, "Changelog" keeps its own.
- **Example**: "Changelog" waits in Backlog and has not changed for 8 days → the next start in
  that worker deletes its directory; its branch and its deliverables stay where they were
  pushed and delivered.

### TASK-R102 · A task's conversations are kept apart from every other task's

A worker serves task after task, and a task's next run in it continues the conversation the
last one had. An agent runtime that would keep all conversations of a workspace in one file
(OpenCode) gets a file for each task instead, so however much one task's agent talks, the next
task starts in an empty one. Each run's start deletes the conversation files its worker holds
for tasks that are done, cancelled, archived or deleted, or that have not changed for 30 days:
those of 50 tasks at most, the oldest first. It never deletes those of the run's own task or
of a task with a queued or running run. A task taken up again after that starts a fresh
conversation, from its description, discussion, attachments and deliverables. So does a run
whose conversation has outgrown 384 MiB: long before that file could reach the largest one a
sandbox may write, it is not continued, and the fresh one starts in an empty file.

- **Example**: Ada starts Scribe on "Release notes" and, once that is done, on "Changelog" in
  the same worker → "Changelog" begins in a file of its own, and the conversation about
  "Release notes" is deleted.
- **Example**: Ada sends "Changelog" back with a comment → Scribe's next run in that worker
  continues the conversation it had.
- **Example**: Ada has sent "Changelog" back with a comment every week for a year, always in one
  conversation → the run that finds its file has outgrown 384 MiB starts a fresh one.

## Dispatch

A project's dispatch starts its ready work on its idle agents without anyone starting each run.
People and their manager agents decide what is ready and in what order: the column a task waits
in, its priority, its place on the board, its assignee, the tasks it waits for. Dispatch decides
when, and on which agent of its pool, as the sandbox host allows.

### TASK-R41 · Dispatch starts ready work on idle agents of its pool, up to its limits

Ready work is a task in one of the dispatch's columns that no run works on, whose last run is not
about to retry on its own, that nothing open blocks, and that is assigned to an agent of the pool.
A board's ready work is taken by column, then priority, then board order, then age; how the boards a dispatch serves share its workers is `TASK-R71`. An agent of the pool holds one run at a time (or as many as the dispatch
allows), and the pool as many as its limit, counting every run of its agents whoever started it.
Nothing starts while the organization's agent workers are all in use. Each start is an ordinary
automated start: the task's hourly limit and its dependencies apply (`TASK-R12`).

- **Example**: The pool is Scribe and Lector, with two runs at most. Scribe works on "Changelog".
  "Release notes" (To do, p1) is Lector's, "Press kit" (To do, p2) is Scribe's → Lector starts on
  "Release notes"; "Press kit" waits for Scribe.

### TASK-R62 · A dispatch holds up to 500 runs, one agent at most as many as the pool

Runs at once and runs per agent each go up to 500, as many agent workers as an organization may
have, so one agent can be kept busy on every worker. A save that lets one agent hold more runs
than the whole pool is refused, naming runs per agent; a dispatch saved before this rule still
reads and starts work, the pool's limit binding first. Every run still needs an agent worker of
the organization's: beyond them, nothing more starts (`TASK-R41`).

- **Example**: Ada keeps Coder alone in the Fleet pool, with 256 runs at once and 256 per agent,
  and the organization has 256 agent workers → dispatch starts Coder on 256 ready tasks. She
  lowers runs at once to 200 and keeps 256 per agent → refused, naming runs per agent.

### TASK-R42 · Dispatch hands unassigned work to its pool only when told to

With pool assignment, a ready task nobody is assigned to goes to the idle agent of the pool with
the most room, and is assigned to it. With rebalance, a ready task that never ran moves from its
busy agent to such an agent. A task that already ran stays with its agent, so its conversation
and files stay where they are.

- **Example**: The dispatch hands work to its pool. "Sitemap" is assigned to nobody, Scribe is
  busy and Lector idle → Lector is assigned "Sitemap" and starts on it.

### TASK-R110 · An agent links a task to the tasks it waits for

An agent granted the task metadata tool links a task to the tasks it waits for and takes links off,
as people do under **Blocked by**, on every board its run reaches (`TASK-R73`). A linked task may
stand in To do: dispatch, like every automated start of an agent, leaves it alone until the last of
them is done or cancelled. Only a task in Backlog, To do or In progress takes blockers
(`TASK_METADATA_BLOCKERS_PROTECTED`), and a run already working on it goes on. A link stays within
one project (`TASK_DEPENDENCY_PROJECT_MISMATCH`, the answer for a task that does not exist as
well); no task waits for itself (`TASK_DEPENDENCY_SELF`), for one that waits for it
(`TASK_DEPENDENCY_CYCLE`), for an archived one (`TASK_ARCHIVED`) or for a managed review context
(`TASK_DEPENDENCY_REVIEW_CONTEXT`). A link that is there already, or is not, changes nothing. What
one request names — links, priority, agent — is written together or not at all, and the link, its
line in the task's history and its audit entry name the agent.

An agent sees what waits: every task it lists counts its unfinished blockers, and a task it reads in
full names them, one archived unfinished marked as such, beside the unfinished tasks that wait for
it, because cancelling a task frees those as finishing it does.

- **Example**: "Ship the importer" stands in Backlog with the comment "waits for the format". Ada's
  manager agent links it to "Agree the format" and moves it to To do → dispatch starts it once Mia
  marks "Agree the format" Done, and not before.
- **Example**: The manager also links "Agree the format" to "Ship the importer" → refused: neither
  could ever start.

### TASK-R43 · An agent whose model is at capacity takes no work from dispatch

While the provider holds its model at capacity (`TASK-R40`), the agent's ready work waits, and
unassigned work goes to an agent whose model answers. When the model answers again, dispatch
looks for work at once, and for five minutes starts no more new runs on the model than the waves
of `TASK-R40` let through: one at once, then two more 15 seconds later, four, eight, sixteen, then
up to 32 every 15 seconds, counting every run started on the model since it answered, whoever
started it. The agents on that model share those runs; work for an agent on another model goes
on. A dispatch the waves hold back looks again at the next wave: even with no time between starts,
a pool never starts its whole room on a model that has just answered.

- **Example**: Scribe's model is at capacity; Lector's is not. "Sitemap" is assigned to nobody →
  Lector takes it, and Scribe's own ready work waits.
- **Example**: Coder alone holds a pool of 256 with no time between starts. Its model went to
  capacity when 56 of its runs had started, and 200 ready tasks wait. At 10:00 the model answers →
  dispatch starts one run at 10:00, two at 10:00:15, then four, eight, sixteen, then 32 every 15
  seconds; the 200 have all started by 10:02:30.

### TASK-R44 · Dispatch asks the sandbox host before each start and spaces its starts

Before each start of ready work, dispatch asks the sandbox host whether it admits another, by the
deployment's thresholds or, with the conservative preset, by stricter ones for load and CPU,
memory and I/O pressure. A hold ends the pass, and dispatch asks again after its recheck delays
(60, 120, then 240 seconds by default, then the last). Its starts are at least the spacing it
names apart (30 seconds by default). The host's readings a start was admitted on are kept with
the pass and with the record of the run it started.

- **Example**: The host's memory pressure is high when "Changelog" is next → nothing starts, and
  dispatch asks again a minute later, then after two minutes, then every four.

### TASK-R63 · A pass starts work for two minutes at most, and the next goes on at once

A pass reads up to 500 ready tasks, enough to fill the largest pool. Without a spacing it starts
every one the host admits; after two minutes it stops, its first start always made, and the next
pass goes on at once with the runs and the host as they stand then, so no two passes start work
on one plan; its record says it ran out of time. With a spacing, each pass makes one start and
the next pass comes a spacing later:
the 256th run starts 255 spacings after the first, 2 hours 7 minutes 30 seconds at the default 30
seconds.

- **Example**: Coder's pool may hold 256 runs with no time between starts, and each start takes
  the host a second to admit → the first pass starts about 120 of them by its two minutes, and
  the next pass, at once, the rest.

### TASK-R45 · A standing role starts its agent on its task at each occurrence of its schedule

An occurrence fires on time, within ten minutes, never as a burst of what an outage missed. It
moves the task to In progress and hands the agent the occurrence, read in the schedule's time zone
with its UTC instant, the role's mode and its brief. An occurrence that finds the task still being
worked on is coalesced into that run. Each occurrence is decided once, whichever passes decide it
again. A role starts even when the pool holds as many runs as it may; a run of a role whose agent
is in the pool counts toward the pool.

- **Example**: The manager role runs at :00 and :30 in Zurich. At 14:00 its agent starts with
  "Scheduled occurrence: manager 2026-10-14 14:00 Europe/Zurich (2026-10-14T12:00:00.000Z)". At
  14:30 the 14:00 run still works → nothing new starts, and the occurrence reads as coalesced.

### TASK-R112 · A standing role's next piece of work begins a new conversation

A role's task is started again and again. Each start that nobody makes by hand is a new piece of
work: an occurrence of its schedule, and a start of the role's task by another agent or an
automation. It begins a conversation of its own, with the task's description and newest comments,
what started it, and the workspace as the last run left it. Files a failed or cancelled run had not
delivered yet are kept, and the agent is told to look at them. Work already begun goes on in its
conversation: an automatic retry, a person's comment or Retry, and the answer to a question the
role asked, whoever gives it. An occurrence whose run never launched has no conversation, so
whatever takes it up starts afresh instead of going back to the one before. A task that is no
standing role's goes on in its conversation (`TASK-R27`).

- **Example**: The reviewer role runs every half hour. At 14:00 it judged three tasks → at 14:30 it
  begins a new conversation, in the workspace it left at 14:00.
- **Example**: The run of 14:30 crashes → its automatic retry goes on in the conversation of 14:30.
  Ada then comments "leave the drafts alone" on the role's task, and that run goes on in it too; the
  occurrence of 15:00 begins a new one.
- **Example**: The role asks whether it may merge on a Friday, and the manager agent answers → the
  role goes on in the conversation that asked. Later the manager starts it to look at a new task →
  it begins a new one.

### TASK-R46 · The dispatch readback says what each agent of the pool does, or why it is idle

For every agent of the pool it names the runs it holds, and for an idle one why: dispatch is off,
its model is at capacity, the host held the last start, the agent workers are all in use, the
next start waits (for the spacing, for the next wave of a model that answered again, or for the
pass that follows one that ran out of time), or no work is ready for it. It counts an agent's runs by what they do
(running, queued, and waiting by why) and lists its 50 oldest, so an agent on hundreds of tasks
still reads in one answer; the page shows the first five and the rest of the list on request. It
reads the run ledger and the passes, never where cards stand on the board.

- **Example**: Scribe has no run and the last pass stopped because the host was under pressure →
  the readback says Scribe is idle because the host held the last start. Coder holds 256 runs, 6
  of them waiting for model capacity → the readback counts 250 running and 6 waiting for model
  capacity, and lists 50 of them.

### TASK-R47 · A run dispatch starts answers to the project, never to a person

It names the project's dispatch as its starter and spends under the automation subject, as a
schedule's run does. It acts with the agent's full equipment while the project's dispatch is
switched on and the project is active, and — on another board — while the dispatch still serves
it (`TASK-R72`); a run that has not launched when dispatch is switched off fails without running.

- **Example**: Dispatch starts Scribe on "Changelog" → the run's starter reads `dispatch:` and the
  project, and no member's budget pays for it.

### TASK-R48 · Only who may administer the project changes its dispatch

Owners and admins of the organization, and the project's own administrators, change it on an
active project. Every agent, task and label it names must be the project's (a source's labels that
source's, `TASK-R70`), and its schedules must read (`DISPATCH_INVALID`). Anyone who can read the
project reads it.

- **Example**: Mia, a member, tries to switch the project's dispatch on → refused. An admin adds a
  standing role on a task of another project → refused, naming the task.

### TASK-R52 · A stored dispatch this version cannot read is never overwritten

A dispatch stored in a shape this version of Tale cannot read, such as one a newer version wrote,
starts nothing. Managed configuration does not read it as missing, and a save is refused
(`CONFIG_UNREADABLE`) instead of replacing it with a document that drops what this version does
not know. The readback says the project has one this version cannot read.

- **Example**: A newer version stored the Fleet project's dispatch with a field this one lacks,
  and the deployment rolls back. A declaration that names the Fleet dispatch → refused when it is
  planned, never planned as a new dispatch; Ada saves the dispatch → refused, and the stored one
  is kept for the newer version.

### TASK-R61 · A declaration whose dispatch would be refused writes nothing

Managed configuration writes a project's dispatch after everything else it declares, the schedules
it switches off included. Before it writes anything, it asks whether the dispatch would be saved.
The check runs exactly as a save does and writes nothing. A dispatch that would be refused stops
the plan, or the apply, before any resource is written. A dispatch would be refused for an agent, a
task, a label or a schedule the project cannot use, a stored dispatch changed since it was
reviewed, or a caller who may not administer the project. The refusal names the declared fields,
never the platform's words.

- **Example**: The Fleet declaration switches six automations off and declares a dispatch whose
  `ci` gate holds the label `optional-ci`, which the project lacks → the plan is refused at
  `gates.0.labels.0`, and all six automations keep running.

### TASK-R69 · A dispatch check counts what its declaration creates; its save, only what exists

A declaration may create the agents, standing tasks and labels its dispatch names, or the whole
project. Its check before anything is written counts what the declaration creates as the
project's — a project it creates holds only that and the labels every new project starts with,
and only an organization's Owner or Admin may declare one. The save, written last, checks the
dispatch again against what then exists.

- **Example**: The Fleet declaration creates project `FLT`, its Manager agent, a standing task
  and the label Release, and a dispatch naming all four → the plan passes before any of them
  exists; one naming an agent nothing declares is refused at `agents.1`.

### TASK-R50 · Every switched-on dispatch reports when it last passed

The backend's metrics name, per project, when its switched-on dispatch last completed a pass —
whatever the pass found — so an alert outside the platform notices a dispatch that stopped. A
dispatch switched off drops out; a read that fails reports zero for every project it knew.

- **Example**: The job workers stop at 14:00 → the Fleet project's last pass stays at 13:59, and
  an alert on its age fires at 14:15.

### TASK-R51 · A gate holds the ready work it governs while a signal from outside says so

A dispatch may declare gates: signals from outside the platform, such as a CI system whose runner
queue is full. Something outside reports on a gate — a state, or a value the gate judges: at or
above its hold value it holds, and once held it opens only below its recover value (half the
hold value unless declared). A held gate leaves the ready work it governs — the tasks with one of
its labels, or all ready work when it names none — and dispatch starts the rest; standing roles
are never held by a gate. A gate nobody reports on for its stale window (ten minutes unless
declared) opens, or holds when it declares so. A gate with start spacing lets one start of its
work through, then the next only after the spacing. A report that opens a gate asks for a pass
at once. Who may edit the project reports through the API; who may administer it, in the app.

- **Example**: The CI watcher reports 23 queued jobs on the gate `ci` (hold at 20) → "Changelog",
  labelled `ci`, waits and "Press kit" starts. It reports 14 → `ci` still holds; 9 → it opens, and
  "Changelog" starts within the minute.

### TASK-R88 · A start by an agent or automation honours its dispatch's gates and source filter

A start that the dispatch's own pass did not make — another agent's `task_start_agent`, an
automation's `task.start_agent` step, a manager's review batch — is judged by the dispatch of
the started agent's own project, switched on or off. A gate of that dispatch that governs the
task and holds now (`TASK-R51`) holds the start: it answers `held` with the gate's key, and
nothing is assigned, started, admitted or counted. On a board the dispatch serves, a task the
source does not take is refused (`AGENT_START_FORBIDDEN`), as the pass would never take it
(`TASK-R71`): its label filter does not select it, or it waits in a ready-work column (Backlog,
To do) the source takes no work from. A task already In progress or In review there is judged
by the column a person last put it in, read past the moves an agent, an automation or a mirror
made since: a person's own move or Start into work is work under way, which a restart, a repair
or a resumption carries on, while a task an automation carried out of a column the source does
not take from is still refused, and one an agent or automation created straight into a column of
work is taken only by a source that takes from every ready-work column. So is one whose column
nobody can name: the last 100 moves are read, and when no person's move or the task's creation
is among them, the earliest of them says nothing about where the task waited, so automated
moves flipped past the read cannot choose its column. A standing role's task is neither held nor
refused, and a person's Start is never held by a gate.

While a gate holds, an agent or an automation cannot take off a task's label the gate governs
it by (`TASK_LABEL_GATE_HELD`, 409, with the gate's key): the external-ref upsert is the door
through which they replace a task's labels, and without the refusal a run could carry its task,
or another, out from under the gate. Every dispatch whose gates reach the board is asked, the
board's own project's and those that serve it. A person's edit of a task is never refused, on
the board or through managed configuration, whose sync writes a task's declared labels as the
person who applies it. An agent's connector calls during a task run act for the person the run
works for, but no agent reaches the task board that way: the platform's own connectors, the
`task` connector among them, are not among those an agent can be equipped with.

A gate names its labels by name, so renaming a label, or deleting it off the tasks that wear
it, would release every one of them at once, and the gate cannot be kept governing them without
rewriting the dispatch's declared document. While a gate holds, a label it names that a task
wears keeps its name and stays (`TASK_LABEL_GATE_HELD`, with the gate's key), whoever asks — a
person on the board included; a respelling the gate still names (another case) goes through.
Managed configuration matches a label by its name whatever its case, so its sync only ever
respells one. The rename or the deletion goes ahead once the gate opens, or once the gate's
labels no longer name the label.

The automatic retry of a run an automation, an agent or the dispatch started is judged the
same way when it would start (`task.agent_retry`), since it continues an automated start: while
a gate holds the task, the retry starts nothing and stays armed. It looks again a minute later,
the wait doubling with each look to five minutes at most, so it starts the task within five
minutes of the gate opening — the task sits In progress, a column the dispatch pass never takes
work from, so nothing else would. Its first hold records why on the task's timeline
(`agent_run.refused`, `dispatch_gate_held`, with the gate's key). It is judged before the retry
budget and the per-task hourly budget (`TASK-R12`), so a held retry spends neither: no run is
inserted. Every other guard of the retry is judged again at each look, so a person who moves,
reassigns or starts the task meanwhile ends it as usual; until then the armed retry holds its
agent's place in the pass, as any armed retry does. A gate that still holds the retry an hour
after its first hold ends it: the failed run is announced to the task's watchers, the timeline
records why (`agent_run.refused`, `dispatch_gate_held_expired`, with the gate's key), and a task
still In progress goes back to the ready-work column it was taken from (To do when nobody can
name one), where the dispatch's pass holds it while the gate holds and takes it once the gate
opens; the agent's place in the pass is free meanwhile. A served board's source that no longer
takes the task ends the retry as `agent_out_of_reach`. The retry of a run a person started is never
held, as the person's Start is not.

A gate's state is read when a start, or a retry's look, is judged, in that start's own
transaction, and a report on the gate is written in another: a start judged in the moment
before a report that holds the gate commits goes ahead, as one by the dispatch pass does in the
same window. A gate holds the work that would start after its report, not a start already
judged.

- **Example**: Fleet's dispatch serves Operations for tasks labelled `repo:ops` in **To do**,
  and its gate `live-config-lock` governs that label. The deploy watcher reports it held. The
  Lead starts the Coder on "Rotate the runner token", labelled `repo:ops` → `held`,
  `live-config-lock`, and the task stays unassigned. Nora's automation on Operations starts the
  Coder on "Filed without its label" → refused, and on "Parked in the backlog", labelled
  `repo:ops` but in **Backlog** → refused. The watcher reports the gate open, and the Lead
  starts the Coder again → started. The watcher reports it held again and the Coder's run
  fails → no retry starts; the timeline says `live-config-lock` held it. The watcher reports it
  open → within five minutes the retry starts the Coder again. An automation moves "Parked in
  the backlog" to **In progress** and starts the Coder → refused. The Coder takes `repo:ops` off
  an imported task while the gate holds → `TASK_LABEL_GATE_HELD`. Nora renames `repo:ops` while
  the gate holds → `TASK_LABEL_GATE_HELD`, and once it opens → renamed. The gate holds for two
  hours while the Coder's retry waits → after the first hour the retry ends, Nora is told the
  run failed, and the task goes back to **To do**, where the dispatch takes it once the gate
  opens.

## Managed tasks and labels

A deployment's declaration may create standing tasks and labels in a project, or adopt ones
that exist, through the board's writers. Leaving a resource out of a declaration never deletes
it.

### TASK-R67 · A declared task starts in the column its declaration names, never moved after

A declaration that may create a task names a stable UUID for it, the column it starts in —
backlog or todo — and its title, labels, priority and agent; its description comes from its
declared `task-instructions`. Afterwards its status is the work's own: the declaration never
reads or moves it. It changes the title, labels, priority and agent only against the version
its plan read, a field it leaves out keeping what is stored; a person holding the task keeps it
until the declaration names an agent. A task names its labels whatever their case, and reads
them back case-folded: their spelling is the project's, which a declared label sets.

- **Example**: The Fleet declaration creates "Manage the fleet" in todo; its agent moves it to
  done → the next plan reads it unchanged and leaves it done.

### TASK-R68 · A declared label is created or respelled, never deleted

A declaration names a project's label by its name, whatever its case: a project lacking it gets
it, and one spelled otherwise is respelled the declaration's way. A label left out of a
declaration stays, and so does every task wearing it.

- **Example**: The Fleet project holds the label `release`; its declaration names `Release` →
  the label is respelled `Release`, and its tasks keep it.

## Dispatch across projects

One project's dispatch may serve the boards of other projects of the same organization: a
central project's pool works the ready tasks of the projects whose boards receive the work. The
boards it serves are its sources; its agents — the pool, the standing roles' agents and its
reviewers — work them while it serves them. Every other agent, and every other project, keeps to
its own board.

### TASK-R70 · A dispatch serves another board only when its writer may edit that board

A source is another active project of the organization, named once and never the dispatch's own.
Saving a dispatch that adds a source or changes one — in the app, through the settings tools or by
a managed declaration, whose check before any write runs the same rules (`TASK-R61`) — needs the
right to edit that project, besides administering the dispatch's own project (`TASK-R48`). A
source kept exactly as stored is not checked again, whatever became of its project: every use
judges it (`TASK-R72`), so keeping it widens nothing. Switching a dispatch off, and changing
nothing else, is never refused for what it names. A source's label filter names that project's
labels; a gate's labels may be those of any board the dispatch serves. Its reviewers are agents
of its own project granted task review. A dispatch that names neither sources nor reviewers
reads, hashes and behaves as it did before they existed.

- **Example**: Ada administers Development and edits Tale, but only reads Billing. She saves
  Development's dispatch serving Tale → saved. She adds Billing → refused at
  `sources.1.projectId`, and nothing is written.
- **Example**: Development's dispatch serves Billing, which Noah has since archived. Ada switches
  the dispatch off in the app → saved; the next day she raises its pool to three agents → saved,
  and Billing stays skipped as archived.

### TASK-R71 · A dispatch takes ready work from every board it serves and shares its workers

Each board's ready work is chosen as on the dispatch's own (`TASK-R41`), by that board's columns —
the dispatch's unless the source names its own — and that board's labels. The boards share the
dispatch's workers: each next task is chosen among the boards' next ones — the better column, by
each board's preference; then a p0; then the board holding the fewest runs, whichever agents'
they are, a standing role's aside; then the higher priority; then the older task. A board's runs
that take no worker, parked for capacity or the standard agent's, do not count. So among next
tasks in equally early columns, p0 aside, the workers spread evenly over the boards. A place on
one board says nothing about a place on another, so board order counts only within a board. A
task an automation holds is not ready work. A task whose start was refused goes after all other
work until the time the refusal named, or for ten minutes, so it keeps neither a slot nor its
board's turn. A gate still spends its spaced starts in the boards' own order, so while another
board holds fewer runs, the work a gate chose may wait for it. A pass
reads up to 500 tasks across all of them, cut in that order (`TASK-R63`). An agent's runs count
on every board against its own limit and the pool's.

- **Example**: The Coder holds eleven of its twelve runs, all on Billing. A p1 task waits on
  Billing and a p3 task on Development, where it holds no run → the next pass starts Development's
  task, and Billing's waits for the next free run.

- **Example**: Development's Coder may hold 256 runs and holds 255, on Development, Tale and
  Billing. A p0 To do task waits on Billing and a p2 To do task on Development → the Coder starts
  on the Billing task, and the other waits for the next free run.

### TASK-R72 · A board a dispatch can no longer reach is skipped, and the pass says why

Every pass, start and tool call judges each source again, on the right of whoever last saved the
dispatch: a project gone from the organization, an archived one, or one that person may no longer
edit is skipped — none of its work is taken, none of its tasks are reached, and a run working one
of its tasks acts for nobody. Its tasks stay assigned to the dispatch's agents until someone
reassigns them, but nothing starts those agents there: a person's Start agent is refused, and a move
to In progress, a retry or a late comment starts no run. The pass records the skip
(`source_missing`, `source_archived`, `source_no_authority`) and the dispatch's page says why.
Nobody else's right ever stands in: the dispatch serves the board again once someone who may edit
it saves the dispatch, even unchanged, and from then on on that person's right. The dispatch's
editor offers its Save, unchanged, to an administrator of the dispatch's project who may serve the
board again, and to such a caller a managed declaration or a settings tools change reads the
dispatch as not yet applied and saves it again.

- **Example**: Ada saved Development's dispatch serving Billing, then lost her role there → the
  next pass takes nothing from Billing and records `source_no_authority`, and the Coder's run on
  a Billing task can no longer comment on it. Bea, who edits Billing, chooses Start agent on that
  task → refused: the Coder's dispatch no longer serves Billing's board. She saves the dispatch
  again → Billing is served on her right.

### TASK-R73 · The agents of a dispatch work the boards it serves like their own

While a dispatch reaches a source, its pool, its standing roles' agents and its reviewers may be
assigned that board's tasks, started on them — by the dispatch, a person or an automation — and
find, read, comment on, move, change the metadata of, review and hand on the reviews of its tasks,
each as its tools are granted. They create no task there, start no other agent there, and read
nothing else of that project. A run the dispatch starts there answers to the dispatch
(`TASK-R47`); a run anyone else starts there answers to both projects (`TASK-R79`).

- **Example**: Bea assigns "Fix the importer" on Billing to the Coder, an agent of Development
  in the dispatch's pool → the Coder is started on it, comments on it and moves it to In review.
  She tries the Reporter, an agent of Development outside the dispatch → refused.

### TASK-R74 · A run on another board belongs to it and follows both projects' instructions

The run is the task's: it shows on that board and in the task's history, and the people who read
that project read it. It records the agent's own project. Every turn opens with both projects'
current instructions (`TASK-R49`): the board's project decides about its board — how its tasks
are written, labelled, moved, reviewed and reported — and the agent's own project about how the
agent works. The run records the digest of each. The run that ends asks for a pass of both
projects' dispatches.

- **Example**: Ada's dispatch starts the Coder on a Billing task → the run appears on Billing's
  board, and its turn reads Billing's "Every task names its customer" and Development's "Open a
  draft pull request for every change", saying which governs what.

### TASK-R75 · A dispatch's reviewers review its pool's work on every board it serves

A task that names its own reviewer, an agent or a person, keeps it. Otherwise, work an agent of
the pool produced on a board the dispatch serves goes to the first of its reviewers that may
review there and did not produce it, before the board's default reviewer agent. A reviewer never
reviews its own work.

- **Example**: The Coder finishes "Fix the importer" on Billing, which names no reviewer, and
  Billing's default reviewer is its Auditor → the review goes to Development's Reviewer. "Quarterly
  return" names Bea as its reviewer → it goes to Bea.

### TASK-R76 · A board says which other projects' dispatches serve it

A project's dispatch page, and the dispatch readback, name every dispatch of another project that
lists it as a source: switched on or off, and served or skipped with why — whether or not the
project has a dispatch of its own. Its board names the agents those dispatches put to work there
while they serve it, and offers them to assign and to review; a mention there still reaches only
the project's own agents.

- **Example**: Bea opens Billing's Dispatch tab → it reads "Served by Development's dispatch", a
  link to it, even though Billing has no dispatch of its own. A Billing task the Coder took reads
  "Coder", and Billing's assignee list offers the Coder "From Development's dispatch".

### TASK-R79 · A run on a served board is equipped only for a starter who edits both projects

On a board another project's dispatch serves, a run a person, an API key or a schedule starts
works with the agent's full equipment — its secrets and brokered credentials, its standing
workspace, and task tools beyond its own task — only while its starter may edit the board's
project and the agent's own project, and while the dispatch still reaches the board. Any other
run of that agent there is confined to its own task, in a workspace of its own, as a member's
run is. Wherever it works, a run's task tools reach only the boards the dispatch serves that its
starter may edit, besides its own task's while its starter may read it (`TASK-R82`); a run the
dispatch started reaches every board the dispatch serves.

- **Example**: Development's dispatch serves Billing and Payroll. Bea edits Billing and nothing
  else. She chooses Start agent on a Billing task assigned to the Coder → the run works only on
  that task, in a workspace of her own, without the Coder's secrets. Ada, who edits Development
  and Billing but not Payroll, starts the Coder on a Development task → it may work Billing's
  tasks, but none of Payroll's.

### TASK-R80 · The dispatch readback names another project only to who may read it

Anyone who reads a project reads its dispatch, but a board it serves, the runs of its agents on
that board and a dispatch serving it are named only to who may read that other project. To
anyone else, a run there is counted and never listed, and the project is listed without its
name and without the labels that select its work; a gate shows only the labels of the projects
they read, and a gate with none of those left is not shown. Whoever may administer the dispatch
reads all of it, since a save writes the whole dispatch back. A board's list of agents that may
be assigned there says only that an agent comes from another project's dispatch.

- **Example**: Development's dispatch serves Billing's tasks labelled invoices, and Billing is
  shared with one team. Noah reads Development but is not in that team. The Coder works one task
  on each board. Noah opens Development's Dispatch page → the Coder holds two runs and only
  Development's is listed, the served board reads "A project you cannot open", and neither "Fix
  the importer", the name Billing nor the label invoices appears.

### TASK-R81 · A switched-off dispatch serves no board

Switched off, a dispatch reaches none of its sources, whoever saved it: no board offers its agents
to assign or to review, nothing starts them on another board — neither the dispatch, a person nor
an automation — a run of theirs on one acts for nobody, and it routes no review of its pool's
work, on its own board or another (`TASK-R75`). The boards it lists still name it, switched off
(`TASK-R76`). Switched on again, it serves each source as that source is judged then (`TASK-R72`).

- **Example**: Ada switches Development's dispatch off. Bea chooses Start agent on a Billing task
  assigned to the Coder → refused, and Billing's assignee list no longer offers the Coder. The
  Coder finishes a Development task → the review goes to Development's default reviewer, not to
  the dispatch's Reviewer.

### TASK-R100 · A board's history names other projects' agents while they exist

A task keeps naming another project's agent — as its assignee or reviewer, and in its activity,
comments and runs — after the dispatch that served the board is switched off, or no longer lists
or reaches it. The board offers that agent nowhere (`TASK-R81`). Only a deleted agent reads as a
deleted agent.

- **Example**: Development's dispatch serves Billing, and its Coder worked "Fix the importer"
  there. Ada switches the dispatch off → the task still names the Coder as its assignee and in
  its history, and Billing's assignee list no longer offers the Coder.

### TASK-R82 · A run on a served board reads only what its starter may read

On a board another project's dispatch serves, a run a person or an API key started — with Start
agent, a comment that woke the agent, a move to In progress, a retry of their run, or a start a
run of theirs handed on — finds and reads tasks, documents and knowledge only of the projects that
person may read: the agent's own project only while they may read it, and the board's only while
they may read that. Of the other boards the dispatch serves, it reaches those they may edit
(`TASK-R79`). Where it may not read the agent's own project, it is also handed only those of the
agent's skills that person may see as well, at every start and restart; the others are neither
staged nor listed. A run a schedule began there reads the agent's own project only while the
schedule may act in it, and otherwise is handed only the agent's skills the whole organization
sees. A run the dispatch started there acts for whoever last saved the dispatch, on whose
right to edit the board the dispatch serves it (`TASK-R72`): it reads the agent's own project and
every board the dispatch serves, so whoever may put a ready task on such a board writes the brief
of a run with the agent's full equipment.

- **Example**: Development is shared with its team only, and its dispatch serves Billing. Bea
  edits Billing and is not in Development's team. She chooses Start agent on a Billing task
  assigned to the Coder and asks it to list Development's tasks and documents → it lists
  Billing's tasks alone, a Development task reads as not found, and its knowledge search finds
  none of Development's documents. Of the Coder's skills, it gets the organization's
  `release-notes` but not Development's team skill `deploy-runbook`, which Bea cannot see. The
  dispatch starts the Coder on another Billing task → that run reads Development's tasks and
  documents as its own, with both skills.

## What a run is handed

### TASK-R49 · Every turn gets its project's current instructions, and its run records them

Every turn of a task agent — a start, a retry, a steered restart — reads its project's
instructions when it starts and is handed them between the organization's Custom instructions
and the agent's own; a project without instructions adds nothing. The run records the SHA-256
of the project's instructions, of the agent's and of the task's description the turn was
handed, with the execution that read them. A turn whose task or project cannot be read does not
start: its run fails as a start failure and is retried like one.

- **Example**: Ada changes the project's instructions to "Never merge red" while Scribe works
  "Changelog". She asks for changes → the turn that continues the conversation opens with "Never
  merge red", and the run's record names the new digest.

### TASK-R83 · An agent sees a task's labels wherever it lists or reads the task

Every task an agent lists (`task_find`), the task it reads in full (`task_get`) and the brief a
run of the task opens with name the task's labels one way: each name spelled as the project's
labels spell it, sorted without regard to case. A task without labels reads an empty list, and its
brief says nothing of labels. Only a label the task's own project holds counts; one deleted from
the project is no longer read. The compact run read (`view: "occupancy"`) leaves them out, as it
leaves out the rest of the task.

- **Example**: Ada labels "Renew the certificate" `Needs-human` and `hold`. The fleet's manager
  lists the To do column → the task reads `labels: ["hold", "Needs-human"]`, and so does its full
  read. The Coder is started on it → its brief reads "Labels: hold, Needs-human".

### TASK-R111 · An agent's full read of a task names what it decides on first

A task an agent reads in full (`task_get`) opens with its title, status, priority and assignee, the
tasks it is linked to and its newest comments; the description comes near the end. Priority and
assignee are named even when nothing is set, so an agent that changes them can state what it read,
and the number of comments is the whole discussion's. The instructions of the task's project are
left out of a task run's read, with how long they are and how to ask for them: its turn opened with
its own project's (`TASK-R49`), and every task of a project would repeat the same. An automation's
agent step, whose turn carries no project's instructions, still reads them with the task.

- **Example**: The Fleet project's instructions are 12,000 characters long, and its manager reads 40
  tasks in one run → each answer holds the task and its newest comments, and says that 12,000
  characters of instructions were left out. Before it decides on a task of Billing, it asks for
  Billing's once.

### TASK-R113 · A run is handed only attachments the organization's checks have nothing against

An attachment reaches a run only when Tale holds a record of the file, and that record shows no
refusal by the organization's secret scan or PII policy and no check still to decide (`CHAT-R48`).
When a run starts and an attachment has no record, Tale records the file again, as the task lists
it, and checks it as it checks a new upload. Two runs that start at once make one record and one
check. The run waits up to 20 seconds for the checks its start queued. A file still being checked
then, or one whose record could not be made, stays out of the run; the run is told its name and
why, and the next turn tries again. A file type that no check reads at upload is handed over once
it is recorded. When the content itself is gone, no record is made and the run fails, naming the
file. The new record names no uploader: the file is read through the task, only an owner or admin
can delete it, and its record goes when no task lists the file any more. Deliverables of earlier
runs are handed over as before.

- **Example**: "Renew the contract" has listed `terms.pdf` for a month, and the file's record is
  gone. Ada starts Scribe on it → Tale checks the file again, and Scribe starts seconds later with
  `terms.pdf` in its workspace. Had the secret scan refused the file, Scribe would start without it
  and its brief would say so.

## Runs that need no workspace

The organization's standard agent works a task with what a chat reply has: the model, the
organization's knowledge, the skills it is equipped with, files and images it makes, and code
run in a light sandbox. It starts a worker, a full workspace of its own, only when the work
needs one. The run card says which a run is on.

### TASK-R30 · A person's start of the standard agent works without a worker

Starting the organization's standard agent with Start, with an @mention in a comment or in a
description, or over the API runs it with the tools a chat reply has. It makes its files with
the same file, image and code tools, runs code in the same light sandbox a chat starts rather
than in one of the agent's workers, and acts as the person who started it, within the
project, for as long as that person is an active member. A start by an automation, a schedule
or another agent, an agent with connectors, tools or secrets of its own, a runtime an Admin
pinned, and a model only a runtime can serve all work in the agent's full workspace from the
start.

- **Example**: Mia starts the standard agent on "Onboarding contacts" and asks for a CSV and a
  chart → both are attached to the task, and no worker of the agent was started.
- **Example**: A weekly schedule starts the same agent on the same task → the run works in a
  worker of the agent's full workspace.

### TASK-R31 · A run that needs the full workspace hands itself over and keeps what it made

When the work needs a repository, a browser or hours, the run hands the task to the agent's
full workspace with a reason and a brief. The files it already made are the task's
deliverables from then on, the full workspace carries on from the brief without redoing them,
and the run's own closing sentence is not posted as the report. A retry of a run that handed
over starts in the full workspace, with the same brief.

- **Example**: Ada asks the standard agent to run a repository's tests. It sees it needs a
  checkout and hands over → the task stays In progress, the run now works in a worker, and
  the notes it drafted are among the task's deliverables.
- **Example**: The full workspace could not start and the run is retried → the retry starts
  in the full workspace, with the same brief.

### TASK-R32 · A run without a workspace finishes like any other run

Its closing message is posted as the agent's report, the files it made are the task's
deliverables (a file revised under the same name replaces the earlier one; a run delivers at
most 64 files, as a run in the full workspace does, and names the rest as not delivered), and
the task moves to In review. The run card shows what it did, tool by tool, and everyone who can read
the project can open the files it made; nobody else can. Its work is booked to the person who
started it, under the agent, and to the project, and a limit that binds that person refuses
the run before it spends anything. The light sandbox it used is given back when it ends.

- **Example**: Mia's run finishes → the report says what was made, "contacts.csv" is under
  Deliverables and the task waits at In review. Noor, who is in the project's team, opens the file;
  Sam, who is not, cannot.
- **Example**: Mia's daily limit is spent → the run fails at once, saying so, and nothing was
  spent.

### TASK-R33 · A comment to the agent stops a run without a workspace and starts the next

Such a run takes no word mid-way. An @mention of its agent, in a comment or in the
description, by someone who may work the task stops the run and starts the next one with the
comment as its message. The stop and the start stand or fall together: a start the
organization refuses leaves the run working. Stop on the task ends it at once.

- **Example**: Mia's run is working. Ada comments "@Scribe also add a summary table" → the
  run stops and a new run starts from Ada's comment.

### TASK-R34 · A run without a workspace that fails or is lost fails as any run does

A provider's rate limit fails the run as model capacity and is retried after a minute. That
capacity refusal does not consume the task's hourly automated-start circuit. A run
whose turn is gone fails as interrupted and is retried: it never opened its transcript, its
turn ended without settling, or it has been silent for ten minutes. A run that outlasts its
time limit, one the organization's content policy refuses, one a spent limit refuses, and one
whose model, agent or skill is gone fail for good, and the person who started the run is told.

- **Example**: The provider answers "rate limit" → the run fails, and a new run starts a
  minute later.
- **Example**: A guardrail blocks the task's text → the run fails naming the organization's
  policy, nothing retries, and Mia is told in her inbox.

### TASK-R35 · Deleting a task deletes what its runs without a workspace kept

The transcripts of its runs and the files they made go with the task, and their bytes are
released unless another task or document still holds them. A run still working when its task
is deleted stops at its next step, within seconds, and spends nothing more.

- **Example**: Ada deletes "Onboarding contacts" → its runs' transcripts are gone, and
  "contacts.csv" is released.
- **Example**: Ada deletes the task while Mia's run is on its third step → the run ends at the
  next step instead of working on, and no file lands on a task that is gone.

### TASK-R36 · A run without a workspace is kept as long as its record, and no longer

What the run said, did and read goes when the organization's retention window deletes the
run's record, and when the person who started the run is erased. A deliverable stays with its
task whoever started the run; the files only the transcript held are released with it.

- **Example**: The retention window of agent runs passes for Mia's run → the run and its
  transcript are deleted, and "contacts.csv" stays on the task.
- **Example**: Mia is erased → the transcripts of the runs she started are gone, the runs
  name no one, and the deliverables stay.

### TASK-R37 · A run without a workspace takes no worker

It is never counted as using one of its agent's workers: a run of the same agent in the
full workspace, started at the same time, takes the agent's first worker; a worker with only
such runs left goes idle and stops; and the end of such a run frees no slot and wakes nothing.

- **Example**: Mia's run works while a schedule starts the same agent on another task → the
  schedule's run takes the first worker, and a third run waits for a worker only when the
  organization's real workers are all busy.

### TASK-R38 · An organization works at most four runs without a workspace at once

The next one waits its turn, queued, in the order it was started, and begins as soon as one of
the organization's runs ends; no other organization's run waits behind it. A run whose
process died stops counting within two minutes.

- **Example**: Ada starts six agent runs at once → four work and two wait; when one ends, the
  next begins. Another organization's run starts at once.

## Operational review batches

### TASK-R28 · A review batch completes only through every declared native decision

A live project manager declares one fixed set of at most twenty distinct captured
agent reviews. Each decision must name the declared source and evidence, the
independent enrolled reviewer, and an actual run of that batch. A report or a
settled run supplies no missing decision. Both approval and changes requested
complete the review action; changes requested leave the implementation unfinished.
Replaying the same request returns its existing result without another start. A
new occurrence explicitly declares the reviews that remain.

- **Example**: A reviewer decides two of three targets and writes a report → the
  batch remains incomplete. Its manager retries the same request and receives
  that result; a new request names the remaining target.

### TASK-R29 · A managed review context never becomes an implementation deliverable

A project editor explicitly enrolls a pristine native operational task for one
eligible reviewer. The immutable purpose cannot be adopted by an ordinary task
with retained source work, review history, external identity or implementation
relationships. Disabling preserves that purpose. Ordinary tasks keep their review
gates. A context runs only through its native batch admission and cannot itself
acquire a report-review gate. Its evidence follows the existing legal-hold and
retirement rules.

Managed provisioning may explicitly create an absent UUID task and enroll it in
one transaction through the native task creator. Omission remains adoption-only.
Failed enrollment rolls back creation, counters and audit; retry keeps the same
identity and hash precondition. Tenant collisions never overwrite existing work.

- **Example**: An editor tries to enroll an implementation card already awaiting
  review → refused. A new managed review context accepts batches instead, while
  each implementation card keeps its own independent captured gate.

## Issue sync

An issue sync is one automation step (`task.sync_issues`) that keeps a project's tasks in step
with a list of issue sources: a GitHub repository's issues, pull requests or security alerts, a
Forgejo repository's issues or pull requests, and a GlitchTip project's issues. Each run reads
every source in turn, and answers one receipt per source: what it read and wrote, where it
stopped, and why it did not go as planned.

### TASK-R53 · One source that fails never stops the other sources of an issue sync

When a tracker refuses a source (its credentials, a repository that is gone, a tracker that does
not answer), that source's receipt names the error, and the sync goes on with the next source.
The failed source saves nothing, and reads the same batch on the next run.

- **Example**: Mia's sync lists the repositories web and mobile. GitHub refuses the token for web
  → mobile's new issues become tasks, and web's receipt says `unauthorized`.

### TASK-R54 · By default an issue sync fails only when every one of its sources failed

While some sources succeed, the step succeeds, with the failed sources' errors in their receipts.
When every source failed, the step fails with the cause they share, so the schedule counts the
failure like any other. A source that waits out a rate limit has not failed. A step can ask to
fail sooner (`TASK-R77`).

- **Example**: Both of Mia's repositories refuse the token → the step fails, named as refused
  credentials, and the schedule counts a failed run.

### TASK-R55 · One issue that cannot be read or written never stops the rest of its source

An issue imported earlier that the tracker will not show again (a 403, a 500) is skipped and read
again on a later run, while the others are refreshed. Each issue is written into its task on its
own, so one that the task domain refuses (`TASK_EXTERNAL_REF_INVALID`) rolls back alone. The
receipt counts the skipped issues and names the first ones.

- **Example**: Of the 50 issues a run reads again, GitHub answers 403 for one → the other 49
  tasks are refreshed, and the receipt counts 1 skipped.

### TASK-R56 · A rate-limited source keeps what it did and waits as long as its tracker asks

When a tracker answers with its rate limit (a 429, or GitHub's 403 with its reset time), the
source stops for this run: what it read and wrote stays, its position moves on as far as it got,
and the wait is kept. Until the wait is over, later runs leave that tracker alone. The wait
counts as no failure, neither for the step (`TASK-R54`) nor for the position (`TASK-R59`).

- **Example**: GitHub asks the sync to wait 20 minutes while it reads Mia's issues again → the
  new batch is written and saved all the same, and the runs of the next 20 minutes do not call
  GitHub for that repository.

### TASK-R57 · Each run of an issue sync reads a source's next batch from where it stopped

A source's position is kept per project, source name (`owner/repo`, `organization/project`),
filter and, where a connection names the tracker's instance (Forgejo, GlitchTip), connection: each
run reads the next batch of open issues from there and saves where it stopped, and after the last
issue the next run starts the next pass from the first. Automations naming the same source under
the same filter in the same project share one position; a source narrowed by labels or a search,
or read through a connection it names on Forgejo or GlitchTip, keeps a position of its own, and
one with neither keeps the plain name a hand-built import chain uses. A new issue becomes a task
in Backlog, and an issue imported before is written into its task again, never into a second one
(`CONN-R12`).

- **Example**: Mia's repository has 250 open issues and her sync reads 100 a run → the first
  three runs import 100, 100 and 50, and the fourth starts again from the oldest.
- **Example**: Mia syncs her repository's `bug` issues in one automation and its `ui` issues in
  another → each continues its own pass, and neither starts the other's over.

### TASK-R58 · An issue sync saves its position only from where its run read it

Two runs of one source may overlap. The first to save moves the position on; the save of the
other is refused (`conflict`) and writes nothing, so a pass never moves backwards and no batch
is skipped.

- **Example**: A slow run and the next scheduled one read the same batch of Mia's repository →
  both write the same tasks, the first saves its position, and the second's receipt says
  `conflict`.

### TASK-R59 · A position that fails three times, or no longer fits its filter, starts over

A batch the tracker refuses counts against its position, and after three in a row the next run
starts the pass from the first issue. A position saved under another label filter or search
starts over at once. A rate limit and a stopped server count nothing.

- **Example**: Mia changes the sync's label filter from `bug` to `bug, ui` → the next run reads
  from the first matching issue instead of failing on the old position.

### TASK-R60 · An issue closed upstream leaves its task where it is

The sync records the issue's state, title and text on the task's source card (closed,
resolved, ignored, or no longer available), and never moves the task or changes its title,
description, status or assignee. Its receipt counts the issues closed, reopened and gone since
they were last read. The tracker itself is only ever read.

- **Example**: Noah closes an issue on GitHub while its task is In progress in Tale → after the
  next run the task's source card shows Closed, and the task stays In progress.

### TASK-R77 · An issue sync that asks to fails as soon as one of its sources failed

A step that sets `failOn: any` fails when one source failed, naming the failed sources alone and
the cause they share. Every other source has still read, written and saved its batch. A source
that waits out a rate limit has not failed here either.

- **Example**: Mia's sync reads GitHub and GlitchTip with `failOn: any`. GlitchTip refuses its
  token → GitHub's new issues become tasks, the step fails naming GlitchTip, and the schedule
  counts a failed run.

### TASK-R78 · A task an issue sync creates wears its source's labels

A source can name labels (`taskLabels`) that every task it creates is given, so a board several
sources fill shows where each task came from. A label the project does not have yet is added
where the run may add labels. A task the sync made before keeps the labels it has: a refresh
never adds, removes or restores one.

- **Example**: Mia's ops board takes GitHub issues and GlitchTip errors, and the GlitchTip source
  names `source:glitchtip` → each new error's task wears `source:glitchtip`; when Noah takes the
  label off one, the next run leaves it off.

### TASK-R64 · A code host source reads its issues or its pull requests, never both

A GitHub or Forgejo source reads a repository's open issues, or its open pull requests when it
asks for them (`type: pulls`), only those its `author` opened when it names one, and only those
carrying every label it names, even where the tracker ignores a label the repository lacks. Its
issues and its pull requests keep a position each, and a source reads again only the tasks of its
own kind, so a sync of a repository's issues and one of its pull requests never touch each
other's tasks.

- **Example**: Noah syncs the issues of the repository ops and, in another automation, the pull
  requests `renovate[bot]` opened there → the board gets a task per issue and a task per
  Renovate pull request, and no pull request of a person.

### TASK-R65 · A security alert source reads only the alerts it asks for, one task each

A GitHub security source reads the kinds of alert it names (code scanning, Dependabot, secret
scanning), code scanning from the tools it names, and every kind from its severity floor up:
critical, high, medium and low, with a code scanning error read as high, a warning as medium and
a note as low, and a secret always as critical. GitHub narrows each listing itself. Each alert is
one task, its source card shows it open, resolved (fixed, or a revoked secret) or ignored
(dismissed), and the value of a secret is never read or kept. A source reads again only the
tasks of the kinds it names, so two sources of one repository's alerts, each with a connection of
its own, never read each other's.

- **Example**: The repository tale holds 7,000 open code scanning alerts, most from Trivy. Mia
  syncs code scanning from CodeQL and Opengrep at high and above → only those alerts become
  tasks, and a Trivy alert never does.

### TASK-R66 · A Forgejo task belongs to the instance its connection names

A Forgejo connection names its instance. A task's source is that instance and the issue's id on
it, and its link is built from the instance's own address. One repository on two instances is
two sources with tasks and positions of their own, and a task is read again only through a
connection to its own instance.

- **Example**: Noah syncs ops from git.tale.dev and a mirror of ops from Codeberg into one project
  → each instance's issues become tasks of their own, each sync goes on with its own pass from
  run to run, and a refresh through the Codeberg connection never reads git.tale.dev's.

## Not yet

- **Agent runs**: steering, stopping, retrying and re-attaching a run beyond `TASK-R24`–`TASK-R27`, `TASK-R30`–`TASK-R38`, `TASK-R40`, `TASK-R84` and `TASK-R85`, and how a run moves the card between statuses (`agent-runs.ts`,
  `run-start.ts`, `reattach.ts`, `kick-plan.ts`).
- **Reviews beyond `TASK-R21`–`TASK-R22`, `TASK-R28`–`TASK-R29` and `TASK-R39`**: who a review goes to otherwise, an agent as reviewer, and what a decision does to the task
  (`reviews.ts`, `agent-review.ts`, `review-decision.ts`, `review-repair.ts`). `TASK-R39` hands reviews on from the members door
  (removal, role change), the team door and the removal cascade that SCIM and the sign-in handler's hook share; SCIM role updates, SSO role
  reconciliation, a deleted team and an edited project audience do not hand them on yet.
- **Repeating tasks, date notifications beyond `TASK-R23`, metrics and board search** (`repeat.ts`,
  `date-notifications.ts`, `metrics.ts`).
- **Imported and externally referenced tasks** beyond `TASK-R9`, `TASK-R14`–`TASK-R20` and the
  issue sync's `TASK-R53`–`TASK-R66` (`external-ref.ts`, `import-cursors.ts`): the hand-built import
  chains' reads and saves of a position (`task.get_import_cursor`, `task.save_import_cursor`).
- **Undecided: can a task with an old, over-long description still be edited?** Some tasks
  hold a description over 20,000, left by an import made before `TASK-R9`. The server checks
  a description only when a request sends one (`updateTask` in `service.ts`), so a change to
  the title alone is accepted. The user docs say **Save** stays unavailable on such a task
  until the description is shortened (`docs/en/platform/projects/tasks.md`). One of the two
  is the intended rule.
- **Dispatch across projects beyond `TASK-R70`–`TASK-R76` and `TASK-R88`**: an agent does not
  start another agent on a board it serves (`task_start_agent` keeps to its own project; an
  automation bound to that board may, within `TASK-R88`), creates no task or
  document there and reads none of that project's documents or knowledge; review batches stay on
  the manager's own project; the app's Dispatch editor shows the sources and reviewers but does
  not edit them — managed configuration and the settings tools do (`dispatch-reach.ts`,
  `dispatch-config.ts`).
- **Undecided: may a served board's own administrators refuse to be served?** A dispatch serves
  a board on its writer's right to edit it (`TASK-R70`); the served project's administrators
  can see it (`TASK-R76`) but stop it only by removing that right or archiving the project.
- **`TASK-R12` covers project agents only.** Nothing counts automation runs on a task; the
  contract debt ledger in [`.agents/repo.md`](../../../../../.agents/repo.md) records it.
- **`TASK-R4` has no REST twin.** A task cannot be deleted over `/api/v1`; the same ledger
  records it.
