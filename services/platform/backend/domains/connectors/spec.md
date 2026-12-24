# Connectors — whom a connector call acts for, and how an account gets connected

> **Prefix** `CONN-` · **Suite** [`connectors`](../../../tests/manual/suites/connectors.md) · **Docs** [`connectors/overview`](../../../../../docs/en/platform/connectors/overview.md)

A connector lets an agent or an automation act in an outside system: read a mailbox, file a
ticket, fetch issues. These rules cover whom such a call acts for, when it is refused, how an
account is connected by signing in at the outside system, what importing tasks through a
connector may write, where an agent's call runs, and which mailbox an Outlook credential
reaches. The catalog of connectors and what each
one can do are not covered; see Not yet.

## Whom a connector call acts for

### CONN-R1 · An agent's connector call acts for the person who started its run

For a run started over the API with a key, that is the member the start named. The call is
counted as theirs too, under the agent, as a connector call and never a model request
(`GOV-R15`).

- **Example**: Mia starts an agent on her task, and the agent reads a ticket through a
  connector → the call is made as Mia.

### CONN-R2 · A connector must be granted to the turn before anything else is looked at

A call to a connector the turn was not granted is refused first, whoever the caller is.

- **Example**: An agent's turn was granted the mail connector. It calls the ticketing
  connector → refused, without a check of who started the run.

### CONN-R3 · A call from a run nobody started is refused

A run that a schedule or another automation started has no person behind it. Its connector
calls are refused (`no_user_context`), and the refusal says how to start a run that acts for
a member.

- **Example**: A scheduled automation's agent calls a connector that acts for a person →
  refused, with the advice to start the run as a member.

### CONN-R4 · A call from a run that has ended is refused

This holds for a run that finished, failed or was cancelled, and for an earlier attempt of a
run that was restarted (`run_ended`). Nobody's membership is read for it.

- **Example**: A tool call arrives from a sandbox whose run was cancelled a minute ago →
  refused as `run_ended`.

### CONN-R5 · A call for someone who is no longer an active member is refused

When the person who started the run has left the organization, or their membership was
disabled, the run's connector calls are refused (`access_denied`).

- **Example**: Noah starts a long agent run and is removed from the organization while it
  works → the run's next connector call is refused.

### CONN-R6 · A request over the size limit is refused before it is read

(`PAYLOAD_TOO_LARGE`)

- **Example**: A sandbox sends a connector call with a body far over the limit → refused, and
  nothing is passed on to the outside system.

## Connecting an account

Some connectors are connected by signing in at the outside system and approving Tale's
access there. The person is sent to the outside system and comes back with an answer that
Tale turns into a stored credential.

### CONN-R7 · Only the person who started a connection can finish it

An answer that comes back in another person's session, or with no session, is refused
(`invalid_state`), and the attempt cannot be used again. A person who lost the right to
manage connectors while they were away is refused too (`forbidden`).

- **Example**: Ada starts connecting a mail account and sends the link she was redirected to
  to Noah. Noah opens it → refused, and Ada has to start again.

### CONN-R8 · Adding an account stores a new credential; reconnecting renews the one named

Adding a second account never renews the first: it is stored beside it under its own name.
Reconnecting renews exactly the credential it was started for, not the connector's default,
and keeps a paused credential paused. When that credential was deleted in the meantime, the
reconnect is refused (`credential_missing`) instead of landing on another one.

- **Example**: A connector has two accounts. Ada reconnects the second → the second is
  renewed, and the first, the default, is untouched.

### CONN-R9 · The answer from the outside system cannot choose which credential is written

Which credential a connection writes is fixed when the connection is started, by someone who
is allowed to manage connectors. Nothing in the returning request can change it.

- **Example**: Someone alters the returning address to name another credential → the
  credential that was fixed at the start is the one written.

### CONN-R10 · A Slack workspace has one credential, however often it is connected

Connecting a workspace that is already connected renews its credential, even when the person
chose to add an account. An added account that carries settings is refused there instead
(`invalid_settings`) and nothing is written: the workspace's credential keeps its own. A
second workspace gets a credential of its own, named after the workspace.

- **Example**: Ada connects the same Slack workspace a second time through **Add** → the
  existing credential is renewed, and no duplicate appears.

### CONN-R32 · A connection starts only from Tale's own pages

A link to start a connection that is opened from another website is refused
(`cross_site_start`) before anything is kept or the browser is sent to the outside system,
whatever account or settings it names; a reconnect link is refused the same way. Started from
Tale, from another domain of the same site, or from an address typed into the browser, it
goes ahead. The return from the outside system is never refused for coming from another site.

- **Example**: Noah may read the Inbox but not manage connectors. He sends Ada, an admin, a
  link that would connect the `hr@example.com` mailbox. Ada opens it from her mail → Tale
  refuses it and nothing is connected; to connect a mailbox, Ada uses **Connect** in her
  connector settings.

