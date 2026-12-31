# Projects & tasks

> **Prefix** `PROJ-` · **Reset** none · **Cost** 124 boxes

Exercise projects (identity edit, sharing/visibility), their tabs (files,
threads, agents, instructions, secrets, metrics, automations), the task
board/list (backlog is the leftmost lane) with the task detail sheet and the
cascade-delete confirmation, and the **Projects** section of the Home panel —
the doors into every project, beside every Home route. Projects have no rail
tile of their own: they live in Home. Mock-LLM stack; no real provider needed
for these flows.

## Scope & routes

Every per-project route below was render-smoked (HTTP 200, no console/page
errors, no error boundary) against a seeded org on 2026-06-23.

| Surface         | Route                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| List            | `/dashboard/{org}/projects`                                                                                               |
| Landing         | `/dashboard/{org}/projects/{projectId}` → redirects to `…/tasks` (Tasks is the default tab)                              |
| General         | `/dashboard/{org}/projects/{projectId}/overview` (identity edit + Sharing live here)                                     |
| Files           | `/dashboard/{org}/projects/{projectId}/files`                                                                             |
| Threads         | `/dashboard/{org}/projects/{projectId}/threads`                                                                           |
| Agents          | `/dashboard/{org}/projects/{projectId}/agents`                                                                            |
| Dispatch        | `/dashboard/{org}/projects/{projectId}/dispatch` (every reader; administrators change it)                                 |
| Instructions    | `/dashboard/{org}/projects/{projectId}/instructions` → redirects to General                                              |
| Secrets         | `/dashboard/{org}/projects/{projectId}/secrets`                                                                           |
| Metrics         | `/dashboard/{org}/settings/metrics/projects?project={projectId}` (the project's own metrics; linked from the tasks toolbar) |
| Automations     | `/dashboard/{org}/projects/{projectId}/automations/{automationSlug}` (and `…/automations/{automationSlug}/runs/{execId}`) |
| Tasks (board)   | `/dashboard/{org}/projects/{projectId}/tasks` → redirects to `…/tasks/board`                                              |
| Tasks (list)    | `/dashboard/{org}/projects/{projectId}/tasks/list`                                                                        |
| Tasks (backlog) | `/dashboard/{org}/projects/{projectId}/tasks/backlog` → redirects to `…/tasks/board`                                      |
| Task detail     | `…/tasks/board?task={taskId}` (deep link)                                                                                 |
| Settings (gone) | `…/{projectId}/settings` redirects to General (identity/Sharing merged into General)                                      |

## Preconditions

Bring the stack up and sign in per [SETUP.md](../setup.md). Create a throwaway
project for the run with the **Create project** action and cascade-delete it
at the end (PROJ-F15). Opening a project lands on **Tasks**; the **General**
tab replaces the old Settings tab: rename + Sharing are in the General body
(with a global **Save** / **Discard** bar), Archive/Delete are in the
projects-list row ⋯ menu.

> **Agent note**: the General identity form uses a GLOBAL save bar, not
> blur-to-save — edit the field, then click **Save** (`common.actions.save`)
> and reload to assert persistence; do not rely on Tab/blur. Cascade delete is
> gated: the destructive submit stays disabled until you type the exact
> project name into the confirmation field.

## Functional tests

- [ ] `PROJ-F1` · **Create project** — `/dashboard/{org}/projects` → **Create
  project** (`projects.list.createButton`) → in the **Create project** dialog
  (`projects.create.title`) fill **Project name**
  (`projects.create.nameLabel`) → **Create project**
  (`projects.create.submit`) → URL settles on
  `/dashboard/{org}/projects/{16+charId}/tasks/board` (Tasks is the default
  tab)
- [ ] `PROJ-F2` · **General rename** — General (`…/{projectId}/overview`) →
  edit **Name** (`projects.settings.name`, id `project-overview-name`) →
  **Save** (`common.actions.save`) → The Save button flashes **Saved**
  (`common.actions.saved`) and settles back to a disabled **Save** — no
  success toast; after reload the Name field rehydrates to the new value.
- [ ] `PROJ-F3` · **Sharing / visibility** — General → **Audience**
  (`projects.settings.audience`) → pick one or more teams, or clear the
  selection for **Org-wide** (`projects.list.sharingOrgWide`) → Narrowing
  access (organization-wide to some teams, or dropping a team) opens the
  **Sharing** confirmation (`projects.overview.sharingHeading`) warning "This
  change narrows access…" (`projects.settings.sharingNarrowingWarning`) —
  confirm it; widening saves at once. The success toast
  (`projects.settings.saveSuccess`) appears and after reload the audience
  persists. With project readback delayed after a successful addition, keep
  the picker open and add another team → both additions remain selected and
  persist; removing either saved team still asks for confirmation. A member
  who cannot administer the project sees the read-only
  **Effective audience** (`projects.sharing.effectiveAudience`) instead.
- [ ] `PROJ-F4` · **Files** — Files tab (rail label **Knowledge**,
  `projects.navigation.files`; page heading **Files**, `projects.files.title`)
  → **Add file** (`projects.files.addButton`) → attach a document; row actions
  **Preview file** (`projects.files.previewAction`) and **Remove from
  project** (`projects.files.detachAction`) → Attach shows toast "Document
  added to project" (`projects.files.attachSuccess`) and the file row is
  visible by name; the row's RAG badge shows **Queued**
  (`projects.files.ragStatusQueued`) then **Failed**
  (`projects.files.ragStatusFailed`) on the hermetic stack (same indexing seam
  as knowledge.md KNOW-F1 — Queued is transient, sub-second: catch it with an
  observer, not by eye; a **Retry indexing** row action appears on Failed);
  **Preview file** opens the document preview; **Remove from project** opens a
  confirmation dialog — confirm it (toast "Document removed from project",
  `projects.files.detachSuccess`) + reload → the row is gone.
- [ ] `PROJ-F5` · **Threads / agents** — Threads tab → **New chat** → send
  `hello`, wait for Send to re-enable; Agents tab (rail label **Agents**,
  `projects.navigation.agents`) → **New agent** (`projects.agents.newAgent`) →
  fill **Name** (`projects.agents.nameLabel`), pick a **Harness**
  (`projects.agents.harnessLabel`) and a **Model**
  (`projects.agents.modelLabel`; a searchable list — type to filter, every
  entry shows the serving provider underneath, and subscription-served entries
  appear only for their own harness), optionally equip **Skills & connectors**
  (`projects.agents.equipmentLabel`) and write **Instructions**
  (`projects.agents.instructionsLabel`) → **Create agent**
  (`projects.agents.createSubmit`) → The new thread is listed in the Threads
  tab after reload; toast "Agent created" (`projects.agents.createSuccess`);
  the agent row (name + harness label + provider + model) persists in the
  Agents tab after reload; **Edit agent** (`projects.agents.rowEdit`) saves
  changes (toast `projects.agents.editSuccess`), **Delete agent**
  (`projects.agents.rowDelete`) confirms in a dialog and removes the row
  (toast `projects.agents.deleteSuccess`)
- [ ] `PROJ-F6` · **Instructions** — Instructions tab
  (`projects.instructions.label`, textbox id `project-instructions`) → edit
  text → save → After reload the Instructions textarea rehydrates the saved
  text.
- [ ] `PROJ-F7` · **Secrets (Environment tab)** — **Environment** tab
  (`projectSecrets.title`) → in the shared env editor add a row: key
  (placeholder `envEditor.keyPlaceholder`), value (placeholder
  `envEditor.valuePlaceholder`), tick **Secret** (`envEditor.secret`) →
  **Add** (`envEditor.add`) → **Save** (`envEditor.save`) → The editor
  confirms the save (`envEditor.saved`); reload → the key row is present with
  its value masked (values are never shown after saving —
  `projectSecrets.description`). The **Available to agents** explainer
  (`projectSecrets.agentAccessTitle`) renders. Non-admin members get the
  access-denied state instead (`projectSecrets.errors.accessDeniedTitle`)
- [ ] `PROJ-F8` · **Metrics** — Metrics tab → The project's metrics render (HTTP
  200, no error boundary) under its name, with **Tasks completed**
  (`metrics.projects.cards.completed`) and its AI use (zeros are acceptable)
- [ ] `PROJ-F9` · **Create task** — `…/tasks/board` → **Create task**
  (`tasks.actions.create`) → **Title** (`tasks.fields.title`) → **Create
  task** (`tasks.actions.create`, dialog submit) → After reload the task card
  is visible on the board by its title.
- [ ] `PROJ-F10` · **Task fields** — Open a task → **Status**
  (`tasks.fields.status` → **In progress** `tasks.status.in_progress`),
  **Priority** (`tasks.fields.priority` → **High** `tasks.priority.p1`), **Add
  label…** (`tasks.labels.add`) → type a new name → **Create "{name}"**
  (`tasks.labels.createNamed`) → After reload the task shows the updated
  status, priority, and the label with its dot — the colour derives from the
  label's name, there is no colour picker.
- [ ] `PROJ-F11` · **Task deep link** — Navigate directly to
  `…/tasks/board?task={taskId}` → The task detail sheet opens for that task
  (its title is visible in the sheet)
- [ ] `PROJ-F12` · **Board ↔ list** — Create/edit a task on `…/tasks/board`,
  then open `…/tasks/list` → The same task title is visible in the list view
  (edit reflected in both views)
- [ ] `PROJ-F13` · **Review a task as a person** — In a project whose **Default reviewer** (`projects.taskReview.defaultReviewer`) is **Person** (`projects.taskReview.humanDefault`), use **Reviewer** (`tasks.fields.reviewer`) to choose an eligible editor; **Project default · person** (`tasks.reviewer.projectDefaultHuman`) restores inheritance → the chosen value survives reload. For a pending human review, the reviewer receives **Review requested** (`inbox.taskReviewRequested`), the card names them with **Waiting on {name}** (`tasks.review.waitingOn`), and **Needs my review** (`tasks.review.needsMyReview`) keeps the task for them. Accept via **Status** → **Done** (`tasks.status.done`) → after reload, Activity attributes the status change to the person and the pending chip and unread request clear. In a separate pending review, post feedback with an authorized **@mention** of the assigned agent → the person's feedback appears, a rework run starts, and the old pending review is withdrawn; the next settled run asks afresh. The live rework half requires a configured local runner.
- [ ] `PROJ-F32` · **Hand a waiting review to someone else** — Two sessions,
  A and B, both project editors; the project default is **Person**
  (`projects.taskReview.humanDefault`). As the OWNER, set a task's **Reviewer**
  (`tasks.fields.reviewer`) to A and move it to **In review**
  (`tasks.status.in_review`) — reaching the column opens the review, no agent
  run needed — then, while A's **Review requested**
  (`inbox.taskReviewRequested`) bell is still unread, pick B as **Reviewer** →
  B's bell gets **Review requested** with your name in its text
  (`inbox.taskReviewRequestedByBody`), not the **You're the reviewer**
  heads-up (`inbox.taskReviewerAssigned`), and A's stops ringing; the card's
  chip reads **Waiting on you** (`tasks.review.waitingOnYou`) on B's board
  and **Waiting on {name}** naming B (`tasks.review.waitingOn`) on A's, and
  **Needs my review** (`tasks.review.needsMyReview`) keeps the card for B and
  drops it for A — both boards follow without a reload. Choose **Project
  default · person** (`tasks.reviewer.projectDefaultHuman`) → the chip names the task creator (you: **Waiting
  on you**) and B's request bell clears.
