# Projects — who can reach a project, and what its settings, agents and delete are held to

> **Prefix** `PROJ-` · **Suite** [`projects`](../../../tests/manual/suites/projects.md) · **Docs** [`projects/concepts`](../../../../../docs/en/platform/projects/concepts.md)

A project gathers tasks, files, agents and automations. It is open to the whole organization
or restricted to teams. These rules cover who can read and change a project, what a project
can be shared with, what an archived project refuses, the project's agents, and what deleting
a project does. Tasks have their own spec; files, the managed instructions written by a
deployment, and how the standard agent picks its model are not covered; see Not yet.

## Who can reach a project

| | A project open to the organization | A project restricted to teams |
| --- | --- | --- |
| An owner or admin | read and change | read and change, in any team or none |
| A developer or editor | read and change | read and change, when in one of its teams |
| A member | read | read, when in one of its teams |
| Anyone outside its teams | | nothing |

### PROJ-R1 · Owners and admins can read and change every project of their organization

Team membership does not matter for them.

- **Example**: A project is restricted to the Finance team. Ada, an admin who is in no team,
  opens it and changes its settings → both work.

### PROJ-R2 · A project restricted to teams is reached only by people in one of them

It makes no difference whether the team owns the project or the project was shared with it.
Someone in none of its teams can neither read nor change it. A disabled seat reaches nothing.

- **Example**: A project is restricted to Finance and shared with Legal. Noah, an editor in
  Legal, changes it → accepted. Mia, a member in neither team, opens it → refused.

### PROJ-R3 · Developers and editors can change a project they reach; members can only read

- **Example**: Mia is a member of the Finance team. She opens a Finance project → she can read
  it, and its settings are refused to her.

## Sharing and identity

### PROJ-R4 · A project can be restricted only to teams of its own organization

Creating a project for a team the organization does not have, or sharing one with such a team,
is refused (`PROJECT_SHARING_INVALID`), and nothing is saved. Naming a team twice counts once.

- **Example**: A request shares a project with the ID of a team from another organization →
  refused.

### PROJ-R29 · Only owners and admins change who can reach a project once it exists

Whoever creates a project chooses its audience: the whole organization, or some of its teams.
From then on only an owner or admin changes it; anyone else's change is refused
(`ROLE_FORBIDDEN`), and nothing is saved. A project's agents reach whoever reaches the
project: its audience is also who sees its agents, gives them tasks and chooses them in its
chats.

- **Example**: Noah, an editor, created a project for the Sales team with an agent in it. He
  tries to open the project to the whole organization → refused. Ada, an admin, opens it →
  every member now sees the project and can use its agent.

### PROJ-R5 · A project's key and its external ID are unique in the organization

The key is the short code in front of its task numbers. A key another project has is refused
(`PROJECT_KEY_TAKEN`), and so is an external ID another project carries
(`PROJECT_DUPLICATE_EXTERNAL_ID`). A project whose name yields no key is created without one.

- **Example**: A project with the key `OPS` exists. Noah creates another with the key `ops` →
  refused.

### PROJ-R31 · A key that begins like a folder's key is the platform's own

An external ID that begins with `webdav-folder:` is the key of a project that Projects from folders
keeps for one folder of a server, and only that automation makes a project under one. Creating a
project with such an ID, or re-keying a project to one, is refused
(`PROJECT_EXTERNAL_ITEM_ID_INVALID`), and nothing is saved: everyone who can read a project reads
its key, and the automation hands a folder's files to the project it finds by the folder's key. A
project that holds such a key may be asked for it again, or release it.

- **Example**: Noah, an editor, copies the key of the project "Acme AG" and changes its last digits
  to those the NAS will give its next folder, then creates a project under that key → refused. When
  the folder appears, the automation makes its project, open to the teams it was told.

### PROJ-R6 · Project instructions are held to one length limit, wherever they are written

Text over the limit is refused (`PROJECT_INSTRUCTIONS_TOO_LONG`), with a message that names
the limit, and is never cut.

- **Example**: Noah pastes instructions one character over the limit → refused.

## Archived projects

### PROJ-R7 · Nothing about an archived project can be changed until it is restored

Changing its settings, its external ID, its agents or its secrets is refused
(`PROJECT_ARCHIVED`), for the people who could change it otherwise too. It stays readable. A sync
that fills it from a server waits too: it reads nothing and writes nothing until the project is
restored.

- **Example**: The project Billing was archived. Ada, an admin, adds a secret to it → refused.
  She can still open the list of its secrets.
- **Example**: Billing keeps a NAS folder in sync. Mia archives it → the sync's next run is paused,
  and Billing's files stay as they were.

## Project agents

### PROJ-R8 · Two agents of a project cannot have the same name