## Importing tasks

### CONN-R11 · An import of tasks writes only into the project of the run that does it

An automation that imports tasks from an outside system writes into the project its run
belongs to. A run of another project, and an import with no run, are refused
(`PROJECT_NOT_FOUND`). A run a member started imports within what that member can do
(`RBAC_FORBIDDEN` otherwise).

- **Example**: An automation in the project Support imports issues and names the project
  Billing as the target → refused.

### CONN-R12 · Importing the same items again keeps the progress made on them here

A task that was imported before is matched within its project, not duplicated. A repeat
leaves the task's status and its description as they are in Tale.

- **Example**: An issue was imported and Mia moved its task to Done. The import runs again →
  the task is still Done, and there is one task for the issue.

## Where a connector call runs

### CONN-R13 · An agent's connector call runs on the platform, never inside the agent's sandbox

The connector's code runs in the platform with the organization's credential, and the
sandbox gets back only the result. No process of the agent's sandbox is handed the
credential for the call.

- **Example**: Mia's agent searches the web through the Tavily connector → the search runs
  on the platform with the organization's Tavily key, and nothing in Mia's sandbox sees
  the key.

### CONN-R14 · An agent's connector calls are bounded on the platform

One sandbox session's agents have at most four connector calls running at once; a further
call is refused as busy and can be tried again. A call that outlives its time limit can no
longer reach the outside system, and an agent's call stores no files in the organization's
file store.

- **Example**: Mia's agent starts five Google Drive listings at once → four run and the
  fifth is refused as busy; a listing still paging after its minute is cut off at its next
  request, and a Gmail attachment the agent reads is not saved to the organization's files.

## Calling any HTTPS API

The HTTP connector lets an automation step call an outside API it has no connector for:
`http.get` reads and `http.send` writes, behind an approval like every write. A credential of
the connector holds the API's base URL and signs the call with a bearer token, an API key in a
header, or a user name and password.

### CONN-R15 · A call without a credential carries none, and reaches public HTTPS hosts only

A step that names no credential is never signed with the organization's default one. It may
call a public address over HTTPS, and never a private network address or a cloud metadata
address.

- **Example**: Ada's step reads `https://status.example.com/api` without a credential → the
  call goes out unsigned. Her step on `http://169.254.169.254/latest` is refused before any
  request leaves (`HTTP_BLOCKED_HOST`).

### CONN-R16 · A credentialed call stays under its credential's base URL, redirects included

A path is placed under the base URL; a full address must start with it, with the same scheme,
host and port. A redirect may not leave the base's host, and an answer whose redirects ended
outside the base is refused (`HTTP_OFF_ORIGIN`).

- **Example**: The credential Shop API holds `https://api.shop.example/v2`. Noah's step reads
  `/orders` → `https://api.shop.example/v2/orders`. His step on `/../admin` is refused before
  any request leaves.

### CONN-R17 · Only the credential signs an HTTP call, and nothing handed back carries it

A step may not set `Authorization`, `Cookie` or the API key header (`HTTP_HEADER_RESERVED`).
The answer keeps an allowlist of headers, and every value of the credential is replaced with
`[redacted]` wherever the answer or a failure would carry it.

- **Example**: An API echoes the request's bearer token in its body → the step's output and
  the run's record read `[redacted]` where the token was.

### CONN-R18 · An organization's HTTP calls are bounded

An organization's steps make at most 120 HTTP calls a minute across the deployment and 10 at
once in one server process; a call over the minute's budget is refused, and one over the
number at once waits for a slot as long as its own timeout allows (`HTTP_RATE_LIMITED`).

- **Example**: A step loops over 500 orders, calling the API for each → the 121st call within
  the minute fails, saying the organization made too many HTTP calls.

### CONN-R19 · A connector step acts as the credential it names

A step's `credential` names the stored credential by id or by name, whatever its case. A step
that names none acts as the organization's default credential for the connector — or, where
the connector's credential is optional, as none (`CONN-R15`).

- **Example**: Mia's automation has two GitHub credentials, Release bot and Triage bot. Her
  step names `release bot` → the call is made as Release bot.

## Searching the organization's knowledge

The Knowledge connector lets an automation step search the organization's documents and its
indexed web pages: `knowledge.search` returns the passages that match a query best, for a
later step to use. It changes nothing.

### CONN-R20 · A knowledge search searches as its automation run, and only as one

Which run a search belongs to comes from the call itself, never from the step's input. A call
that is not a step of an automation run — a person's, the system's — is refused before
anything is searched.

- **Example**: Ada's step searches for "refund window" in her automation's run → the search
  runs as that run. A call naming no run is refused (`CALLER_UNKNOWN`).