- [ ] `PROJ-F33` · **Change the reviewer before review** — Two sessions, A
  and B, both project editors, with the project default set to **Person**
  (`projects.taskReview.humanDefault`). As the OWNER, on a task in **To do**
  (`tasks.status.todo`) set **Reviewer** (`tasks.fields.reviewer`) to A → A's
  bell shows an unread **You're the reviewer** (`inbox.taskReviewerAssigned`);
  pick B as **Reviewer** → A's heads-up turns read and A's unread count drops
  without a reload, while B's bell shows the heads-up unread; **Project
  default · person** (`tasks.reviewer.projectDefaultHuman`) → B's heads-up turns read too.
- [ ] `PROJ-F34` · **An erased reviewer's waiting review moves on** — As the
  OWNER, with the project default set to **Person**
  (`projects.taskReview.humanDefault`), create a task (you are its creator), set **Reviewer**
  (`tasks.fields.reviewer`) to editor A and move the task to **In review**
  (`tasks.status.in_review`); then at
  `/dashboard/{org}/settings/governance/data-subject-requests` with a zero
  cooling-off window, **File request**
  (`governance.dataSubjectRequests.actions.fileRequest`) against A and wait
  for the receipt to complete → On the board the card's chip reads **Waiting
  on you** (`tasks.review.waitingOnYou`), never an unknown name, **Needs my
  review** (`tasks.review.needsMyReview`) keeps the card for you, the task's
  **Reviewer** reads **Project default · person**
  (`tasks.reviewer.projectDefaultHuman`), and your bell
  holds **Review requested** (`inbox.taskReviewRequested`) reading
  "… is ready for your review" (`inbox.taskReviewRequestedBodyHuman`).
- [ ] `PROJ-F14` · **Archive** — Projects list → row ⋯
  (`common.actions.openMenu`) → **Archive**; toggle the archived view;
  **Unarchive** → Archived project leaves the active list and appears under
  archived; unarchive returns it to the active list (survives reload)
- [ ] `PROJ-F22` · **Archived project says so on every tab** — Archive a
  project, then open it and walk its tabs (Overview, Chats, Tasks, Knowledge,
  Agents) → An **Archived** badge (`projects.archived.badge`) sits beside the
  project name in the breadcrumb on every tab, and stays legible in dark mode
  and at 400px. Unarchive → the badge is gone. Previously an archived project
  announced itself only in the Projects list, so a retired project looked live
  from inside.
- [ ] `PROJ-F15` · **Cascade delete** — Projects list → row ⋯
  (`common.actions.openMenu`) → **Delete** (`projects.rowActions.delete`) → in
  the **Delete project** dialog (`projects.settings.deleteDialogTitle`) tick
  **Also delete attached files…** (`projects.settings.deleteCascadeCheckbox`)
  + type the project name into **Type the project name to confirm**
  (`projects.settings.deleteConfirmPhrase`) → **Delete project**
  (`projects.settings.deleteSubmit`) → The project row is gone from the list
  after the dialog closes and survives a reload; its tasks are also removed.
- [ ] `PROJ-F40` · **Delete from General lands on the list** — Open a
  throwaway project's **General** tab (`projects.navigation.overview`) → in
  the danger zone (`projects.dangerZone.title`) **Delete**
  (`projects.rowActions.delete`) → **Delete project**
  (`projects.settings.deleteSubmit`) → The toast **Project deleted**
  (`projects.settings.deleteSuccess`) shows and the URL settles on
  `/dashboard/{org}/projects`, never **We couldn't find that project. It may
  have been deleted.** (`projects.errors.PROJECT_NOT_FOUND`); Back from the
  list does not reopen the General page. Deleting from the list's row ⋯
  instead leaves you on the list with its **Teams** filter still in the URL.
- [ ] `PROJ-F16` · **List + board basics** — Create a project + task, view
  board & list, then cascade-delete → Mirrors the automated happy path in
  `projects.spec.ts`
- [ ] `PROJ-F17` · **Task attachments** — Mode A: open a task →
  **Attachments** (`tasks.attachments.label`) → **Add attachments**
  (`tasks.attachments.add`) → drop an image + a PDF onto the drop zone "Drop
  images or documents, or click to browse" (`tasks.attachments.dropHint`) →
  **Uploading…** (`tasks.attachments.uploading`) shows, then an attachment
  chip renders per file; after reload both attachments persist on the task;
  **Remove attachment** (`tasks.attachments.remove`) + reload removes the
  attachment.
- [ ] `PROJ-F18` · **Task comments & mentions** — Mode A (an agent actually
  replying is env-dependent — the mock stack may not run the mentioned agent):
  task detail sheet → **Comments** (`tasks.detail.comments`; empty state "No
  comments yet." `tasks.detail.noComments`) → type text containing `@` → the
  mention picker **Mention a member, agent, or automation**
  (`tasks.mentionPicker.title`; empty state **No matches**
  `tasks.mentionPicker.empty`) finds a name across its spaces (`@QA Team`) or a
  handle (`@qa-team`), and the picked mention reads as the name in the field
  and after posting; an agent mention shows the preview chip "{slug} will respond"
  (`tasks.mentionPreview.willRespond` — the substitution is the agent's
  **display name**, e.g. "Assistant will respond") or the queued variant
  (`tasks.mentionPreview.willQueue`) → **Comment** (`tasks.actions.comment`) →
  The comment renders in the thread and survives reload; deleting it asks
  **Delete this comment?** (`tasks.comment.deleteConfirm`) and after
  confirming + reload the comment is gone.
- [ ] `PROJ-F19` · **Backlog column** — `…/tasks/board` — precondition: a task
  with status **Backlog** (create via **Create task** → set **Status** →
  **Backlog** `tasks.status.backlog`) → The task appears in the leftmost
  **Backlog** lane on the board and the **Backlog** section on the list — same
  card and detail sheet as other statuses; no **Start** / **Close** row verbs;
  promote it via drag or **Status** → **To do** (`tasks.status.todo`); dismiss
  via **Status** → **Cancelled** (`tasks.status.cancelled`); `…/tasks/backlog`
  redirects to the board.
- [ ] `PROJ-F20` · **Agents: harness & model** — Agents tab → open an agent
  (`projects.agents.rowEdit`) → **Harness** (`projects.agents.harnessLabel`)
  and **Model** (`projects.agents.modelLabel`) pickers → The Harness picker
  lists only harnesses the org can actually run managed (#2902 — e.g. Cursor
  is absent without its own vendor credential); the chosen harness + model
  persist on reload. (The Recommended/Restricted model-access modes were
  retired with the model-access rework.)
- [ ] `PROJ-F21` · **Task agent-run visibility** — Open a task that an agent
  ran (or start one via the task's **Start** — `tasks.agentRun.start`): task
  sheet → run status line (`tasks.agentRun.status`) → **Details**
  (`tasks.run.details`, dialog `tasks.run.detailsTitle`, full page via
  `tasks.run.openFull`) → The run dialog shows the step timeline advancing
  (also on tool-only activity), a live transcript while running, and
  finished-run **Outputs** (`tasks.outputs.label`) as attachments; **Retry**
  (`tasks.agentRun.retry`) and **Cancel** (`tasks.agentRun.cancel`) render per
  state. Timeline rows label the run (`tasks.timeline.runLabel`). Deep
  coverage of the task board/run loop lives in [tasks.md](tasks.md)

- [ ] `PROJ-F23` · **Audience in the list** — With an org-wide project, one
  scoped to two teams and one scoped to three → The **Sharing** column
  (`projects.list.columnSharing`) reads `projects.list.sharingOrgWide` with a
  globe for the first, one team NAME (never an id) in a chip plus `+1`
  (`projects.list.sharingMoreTeams`) for the second, and one name plus `+2`
  for the third with every name in the cell's title; the cell is the one the
  documents list's **Teams** column uses (KNOW-F21), so the glyph and the text
  beside it sit on the same offset on both screens; the column's filter offers
  `projects.list.sharingOrgWide`, **My teams** (`projects.list.filterMyTeams`,
  only for a caller in ≥1 team) and each team by name, lands in the URL as
  `?teams=…` and survives a reload.
- [ ] `PROJ-F24` · **Audience on create and on General** — **New project** →
  **Who can see it** (`projects.create.audienceLabel`, help
  `projects.create.audienceHelp`) as a non-admin editor in team A and as an
  owner; then on the project's **General** page the **Audience** field
  (`projects.settings.audience`) → The editor's picker lists only their own
  teams, the owner's every team of the org; a project created for A is hidden
  from a member outside A (404 on its URL) and visible to the owner; removing
  a team on **General** asks for confirmation that members outside the
  remaining teams lose access before it saves; clearing every team makes the
  row read `projects.list.sharingOrgWide`.
- [ ] `PROJ-F28` · **Projects in the Home panel** — With four projects, one
  pinned, open the Home panel's **All** view and click a project row → The
  **Projects** section (`home.projects.title`) lists every project you can
  see, the pinned one first and the rest A→Z, each with its avatar; the row
  opens `/dashboard/{org}/projects/{projectId}` and stays marked current
  (`aria-current="page"`) while you are anywhere in that project; **All
  projects** (`home.projects.allProjects`) opens `/dashboard/{org}/projects`;
  **New project** (`home.projects.newProject`) opens the **Create project**
  dialog (`projects.create.title`), and the new project joins the section
  without a reload. The section's header collapses it (the count shows beside
  the title) and the choice survives a reload; a member of no project reads
  **No projects yet** (`home.projects.empty`); only the Inbox view hides the
  section.
- [ ] `PROJ-F26` · **A project row's menu** — Hover a project row and open
  **Actions for {project}** (`home.projects.actions`) → **New chat**
  (`chat.newChat`) opens a fresh composer bound to that project
  (`/chat?projectId=…`), whose first message files the chat under the project
  (its row and header then name the project); **Pin project**
  (`chat.pinProject`) lifts it to the top of the section with a pin mark and
  survives a reload, and **Unpin project** (`chat.unpinProject`) puts it back
  in A→Z order.
- [ ] `PROJ-F27` · **The Chats tab lists chats the way Home does** — Open a
  project's **Chats** tab (`projects.navigation.threads`,
  `/dashboard/{org}/projects/{projectId}/threads`) holding chats of yours and
  one another member shared with the project; click a row beside its title,
  then flip a row's **Share with project** switch
  (`projects.threads.shareToggle`) → Under **Your chats**
  (`projects.threads.yourChats`) each row shows the speech-bubble glyph, its
  title — **Untitled chat** (`home.row.untitledChat`) for one without, never
  its id — and how long ago it last moved; under **Shared with project**
  (`projects.threads.sharedWithProject`) the row adds its author's name. A
  click anywhere on a row opens `/dashboard/{org}/chat/{threadId}`, while the
  switch changes the sharing without opening the chat; **New chat**
  (`projects.overview.newChatCta`) carries the pencil Home's **New chat**
  wears.