Upper and lower case make no difference. Creating an agent under a name that is taken, or
renaming one to it, is refused (`PROJECT_AGENT_NAME_TAKEN`).

- **Example**: A project has an agent named Researcher. Noah adds one named `researcher` →
  refused.

### PROJ-R9 · An agent can be given only what its project and organization can use

A model the organization cannot call, a provider it has no credential for, and a skill or
other equipment the project cannot see are refused by name. So is a runtime that brings its
own credentials or that the platform does not know (`PROJECT_AGENT_HARNESS_INVALID`). A
model the organization serves but the model access of the person saving hides is refused as
`PROJECT_AGENT_MODEL_ACCESS_DENIED`, naming the model and the `model_access` policy; owners
and admins are held to it too. For skills and other equipment, only
what a save adds is checked: equipment an agent already had, and the project can no longer
see, does not block other changes.

- **Example**: Noah equips an agent with a skill shared with a team the project is not on →
  refused, with the skill's name.

### PROJ-R10 · A save made from an outdated copy of an agent is refused

A save can say which version of the agent it started from. When the agent changed in between,
it is refused (`PROJECT_AGENT_STALE`) with the current version. A save that names what is
already stored writes nothing.

- **Example**: Noah and Ada open the same agent. Ada saves first. Noah saves from the dialog he
  opened earlier → refused.

### PROJ-R11 · The standard agent cannot be edited; it follows the organization's policy

The standard agent is the one a project gets so that any member can hand it work. Saving
changes to it is refused (`PROJECT_AGENT_MANAGED`). A project gets none while the organization
has switched the standard agent off, and an archived project gets none.

- **Example**: Noah changes the model of a project's standard agent → refused.

### PROJ-R12 · Deleting an agent clears it from the tasks it was assigned to

The tasks stay and lose their assignee, in the same step as the delete, and the audit log
records how many. That holds on every board: its own project's, and the boards of other
projects its project's dispatch served, where each task's history says so in that project.

- **Example**: An agent is assigned to four tasks of its own project and one on another
  project's board its dispatch serves. Noah deletes the agent → all five tasks are
  unassigned.

### PROJ-R18 · An agent's mention handle is its name in plain letters, unique in its project

The handle is what a person types after `@` to find the agent: lowercase letters, digits and
single hyphens, with German umlauts and ß spelled out and other accents dropped, at most 48
characters before a suffix. When another agent of the project already holds it, or a person or
an automation of the organization answers to it, the agent gets the next free one: `-02`,
`-03` and on. A name with no letter or digit that can be spelled this way gives `agent`.

- **Example**: Mia adds an agent named "My Opus Agent #3" → it answers to `@my-opus-agent-3`.
  Noah then adds "My Opus Agent 3" → it answers to `@my-opus-agent-3-02`.

### PROJ-R19 · Renaming an agent gives it the handle of its new name

A rename that changes only upper and lower case or punctuation keeps the handle, and so does
every other save. The old handle is free for another agent. A mention names the agent itself,
so what was written about it shows its new name. An agent whose handle a person or an automation
of the organization comes to answer to later (a member joins, an automation is saved) moves on
the same way: it answers to the next free handle at once, the Agents tab and the API show that
one, and the project's next agent save stores it.

- **Example**: Mia renames the agent Research Bot to QA Bot → it answers to `@qa-bot`, and
  `@research-bot` is free for a new agent.
- **Example**: Ines's agent "Invoice checker" answers to `@invoice-checker`; Marco then saves
  an automation named `invoice-checker` → the agent answers to `@invoice-checker-02`.

## Chats with the project's agents

### PROJ-R26 · A project's new chats start with its default chat agent

The default is set on the project's **General** page: **First agent created** (the default),
one of the project's own agents, or **Assistant**. On **First agent created** it is the
project's oldest agent of its own, whichever that is when a chat starts; the standard agent
never counts. A project with no agent of its own starts its chats with the assistant. Existing
chats keep the agent they answer as.

- **Example**: Website relaunch has Copy reviewer (the oldest) and Coder, and its default is
  **First agent created** → Mia's new chat there answers as Copy reviewer. Noah sets **Coder**
  → her next new chat answers as Coder; the earlier one still answers as Copy reviewer.

### PROJ-R27 · Deleting an agent hands its chats back to the assistant

In the same step as the delete: every chat that answered as the agent answers as the assistant
from its next reply, and a project whose default chat agent was that agent goes back to
**First agent created**.

- **Example**: Website relaunch's default chat agent is Coder. Noah deletes Coder → new chats
  start with Copy reviewer, and Mia's chat with Coder answers as the assistant.

### PROJ-R28 · Only editors and admins set the default chat agent, from a current page