### CONN-R21 · A refused knowledge search says why

A search with no embedding model to use fails with `KNOWLEDGE_NOT_CONFIGURED`, one the
embedding provider refused or failed with `KNOWLEDGE_UNAVAILABLE`, and one a usage limit
refused with `BUDGET_EXCEEDED` — a refusal the run counts as a limit, not as a connector that
always fails.

- **Example**: The organization has no embedding model → Noah's run fails at its search step,
  saying knowledge search isn't set up and where an administrator chooses a model.

### CONN-R22 · A knowledge search reads what its run may read, and spends as the run

A run in a project reads that project's documents; a run of an automation bound to projects,
started for the whole organization, reads those projects'; an automation bound to none reads
only the documents every member shares. Never a team library the run is not given, and never
a conversation's uploads or mail. Embedding the query counts toward the limits that bind the
run, as an `llm` step's call does.

- **Example**: Mia's automation runs in the project Website relaunch → its search finds the
  project's files and the shared documents, and never a file of Customer onboarding portal.

## Creating tasks from an automation

The Tasks connector's `task.create` lets an automation step create a task in a project — from
an email, a form or a failed check — without an agent step.

### CONN-R23 · An automation step creates one task per execution, as the automation

The task is created in a project the automation is installed in (and only the run's own project,
for a run started in one), with the rights of the person who started the run, or of the
automation alone for a run a trigger started. It names the automation as its creator. Its id comes
from the execution's ledger key, so a retry of the same execution answers the task it already
made, and another execution — another item, another pass — makes another.

- **Example**: Ada's support automation runs for an email and creates "Reply to Ada about the
  refund" in Customer onboarding portal. The run is interrupted after the write and resumes → the
  step answers the same task, and the board shows one.

### CONN-R24 · A refused task creation says why, and writes nothing

A project the automation is not installed in, or another project than the run's own, fails the
step with `TASK_PROJECT_NOT_BOUND`; an assignee no member of the organization and no agent of the
project answers to, or one who may not work in the project, with `TASK_ASSIGNEE_UNKNOWN`. Nothing
the call began — a label it minted — stays written.

- **Example**: Noah's step assigns the task to `nobody@example.com` → the run fails at the step,
  saying the task's assignee isn't known and how to name one.

### CONN-R27 · A task listing reads only a project its run may read, and lists each task once

A `task.list` step lists a project's tasks, newest first and archived ones left out, narrowed to
the statuses it names and to the tasks created at or after one moment and before another, so two
windows that follow each other never list a task twice; at most 200 per call with `hasMore` when
more match. Asked for the oldest first, a listing with more to come also answers `next`, the place
behind its last task (its creation moment, then its id), and a listing handed that place as
`after` carries on behind it — so a window read call by call lists every task in it once, even
tasks created in the same millisecond. It reads a project as the run creates there: one its
automation is installed in, or any when it is installed in none, within the rights of the person
who started the run. Any other project fails the step with `TASK_PROJECT_NOT_BOUND`.

- **Example**: Noah's morning digest lists the To do tasks of Website relaunch created since
  yesterday → it gets them newest first; pointed at Customer onboarding portal, where it is not
  installed, the run fails at the step and says so.
- **Example**: A busy day leaves 130 new tasks and the digest lists 50 at a time, oldest first →
  each listing carries on behind the last task the one before it listed, and the three listings
  hold all 130, each once.

## Telling members from an automation

A `notify.member` step sends a message to members of the organization, as its automation run:
the run names the automation in the message's frame, and `run-starter` means the run's own
starter.

### CONN-R25 · A message step tells the members it names, and refuses anyone who is not one

Members are named by email (any case) or user id; someone named twice is told once.
`run-starter` is the person who started the run — a run a trigger started, or whose starter
left, has none, and the step lists it as skipped. Someone who switched off messages from
automations is skipped and listed. A recipient who is not a member — or whose membership is
disabled — fails the step with `NOTIFY_NOT_A_MEMBER`, and nobody is told: a message never
quietly misses someone it names.

- **Example**: The weekly report step names `ada@example.com` and `run-starter` on a schedule's
  run → Ada is told; `run-starter` is listed as skipped, because no person started the run.

### CONN-R26 · A message step sends once per execution, and a run sends a bounded number

A retry of the same execution tells nobody twice: it answers the members the first try reached.
One run sends at most 100 messages across its steps; a step that would pass that fails with
`NOTIFY_RUN_LIMIT` and sends none.

- **Example**: A step in a loop tells the account owner about each of 150 overdue invoices → the
  run stops at the step that would send the 101st message, and says to send one message to
  several members instead.

## Native task receipt metadata

### CONN-R28 · A task read names one requested run, and comment IDs come from their rows

