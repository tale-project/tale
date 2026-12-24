---
title: Turn every folder of your NAS into a project
description: Make a project from each folder inside one NAS folder, named after it and filled with its own files, with an automation that follows renames and waits until the NAS is connected.
---

Tale can keep one project for each folder inside a folder of your NAS, as long as its WebDAV server gives every folder an id. A new folder becomes a project named after it, a renamed folder renames its project and keeps its files, and each project receives the files of its own folder and no other. The **Projects from folders** [template](/platform/automations/templates#folder-projects-sync-projects) does this on a schedule, every hour to start with. It only reads the NAS: the NAS decides the names, and nothing you do to a project in Tale changes a folder.

## Before you start {#before-you-start}

- You are an Owner, Admin or Developer, the roles that create automations.
- Tale can reach the NAS's WebDAV server. [Import from a WebDAV server or a Synology NAS](/platform/knowledge/webdav-import) covers the account and the address, and [Use a Synology NAS with Tale](/self-hosted/configuration/synology-nas) what an operator sets up first.
- The server gives every folder an id. [Which servers give folders an id](#folder-ids) says which do.
- One member connects the NAS. The automation reads the folders with that member's connection, and each project's sync runs under it too. Choose someone who stays, with an account that may read the folders and nothing more.
- That member has the Editor role or higher. When you open the projects to teams, they also belong to one of those teams, unless they are an Owner or Admin. Each project's sync runs with their rights and asks for them again at every run: a member who may not edit the projects stops the run before it makes one, and a sync whose member can no longer change its project stops too ([When the member leaves](#member-leaves)).
- No sync of the library or of another project holds the base folder, or a folder above it, such as the whole NAS. A server folder is synced once, so every folder of the base folder would be refused its own sync: the run stops before it makes a project and says so. Choose **Stop syncing** for that library sync, or choose another base folder; the files it brought in stay in the library. A project's own sync holds its folder for as long as the project exists, stopped or not.
- A person's own NAS connection is used only by automations that person, or an admin, has set up. Unless you are an Owner or Admin, you can name only yourself: the template refuses another member, and a trigger you save with another member, another base folder, other teams or another choice for a gone folder is refused too. A run is refused when the version that runs, an automation it calls or the last change to the trigger's input was saved by someone who is neither that member nor an Owner or Admin ([When the NAS is down, or a run fails](#failures)). The files of the NAS folders become readable by everyone who can open the projects, so choose the member and the folder with that in mind.

## Set it up {#set-up}

<Steps>

<Step title="Connect the NAS">

The member opens **Knowledge > Documents**, chooses **Upload documents > From a WebDAV server** and enters the address, user name and password, as [Connect the server](/platform/knowledge/webdav-import#connect-the-server) describes. Nothing has to be imported: the connection is all the automation needs. You can create the automation first; until the NAS is connected, it waits.

</Step>

<Step title="Use the template">

Open **Automations** and select **Create automation** › **From a template**. In the **Tasks** category, choose **Projects from folders**, then **Use this template**, and answer its questions:

| Question | What it decides |
| --- | --- |
| **Member whose NAS connection reads the folders** | The member from the first step. You can name them before they have connected the NAS. Unless you are an Owner or Admin, you can name only yourself. |
| **Base folder** | The NAS folder whose direct subfolders become projects, as a path below the connection's address, such as `/Clients`. The folders inside those subfolders do not count. No sync of the library or of another project may hold it, or a folder above it. Leave it empty to name it later. |
| **Open to these teams** | Who can open the projects it makes. Empty opens every new project to all members. To restrict new projects, name teams by their ID, one per line, as `GET /api/v1/teams` lists them, and make sure the member above belongs to one of them. A project's teams are set when it is made and no later run changes them. |
| **When a folder is gone** | **Keep the project and report it**, or **Archive the project**. |
| **When** | How often it runs, every hour to start with. |

![The questions of Projects from folders: its name, the member whose NAS connection reads the folders, the base folder /Clients, the teams left empty, Keep the project and report it for a folder that is gone, the schedule every hour, and Start it now checked, above Create automation.](/images/platform/automation-template-folder-projects-setup.webp)

</Step>

<Step title="Create it">

Leave **Start it now** on to deploy version 1 and turn the schedule on, or turn it off to keep a draft that you deploy from the [editor](/platform/automations/editor). Select **Create automation**. A started automation that is not set up yet only reports what it waits for, as [Until it is set up](#not-set-up) describes.

</Step>

<Step title="Name the base folder">

When you left **Base folder** empty, open the automation's **General** tab and change `baseFolder` in the trigger's [fixed input](/platform/automations/triggers#fixed-input), then save the trigger. This takes no new version: the next run reads the folder you name.

```json
{
  "member": "9c1f2a7e-4b3d-4a52-8e60-1d7c5b0a9f23",
  "baseFolder": "/Clients",
  "teamIds": [],
  "onFolderGone": "leave"
}
```

Name the member by user id alone, as above. A `user:` or `api-key:` in front of it names nobody, and the run fails with **The member isn't active in this organization**. To change anything in this input you must be that member, or an Owner or Admin: a trigger you save with another member, base folder, teams or choice for a gone folder is refused, and one you save as it is, or with only a new schedule, is not.

</Step>

<Step title="Check the first run">

Select **Run now** in the **Trigger** section and confirm with **Start run**, or wait for the schedule. **Run now** needs a deployed version. Open the run from the **Runs** tab: its output counts what the pass did and lists every folder. Then open [Projects](/platform/projects/overview) and look for one project per folder.

</Step>

</Steps>

## What one run does {#a-run}

A run reads the folders directly inside the base folder, in path order, at most 500, four at a time, and for at most five minutes. For each folder it does the following, and a folder that fails never stops the others.

- **Finds the folder's project by the id the server gives the folder**, never by its name or path. A folder without a project gets one, named after the folder. A name is trimmed first and cut at 80 characters with an ellipsis, because a project name holds no more. Marks that redraw the text beside them, such as a right-to-left override, are left out. A folder whose name draws nothing fails alone. So does one whose name is cut and whose kept part draws nothing, even when visible text follows it: its project would be named by invisible marks and an ellipsis. A scheduled run makes the project as the automation itself, not as a person.
- **Renames the project when the folder's name differs.** The NAS decides, in one direction: a rename on the NAS reaches the project at the next run, a name changed by hand in Tale is set back at the next run, and nothing in Tale ever renames a folder. A name that is already right writes nothing. The project keeps its files: its sync finds the folder under its new name by the folder's id, so no file is read again. The project's key, the short code in front of its task numbers, is made once and stays as the first name made it. [What a rename, a move or a new address does](#follows) lists the cases.
- **Gives the project one sync of its own folder.** The files of that folder appear directly in the project's **Knowledge** tab, with no folder named after the NAS folder, and only there: the library does not receive them. The app offers no way to delete them in the project, and a file deleted by other means, such as with an API key, is read again at the next run: remove files on the NAS. [How a sync works](/platform/knowledge/webdav-import#how-a-sync-works) says when they arrive.
- **Makes no project for a folder that a sync already holds.** When a sync of the library or of another project covers the folder, a folder inside it or one above it, the folder fails alone with the sentence that it is already synced, and no project is made for it: its own sync would be refused, and the project would stay empty. Stop that library sync, and the next run makes the project.
- **Leaves an archived project alone.** It is neither renamed nor synced, and its folder is reported as skipped. Restore the project to let the next run catch up.
- **Makes again a project you delete.** A project you delete while its folder is still on the NAS is made again at the next run, and its files fail to sync, at every run, until the deleted project's documents are gone. With the [delete dialog's box](#member-leaves) left unticked, they sit in the library and you delete them there. With it ticked, they are hidden at once, and only your organization's **Document retention** removes them for good: it is off until an admin turns it on. Meanwhile the project's **Knowledge** tab says how many files of the server folder could not be synced, and its warning icon shows which and why. Archive a project you no longer need instead of deleting it.

The run's output holds the result:

| Field | What it says |
| --- | --- |
| `configured` | `true`, or `false` while the automation is not set up yet; then `note` says what is missing. |
| `created`, `renamed`, `unchanged` | How many projects the pass made, renamed and left as they were. A project that already had its name and only gained its sync counts as left as it was. |
| `skipped` | Folders whose project is archived. |
| `failed` | Folders that failed. Their rows in `folders` say why, and the others went on. |
| `gone` | Projects whose folder the server no longer lists. |
| `truncated` | `true` when the list of folders is only a part of the base folder. Either it holds more than 500 folders, and those after the 500th, in path order, get no project, or the server cut its own answer, which a folder with very many entries, files included, can cause. Spread the folders over several base folders and use the template once for each. |
| `folders` | One row per folder: its `name`, `path` and `remoteId`, the `projectId`, and an `action`, one of `created`, `renamed`, `unchanged`, `skipped`, `failed` or `gone`. A failed row also holds an `error`. |

## What a rename, a move or a new address does {#follows}

The sync of each project knows its folder by the id the server gives it, never by its path or by the NAS's address. At the start of every run it asks the server whether the folder is still where it last saw it and, if it is not, looks for the id among the folders of the base folder. It never looks for a name. What each change on the NAS does:

| On the NAS | What the project and its sync do |
| --- | --- |
| A folder is renamed | The next run of the automation renames the project. The project's sync finds the folder under its new name at its next run and goes on: the files are the same documents, and none is read again. |
| Two folders swap names | Each project is renamed to its folder's new name and keeps its own files. No file changes projects. |
| A folder is moved out of the base folder, or deleted | The project's sync fails, and its message begins `No folder inside "/Clients" has the id of the folder this project syncs`, with your base folder in place of `/Clients`. The project's files stay, and the automation reports the project as `gone`. Archive the project to stop the sync trying: the sync of an archived project rests. |
| A folder is deleted and a new one takes its name | The new folder is another folder. It gets a project of its own, with a sync of its own, and the sync of the old project never takes it for its folder: the old project is reported as `gone` and its sync fails, as in the row above. |
| The base folder is renamed or moved | The run fails with **The base folder couldn't be read**, and the sync of every project fails and says that the base folder was not found. Name the new path in `baseFolder`, as [Set it up](#set-up) shows. The next run finds the same projects, and their syncs go on with the same files. |
| The NAS is reached at another address | Connect the NAS again from **Knowledge > Documents**, with the same member and the new address. The same projects are found, and their syncs read through the new address and keep their files. Library syncs made for the old address still fail until you connect that address again or start them anew. The ones the member made also still hold their folders, so stop them: until you do, the run makes no project for a folder they cover. A server that gives the base folder no id of its own is the exception: its projects are told apart by the address too, so a new address would give every folder a new project. The old projects keep their files, and their syncs still hold the folders, so the run makes no new project: each folder fails alone with the sentence that it is already synced, and the run fails with **No folder could be handled**. Connect the NAS under its old address again to have the old projects found. |
| Every file of a folder is moved out or deleted, and the folder stays | The project's sync fails at every run, and its message begins `The folder lists no files on the WebDAV server`, because a share that is not mounted for a while looks the same. The files stay in the project, and nothing removes them: Tale never deletes what a folder that lists empty held. Put files back, or archive the project to stop the sync trying; its files then stay as they are. |
| The NAS is restored, rebuilt or replaced and gives its folders new ids | Every folder looks like a new one: it gets a new project with a sync of its own, and its files are read again. The old projects keep their files, and their syncs fail at every run, as for a deleted folder. The automation reports them as `gone`, unless the id of the base folder changed too: then it no longer finds them and says nothing of them. Archive the old projects, or delete them once you no longer need their files. [Which servers give folders an id](#folder-ids) says what a server must keep. |

## When a folder is gone {#folder-gone}

A project whose folder the server no longer lists in the base folder is reported as `gone`, and by default left as it is. Choose **Archive the project** under **When a folder is gone** to archive it instead; its sync stops while it is archived. No project is ever deleted. A folder you move out of the base folder counts as gone, too. Only projects whose sync runs under this member's connection to this server count: a second NAS with a share of the same name, or what another member's account sees of the same server, never makes a project gone here.

Nothing is reported as gone from a listing that came back empty, was cut, by Tale at 500 folders or by the server, or lacks an id for a folder it lists. A NAS share that is not mounted for an hour reads like an empty folder, and it must not archive every project.

## When the member leaves, or is replaced {#member-leaves}

Every project's sync runs under the connection and the rights of the member you named, and a sync has no other owner. Nothing hands a project's sync to another member yet, so choose someone who stays. What happens when that member goes:

- **They leave the organization, are disabled, lose the role that adds files or leave the teams of the projects.** At its next run, the sync of each project fails with a sentence that says which. It reads nothing from the NAS and removes nothing. A run that is already going asks again every five minutes: once the member may not, it finishes the file it is on, starts no other, removes nothing and fails with the same sentence. An answer that arrives while the run is already removing what had left the folder lets that removal complete, and the next run is refused. The failure is told to no one who can no longer open the project; the first run that fails after the member may read the project again tells them. The projects keep their files, and each sync goes on by itself once the member may again. The automation's runs say **The member isn't active in this organization** or **The member can't sync these projects**, and five in a row switch its schedule off.
- **An [erasure request](/platform/admin/governance/data-subject-requests) for them runs.** It deletes the syncs that ran under their connection and every document they created, and the files those syncs brought in are among them: each project they filled loses all its files at once, with no notice, while the NAS still holds them. The projects stay, with their tasks, chats and agents, and with no sync. Keep that in mind when you choose the member.
- **You name another member in the trigger.** The member is part of each project's key, so the automation does not find the projects of the first member. While the first member's syncs still exist they hold their folders, archived projects included: each folder fails with the sentence that it is already synced, and the run fails with **No folder could be handled**. After an erasure, which deletes those syncs, the automation makes a new project for every folder, next to the empty ones.

To go on with another member, first delete the projects of the first one and only then name the new member in the trigger: the next run makes each project again and reads its files again. Only an Owner or an Admin can delete a project, so a Developer who set the automation up has to ask one. Archiving does not free a folder.

In the **Delete project** dialog, tick **Also delete attached files and project-shared chats** and type the project's name. Left unticked, the files are kept and move to the library, where every member of the organization can read them, including the files of a project that only some teams could open. The tick hides every file of the project at once, those people added to the project by hand included, and deletes your own chats in it. It removes the files for good only when your organization's **Document retention** is on: an admin turns it on in [Policies and limits](/platform/admin/governance/policies-and-limits), and it is off until then. The hidden files do not stand in the way of a project made for the new member, because the member is part of every file's id. Either way the project's tasks and agents are deleted, and its other chats stay as personal chats of the people who had them. [Project concepts](/platform/projects/concepts) and [Manage project files](/platform/projects/manage-files) say more about keeping and deleting a project's files.

## Until it is set up {#not-set-up}

The automation is set up when two things are true: the member has connected the NAS, and a base folder is named. Until then every run succeeds, changes nothing and says which of the two is missing, with `configured: false` and a sentence in `note`, such as **Not set up yet: no base folder is named, so there is nothing to read.** These runs never count toward the [pause of a schedule](/platform/automations/triggers#when-a-schedule-pauses-itself), so you can create the automation, even started, before the NAS is ready. It starts work at the first run after the last piece is in place.

A connection the NAS refused is not waiting. When the NAS no longer accepts the saved password, the run fails with **The WebDAV connection can't be used**, and five such runs in a row switch the schedule off. The member connects the NAS again from **Knowledge > Documents**; then turn the trigger back on and save it.

## Which servers give folders an id {#folder-ids}

Tale follows a folder through a rename by an id the server gives it. A server that gives none, gives some folders none, or gives two folders the same one is refused with **The server gives its folders no id**, and the run page says which. Nothing is written: without ids, a renamed folder would look like one folder gone and another one new. The same id lets the project's sync find its folder again after a rename ([what that covers](#follows)).

| Server | Gives folders an id |
| --- | --- |
| Nextcloud and ownCloud | Yes, as the folder's file id. |
| Tale's own WebDAV server, for example another Tale as the source | Yes. |
| Apache's WebDAV module (`mod_dav`) | No. |
| A Synology NAS with the WebDAV Server package | Not known. Synology documents no folder id for it, and we have not tested one. |

[Use a Synology NAS with Tale](/self-hosted/configuration/synology-nas#folder-id-check) shows how to ask your own server. Tale does not guess an id from a folder's path, and it cannot tell an id that changes when a folder is renamed from one that stays. On a server whose id changes with the name, the first rename gives the folder a second project, and the first project counts as gone. Run the rename check and the delete check before you rely on a server: the id must stay when a folder is renamed, and must differ when a folder is deleted and another of the same name is made. A server that hands an id out twice would fill the old project with the new folder's files.

To see what a server answers for a base folder, add the **Preview projects from folders** step to an automation of your own and run it. It lists the folders with the id the server gives each and the project each already has, and it changes nothing. Its `idSupport` says `provided` when every folder has an id of its own, and `none` otherwise.

## When the NAS is down, or a run fails {#failures}

A run fails before it makes or changes any project when its member, their rights or their connection cannot be used, when the person who started it may not change projects, when the server does not answer or gives its folders no id, when a sync holds the base folder, or when the base folder cannot be read, and after it only when every folder failed, so a bad folder never stops the rest. The run's page says why in these words, and a folder's own failure is in its row. Apart from a server that does not answer, each of these failures of a scheduled run counts toward the [pause of a schedule](/platform/automations/triggers#when-a-schedule-pauses-itself): five in a row switch the schedule off. Once you have fixed the cause, turn the trigger back on and save it.

| The run says | What to do |
| --- | --- |
| **The member isn't active in this organization** | Name an active member of the organization in the trigger's fixed input. |
| **The member can't sync these projects** | The member's role may not add files to the knowledge base, or they belong to none of the teams you named. Name a member with the Editor role or higher who belongs to one of the teams, or an Admin, or leave the teams empty. Nothing was made. |
| **This automation can't use that member's connection** | A person's own NAS connection is used only by automations that person, or an admin, has set up. The run's page names the member and says which of two causes refused it. **This run was started by someone who is neither the member nor an Owner or Admin**, such as a Developer who chose **Run now**: whoever starts a run chooses its input. Ask the member, or an Owner or Admin, to start it, or let the schedule run it; saving a new version does not help. **What the run reads was saved by someone else**: the version that runs, or an automation it calls, was last saved by someone else, or someone else last changed the member, base folder, teams or choice for a gone folder in the trigger. Ask the member, or an Owner or Admin, to save and deploy a new version of the automation and then save its trigger, or to create it again from the template. A version that is saved and not deployed changes nothing: the run reads the deployed one. The connection was not opened and nothing was made. |
| **A sync already holds the base folder** | A sync of the library or of another project covers the base folder or a folder above it. Stop that sync if it is the library's, or name another base folder: a project's own sync holds its folder for as long as the project exists. Nothing was made. |
| **Projects can't be changed by this run** | A run you started with **Run now** changes projects with your rights: start it as an Editor or higher, or let the schedule run it. |
| **The WebDAV connection can't be used** | The member connects the NAS again from **Knowledge > Documents**; your operator may have to admit the address first. |
| **The WebDAV server didn't answer** | Check that the NAS is on and reachable from Tale. The next scheduled run tries again, and this failure never counts toward the pause. |
| **The base folder couldn't be read** | Check that the folder exists, was not renamed, and that the connection's account may read it. |
| **The server gives its folders no id** | See [Which servers give folders an id](#folder-ids). The run page says whether the server gives no id, gave some folders one and others none, or gave two folders the same. |
| **No folder could be handled** | Every folder failed. Fix what the first one says, then run again. |

While the NAS is down, the syncs of the projects fail as any WebDAV sync does, and the projects keep the files they have. [When a sync stops working](/platform/knowledge/webdav-import#when-a-sync-stops-working) explains what each member sees.

A project's sync whose run reaches the six-hour limit is not failing: it stops after the file it is on, keeps what it read, shows no warning sign and is told to no one, and its next run goes on. A very large folder can take several runs to read in full. A restart of Tale stops a run the same way only while the file it is on, or its listing of the folder, ends within the 90 seconds a worker waits for its jobs by default (`SHUTDOWN_DRAIN_MS`). A restart during a longer listing or download cuts the run in the middle. The sync still shows no failure and is told to no one, but Tale treats the cut run as abandoned only 30 minutes after its last sign of life, and the sync goes on after that, about 30 to 45 minutes after the restart.

## Limits {#limits}

| Limit | Value |
| --- | --- |
| Folders handled in one run | 500, in path order |
| Folders handled at once | 4 |
| Time one run keeps starting folders | 5 minutes; a folder not reached is reported as failed and the next run goes on |
| Length of a project name | 80 characters |
| Size of the folder one project's sync reads | 20,000 files, 5,000 folders, 10 minutes of listing and 10,000 entries in one folder; a folder past any of them fails its sync at every run, and nothing is read. [How a sync works](/platform/knowledge/webdav-import#how-a-sync-works) says more about a folder too large to list |
| Depth of the folders one project's sync reads | 20 levels below the project's folder; deeper folders are left out, without a notice |
| Size of one file | 512 MiB; a larger file is refused before it is read |
| How often a project's sync runs | About every 15 minutes |
| Syncs one organization runs at once | 4; the others wait their turn |
| Time one run of a sync may take | 6 hours, then it stops after the file it is on and the next run goes on. A restart of Tale stops it the same way when the file, or the listing, ends within the 90 seconds a worker waits by default, and otherwise cuts it in the middle, so that the sync goes on about 30 to 45 minutes later. A stop is no failure and is told to no one |

### What it costs {#cost}

Each project's sync copies every file of its folder into Tale, extracts its text and indexes it, and each snapshot of your deployment archives the copy again. Naming `/` or a share of terabytes as the base folder copies all of it, so size the folder before you name it and start with a small test folder. A sync reads a file whole before it stores it: a 400 MB file raised the memory of a backend from about 0.4 GB to 1.7 GB while it was read, and an organization has up to four syncs reading at the same time, across all workers, while one worker runs at most `WORKER_CONCURRENCY` of them (five by default), so give the backend memory for the largest files your NAS shares hold. With 500 folders, 500 syncs run on every scan. And while the NAS is away, each project's sync fails on its own: after an hour each tells its owner, so 40 projects mean 40 notices in the bell and, for a member who keeps [Email me actionable alerts](/platform/member/preferences#notification-email) on, 40 e-mails, and none of them has a switch of its own. [Use a Synology NAS with Tale](/self-hosted/configuration/synology-nas) says more of what a NAS needs.