Members see it and cannot change it; nobody can while the project is archived. A save names
the choice the page read: when someone changed it in between, it is refused
(`PROJECT_CHAT_AGENT_STALE`) and the page reads it again. Choosing an agent that is not one of
the project's own is refused (`PROJECT_CHAT_AGENT_INVALID`).

- **Example**: Noah and Ada open Website relaunch's General page. Ada sets **Assistant**; Noah
  then saves **Coder** from his page → refused, and his page shows Ada's choice.

## Secrets

### PROJ-R13 · Only owners and admins can change a project's secrets

Being able to change the project is not enough: a developer, an editor and a member are
refused (`PROJECT_FORBIDDEN`).

- **Example**: Mia, a member who can read the project, adds a secret to it → refused.

## Repository access

An agent equipped with a connector that opens git remotes (GitHub, Forgejo) clones and pushes
with one of the organization's credentials for it: the one the agent pins by name, or the
connector's default. What a run is handed is the sandbox spec's (`SBX-R40` to `SBX-R42`).

### PROJ-R23 · An agent pins only a credential its organization holds for that connector

A pin the save adds or changes names a connector whose credential opens git remotes (GitHub,
Forgejo) and a credential of that connector, whatever the case of its name, and is stored under
the credential's own spelling; any other is refused by name
(`PROJECT_AGENT_CREDENTIAL_UNKNOWN`) and nothing is saved — it is never dropped, since a
dropped pin would hand the agent the connector's default. For the same reason a save that
leaves the pins out keeps them, and so does one that leaves the commit identity out; only an
explicit empty set (or no identity) clears them. A save keeps what it does not change: the
agent's dialog shows its pins and its commit identity as stored and sends them only when a
person changed them, so an edit of anything else keeps them, whoever saves. A declaration
(`project-agent`) must spell a pin as the credential's name is stored, or it is refused, naming
that spelling: a pin declared otherwise could never read back as declared. A pin kept exactly as
stored is not checked again, so an unrelated edit of an agent whose pinned credential was since
deleted goes through.

- **Example**: Ada pins Forgejo credential "client a" on the Client A Coder → it is stored as
  "Client A", the credential's name. She pins "Client Z", which nobody connected → refused,
  naming "Client Z". She pins a Slack credential → refused: Slack opens no git remotes.
- **Example**: A script reads the Client A Coder over the REST API without the new fields and
  saves it back with a new name → the agent keeps its pin on "Client A".
- **Example**: Ada opens the Client A Coder's dialog and changes only its instructions → saved,
  its pin on "Client A" and its commit identity as they were. Mia, an editor, does the same →
  saved too.

### PROJ-R24 · Only owners and admins can change which credential an agent acts as

Adding, changing and removing a pin are all refused to anyone else
(`PROJECT_AGENT_CREDENTIALS_FORBIDDEN`), as a change to the agent's secrets is: removing one
hands the agent the connector's default, which may reach more. An editor may save the agent's
other settings while its pins stay as they are, and may set its commit identity.

- **Example**: Mia, an editor, removes the Client A Coder's Forgejo pin → refused. She renames
  the agent and sets its commit name to "Client A Coder" → saved, the pin unchanged.

## Deleting a project

### PROJ-R14 · A project an automation is installed in cannot be deleted with its content

The delete is refused (`PROJECT_HAS_BOUND_AUTOMATIONS`) with the names of the automations,
before anything is removed. Remove the project from those automations first.

- **Example**: Two automations are installed in a project. Ada deletes the project and its
  content → refused, with both names.

### PROJ-R15 · A delete with content removes nothing when one record is protected

When any document of the project is kept as a record and has an approved version, the whole
delete is refused (`PROJECT_HAS_PROTECTED_RECORDS`) with the names of those documents, and
nothing is removed. A delete that keeps the content destroys nothing, so it is not held to
this.

- **Example**: A project holds an approved procedure, `SOP-7.pdf`. Ada deletes the project and
  its content → refused, with the document's name, and every document stays.

### PROJ-R16 · Deleting a project retires every task in it

Whether the content is deleted or kept, each task of the project is deleted the way a single
task is: its running agents are stopped and its reviews closed. Its agents go with it, so
their runs on other projects' boards its dispatch served stop too, and those tasks lose them
as assignee.

- **Example**: A project has a task whose agent is running. Ada deletes the project → the run
  is stopped and the task is gone.
- **Example**: Development's Coder works a Billing task its dispatch serves. Ada deletes
  Development → that run is stopped, and the Billing task stays, unassigned.

### PROJ-R30 · Deleting a project deletes its sync and leaves the server alone