`task.get` with `agentRunId` returns only that run’s identity, status and clocks when it belongs to the already read task, project and organization. A missing or foreign run is `agentRun: null`, never a different or latest run. Without the option, the original response stays unchanged. `task.list_comments` with `includeIds: true` adds native message IDs beside the existing trusted author metadata; text in a comment cannot supply its ID. Reads change no grants or admission rules.

- **Example**: A checkpoint claims a run from another task → the read returns null metadata; the checker keeps identity unknown instead of borrowing the latest run.

## Reaching a shared mailbox

An Outlook credential may name a mailbox to work in, such as a shared mailbox nobody signs in
to. The organization's own app can reach it signing in as itself, and a person who has Full
Access to it can reach it through their own sign-in.

### CONN-R29 · An Outlook credential naming a mailbox acts on it, whoever signed in

Every call it makes lists, reads, drafts and sends in that mailbox, and the mailbox's address
is the identity the Inbox, the composer and the mail sync use. The mailbox is named when the
credential is added and stays its own (`CCRED-R12`), so nothing the credential reads or sends
ever belongs to another mailbox. A credential that names none acts on the signed-in account's
own mailbox. An app that signs in as itself has no mailbox of its own, so its credential is
refused until it names one (`CREDENTIAL_CONFIG_REQUIRED`).

- **Example**: The organization's app is connected for `promotion@example.com` → the Inbox
  lists the mail that arrives there, and Lena's reply leaves from `promotion@example.com`.

### CONN-R30 · A refused call on a named mailbox says how that mailbox is granted

When Microsoft Graph denies access to the named mailbox, the refusal names the mailbox, the
Exchange application role the app needs for the action, scoped to the mailbox with RBAC for
Applications, and for a person Full Access (and Send As, to send). A mailbox Graph does not
know is refused as such, but only by a call on the mailbox itself: a message, attachment or
draft Graph no longer finds inside it keeps Graph's own not-found answer, which the mail sync
reads as gone. A throttled call still names Graph's wait.

- **Example**: The app was granted reading but not sending, and Ada's automation replies from
  `promotion@example.com` → the step fails, saying the app needs "Application Mail.Send" for
  that mailbox.

### CONN-R31 · Only a credential naming a mailbox asks for shared-mailbox permissions

A new Outlook connection that names no mailbox asks for the account's own mailbox only, so an
account that cannot grant shared-mailbox permissions can still connect. One that names a
mailbox beside **Connect** asks for them as well, and so does a reconnect of it. A mailbox of
blanks names none.

- **Example**: Lena enters the shared `support@example.com` beside **Connect** → the consent
  screen asks for access to mailboxes she can open, and the new credential works in
  `support@example.com` from its first call.

## Keeping projects in step with the folders of a NAS

The Projects from folders connector (`folder-projects`) lets one automation step keep the
organization's projects in step with the direct subfolders of one base folder on a WebDAV server
that gives its folders an id: `preview` lists the folders and the project each already has, and
`sync` makes and renames projects and gives each one the sync of its own folder. It reads the
folders with the WebDAV connection of the member the step names, which only that member, or an
owner or admin, may have an automation use (`CONN-R46`), and acts as the run it is a step of. A
`sync` that has nothing to read yet, because no base folder is named or its member has connected no
server, waits and succeeds instead of failing.

### CONN-R33 · A projects-from-folders step acts as its run, and only as one

Which run a step belongs to comes from the call itself, and so does the organization, never from
the step's input. A call that is not a step of an automation run is refused before anything is
opened (`CALLER_UNKNOWN`). A run a person started changes projects with that person's rights; a run
a schedule or another trigger started changes them as the automation alone, which records `system`
as the creator. A person who may not create projects fails the step
(`FOLDER_PROJECTS_NOT_ALLOWED`); so does a run that is gone, or whose person has left, with a
sentence that says there is nobody to act as.

- **Example**: Mia's hourly automation runs on its schedule → the projects it makes are made by the
  automation alone. Noah, a Member, starts the same automation by hand → the step fails and says a
  run he started may not change projects.

### CONN-R34 · The member a step names must be active, with a connection that works

The step reads the folders with the WebDAV connection of the member it names, who must be an
active member of this organization (`FOLDER_PROJECTS_MEMBER_UNKNOWN`) and is named by user id:
a connection is kept under that id alone, so a door's spelling of it (`user:` or `api-key:`
before the id) names nobody. A connection the server refused, one nobody can read, or an address
this deployment does not admit fails with `FOLDER_PROJECTS_NO_CONNECTION`, and a refused password
also asks the member to connect again. A refusal met only below the server's top folder is asked
of the top folder first, as the file source's own doors ask it: when the top folder takes the
password, the account lacks that folder's permission, the base folder cannot be listed, and the
connection is left alone. A member who has connected no server at all fails a `preview` the same
way, while a `sync` waits to be set up (`CONN-R44`). A server that does not answer fails with
`FOLDER_PROJECTS_SERVER_AWAY`, which a schedule does not count toward its pause, and a base folder
the server cannot list with `FOLDER_PROJECTS_LISTING_FAILED`. A failed listing changes nothing.