- [ ] `PROJ-F31` · **A project member reads a chat shared with the project**
  — Two sessions. As the OWNER, in a project chat with a reply, open the
  first message's **Edit message** (`chat.editMessage`), change its text and
  send (the row now reads ‹2/2›), then flip the chat's **Share with project**
  switch (`projects.threads.shareToggle`) on the project's **Chats** tab. As
  ANOTHER member of the project, open that row under **Shared with project**
  (`projects.threads.sharedWithProject`) → `/dashboard/{org}/chat/{threadId}`
  shows **Shared with the project — read-only** (`chat.readOnlyShared`)
  above the messages — the EDITED message and its reply, never the original
  and never the empty **What are we working on?** (`chat.welcomeEmpty`); a
  reply offers Copy and message info only (no rating, no **Edit message**,
  no **Fork chat** (`chat.forkChat`), no **Try again** (`chat.tryAgain`), no
  version arrows); the message box is disabled; the conversation menu
  offers **Export** (`chat.export.button`) but no **Share**
  (`chat.share.button`). Owner flips the switch off → the reader's reload
  reads **This chat is not available.** (`chat.notFound`).
- [ ] `PROJ-F81` · **A reader of a shared chat asks for nothing only the owner
  reads** — Two sessions, the chat shared with the project as in `PROJ-F31`.
  As the OWNER, send a message that asks for a long reply. While the reply is
  still being written, as the other member, open the chat with DevTools'
  **Network** and **Console** panels open → the reader's view shows the
  question and no reply below it, neither a half-written one nor an empty
  one; no request goes to `/api/app/chat/threads/{threadId}/stream`,
  `/api/app/video-links/thread/{threadId}`, the chat's `…/branches`,
  `…/arena` or `…/deferred-sends`, or `/api/app/feedback/thread/{threadId}`,
  and the console shows no 404. Once the owner's reply has finished, the
  reader reloads → the reply reads as on the owner's screen. The owner's own
  view of the chat makes the `/stream` and `/video-links/thread/{threadId}`
  requests, and both answer 200.

- [ ] `PROJ-F25` · **A failed list read is an error, not an empty list** — In
  DevTools, block `GET /api/app/projects/overview` (or answer it 500) and
  open `/dashboard/{org}/projects` → After the retries the table shows the
  error state **Something went wrong** with **Try again**
  (`common.errors.somethingWentWrong`, `common.errors.tryAgain`) — never
  **"No projects yet"** for an organization that has projects. Unblock the
  request and click **Try again** → the rows appear without navigating away;
  alternatively switch tabs and back → the list refetches on its own.

- [ ] `PROJ-F29` · **Icon and color on create and on General** — **Create
  project** → **Icon and color** (`projects.identity.label`) → **Change icon
  and color** (`projects.identity.trigger`) → pick a color and an icon →
  create; then on the project's **General** page the same row → pick another
  pair → **Save** → The popover is named **Icon and color** and holds two
  radio groups, **Color** (`projects.identity.colorLabel`, 19 swatches) and
  **Icon** (`projects.identity.iconLabel`, 30 icons); the trigger's avatar
  previews the pair live; the new project's row in the Projects list and its
  folder in the chat sidebar show the picked icon on the picked color; on
  General the Save cluster wakes on a pick, **Discard** restores the saved
  pair, **Save** flashes **Saved** and the list/sidebar follow; a project
  never touched keeps the gray folder.