A project's server sync goes with the project, in the same delete. Its documents follow the delete's
own mode: kept in the library, or removed with the content. Nothing on the server changes.

- **Example**: Ada deletes Alpha and keeps its content → the sync is gone, its files are in the
  library and no longer kept up to date, and the NAS is as it was.

## Managed tools

### PROJ-R17 · Managed tool configuration changes only an existing agent's tool grants

An editor who can edit the active project may reconcile a non-managed agent's
explicit tool set against its current configuration hash. Unknown tools and
stale hashes are refused. Equivalent sets are a no-op; a change advances the
agent revision and preserves its instructions, model, skills, connectors and
exact secret grants. Members may read the visible configuration but cannot
change it. Reads expose only the project and agent identity, tools and hash.

- **Example**: Ada adds independent review to an existing worker through its
  managed tools configuration → its other equipment and private secret grants
  remain unchanged; a concurrent stale full-agent save is refused.

## Managed models

### PROJ-R20 · Managed model changes preserve existing work and agent equipment

An editor of the active project may adopt an existing non-managed agent's
harness, model and explicit provider against their current hash. The same
model catalog and harness rules as the agent editor apply. Stale hashes and
unavailable serving choices are refused. An equal tuple changes no revision or
audit row. A change preserves all equipment and secret grants exactly and
invalidates stale full-agent saves. Queued and running work keeps its admitted
serving tuple; no run is restarted. Reads expose only identity, serving choices
and their hash, including an existing unpinned provider.

- **Example**: Ada changes a worker's provider and model while a task is queued
  → that task keeps its original provider and model; the next admission uses the
  new pair, and the worker's private secret grants remain unchanged.

## Managed projects and agents

A deployment's declaration may create a project and its agents under ids it chooses, or adopt
ones that exist, through the same writers as the app. Leaving a resource out of a declaration
never deletes it.

### PROJ-R21 · A declaration creates a project under the id it chooses, or changes that one

A declaration that may create a project names a stable UUID for it. Nothing holding that id, the
project is created there by someone who may create projects, with the labels every new project
gets and the key the declaration chooses; a project holding it in another organization is not
found. An existing project's name, description and teams change through their own writers, only
against the version its plan read; a field the declaration leaves out keeps what is stored.
Renaming it takes whoever may edit it; changing its teams takes an owner or admin, and teams the
declaration restates as they are change nothing.

- **Example**: The Fleet declaration names project `6f1c…3b11` with key `FLT` → the first apply
  creates it with the labels bug, feature and improvement; the next apply, after Ada renamed it
  "Fleet ops" by hand, renames it back to "Fleet".

### PROJ-R22 · A declared agent is created with the runtime and model its declaration names

An agent a declaration creates starts with the runtime and model of its declared `agent-model`,
and the instructions and tools its declaration names, so it never runs on anything else. A
secret it is granted must be one the organization holds; a missing one is refused, never
dropped. Afterwards the declaration changes only its name and equipment, keeping its runtime,
model, instructions and tools for their own declarations. The standard agent is never changed.

- **Example**: The Fleet declaration creates the Manager agent on `codex` with secret
  `GITHUB_TOKEN`, which the organization lacks → the apply stops at the agent and creates
  nothing for it; once the secret exists the agent is created on `codex`, granted it.

## Not yet

- **Tasks**: see the tasks spec.
- **Project files and folders**: see the folders spec; documents have their own domain.
- **Duplicating a project**, its icon and colour, and the limits on its name.
- **Managed instructions**: text a deployment writes into projects, agents and tasks
  (`managed-instructions.ts`).
- **How the standard agent chooses its runtime and model** (`standard-agent.ts`).
- **The secrets an agent is granted**: names that are not stored are dropped from a save, or
  refused when the caller asks for that (`PROJECT_AGENT_SECRET_UNKNOWN`).
- **Projects over the REST API** (`rest/v1-projects.ts`).
- **What a deleted project's sync leaves behind** (PROJ-R30): the sync row goes with the project's row
  by a foreign key, which the migration's own test and the real-Postgres check of a project's WebDAV
  sync hold (that check deletes the project row directly; no test runs the delete service over a
  real database). The files kept in the library keep their server identity and binding, so a new
  project of the same server folder meets them as documents outside the project until they are
  removed.
- **Undecided: should a project's key follow the name its server folder gives it?** The key is the
  short code in front of a project's task numbers (PROJ-R5). It is made once, when the project is
  made, from the name the project has then, and no door changes it afterwards. A project that
  Projects from folders keeps for a folder is renamed whenever the folder is (CONN-R37) and keeps
  its key, so when two folders swap names on the NAS the projects list shows the key `AA` beside
  `Beta GmbH` and `BG` beside `Acme AG`, each made from the name the project had first.