- **Example**: Ada changed her NAS password → the 06:00 pass fails with a sentence saying her
  connection must be made again, her Documents page asks her to connect again, and no project
  moved. Mia's password is right, but her account may not read `/Finance`, and the server answers
  that folder with a refusal of her password → the pass fails saying the account may lack
  permission for the folder, and her Documents page does not ask her to type a password again.

### CONN-R35 · Only the direct subfolders of a base folder inside the connection count

The base folder is read below the connection's address and spelled the way the server spells it:
every later call names it as the folders the server listed write their parent, which differs from
what a member typed when the server writes names in another Unicode form, so a folder's sync is
found again under the base folder it was made for. A path that leaves the connection (`..`, `.`, a
backslash), and a path that names nothing in a
`preview`, are refused as an input that does not fit, before anything is asked. A `sync` given no
path waits to be set up (`CONN-R44`). Only the folders directly in it count, never the folders
inside them.

- **Example**: Mia names `/Clients/../..` → the step fails as an input that does not fit. She
  names `/Clients` → each of its folders, and none of the folders inside them, is a candidate for a
  project.

### CONN-R36 · A folder is matched by the id its server gives it, never by its path

A folder's project is found by a key built from the member, the id the server gives the base
folder and the folder's own id (WDSRC-R33), so renaming the folder or the base folder keeps it the
same project, and so does reaching a server that gives the base folder an id at another address.
A folder moved into another base folder has another key there. The key holds no address, path or
name: everyone who may open a project reads it with the project, and no other door makes a project
under one (`PROJ-R31`), so a project found by a folder's key is the pass's own. A listing whose ids cannot all be
used is refused (`FOLDER_PROJECTS_NO_FOLDER_IDS`) and nothing is written, in the words of why: the
server gives its folders no id, gave some folders one and others none, or gave two folders the same
one. An id that is too long, or not plain text, to name a project by is read as none (`WDSRC-R27`),
so a server that gives one folder such an id is one that gave some folders an id and others none.
The preview still lists the folders and says so. Should a source of ids claim ids for a listing and
still lack one for a folder, repeat one, or give one no key can be made of, that folder alone fails,
in a sentence of its own, so a folder is never keyed by its path.

- **Example**: Ada's NAS gives its folders no id → `sync` changes nothing and says the server tells
  folders apart by their path alone, while `preview` still lists "Acme AG", without an id. Eli's
  server gives every folder an id but two folders the same one → `sync` changes nothing and says
  two folders share an id. Mia's server gives "Zed Ltd" an id of three hundred digits → it is read
  as no id, so `sync` changes nothing and says the server gave some folders an id and others none,
  while `preview` lists "Zed Ltd" without one.
- **Example**: Ada's NAS gives `/Clients` an id, and she reached it by its IP address when the pass
  first ran and reaches it by its host name now → the pass finds the project of "Acme AG" by its
  key and makes none again. Noah reads the same folders with his own connection → his projects are
  his own.
- **Example**: Noah, an editor, reads the key of "Acme AG" and tries to make a project under the key
  its server's next folder will have → refused (`PROJ-R31`), and when the folder appears the pass
  makes its project, open to the teams the step names.

### CONN-R37 · A folder's project is made when missing, and named after the folder

A folder without a project gets one named after the folder (composed, trimmed, cut at 80
characters with an ellipsis, and without the marks that redraw the text beside them, so a name
cannot pass for another one in a list), open to every member or to the teams the step names, made
by the run's principal. A folder whose name draws nothing once cleaned fails alone, and so does one
whose name draws nothing in the part the cut keeps, even when visible text follows: a project named
by invisible marks and an ellipsis would be a blank row in every list. The teams are set when a
project is made and never changed by a later pass. A project named otherwise is renamed
to the folder's name at the next pass, so a name changed by hand is reset and a rename on the
server is followed; a name already right writes nothing. Running the step again changes nothing
more.

- **Example**: Ada renames the NAS folder "Acme AG" to "Acme Holding AG" → at the next pass the
  project "Acme AG" is renamed, not made again. A colleague who renamed the project by hand finds
  the folder's name back.
- **Example**: A folder on Ada's NAS is named with 79 zero-width joiners followed by `Invoices` →
  the pass makes no project for it, that folder fails alone, and the other folders get theirs.

### CONN-R38 · Each project gets one sync of its folder, and a sync elsewhere is reported