- [ ] `PROJ-F30` · **Deleting an agent unassigns its tasks** — Agents tab →
  create an agent, assign it two tasks and start one so a run exists (it
  may fail); then row menu → **Delete agent** → confirm → Both tasks read
  **Unassigned** in the Assignee field and on their cards (never the raw
  agent id); each task's Activity shows **Assignee changed** from **Deleted
  agent** (`tasks.timeline.deletedAgent`) to nobody, and the run's earlier
  Activity/comments keep the **Deleted agent** label; the task's **Run**
  strip still offers **Details** but no **Retry**/**Start agent**; a stale
  tab that still shows the agent and clicks **Retry** gets **The assigned
  agent no longer exists…** (`tasks.agentRun.agentMissing`); assigning a
  person or another agent brings the verbs back.
- [ ] `PROJ-F35` · **New agents start with the document skills** — Agents tab
  with all four document skills available → **New agent** → open **Skills,
  connectors & tools** (`projects.agents.equipmentLabel`) → `docx`, `pptx`,
  `xlsx` and `pdf` are already ticked and no other skill, connector or tool
  is; untick `pdf`, fill the required fields and create the agent → its row
  counts three skills, and reopening it shows `pdf` unticked. Editing an
  existing agent leaves its equipment exactly as saved. (The catalog
  lifecycle cases are automated: see `reference/automation.md`.)

- [ ] `PROJ-F66` · **Skills follow the Audience in every open session** — Two
  sessions on an organization-wide project, with a skill shared only with
  team A: in session B, as an editor, open **Agents** → **New agent**
  (`projects.agents.newAgent`) → open **Skills, connectors & tools**
  (`projects.agents.equipmentLabel`) → the team skill is absent; in session
  A, as an owner, add team A under **Audience** (`projects.settings.audience`)
  on General and confirm → within a few seconds session B's still-open menu
  lists the skill without closing or reloading, and **New agent** in session
  A lists it too. Clear the audience again → session B's open menu drops the
  skill, and editing an agent that kept it equipped lists it as unavailable
  (`chat.skills.unavailableOption`).
- [ ] `PROJ-F36` · **A member reads the Agents tab** — With the
  organization's standard agent switched off ([governance.md](governance.md)
  `GOV-F52`), as a member of a project with no agent, open **Agents**
  (`projects.navigation.agents`) → the
  header reads `projects.agents.sectionDescriptionReader`, there is no **New
  agent** (`projects.agents.newAgent`), and the empty state reads
  `projects.agents.emptyReaderTitle` above `projects.agents.emptyReaderBody`;
  an editor of the same project sees `projects.agents.emptyTitle` and **New
  agent**.
- [ ] `PROJ-F37` · **The standard agent on the Agents tab** — With the
  standard agent on (the default), open **Agents** in a project without
  agents of its own → the empty state reads
  `projects.agents.standard.emptyTitle` above
  `projects.agents.standard.emptyBody` for an editor, who also gets **New
  agent** (`projects.agents.newAgent`), and above
  `projects.agents.standard.emptyReaderBody` for a member. Give one of its
  tasks to **Standard agent** ([tasks.md](tasks.md) `TASK-F61`) and return →
  one row, named `projects.agents.standard.name` in the organization's
  default language, carries the badge **Standard**
  (`projects.agents.standard.badge`) and the note
  `projects.agents.standard.managedNote`, names its agent type, provider and
  model, counts the document skills available to the project, and offers
  **Delete agent** (`projects.agents.rowDelete`) but no **Edit agent**
  (`projects.agents.rowEdit`).
- [ ] `PROJ-F38` · **The standard agent gives way to the project's own** —
  **Delete agent** on the standard agent's row and confirm → the row leaves,
  the standard empty state returns, and the tasks it worked keep their
  history; giving a task to **Standard agent** again sets up a new one. Now
  add an agent with **New agent** and delete the standard agent → **Assignee**
  (`tasks.fields.assignee`) in this project lists only the project's own
  agents and no **Standard agent**.
- [ ] `PROJ-F62` · **An agent's handle on the Agents tab** — Add an agent
  named "My Opus Agent #3" → its row on the **Agents** tab starts its caption
  with `@my-opus-agent-3`; **Edit** (`projects.agents.rowEdit`) shows under
  **Name** (`projects.agents.nameLabel`) **Mention it with @my-opus-agent-3.
  Renaming the agent changes this.** (`projects.agents.handleHint`). Rename it
  "QA Bot" and save → the row reads `@qa-bot`; rename it "qa bot" → the handle
  stays `@qa-bot`. A new agent's create dialog shows no handle line.
- [ ] `PROJ-F63` · **Two agents whose names make the same handle** — Add "My
  Opus Agent #3" and then "My Opus Agent 3" → the second row reads
  `@my-opus-agent-3-02`; in a task comment `@my-opus-agent-3` lists both, each
  with its own handle in the caption, and picking each shows its own name.

- [ ] `PROJ-F64` · **The equipment menu shows knowledge search and the write
  tool** — Project → **Agents** → **New agent** → open **Skills, connectors &
  tools** (`projects.agents.equipmentLabel`) → under **Knowledge**
  (`projects.agents.tool.module.knowledge`) the first row **Search the
  knowledge base** (`projects.agents.tool.knowledge_search`) reads **Always on
  — no grant needed** (`projects.agents.tool.alwaysOn`), is switched on and
  does not switch off when clicked; **Add and edit knowledge entries**
  (`projects.agents.tool.knowledge_entry_write`) follows with **Writes data**
  (`projects.agents.tool.writeBadge`). The agent's details list **Search the
  knowledge base** first under **Platform tools**. An automation's agent step
  shows the same two rows.
- [ ] `PROJ-F65` · **The equipment menu searches as you type** — Open the same
  menu → the caret is in the search field (`chat.skills.searchLabel`) → type
  `knowledge` → only the Knowledge rows remain, still under their label → type
  `zzz` → **Nothing matches your search.** (`chat.skills.searchEmpty`) → clear
  the field, press Arrow Down → focus moves to the first row; Escape closes the
  menu, and reopening shows every row again.
- [ ] `PROJ-F90` · **After AUTO-F249's first run, open Projects and each new
  project's Knowledge tab** (`projects.navigation.files`) → two projects named
  exactly `Acme AG` and `Beta GmbH`, open to every member (Audience empty). Each
  Knowledge tab holds only its own folder's files at the top level (`Offer 2026.txt` in
  one, `Annex A.txt` in the other), with no folder named after the NAS
  folder, each row without **Delete**; the other project's file is in
  neither, and Knowledge › Documents lists none of them. With a real model
  (mode B of [setup.md](../setup.md); the mock model's reply says nothing of
  files) and the files indexed, ask the chat of `Acme AG` what `Offer 2026.txt`
  says → the answer quotes it; ask the chat of `Beta GmbH` the same → it finds
  nothing of it.
- [ ] `PROJ-F91` · **Rename `Acme AG` on the NAS to `Acme AG 2027`, run the
  automation, then the project's sync (or wait for its next scan), and open the
  project** → the same project (same address) carries the new name; its
  Knowledge tab holds the same file as before, `Offer 2026.txt`, the same
  document (opening it shows no second version in its history), and the sync is
  not marked as failed. Its tasks are untouched. In the NAS folder nothing
  changed because of the project.
- [ ] `PROJ-F92` · **Move the folder `Beta GmbH` out of `Clients` on the NAS
  and run the automation with the default choice, then set `onFolderGone` to
  `archive` in the trigger's fixed input and run it again** → the first run
  reads `gone: 1` and the project stays unarchived with its files, and its sync,
  run again, is marked as failed in the project's Files tab with a message that
  begins `No folder inside "/Clients" has the id of the folder this project
  syncs` and ends by saying to archive the project if the folder is gone for
  good, and its dialog says Tale tries again while the project is not archived
  (`documents.syncHealth.dialog.failedDescriptionProject`); the second run archives it: it
  shows **Archived** (`projects.archived.badge`), its sync
  rests, and no project of the organization is deleted. Move the folder back
  and run again → the project is found by the folder's id and, archived, is
  skipped, not made again.
- [ ] `PROJ-F93` · **Delete the project `Beta GmbH` with its content (the
  delete dialog's box `projects.settings.deleteCascadeCheckbox` ticked) while
  its folder is still on the NAS, run the automation, and open Projects** → the
  run makes `Beta GmbH` again as a new project (`action: created`) with its
  own sync. After its first scan the Files tab reads
  `projects.files.syncPartial` (one file of the server folder could not be
  synced) in place of `projects.files.syncedFromServer`, and its warning mark
  opens `documents.syncHealth.dialog.partialTitle`, which names `Annex A.txt`
  and says it is a document of the library, of another project or one a
  deleted project left behind; no bell notice comes, and the list stays empty,
  at every scan: the tick hid the deleted project's documents at once, and the
  retention sweep removes them for good only while **Document retention**
  (`governance.retentionPolicy.documents.title`) is on, which the shipped
  policy leaves off. With it on (GOV-F14; switch it off again afterwards) and
  the nightly sweep (04:00 UTC) run, the next scan fills the project and the
  line reads `projects.files.syncedFromServer` again. Archive a project instead
  of deleting it → the next run skips it and nothing is made again.
- [ ] `PROJ-F94` · **Swap the names of `Acme AG` and `Beta GmbH` on the NAS, run
  the automation, then each project's sync** → the project that holds
  `Offer 2026.txt` is named `Beta GmbH` now and the one that holds `Annex A.txt`
  `Acme AG` (the NAS decides the names); each keeps its own files, none is read
  again, and neither sync is marked as failed. Knowledge › Documents lists none
  of them.
- [ ] `PROJ-F95` · **With a library sync of another folder of the same server
  in place (a folder `Shared` made beside `Clients` and synced as in KNOW-F43),
  connect the member to the server again under another address that the
  deployment admits (the second organization's address with `localhost` for
  `127.0.0.1`, both named in `TALE_WEBDAV_SOURCE_HOSTS`), run the automation,
  then each project's sync** → the run reads `unchanged` for every project and
  `gone: 0`, no project is made again, and the project syncs read the same
  documents through the new address and file nothing twice. The library sync,
  made for the old address, fails with a message that names another server
  address, and its documents stay.
- [ ] `PROJ-F96` · **Delete the folder `Beta GmbH` on the NAS, make a new folder
  of that name holding `Annex B.txt`, run the automation, then each project's
  sync (or wait for its next scan)** → the run reads `created: 1` and
  `gone: 1`: a second project named `Beta GmbH` is made and has a sync of its
  own, and its Knowledge tab holds `Annex B.txt` alone. The first project keeps
  its files, and its sync is marked as failed with a message that begins
  `No folder inside "/Clients" has the id of the folder this project syncs`:
  the new folder is not taken for the old one, and neither project holds the
  other's files.
- [ ] `PROJ-F97` · **With the Admin's automation of AUTO-F252 (its member is the
  Editor of [setup.md](../setup.md)'s three seats), set up and run as in AUTO-F248
  and AUTO-F249 once the Editor has connected the NAS, change the Editor's role
  to Member as the Admin (Settings › Members), run a project's sync (or wait
  for its next scan) and open the project's Files tab** → the line reads
  `projects.files.syncFailed`, and its mark opens a dialog whose details read
  `The role of the member whose connection this project’s sync runs under no
  longer adds files to the knowledge base, so the sync does not run. Nothing was
  removed.`; the project's files stay, and the next run of the automation says
  `The member can't sync these projects`. Give the Editor their role back and
  run the sync again → the line reads `projects.files.syncedFromServer` and
  no file was read twice. Set the Editor's seat to Disabled and run again →
  the details read `The member whose connection this project’s sync runs under
  is no longer an active member of this organization` and end with the way out,
  which names the delete dialog's box **Also delete attached files…**
  (`projects.settings.deleteCascadeCheckbox`) as that dialog labels it, and
  says that ticking it also deletes the files people added to the project by
  hand; the files are still there. Enable the seat again → the next run goes
  on.
- [ ] `PROJ-F98` · **On the NAS, move `Offer 2026.txt` out of its folder and
  leave the folder in place, run that project's sync (or wait for its next
  scan) and open the project's Files tab** → the line reads
  `projects.files.syncFailed`, and the details begin `The folder lists no files
  on the WebDAV server, so its 1 synced document was kept` and end by saying
  that the server or its share may only be away; `Offer 2026.txt` stays in the
  project and opens, and a second run fails the same way. Archive the project →
  the line still reads `projects.files.syncFailed` and its mark still opens the
  failure: the sync only stops trying, and a failure that was open stays as it
  was (`projects.files.syncPaused` belongs to a sync that was healthy when its
  project was archived, PROJ-B39); the file is still there. Put the file back
  and restore the project → the next run fills it again and the line reads
  `projects.files.syncedFromServer`.

## Boundary & error tests

- [ ] `PROJ-B1` · **Empty name** — Create-project dialog → leave **Project
  name** empty → submit → Required validation; submit blocked, dialog stays
  open (NOTE: validation fires on first keystroke — known eager-validation
  quirk)
- [ ] `PROJ-B2` · **Delete gating** — Open Delete dialog, leave the
  confirm-phrase field empty / mismatched → **Delete project** submit stays
  disabled until the typed phrase matches the project name exactly.
- [ ] `PROJ-B3` · **Duplicate secret** — Add two secrets with the same name →
  Second submit rejected with an inline/toast error; only one secret with that
  name persists.
- [ ] `PROJ-B4` · **Empty task title** — Create-task dialog → leave **Title**
  empty → submit → Required validation; task not created (dialog stays open or
  shows the field error)
- [ ] `PROJ-B5` · **Mixed upload names the skipped file** — Files tab →
  **Add file** → select three supported files plus one unsupported (e.g.
  `.bin`) in ONE pick → No error toast flashes before the upload; once it
  settles a single toast reads **3 files of 4 added**
  (`projects.files.attachPartial`) with **Skipped: ‹name› — ‹reason›**
  (`projects.files.skippedList`, the unsupported-format sentence) and stays
  until dismissed; the three files appear in the tree. Picking the `.bin`
  alone still shows the destructive **Unsupported file type** toast; picking
  four `.bin` files shows one destructive toast, **0 files of 4 added**, that
  names each file beside its reason; a pick with no refusal reads **Document
  added to project · 4 / 4**.
- [ ] `PROJ-B6` · **Archived project is read-only everywhere** — Open a
  project's Agents, Tasks and Files tabs in a second tab, then on
  **General** → **Archive** → confirm → In the fresh tabs every write
  control is gone: no **New agent**, no **Create task**, no **Add file** /
  folder actions, the task dialog's fields are read-only, and General shows
  the **This project is archived** banner
  (`projects.readOnlyBanner.archivedTitle`) above a read-only summary with
  **Restore** (`projects.rowActions.restore`) still offered and the Sharing
  section read-only; in the STALE tabs submit **New agent**, **Create task**
  and a file drop → each is refused with **This project is archived.
  Restore it to make changes.** (`projects.errors.PROJECT_ARCHIVED`; the
  task one reads `tasks.errors.PROJECT_ARCHIVED`), never the generic
  "Couldn't save the agent"; **Restore** brings every control back.
- [ ] `PROJ-B7` · **Archived project refuses the leftover writes too** —
  Same setup as `PROJ-B6` with a file, a task and an automation bound to
  the project; in the STALE tabs: the file's row menu → **Delete** and
  **Detach from project**, a comment on the task, and — under
  `/dashboard/{org}/automations/{name}` → **Projects** — adding the archived
  project, plus **Run** with that project selected → each is refused with
  the archived-project sentence (backend `PROJECT_ARCHIVED` 403), the file
  stays in the project, no comment lands, the binding and run list are
  unchanged; **Restore** → every one of them goes through.
- [ ] `PROJ-B8` · **Archived project's Secrets are read-only** — As an
  admin open the project's **Secrets** tab in a second tab, archive the
  project on **General**, then reload the Secrets tab → the **This project
  is archived** banner (`projects.readOnlyBanner.archivedTitle`) sits above
  the list, the stored names still read, and **Add variable**, every name
  field and every row's remove control are disabled; in the STALE tab
  **Add variable** → NAME + value → **Save** is refused with the
  archived-project sentence (backend `PROJECT_ARCHIVED` 403) and nothing
  lands; **Restore** → the same save goes through.
- [ ] `PROJ-B9` · **Only eligible people can be human reviewers** — On an org-wide project with a Member, and on a team-restricted project with an editor outside its teams, open **Reviewer** (`tasks.fields.reviewer`) → neither person is offered, and the footer explains human edit access and independent agent permission (`tasks.reviewer.routingHint`). In one session keep eligible editor E in the open picker; in another remove E from the project's team, then choose E in the first session → one localized refusal (`tasks.reviewer.invalid`) appears, the existing reviewer survives reload, and E receives no review request. The typed route's authorization and forged identifiers are covered by the automated review-routing suite.
- [ ] `PROJ-B13` · **Only granted agents can be agent reviewers** — On a project with two agents, one of them without **Review other agents’ task results** (`projects.agents.tool.task_review`), open **Reviewer** (`tasks.fields.reviewer`) on a task → the ungranted agent is listed but greyed and its description names the missing permission (`tasks.reviewer.agentPermissionRequired`), while the granted agent stays selectable. Make the ungranted agent the project's **Default reviewer** (`projects.taskReview.defaultReviewer`) → the **Project default** choice is greyed with the same description. In one session keep the granted agent in the open picker; in another revoke its grant on the Agents tab, then choose it in the first session → one localized refusal names the permission (`tasks.reviewer.agentPermissionRequired`), the existing reviewer survives reload, and no review moves.
- [ ] `PROJ-B10` · **A folder read that fails keeps the files** — On a
  project with a root file, a folder and a file inside it, block
  `*/api/app/folders?projectId=*` in DevTools and reload its Files tab →
  after the retries one notice above the tree
  (`projects.files.foldersLoadFailed`) with **Try again**; the root file
  stays in place and the nested file is listed under **Files inside
  folders** (`projects.files.unplacedGroup`), never an empty list or
  **Add files for this project** (`projects.files.emptyTitle`); unblock →
  **Try again** → the folder returns with the file inside it, and Network
  shows no second `documents/by-project` read. Blocking
  `*/api/app/documents/by-project/*` instead → the folders stay and the
  notice reads `projects.files.loadFailed`; both blocked →
  `projects.files.treeLoadFailed`. No toast.
- [ ] `PROJ-B35` · **A file's version history that cannot load says so** —
  On a project file revised at least once, block
  `*/api/app/documents/versions/*` in DevTools and press its row's **Version
  history** (`projects.files.historyAction`) → after the retries the dialog
  reads **Couldn't load the version history.**
  (`documents.history.loadFailed`) with **Try again**, never **No stored
  versions for this file.** (`documents.history.empty`), and no toast;
  unblock, Tab to **Try again** and press Enter → it reads as busy while
  the read runs, then its versions are listed and focus is on the
  **Versions** group (`documents.history.versionsLabel`), never on the
  page. Keep the dialog open, block the read again and upload a file to the
  project from a second tab → after the retries the versions stay listed
  under `documents.history.refreshFailed` with **Try again**.
- [ ] `PROJ-B36` · **A History link whose lookup fails keeps the link** —
  Block `*/api/app/documents/by-external-item-id*` and open the Files tab
  with `?historyExternalItemId=missing-1` → after the retries one notice
  above the tree (`documents.history.linkLoadFailed`) with **Try again**,
  no **That file has no version history yet.** toast
  (`documents.history.notFound`), and the address keeps
  `historyExternalItemId=missing-1`; a reload asks again. Unblock →
  **Try again** → the id names no file, so that toast shows once and the
  parameter leaves the address. With the id of a project file instead (an
  automation's form file carries `project-text:<projectId>:<folder>:<file>`),
  the same recovery opens that file's **Version history**.
- [ ] `PROJ-B19` · **Teams that don't load keep the Audience** — As an owner
  on General of a project shared with two teams, block `*/api/app/teams?*`
  in DevTools and reload → after the retries the **Audience** row
  (`projects.settings.audience`) keeps both team names, one notice
  (`projects.sharing.teamsLoadError`) with **Try again**, no picker and never
  **No teams yet.** (`projects.sharing.noTeamsHint`); unblock, Tab to **Try
  again** and press Enter → the picker returns with both teams selected and
  the focus on it, and a reload shows the audience unchanged. Block
  `*/api/app/teams*` (both team reads) → the row reads **2 teams**
  (`projects.sharing.teamCount`), never **Unknown team**
  (`projects.list.unknownTeam`). As a member who cannot administer the
  project, block `*/api/app/teams/directory*` → **Effective audience**
  (`projects.sharing.effectiveAudience`) reads **2 teams** with
  (`projects.sharing.teamNamesLoadError`) and **Try again**; unblock and press
  it → both names return and the focus stays on the row. Repeat the first
  state in German and French.
- [ ] `PROJ-B32` · **New project waits for the teams it can be limited to** —
  As an Editor in a team, block `*/api/app/teams?*` in DevTools and open
  **New project** (`home.projects.newProject`) → while the read retries
  **Who can see it** (`projects.create.audienceLabel`) holds its place as a
  skeleton and **Create project** (`projects.create.submit`) stays disabled;
  type a name and press Enter → nothing is created. After the retries one
  notice (`projects.sharing.teamsLoadError`) with **Try again** stands in the
  field's place, never a form without the field, and still nothing can be
  created; unblock, Tab to **Try again** and press Enter → the picker
  returns with the focus on it; pick your team and create → the project's
  General tab lists that team under **Audience**
  (`projects.settings.audience`). Repeat the failed state in German and
  French.
- [ ] `PROJ-B11` · **A Member is offered no project create** — Sign in as a
  Member and open the Home panel, then `/dashboard/{org}/projects` → the
  **Projects** section header offers **All projects** but no **New project**
  (`home.projects.newProject`), and the list has no **Create project**
  (`projects.list.createButton`); with no project shared with them the list
  reads **A project appears here once someone shares it with you or one of
  your teams.** (`projects.list.emptyReaderDescription`). As an Editor both
  doors are back. The server refuses a create below the Editor role.
- [ ] `PROJ-B16` · **A secrets read that fails is not an empty Environment** —
  As a project administrator with one stored secret, block
  `*/api/app/projects/*/secrets*` in DevTools (Network → request blocking)
  and reload the project's **Environment** tab (`projectSecrets.title`) →
  after the retries (a few seconds) an alert reads **Couldn't load this
  project's secrets.** (`projectSecrets.errors.loadFailed`) with **Try
  again** (`common.actions.tryAgain`), and there is no editor: no **Add
  variable** (`envEditor.add`), no **Save** (`envEditor.save`), never the
  empty list a project without secrets shows. A screen reader announces the
  alert; **Try again** pressed while still blocked stays focused (busy) and
  announces the failure again. Unblock → **Try again** → the stored
  secret's row returns without a reload and the focus lands on the
  **Environment** group. Network shows no write in either state.
- [ ] `PROJ-B17` · **A project read that fails is not a project that is gone**
  — On a project you can edit, block the project's own read
  `*/api/app/projects/<its id>?*` in DevTools (Network → request blocking)
  and reload its **Overview** tab (`projects.navigation.overview`) → after
  the retries (a few seconds) the header and the tab strip stay, and in
  place of the tab an alert reads **Couldn't load this project.**
  (`projects.loadFailed`) with **Try again** (`common.actions.tryAgain`);
  never **We couldn't find that project. It may have been deleted.**
  (`projects.errors.PROJECT_NOT_FOUND`) and never a blank tab — the Files
  and Agents tabs show the same alert, and reopening the project from the
  Home panel keeps you on it. Unblock → **Try again** → the Overview's form
  returns without a reload and the focus lands on the content region named
  after the project. A deleted project's link still shows the not-found
  message with **Projects** (`projects.title`), and no alert. Network shows
  no write in either state.
- [ ] `PROJ-B34` · **A capability catalog that fails is not an empty
  equipment menu** — As an editor of a project with an agent that has a
  skill and a connector equipped, block
  `*/api/app/chat/composer/project/*/capabilities*` in DevTools (Network →
  request blocking), open that agent for editing from **Agents**
  (`projects.navigation.agents`) and open **Skills, connectors & tools**
  (`projects.agents.equipmentLabel`) → while the read retries the trigger
  still counts the equipment and the menu reads **Loading...**
  (`common.actions.loading`) under the skills and under the connectors,
  never **No skills in this organization yet.** (`chat.skills.emptySkills`)
  or **No connectors added yet.** (`chat.skills.emptyConnectors`), and no
  equipped skill reads as unavailable (`chat.skills.unavailableOption`).
  After the retries (a few seconds) an alert under the menu reads
  **Couldn't load the skills and connectors this project offers.**
  (`projects.agents.equipmentLoadFailed`) with **Try again**
  (`common.actions.tryAgain`), and the menu reads **Couldn't load the
  skills.** (`chat.skills.skillsUnavailable`) and **Couldn't load the
  connectors.** (`chat.skills.connectorsUnavailable`); **Save changes**
  (`projects.agents.editSubmit`) keeps the equipment exactly as saved. A
  screen reader announces the alert; **Try again** pressed while still
  blocked stays focused (busy). Unblock → **Try again** → the alert leaves,
  the focus lands on the menu's trigger and the menu lists the catalog with
  the equipment ticked. With the menu loaded, block the request again and
  save an **Audience** change (`projects.settings.audience`) in a second
  session → after the retries the alert reads **Couldn't refresh the skills
  and connectors this project offers. What's shown may be out of date.**
  (`projects.agents.equipmentRefreshFailed`) and the menu keeps its list.
  Repeat the failed state in **New agent** (`projects.agents.newAgent`), and
  in German and French.

- [ ] `PROJ-A1` · **Board DnD** → A keyboard path exists to move/reorder a
  task (not drag-only)
- [ ] `PROJ-A2` · **Task sheet** → The task detail dialog has an accessible
  name, traps focus, returns focus on close.
- [ ] `PROJ-A3` · **Secret masking** → Stored secret value is masked; the
  reveal control has an accessible name.
- [ ] `PROJ-A4` · **Tabs** → Project tabs (Files/Threads/Agents/…) are
  labelled as a tablist and keyboard reachable.
- [ ] `PROJ-A5` · **Files list passes axe, keyboard-walkable** → On the
  Files tab with a folder holding a file, run axe → no
  `aria-required-children` (the list is a plain `list` named **Project
  files**, `projects.files.treeLabel`, with no `tree`/`treeitem` roles; each
  row is a button beside its Preview / Version history / Remove / menu
  buttons); Tab into the list, **↓/↑** move between rows, **→** expands a
  folder (`aria-expanded`), the selected folder reads `aria-current="true"`;
  the same holds for an automation's **Uploads** settings tree.
- [ ] `PROJ-A6` · **Projects rows open by keyboard** → On the Projects list,
  Tab through a row → the stops are **Select row**, the project **name**
  (a link, visible focus ring, `href` ending in
  `/projects/<id>/tasks`), then **Open menu**; **Enter** on the name opens
  the project's tasks, exactly like a pointer click on the row; the row
  click still works and does not navigate twice when the name itself is
  clicked.
- [ ] `PROJ-A7` · **Sharing reads like Project** → On General
  (`…/{projectId}/overview`) as an owner of a project in an org with teams,
  in light and in dark: the **Audience** row (`projects.settings.audience`,
  help `projects.settings.audienceHelp`) under **Sharing**
  (`projects.overview.sharingHeading`) has the shape of the **Name** row
  (`projects.settings.name`) — label and help on the left, the picker's left
  and right edges on the Name field's, the Name row's vertical padding — and
  one hairline separates the Sharing section from the section above it; Tab
  to the picker with a screen reader on: it is announced as **Audience**
  followed by its help (an empty audience means everyone in the
  organization), and **Name** and **Description**
  (`projects.settings.description`) are announced with their hints the same
  way; as a member who
  cannot administer it, **Effective audience**
  (`projects.sharing.effectiveAudience`) is a row of the same shape with the
  team names on the right; in an org with no teams the Audience row carries
  **No teams yet.** (`projects.sharing.noTeamsHint`) and **Create a team**
  (`projects.sharing.noTeamsCreateLink`) on the right. The **Instructions**
  textarea (`projects.instructions.label`) is labelled by its section header
  alone, with its counter under it.
- [ ] `PROJ-A8` · **Files retry from the keyboard** → In the `PROJ-B10`
  state, Tab reaches **Try again**; Enter runs it and focus moves to the
  **Files** group above the tree — never to the page body; a screen reader
  announces the notice once per failure and reads **Files inside folders**
  as the name of the nested list; ↓/↑ still walk every row, those in the
  group included. With focus on **Try again** (not pressed), a background
  refresh that fails again leaves it there; one that works moves it to the
  **Files** group.
- [ ] `PROJ-B18` · **Names that make no plain handle** — Add agents named
  "发票助手", "🚀", "Büro Agent" and a 60-character name → their rows read
  `@agent`, `@agent-02`, `@buero-agent`, and a handle of at most 48 characters
  with no trailing hyphen; mentioning each from a task comment shows its full
  name in the field and in the chip, never an id.
- [ ] `PROJ-B45` · **Archive `Acme AG` by hand, rename its folder on the NAS
  and run the automation** → the row for it reads `action: skipped`, the
  project keeps its name and receives no sync run; **Restore**
  (`projects.rowActions.restore`) it, run the automation again, then its sync
  (or wait for its next scan, 15 minutes at most) → it is renamed to the
  folder's name, its sync finds the folder under its new name by the id, and the
  files it had are the same documents, not read again.
- [ ] `PROJ-B46` · **Rename `Clients` to `Customers` on the NAS, run the
  automation, then wait for each project's sync (15 minutes at most)** → the
  run fails with **The base folder couldn't be read**, each project's sync is
  marked as failed with a message that says the folder `Clients` was not found
  and to name its new path as the base folder of the automation, and every file
  stays. **Name `Customers` as the `baseFolder` of the trigger's fixed input,
  run the automation again, then wait for each project's sync** → the run reads
  `unchanged` for both projects and makes none again, and the syncs' next runs
  clear the failure and keep the same documents.

## Performance

- [ ] `PROJ-P1` · **Project Tasks open** → First paint < 1.5 s (warm route,
  mock stack, local backend)
- [ ] `PROJ-P2` · **Task board render** → < 1.5 s with a seeded project of ≤
  20 tasks (mock stack)

## Concurrent agent edits

- [ ] `PROJ-B15` · **Keep a stale agent draft without overwriting another editor** — Open the same project agent in two editor sessions. In the first, change its name and save. In the second, change its instructions and save → one localized refusal (`projects.errors.PROJECT_AGENT_STALE`) appears, the dialog stays open with the second editor's unsaved edits, and the first editor's saved name and equipment remain unchanged. Copy the draft before closing, reopen the agent, merge the copied changes into the latest settings and save → the merged settings persist. Repeat in English, German and French; inspect the refusal for clipping and keyboard reachability. Saving an unchanged current configuration leaves its version unchanged.

## Default task reviewer

- [ ] `PROJ-F39` · **Save a default without taking over waiting reviews** — As an editor, open `/dashboard/{org}/projects/{projectId}/overview` → **Task reviews** (`projects.taskReview.title`) → **Default reviewer** (`projects.taskReview.defaultReviewer`), choose project agent B, save, and reload → B remains selected. An existing pending review keeps the person named in **Current review** (`tasks.reviewer.pendingFor`); a later review on a task using **Project default** (`tasks.reviewer.projectDefaultLabel`) names B. Neither saving nor reloading starts B or grants **Review other agents’ task results** (`projects.agents.tool.task_review`).
- [ ] `PROJ-B14` · **A slow agent save cannot discard later typing** — Edit an agent's **Instructions** (`projects.agents.instructionsLabel`), throttle the save request, and choose **Save changes** (`projects.agents.editSubmit`) → name, agent type, model, equipment, secrets and instructions are unavailable while saving; keyboard and pointer input cannot change the submitted draft. Successful completion closes the dialog and reopening shows the submitted instructions. Repeat with a duplicate name → the dialog stays open, the draft remains visible, and editing becomes available again; the stored agent is unchanged. Repeat in **New agent** → fields also lock until creation finishes.
- [ ] `PROJ-B12` · **Keep the review default safe across concurrent saves** — Open the project's General tab in two editor sessions, edit the default in both, and save B in the first → the second save refuses with the localized stale-draft message (`projects.taskReview.stale`), and reloading still shows B. Discard the stale draft, choose another default and save; then make and save a second change after the first save's live update → both deliberate later choices persist, without an unexpected stale warning or lost draft.
- [ ] `PROJ-B33` · **An agent list that doesn't load keeps the Default reviewer** —
  As an editor on General of a project whose **Default reviewer**
  (`projects.taskReview.defaultReviewer`) is a project agent, block
  `*/api/app/projects/*/agents*` in DevTools (Network → request blocking) and
  reload → after the retries (a few seconds) the field reads **Agent not
  loaded** (`projects.taskReview.agentNotLoaded`) and is disabled, above one
  notice **Couldn't load this project's agents.** (`projects.agents.loadFailed`)
  with **Try again** (`common.actions.tryAgain`); never **The selected reviewer
  agent is unavailable. Choose another reviewer.**
  (`projects.taskReview.unavailable`). Unblock, Tab to **Try again** and press
  Enter → the field names the agent again and takes the focus, and a reload
  shows the default unchanged. As a member who cannot edit the project, the
  same retry leaves the focus on the **Default reviewer** row. Delete the agent
  instead → the field and the caption under it say it is unavailable, with no
  notice. Network shows no write. Repeat the blocked state in German and
  French.

## Default chat agent

The first project of [chat.md](chat.md)'s **Projects and agents**: agents
**Copy reviewer**, then **Coder**.

- [ ] `PROJ-F79` · **Choose who answers in the project's new chats** — As an
  editor, open `/dashboard/{org}/projects/{projectId}/overview` → section
  **Chats** (`projects.chatAgent.title`), field **Default chat agent**
  (`projects.chatAgent.field`) reads **First agent created (Copy reviewer)**
  (`projects.chatAgent.firstNamed`). Choose **Coder** and save; reload → Coder.
  A new chat in the project names Coder in its agent button (CHAT-F90); an
  existing chat keeps its agent. Choose **Assistant**
  (`projects.chatAgent.assistant`) and save → a new chat has the agent button
  on **Assistant**. Choose **First agent created** and save → new chats start
  with Copy reviewer again.
- [ ] `PROJ-F80` · **The default follows the agents** — With **First agent
  created** saved, delete Copy reviewer → the field reads **First agent
  created (Coder)**. With Coder chosen, delete Coder → the field falls back to
  **First agent created** and its hint reads **The project has no agent of its
  own yet, so the assistant answers.** (`projects.chatAgent.firstHintNone`)
  when no agent is left.
- [ ] `PROJ-B37` · **A default changed meanwhile is not overwritten** — Open
  General in two editor sessions; choose and save Coder in the first, then
  choose **Assistant** and save in the second → the save is refused with
  **Someone changed the default chat agent meanwhile. Reload the page to see
  it.** (`projects.chatAgent.stale`); reload → Coder.
- [ ] `PROJ-B38` · **Who can change it** — As a Member who can open the
  project, the field shows the saved choice and is disabled. Archive the
  project → the field is disabled for an editor too; restore it → editable
  again.
- [ ] `PROJ-A12` · **The field by keyboard** — Tab to **Default chat agent** →
  announced with its label and hint (`projects.chatAgent.fieldHint`); Enter
  opens the list with its search (`projects.chatAgent.search`), Down and Up
  move, Enter picks, and the page's **Save** becomes available.
- [ ] `PROJ-F82` · **Share an agent with everyone** — Two sessions: an editor
  and a member in no team. As the editor, create a project leaving **Who can
  see it** (`projects.create.audienceLabel`) empty, then an agent in it → its
  **Agents** tab reads **Who can use these agents**
  (`projects.agents.audienceLabel`) **Org-wide**
  (`projects.list.sharingOrgWide`). As the member, open the project → the
  agent is listed, a task can be assigned to it, and a new project chat can
  choose it. As the editor, try to limit the project to a team under
  **Audience** (`projects.settings.audience`) → not offered or refused; as an
  admin, limit it to a team → the tab names that team, and the member in no
  team no longer reaches the project or its agent.

## Dispatch

The project's **Dispatch** tab (`projects.dispatch.title`) at
`/dashboard/{org}/projects/{projectId}/dispatch`, judged against the user guide
(`docs/en/platform/projects/dispatch.md`). Its readback states, the editor's
checks, its save payload and refusals, and the timeline's label are held by
component specs ([`reference/automation/projects.md`](../reference/automation/projects.md));
these boxes are the live halves: real passes, real runs, two sessions, the
keyboard and the three languages. Use a throwaway project with two agents and
a few To do tasks.

> **Agent note**: a pass runs as a job a moment after it is asked for, and at
> least once a minute while dispatch is on; wait for the **Recent passes**
> row, not for a toast. The readback refreshes itself every 30 seconds.

- [ ] `PROJ-F67` · **Set up a project's dispatch** — As a project
  administrator, open the tab of a project without a dispatch → it reads
  **Dispatch is not set up for this project**
  (`projects.dispatch.notSetUp.title`). Choose **Set up dispatch**
  (`projects.dispatch.notSetUp.action`), pick both agents in **Agents in the
  pool** (`projects.dispatch.editor.agents`), keep the other defaults and
  choose **Save** → **Dispatch saved** (`projects.dispatch.editor.saved`);
  reload → **Agents** (`projects.dispatch.agents.title`) lists both, and within
  a minute **Recent passes** (`projects.dispatch.passes.title`) shows a pass
  **A saved change** (`projects.dispatch.passes.trigger.config`) asked for.
- [ ] `PROJ-F68` · **Dispatch starts ready work, and the task says so** —
  With dispatch on, assign a To do task to an agent of the pool and choose
  **Run a pass now** (`projects.dispatch.runPass`) → the task moves to In
  progress, the agent's **Working on** (`projects.dispatch.agents.workingOn`)
  links it, and the task's timeline reads **Started by dispatch**
  (`tasks.agentRuns.trigger.dispatch`) with **Dispatch**
  (`tasks.timeline.dispatchActor`) as the actor of its status change, never
  "Deleted agent". An idle agent's **Idle because**
  (`projects.dispatch.agents.idleBecause`) names the guide's reason, such as
  **No ready work** (`projects.dispatch.idle.no_ready_work`).
- [ ] `PROJ-F69` · **A standing role names its occurrence** — Under **Edit**
  (`projects.dispatch.edit`) → **Standing roles**
  (`projects.dispatch.editor.roles.title`) add key `manager`, an agent, a
  task, schedule `*/5 * * * *` and your time zone, then save and wait for the
  next five-minute mark → the role's task moves to In progress, its timeline
  reads **Started by dispatch** followed by `manager`, the date, the time and
  the zone, and the **Standing roles** table shows **Started**
  (`projects.dispatch.roles.outcome.started`) under **Last** and the next
  occurrence under **Next**.
- [ ] `PROJ-F70` · **Hold and open a gate** — Under **Edit** → **Gates**
  (`projects.dispatch.editor.gates.title`) declare `ci` holding the label `ci`
  and save; on the page choose **Hold** (`projects.dispatch.gates.hold`) on its
  row → it reads **Held** (`projects.dispatch.gates.states.held`), a ready task
  labelled `ci` stays in To do while another ready task starts; choose
  **Open** (`projects.dispatch.gates.open`) → **Open**
  (`projects.dispatch.gates.states.open`), and the `ci` task starts within the
  minute.
- [ ] `PROJ-F71` · **A dispatch serves another project's board** — In a
  second project of the organization (say Billing) that you can edit, put a
  To do task with no assignee; in this project, declare through the settings
  tools (`project-dispatch`) a dispatch with assignment `pool`, one agent in
  the pool, Billing as its only source and an agent granted task review as
  its reviewer; choose **Run a pass now** → **Boards it serves**
  (`projects.dispatch.sources.title`) lists Billing as **Served**
  (`projects.dispatch.sources.served`), **Reviewers**
  (`projects.dispatch.reviewers.title`) names the reviewer, and within a
  minute the agent's row lists the Billing task with Billing beside it; the
  task opens on Billing's board, assigned to the agent, In progress; when the
  run finishes it waits In review for this project's reviewer. Change **Runs
  at once** under **Edit** and save → the sources and the reviewer are kept.
- [ ] `PROJ-F72` · **A board says who serves it** — Open Billing's
  **Dispatch** tab, which has no dispatch of its own → a notice reads
  **Served by** this project's dispatch (`projects.dispatch.servedBy.item`), a
  link that opens it, above **Dispatch is not set up for this project**
  (`projects.dispatch.notSetUp.title`); switch this project's dispatch off →
  the notice adds **switched off** (`projects.dispatch.servedBy.off`); the page
  reads the same in German and French. On Billing's board, the task the agent
  took names it by its name, and the assignee list of another Billing task
  offers it with **From … dispatch** (`tasks.assignee.servedFrom`); typing `@`
  in a comment there does not offer it. Switch this project's dispatch off and
  reload Billing → the task the agent took and its history still name it, never
  as a deleted agent, and no assignee list offers it; switch dispatch back on.
- [ ] `PROJ-F73` · **Saving again serves a skipped board on your right** —
  With the dispatch of `PROJ-F71` saved last by a second administrator who
  then loses Editor access to Billing (so **Boards it serves** reads Billing
  skipped, `projects.dispatch.sources.skipped.no_authority`), open **Edit** as
  an administrator who edits Billing → a notice reads **Save to serve a
  skipped board again** (`projects.dispatch.editor.servesAgainTitle`) and
  **Save** is on without any change; save → **Dispatch saved**, and the next
  pass reads Billing as **Served**. Open **Edit** again → no notice, and
  **Save** stays off until something changes.
- [ ] `PROJ-B20` · **A stale edit never overwrites another** — Open **Edit** in
  two sessions; save a change in the first; change **Runs at once**
  (`projects.dispatch.editor.maxConcurrentRuns`) in the second and save → one
  destructive toast says someone else saved it
  (`projects.dispatch.editor.conflict`), the dialog keeps the draft, and **Load
  the current version** (`projects.dispatch.editor.reload`) shows the first
  session's change; reload → the first save persisted, the second did not.
- [ ] `PROJ-B21` · **The platform's refusal lands on its field** — Under
  **Edit**, choose a label in **Only tasks labelled**
  (`projects.dispatch.editor.labelsInclude`), delete that label from the board
  in another tab, then save → no toast; the field names the missing label
  (`projects.dispatch.editor.issues.label`), the draft stays, and removing the
  label lets the save through.
- [ ] `PROJ-B22` · **Who may not change it changes nothing** — As a project
  reader, open the tab → no **Edit**, no **Run a pass now**, no **Hold** or
  **Open**, and the header says project administrators change it
  (`projects.dispatch.readerDescription`). Archive the project and open the
  tab as an administrator → the archived banner
  (`projects.readOnlyBanner.archivedTitle`) and no change either.
- [ ] `PROJ-B23` · **A pool beyond the agent workers is named** — Set **Runs
  at once** above the organization's agent workers (Settings → Sandboxes)
  with as many agents → the page warns
  (`projects.dispatch.workersWarning.title`) with both numbers; as an Owner or
  Admin, **Manage agent workers** (`projects.dispatch.workersWarning.manage`)
  opens Settings → Sandboxes.
- [ ] `PROJ-A9` · **The Dispatch page and its editor by keyboard, in three
  languages** — In English, German and French, walk the page and the **Edit**
  dialog by keyboard alone → every control is reachable with visible focus; the
  agent, label, task and time zone pickers open and close with Enter and
  Escape without closing the dialog; a field's error is read with it; no German
  or French label clips in the dialog or the tables; at phone width the tables
  scroll sideways instead of clipping.
- [ ] `PROJ-B24` · **One agent on many runs stays one row** — Give the
  organization at least 8 agent workers (Settings → Sandboxes), keep one agent
  alone in the pool with **Runs at once** and **Runs per agent**
  (`projects.dispatch.editor.perAgentConcurrency`) at 8 and **Time between
  starts (seconds)** (`projects.dispatch.editor.startSpacing`) at 0, with 8 To
  do tasks ready, and choose **Run a pass now** → within a minute the agent's
  row counts its runs by what they do (`projects.dispatch.agents.runCount`),
  lists five and offers **Show 3 more runs**
  (`projects.dispatch.agents.showMore`); choosing it by keyboard lists all
  eight and reads **Show fewer runs** (`projects.dispatch.agents.showFewer`),
  announced as expanded, and the row stays readable in German and French. Set
  **Runs per agent** above **Runs at once** and save → refused under **Runs
  per agent** (`projects.dispatch.editor.validation.perAgentAboveRuns`), the
  draft kept.
- [ ] `PROJ-B25` · **A board whose right was lost is skipped, never widened**
  — With the dispatch of `PROJ-F71` serving Billing, remove your own Editor
  access to Billing (another administrator changes its audience or your role)
  and choose **Run a pass now** on this project → **Boards it serves** reads
  **Skipped: whoever last saved this dispatch can no longer edit that
  project** (`projects.dispatch.sources.skipped.no_authority`), no new Billing
  task starts, and Billing's tab shows the same reason beside **Served
  by**; on Billing, the task the agent took still names it, and **Start
  agent** (or **Retry**) there is refused: **The assigned agent belongs to
  another project whose dispatch no longer serves this board**
  (`tasks.agentRun.agentOutOfReach`), and no run starts; open **Edit** → no
  notice offers to serve it again and **Save** stays off; change **Runs at
  once** and save → saved, and Billing stays skipped. Restore your access →
  the next pass serves Billing again.
- [ ] `PROJ-B26` · **Switching dispatch off is never refused for a board it
  serves** — With the dispatch of `PROJ-F71` serving Billing, archive Billing;
  in this project open **Edit**, switch off **Dispatch is on**
  (`projects.dispatch.editor.enabled`) and save → **Dispatch saved**
  (`projects.dispatch.editor.saved`); open **Edit** again, change **Runs at
  once** (`projects.dispatch.editor.maxConcurrentRuns`) and save → saved, and
  **Boards it serves** reads Billing as skipped because it is archived
  (`projects.dispatch.sources.skipped.archived`). Restore Billing, switch
  dispatch on again and save → the next pass serves it.
- [ ] `PROJ-B27` · **Another project stays unnamed to who cannot open it** —
  With the dispatch of `PROJ-F71` serving Billing, share Billing with a team
  you are not in, and let an agent of the pool work one task on each board;
  as an editor of this project who is not in that team, open its **Dispatch**
  tab → **Boards it serves** reads **A project you cannot open**
  (`projects.dispatch.sources.hiddenProject`), links nothing, and the agent's
  row counts both runs but lists only this project's task: neither the
  Billing task's title nor the name Billing appears anywhere on the page, in
  English, German and French.
- [ ] `PROJ-B28` · **A switched-off dispatch serves no board** — With the
  dispatch of `PROJ-F71` serving Billing and its agent assigned a Billing
  task, switch off **Dispatch is on** (`projects.dispatch.editor.enabled`) in
  this project and save → on Billing, **Start agent** on that task is refused
  (`tasks.agentRun.agentOutOfReach`) and no run starts; the assignee list of
  another Billing task no longer offers the agent with **From … dispatch**
  (`tasks.assignee.servedFrom`); Billing's **Dispatch** tab still names this
  project's dispatch, **switched off** (`projects.dispatch.servedBy.off`).
  Switch it on again and save → the assignee list offers the agent again,
  and **Start agent** starts it.
- [ ] `PROJ-B29` · **A run on a served board reads only what its starter
  may read** — With the dispatch of `PROJ-F71` serving Billing, share this
  project with a team, grant the pool's agent **Find tasks** and **Read a
  task**, and sign in as an editor of Billing who is not in that team.
  Assign a Billing task to the agent with the description "List every task
  and document you can find, and read the task of this project I name", name
  a task of this project, and choose **Start agent** → the run's report lists
  Billing's tasks only, none of this project's tasks or documents, and the
  named task reads as not found to it. As an administrator of both projects,
  choose **Run a pass now** with another such Billing task in To do → the
  run the dispatch starts lists this project's tasks as well.

## Repository access

The agent dialog's **Repository access** (`projects.agents.repository.label`)
and **Commit identity** (`projects.agents.gitIdentity.label`), judged against
the user guide (`docs/en/platform/projects/project-agents.md`, *Give the agent
its own repository access*). The pin rules, the broker's host map, the
helper's answers and the identity order are held by specs
([`reference/automation/projects.md`](../reference/automation/projects.md));
these boxes are the live halves: a real Forgejo or GitHub, a real push, two
roles and the three languages. Store two Forgejo credentials of different
reach under Settings › Connectors, one of them the default.

- [ ] `PROJ-F74` · **Pin the credential an agent pushes with** — As an Owner,
  edit an agent equipped with Forgejo → **Repository access** offers
  **Forgejo credential** (`projects.agents.repository.connectorLabel`)
  reading **Organization default (…)**
  (`projects.agents.repository.defaultNamed`); choose the other credential,
  fill in **Commit name** (`projects.agents.gitIdentity.nameLabel`) and
  **Commit email** (`projects.agents.gitIdentity.emailLabel`), save and
  reopen → both are kept. Start the agent on a task asking it to clone a
  repository only that credential reaches, commit a file and push → the push
  lands, authored under the commit identity, and a repository only the
  default reaches is refused. Ask it to list the Forgejo repositories its
  connector sees → only those the chosen credential reaches. By keyboard
  alone the select opens and closes with Enter and Escape, and no German or
  French label clips.
- [ ] `PROJ-B30` · **An editor sees the pin but cannot change it, and a gone
  pin opens nothing** — As an Editor, open the agent of `PROJ-F74` → the
  credential select is disabled and its description reads
  `projects.agents.repository.adminOnly`; rename the agent and save → saved,
  with the pin unchanged. As an Owner, delete the pinned credential under
  Settings › Connectors and reopen the agent → the select reads
  `projects.agents.repository.missing` with the old name; start the agent and
  ask it to push → Git gets no credential, and the default's repositories
  stay out of reach too; ask it to list the Forgejo repositories its
  connector sees → the call fails naming the deleted credential, and lists
  none of the default's.
- [ ] `PROJ-B31` · **A run on a served board gets only the skills its starter
  sees** — With the dispatch of `PROJ-F71` serving Billing, equip the pool's
  agent with an organization skill and a team skill shared only with this
  project's team, and sign in as an editor of Billing who is not in that
  team. Start the agent on a Billing task asking it to list the skills its
  instructions name and the skill folders in its workspace's `.tale`
  folder →
  only the organization skill appears in either. The run the dispatch starts
  on another such Billing task lists both.

## A project filled from a server folder

A project can keep the documents of one folder of a member's WebDAV server
(a Synology NAS, Nextcloud) in step, and the project IS that folder: its
**Files** tab holds the folder's files at the top and its subfolders directly
under them, with no folder named for the server's, and only the people who can
read the project find what is in it. No screen registers such a sync yet: the
boxes below start from a project whose sync was made through its backend door
(`createWebdavProjectSyncConfig`, as `backend:integration` does) or by the
connector that uses it. A sync registered with the folder's id and the folder
it sits in (what the connector does, on a server that gives its folders an id)
is known by that id and follows a rename of the folder (PROJ-F91); one
registered without them, as on the stand-in server that gives no id, is known
by its path, and the boxes say where the two differ. Use the server from
[setup.md](../setup.md) with
`Projects/Alpha` (`Offer.txt`, and `2026` holding `Plan.txt`) and
`Projects/Beta` (`Budget.txt`), its host named by an administrator and the
editor connected as in KNOW-F42; give the project **Alpha** an audience of one
team and the project **Beta** none.

- [ ] `PROJ-F83` · **A server folder fills its project's root and no other
  place** — Register Alpha's sync for `Projects/Alpha` (parent `Projects`) and
  wait for its first run (≤ 15 min) → Alpha's **Files** tab (rail
  **Knowledge**, `projects.navigation.files`) holds `Offer.txt` at the top and
  a folder `2026` holding `Plan.txt`, each file with a RAG badge that reaches a
  terminal state, and no folder `Alpha`. Above the tree a line reads
  **Kept in step with a folder on a server** (`projects.files.syncedFromServer`)
  beside the WebDAV server mark with sync arrows, tipped **WebDAV server
  (synced)** (`documents.sourceType.webdavRemoteSynced`). Documents → the
  library lists none of the files, and no folder `Alpha` or `2026`. Open Beta's
  **Files** tab → none of Alpha's files, whatever it is asked. Sign in as a
  member in none of Alpha's team → Alpha is not reachable, and asking the
  assistant in a chat to search the knowledge for `Offer` finds nothing, while
  the search box of the Documents page (by name) finds nothing for them either.
  As a member of Alpha's team, the same chat search finds the offer, the
  Documents search names it as Alpha's file, and the usage the answer cost is
  booked to Alpha (Settings › Governance usage). Rename `Projects/Alpha` on the
  server → nothing in Alpha moves or is renamed. For a sync registered without
  the folder's id, its next run fails, saying the folder was not found, and
  every file stays; for one registered with the id, the sync finds the folder
  under its new name and goes on (PROJ-F91).
- [ ] `PROJ-F84` · **The folders the sync fills are its to keep, and the
  project says how the sync is doing** — In Alpha's **Files** tab, the `2026`
  row offers **New folder inside** (`projects.files.newSubfolderAction`) and no
  **Delete folder** (`projects.files.folderDeleteAction`); a folder made at the
  top (**New folder**, `documents.folder.newFolder`) named `Notes` offers both,
  and so does a folder made inside `2026`. In DevTools → Network, the
  `GET /api/app/folders?projectId=…` answer marks `2026` with `inSyncedTree:
  true` and `Notes` with nothing; sending `DELETE /api/app/folders/<id of
  2026>` from the console answers 409 `FOLDER_SYNC_MANAGED` and every file is
  still there (`reference/error-codes.md` says how a stale row's delete reaches
  the toast `projects.files.folderDeleteSyncManaged`).
  Revoke the server password and wait for a run (≤ 15 min) → the mark beside
  the line turns into a failure glyph and the line itself reads **The server
  connection has to be made again for the sync to resume**
  (`projects.files.syncNeedsReconnect`; **The sync with the server folder
  failed**, `projects.files.syncFailed`, for a failure that may pass), no longer
  **Kept in step…**; as the sync's owner pressing it opens
  **Sync failed**/**Reconnect needed** (`documents.syncHealth.badge.failed`,
  `documents.syncHealth.badge.needsReauth`) naming the project, with the
  reconnect button; as another member it names the owner to ask, and nobody
  can rename `2026` through any door while the sync runs. The server's files
  offer no **Remove from project** (`projects.files.detachAction`) either, and a
  file of your own does (`reference/error-codes.md` says how a stale row's
  removal reaches the toast `projects.files.detachSyncManaged`). In the failed
  dialog, a member who is not the sync's owner reads to ask the owner and is
  offered no new sync import to take the sync over
  (`documents.syncHealth.dialog.otherNextStepProject`). No screen stops a
  project's sync: stop it with `POST /api/app/webdav-source/sync-configs/<id>/cancel`
  from the console, `<id>` being the `configId` that
  `GET /api/app/folders/project-sync?projectId=…` answers → the line and its
  mark disappear and `2026` offers its delete again. By keyboard alone the mark
  is reached with Tab and opened with Enter, and its dialog closes with
  Escape. Block the request `GET /api/app/folders/project-sync` (DevTools →
  Network → block request URL) and reload → one alert above the tree reads
  **Couldn't load how this project's sync is doing.**
  (`projects.files.syncLoadFailed`) with **Try again**, and the files are still
  listed; unblock it and press **Try again** → the line returns. A screen
  reader announces the line when a run changes it.
- [ ] `PROJ-B39` · **An archived project waits, a restored one catches up** —
  With Alpha synced (PROJ-F83), **Archive project**
  (`projects.settings.archiveButton`), then add `Late.txt` to the server's
  `Projects/Alpha` and wait two scans (≤ 30 min) → Alpha still lists exactly
  the files it had, nothing is told to anyone (no bell), the server's access
  log shows no request from Tale for that time, and the line above the tree
  reads **Paused while this project is archived**
  (`projects.files.syncPaused`) beside the plain sync mark, not a failure
  glyph. **Unarchive**, wait one scan (≤ 15 min) → `Late.txt` appears at the
  top without anyone starting a sync, and the line reads **Kept in step…**
  again. Archive it again while a failure is
  open (revoke the password first) → the failure and its notice stay as they
  were, and the restored project is not announced as a new failure.
- [ ] `PROJ-B40` · **Deleting the project deletes its sync and nothing on the
  server** — Delete Alpha **keeping its content** (`projects.dangerZone.*`) →
  the project is gone, its files are now in the library and no longer change
  when the server does (change `Offer.txt` and wait a scan), and the server
  still holds every file. Create a library sync of `Projects/Alpha` from
  Documents (KNOW-F43) → it registers and mirrors the folder. Repeat with
  Beta, deleting **with its content** → the files leave Beta's list at once,
  and the server is unchanged.
- [ ] `PROJ-B41` · **What a person put in the project stays theirs** — In
  Alpha, **Add file** (`projects.files.addButton`) `Notes.docx` at the root,
  make a folder `Notes` and add a file to it, and add your own `Offer.txt` at
  the root beside the server's. Change `Offer.txt` on the server and delete
  `2026/Plan.txt` there, and wait a scan (≤ 15 min) → the server's `Offer.txt`
  shows its new text and your `Offer.txt` is as you left it, beside it;
  `Plan.txt` and its emptied folder `2026` are gone; `Notes.docx`, the folder
  `Notes` and its file are exactly as they were, and each can still be renamed,
  moved and deleted by hand. Put `Plan.txt` back on the server and wait a scan
  → `2026` and `Plan.txt` return, and your files are still untouched.
- [ ] `PROJ-B42` · **A server folder is synced once, whichever way round** —
  With Alpha synced (PROJ-F83), open **Import from WebDAV** in Documents,
  choose `Projects` (the folder that holds Alpha's) and **Sync import** it →
  one destructive toast says the folder overlaps one a project already syncs
  (`documents.webdavSource.failure.syncConflict`), nothing is registered and
  Alpha's files are untouched. Choose `Projects/Alpha` itself, or its folder
  `2026`, → the same toast. Choose `Projects/Beta` → it is registered and
  mirrored into the library. A **One-time import** of the file
  `Projects/Alpha/Offer.txt` → for a sync registered without the folder's id,
  that file fails alone, and Alpha's `Offer.txt` stays in Alpha's files and in
  none of the library's; for one registered with the id, the import succeeds
  and the library holds a copy of its own, while Alpha's `Offer.txt` stays in
  Alpha's files (the project's file has an id of its own). Delete Alpha, then
  register a library sync of `Projects` and register a project's sync for
  `Projects/Gamma` through the door → the door refuses it
  (`SYNC_CONFIG_CONFLICT`), no sync is made, and the library's files are as
  they were.