Each project that is made, renamed or already right gets one sync of its own folder, under the
member's connection, and a project that has one keeps it. A project whose sync points at another
folder is reported as failed, with where it points, and left as it is: moving a sync is a person's
decision.

- **Example**: Lena's project "Acme AG" has a sync pointing at `/Clients/Acme (old)` → the pass
  reports that folder as failed and names the old path, and leaves the sync where it is.

### CONN-R39 · A project whose folder is gone is reported, and archived only when asked

A project bound to the base folder whose folder id the listing no longer holds is reported as gone.
It is archived only when the step says `archive`, and no project is ever deleted. A listing that
failed, came back empty, was cut at 500 folders or by the server, or lacks an id for a folder it
lists says nothing about what is gone, so nothing is. Only a project with a sync of this member's
own connection under the base folder, and the key this listing gives the folder of that sync, counts
as bound to it: a base folder's path is a path on some server, and what another account sees of it
is its own.

- **Example**: Noah's step archives gone folders, and a NAS share is unmounted for an hour → the
  listing is empty and no project is archived. Later "Beta GmbH" is deleted for good → its project
  is archived at the next pass. The Geneva NAS has a `/Clients` share too, and its projects are
  not archived when the Zurich NAS's step runs.

### CONN-R40 · One folder's failure never stops the others

Folders are handled four at a time, at most 500 for a step (the rest are reported as cut, and so
is a listing the server itself cut), and for at most five minutes, after which each folder not yet
reached is reported failed. A folder that fails is reported with a sentence and the pass goes on.
The step fails only when the listing fails or every folder failed
(`FOLDER_PROJECTS_ALL_FAILED`).

- **Example**: One of Mia's 40 folders names a team that no longer exists → that folder is reported
  failed with the reason, the other 39 are made, and the step succeeds.

### CONN-R41 · Another organization's projects are never read or changed

Projects, keys and syncs are looked up and changed only in the call's organization, so two
organizations whose servers give a folder the same id keep separate projects. A key that a project
holds but the lookup cannot match to the folder fails that folder, not the pass.

- **Example**: Ada's NAS and Eli's NAS both give a folder the id `oc-fileid:1001` → each
  organization's pass finds and renames only its own project for it.
- **Example**: Mia belongs to two organizations and connects the same NAS in both → each pass makes
  the projects of its own organization under the same keys, and neither touches the other's.

### CONN-R42 · An archived project is neither renamed nor synced

A folder whose project is archived is reported as skipped: the project keeps its name and gets no
sync, until a person restores it.

- **Example**: Mia archives "Beta GmbH" → the next pass reports that folder as skipped, and the
  project is not renamed or synced.

### CONN-R43 · The connector is the platform's own, and no agent is offered it

It has nothing to connect, is not among the connectors an agent can be equipped with, and its
changing step is not one an agent's bridge runs. Its write needs no approval, as the writes of the
platform's own connectors do.

- **Example**: Noah equips an agent in a project → Projects from folders is not among the
  connectors offered, and an agent that names its sync is told that changes are not available to
  it.

### CONN-R44 · A sync with nothing to read yet waits, and succeeds

A `sync` whose base folder is blank, or whose member has connected no WebDAV server (never, or
disconnected on purpose), reads nothing, writes nothing and succeeds. Its answer says
`configured: false` and one sentence for what it waits for, with no folder and every count at
zero, so an automation installed before its server is connected is never counted as failing and
never paused. A call that is no step of a run, and an input that does not fit, are still refused.
A connection the server refused, a server that is away and a base folder that cannot be read are
not waiting: they fail as before. A `sync` that does run says `configured: true`.

- **Example**: Ada installs the hourly automation for Mia, who has not connected her NAS, and
  leaves the base folder empty → every run succeeds and says no base folder is named. Ada names
  `/Clients` before Mia connects the NAS → the runs say the member has not connected a server.
  Mia connects it → the next run makes the projects. Later Mia changes her NAS password → the
  runs fail and say her connection must be made again.

### CONN-R45 · The member a step names must be able to edit the projects it makes

Each project's sync is made under the member's connection and with the member's rights, and the
platform refuses it unless the member's role may add files to the knowledge base and they may edit
the project: an owner or an admin always may, anyone else only for a project open to every member
or to a team they belong to. Before anything is made, a `sync` asks whether the member's rights
reach the projects it would make, for the teams it names, and fails if they do not
(`FOLDER_PROJECTS_MEMBER_CANNOT_SYNC`), saying whether the role or the teams are the cause. A
`preview` writes nothing and asks nothing.

- **Example**: Noah opens the projects to the team Sales and names Lena, an Editor who is not in
  Sales → the step fails before a project is made and says Lena belongs to none of the teams.
  Noah names himself, an Admin → every project is made.

### CONN-R46 · A member's own connection is used only by a run that member, or an admin, set up

A person's own NAS connection is used only by automations that person, or an admin, has set up.
Before a step opens a member's WebDAV connection the run must be one the member, or an owner or
admin, set up: the version that runs was saved by one of them, and a person who started the run,
which chooses its input, is one of them too. A step that sits in a subautomation, a document the
version that runs calls by name, answers for that document as well, and for each one between: every
version the run walked to the step was saved by one of them, since the document that holds the step
and the one that names the member are not always the one that runs. A run a trigger started with a
member in its input has that member from the trigger's fixed input, so the person the trigger
remembers as having named that member (`AUTO-R81`) must be one of them as well, whatever order the
versions were saved and put live in, and the trigger must still hold the input they named the member
with: a base folder, teams or member changed since by someone else, or by a write that remembers
nothing, lend nothing, and neither does a trigger that now names another member than the run was
started with. A member the run's input does not name came from the version's own document, which its
author answers for. A
version, or a person remembered, nobody can be named for (a platform's write, a person who left the
organization or whose seat is disabled, a trigger saved before anyone was remembered, a trigger that
is gone), a run the project's dispatch started and a run with no starter lend nothing. The step
fails (`FOLDER_PROJECTS_CONNECTION_NOT_THEIRS`) before the connection is read, a `preview` as well
as a `sync`, so no server is asked and nothing is made. The failure names the member as the
organization does, by name and only without one by the id the step was given, and says which of two
causes refused it, since each has its own remedy: the run was started by someone who is neither the
member nor an owner or admin, so the member or an admin has to start it, or a schedule; or what it
reads was saved by someone else, so the member or an admin saves the automation, and then its
trigger, again.

- **Example**: Lena, an Admin, set up the hourly pass for Mia → the runs read Mia's NAS. Noah, a
  Developer, saves and deploys a new version of it → the next run fails and says Mia's connection is
  used only by an automation Mia or an admin set up, and nothing is made, until Lena or Mia saves and
  deploys a version; a version Noah saves and does not deploy changes nothing, since the run reads
  the deployed one. Noah starts the automation by hand and names Mia → it fails the same way. He tries to change only
  the base folder in its trigger → the save is refused, and the runs still read the folder Lena
  named.
- **Example**: Noah, a Developer, selects Run now on Lena's pass for Mia → the run fails and says Mia
  Meier's connection is used only by a run Mia or an admin started, and to ask Mia or an admin to
  start it, or to let the schedule run it; nothing is made. Mia selects Run now → it reads her NAS.
- **Example**: Lena, an Admin, set up the hourly "nightly" for Mia, and it calls "shared-sync", which
  holds the step. Noah, a Developer, saves a new version of "shared-sync" and puts it live → the next
  run of "nightly" fails and says Mia's connection is used only by an automation Mia or an admin set
  up, though Lena saved "nightly"; no server is asked and nothing is made.
- **Example**: Noah saves a version of Lena's pass with no such step and puts it live, names Ivy in
  its trigger, and puts Lena's first version live again → the next run fails and says Ivy's
  connection is used only by an automation Ivy or an admin set up, though Lena saved the version
  that runs, because Noah named Ivy. Lena names Mia in the trigger again → the same version reads
  Mia's NAS.

### CONN-R47 · A sync that holds the base folder stops the pass before anything is made

The sync of a project's folder is refused for a server folder at, inside or above one the library
or another project already syncs (`WDSRC-R23`). Before the first project is made, a `sync` asks once
whether a sync of the organization holds the base folder or a folder above it on the server it read.
When one does, the whole pass fails in the sync door's own sentence
(`FOLDER_PROJECTS_BASE_FOLDER_SYNCED`) and says to stop that sync, if it is the library's, or to name
another base folder, instead of making a project for every folder and leaving each without its
files. The syncs below the base folder, the projects' own, do not count, and neither does a library
sync that was stopped; a library sync the member made for another address of the server does
(`WDSRC-R23`). A base folder with no folder in it, a `preview` and a server that gives no ids ask
nothing.

- **Example**: Noah syncs `/` into the library, and Mia's pass names `/Clients` → the pass fails at
  once, saying a folder above is already synced, and makes no project. Noah stops the library sync →
  the next pass makes the projects, and the files his sync brought in stay in the library.
- **Example**: Mia's library sync of `/Clients` was made for the NAS's LAN address and fails since she
  connected it under its host name; her pass names `/Clients` → the pass fails at once and makes no
  project, until she stops that sync.

### CONN-R48 · A folder whose own sync would be refused gets no project

Before a project is made for a folder that has none, a `sync` asks the file source's own read
(`WDSRC-R23`), with the id the server gives the folder, whether a sync of the organization, the
library's or another project's, holds that folder, a folder inside it or one above it. When one
does, that folder fails alone in the sync door's own sentence and no project is made for it, so none
is left without its files; the other folders go on. A folder that has its project is not asked: its
sync is made once and the door answers it itself. A folder made again under the name of a gone one
is not held by the sync of the folder that was there, because the server gives it another id
(`WDSRC-R23`): it gets a project and a sync of its own. `CONN-R47` asks the same read once for the
base folder and what is above it, so a base folder held as a whole is one refusal and not a failed
row for each folder.

- **Example**: Noah syncs `/Clients/Beta GmbH` into the library, and Mia's pass reads "Acme AG" and
  "Beta GmbH" → "Acme AG" gets its project and sync, and "Beta GmbH" fails and says the folder is
  already synced, with no project made. Noah stops the library sync → the next pass makes it.
- **Example**: Ada's step used to name Mia and now names Lena, and Mia's projects still have their
  syncs on the folders → every folder fails alone in that sentence, no project of Lena's is made, and
  the pass fails because every folder failed.
- **Example**: Noah deletes `Beta GmbH` on the NAS and makes another folder of that name, to which
  the server gives another id → the sync of the old project, which last saw its folder under that
  name, does not hold the new folder: Mia's pass makes a second project `Beta GmbH` with a sync of
  its own and reports the first one as gone.

## Not yet

- **The catalog of connectors**, what each can do, and which need an approval before they
  write: see the approvals spec for the approval itself.
- **A connector's credentials**: see the connector credentials spec.
- **The app registration a deployment uses** for a sign-in at the outside system
  (`oauth-apps.ts`), and reusing the one for enterprise sign-in (`sso-reuse.ts`).
- **Documents a connector reads and writes** (`document-store.ts`, `document-listing.ts`,
  `blob-sink.ts`), and events Slack sends (`slack-events.ts`).
- **The size of the limit** in `CONN-R6`.
- **Projects from folders: the files a project holds.** What fills a project from its folder
  (reading, mirroring, pruning, a renamed folder followed by its id) is the WebDAV file source's.
- **Projects from folders: what only a real database shows** (a project's unique key, the
  transactions of a create and a rename, the sync made for a project) is held by the integration
  lane `checkProjectsFromFolders`; the tests of the rules above run over doubles of the platform's
  services.
- **Undecided: should an admin who names the member of a developer's automation be enough?** Today
  a run asks both who saved the version that runs and who named the member in the trigger
  (`CONN-R46`), so an admin who names Mia in the trigger of an automation a developer saved finds
  its runs refused until an admin saves and deploys a version of it too. The other reading lets the
  person who named the member answer for it alone.
- **Undecided: should the guard follow a member named some other way?** It reads the trigger input's
  `member`, the key the template uses, and a step of Projects from folders in a document's own
  nodes. A run is asked at its step all the same, so an automation that calls such an automation
  through a `subautomation` step answers for the one who named the member in its own trigger, the
  version that runs and each subautomation it walks to the step, but its trigger's save asks nothing.
  One that keeps the member under another key is asked only who saved its versions.
- **Undecided: should the save of a version that names a member in a step refuse it at once?** Today
  a version that writes a member into its step is refused only when it runs (`CONN-R46`); the other
  reading refuses it at the save, as the trigger's save does.
- **Undecided: should a member be able to allow automations to use their connection?** Today only the
  member, or an owner or admin, may have an automation use it; the other reading is a switch on the
  connection that lets whoever creates an automation name the member.
- **Undecided: should a step that names another member keep the projects the first one made?** A
  project's key holds the member, so naming another member (the first one left, or the automation
  went to someone else) finds a project for no folder. The first member's projects stay as they are,
  each with its sync under the first member's connection, and that sync holds the folder, so none of
  the new member's projects can be made (`CONN-R48`) and every pass fails until the first projects
  are gone; the other reading leaves the member out of the key, so the projects follow the folders
  whichever member's connection reads them.
- **Undecided: should a sync made for an existing project count as work?** Today a folder's count
  says what happened to its project's name (made, renamed, left as it was), so a pass that only made
  the syncs of projects whose syncs failed before reports them as left as they were.
- **Undecided: should a member who disconnected their server on purpose make a `sync` fail?**
  Today it waits to be set up, as for a member who never connected one, because the platform reads
  both as not connected; the other reading fails it with the connection's words, and an hourly
  schedule then pauses itself after five runs until somebody saves its trigger.
- **Undecided: should a folder moved to another base folder count as gone?** Today a folder the
  base folder's listing no longer holds is gone from it, wherever it went, so a step that archives
  gone folders archives the project of a folder moved into a base folder another step manages; the
  other reading looks the folder's id up elsewhere first, which needs a server that can find a
  folder by its id outside one parent.
