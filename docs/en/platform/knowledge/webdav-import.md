---
title: Import from a WebDAV server or a Synology NAS
description: Connect a WebDAV server such as a Synology NAS, import its files once or keep a folder in sync, and recover when a connection stops working.
---

Tale can read the files of a WebDAV server of your own, typically a Synology NAS, and bring them into **Knowledge > Documents**. You import them once, or keep a folder in sync so that new and changed files follow. Tale only reads: it lists folders and downloads files, and never writes, renames or deletes anything on the server. Editors and higher roles can import from a server.

## Before you start

- A WebDAV server that Tale can reach. On a Synology NAS, install and enable the **WebDAV Server** package and note its HTTPS port, 5006 by default.
- An account on that server for Tale alone, one that can read only the folders you want to import or sync. Synology lists WebDAV Server among the services that do not support two-factor authentication, so give the account a long random password and read access only.
- Your administrator's approval when the server is on a private network, such as a NAS at `192.168.1.20`, or is reached over plain `http://`. A server on the public internet over `https://` needs none.

Whoever runs the NAS or Tale finds the setup in [Use a Synology NAS with Tale](/self-hosted/configuration/synology-nas).

## Connect the server

<Steps>

<Step title="Open the import">

Open **Knowledge > Documents** and the folder where the files should go, then choose **Upload documents > From a WebDAV server**. The first time, the dialog is titled **Connect a WebDAV server**.

</Step>

<Step title="Enter the address and the account">

Fill in **Server address**, **Username** and **Password**. The address is `https://` followed by the host name and the port, for example `https://nas.example.com:5006`; leave the username and password out of it. On a Synology NAS, use the port of the WebDAV Server package, not the DSM page.

</Step>

<Step title="Choose Connect">

Tale asks the server for its top folder with those details before it saves anything. A wrong password, an address that is no WebDAV server or a certificate Tale cannot verify stores nothing, and the dialog says what to fix.

</Step>

</Steps>

Tale stores the password encrypted and never shows it again. Afterwards the dialog reads **Connected as** and your account, with **Change connection** and **Disconnect** beside it. The connection is yours: each member connects with their own account, and you have one connection at a time.

### If Tale cannot connect

A refusal appears under the field it blames, the address or the password, and anything else above the fields. What you typed stays for the next try.

| Tale says | What to do |
| --- | --- |
| "That isn't a valid server address." | Use `https://` followed by the host name, for example `https://nas.example.com:5006`, and leave the username and password out of it. |
| "This Tale installation doesn't allow that address." | A server on a private network, and a plain `http://` address, needs your administrator's approval. Ask your administrator; [Admit the NAS in Tale](/self-hosted/configuration/synology-nas#admit-nas) is their step. |
| "The server rejected the username or password." | Check both and try again. |
| "The address answers, but not as a WebDAV server." | On a Synology NAS, use the port of the WebDAV Server package (5006 by default), not the DSM page. If the port is right, add the name of a shared folder to the address, such as `https://nas.example.com:5006/share`: some servers do not serve their top level. |
| "Tale can't reach the server." | Check the address and port, and that the server is on and reachable from Tale. A name that only your own computer resolves, such as a `.local` name, may not work from Tale: use the server's IP address or a DNS name. |
| "Tale doesn't trust the server's security certificate." | Tale checks the certificate as a browser does, and a self-signed one fails. The server needs a certificate from a trusted authority, or your administrator has to make Tale trust it; [Give the NAS a certificate Tale trusts](/self-hosted/configuration/synology-nas#nas-certificate) is their step. |
| "The server refused access." | Check that the account may read this folder. On a Synology NAS, the DSM user needs permission for WebDAV Server and read access to the shared folder. |
| "The server has no folder at that address." | It may have been moved or deleted. Check the address, or choose another folder. |
| "This folder holds more items than Tale can list." | Choose a folder with fewer items. |
| "The server reported an error." | Try again in a moment, and check the server if it keeps happening. |

## Choose what to import

After you connect, the dialog lists the top folders of the server. Open a folder to look inside; the path above the list, which starts at **WebDAV server**, takes you back up. **Search files and folders** filters the folder you are in. Tick the files and folders you want, then choose **Import (3)**, with the number you ticked. You can tick up to 100 items at once; to bring in more, tick the folder that holds them.

## Import once or keep a folder in sync

**Import settings** asks how to import the selection:

| Mode | Result |
| --- | --- |
| **One-time import** | Copies the selection once and preserves its folder structure. Later changes on the server do not update the copy. |
| **Sync import** | Keeps the selection current. New files arrive on a later sync, changed files are read again and reindexed, and files deleted on the server are removed from Tale. |

The files land in the folder you had open when you chose **Upload documents**, or at the top of the library when none was open; a synced folder is created inside it. Under **Assign to teams**, choose the team the documents belong to, **Organization-wide** by default; a team's folder gives its files that team. [Choose who can read it](/platform/knowledge/documents#choose-who-can-read-it) explains access. Then choose **Import 3 items** or **Sync 3 items**; **Back** returns to the list.

## A one-time import

It brings in at most 500 files. Tale expands the folders you picked on the server before it downloads anything, so a selection of more than 500 files imports nothing and says: "A one-time import brings in at most 500 files. Select fewer files, or keep the folder in sync instead."

Tale reads the files before it answers, so a notice, **Import started**, tells you it is working. It ends with **Import completed** and a count such as "12 of 12 files imported", a warning such as **Imported 3 of 4 files**, or **Import failed**. [The notices work as for the other imports](/platform/knowledge/documents#import-from-microsoft-365-or-google-drive), and files already imported are skipped when you import again.

If the connection ends during an import, for example because the password changed on the server, the dialog turns to **Reconnect WebDAV server** and says how many files came in; they stay. Connect again, then import the same files again to bring in the rest. Files already imported are not imported twice.

## How a sync works

**Sync import** answers at once. Tale registers a sync for each folder or file you ticked, creates the folder it fills and queues the first run. **Sync started** says so, and the files appear as the run reads them.

- A sync checks the server about every 15 minutes, under the connection of the member who set it up. A file added on the server shows up within that window and then indexes like an upload.
- Tale compares each file's size and modified time, as the server reports them, with what it holds. A file that changed on either is read again and reindexed; a file that did not is skipped on every run.
- A file is removed from Tale only when the server's listing of its folder no longer names it. A server that is off, refuses access or fails removes nothing: the run fails and your documents stay.
- A server knows a file by its path. A file you rename or move on the NAS is therefore a removal and a new file: Tale removes the document and brings the file in again as a new one.
- A synced folder that Tale cannot find on the server, because it was renamed or moved or its share is not mounted right now, fails the run and removes nothing. So does a folder that lists no files at all while Tale holds files from it. The sync stays, and the next run picks the folder up as soon as it is back at its address. To say that the files are gone for good, choose **Stop syncing** (the documents stay) or delete the sync folder (the documents go). A project's sync that the automation made is the exception for a renamed folder: it finds the folder again by its id ([Give each folder its own project](#project-per-folder)).
- A reply that does not name the folder asked for, such as a login page from a firewall, is an error and never an empty folder.
- Tale skips what servers and editors keep beside documents: Synology's `@eaDir`, `#recycle` and `#snapshot` folders, system files such as `.DS_Store`, `Thumbs.db` and `desktop.ini`, and editors' lock and temporary files such as `~$` files, `.tmp` files and `.part` files.
- A file above Tale's upload limit is not brought in, as with the other imports.
- A server folder is synced once. **Sync import** refuses a folder that a project already syncs, a folder inside it and a folder that holds it, says that the folder overlaps a folder a project syncs, and registers nothing. The files of a project's folder are the project's alone, so the library does not mirror them as well. A sync you stop holds no folder any more, so an automation can then make a project for it; the files the sync brought in stay in the library.

A folder too large to list fails the run, and nothing is removed because of it: choose smaller folders instead. The limits:

| Limit | Value |
| --- | --- |
| One-time import | 500 files |
| Items ticked at once | 100 |
| One folder's listing | 10,000 entries |
| One synced folder | 20,000 files and 5,000 folders; subfolders deeper than 20 levels are not read |

## After the import

The documents appear in the folder and are indexed in the background, like an upload. Check the **RAG status** before you ask the assistant about them ([Read the indexing status](/platform/knowledge/documents#read-the-indexing-status)).

In the **Source** column, a file from a server carries a server icon, with circling arrows when a sync keeps it current and the same arrows struck through for a one-time import. Point to the icon to read **WebDAV server (synced)** or **WebDAV server (not synced)**. The **Source** filter's **WebDAV server** lists only these files.

To keep the files and end a sync, choose **Stop syncing** in the row menu of the synced file or folder: the imported files stay in your workspace. Deleting the synced item in Tale also stops its sync. Neither changes anything on the server. Tale never writes there, so a file you delete in Tale stays on the NAS.

If another member starts a sync import of the same folder on the same server, the sync moves to them and runs under their connection. A folder that a project syncs is the exception: it belongs to the project, and a sync import of it is refused.

## Change or end the connection

**Change connection** in the import dialog lets you edit the address, the username or the password, and checks them as the first connection was checked. A sync made for the old address fails with a message that says so, and its documents stay: connect the old address again, or stop those syncs and start new ones. A project's sync that the automation made is not made for an address: it reads the NAS through your connection as it stands, so it goes on at the new address and keeps its files. If the picker says an item belongs to a different server address than your current connection, start again from the top level.

**Disconnect** asks first ("Disconnect the WebDAV server?") and removes the saved password. Documents you imported stay in Tale, and syncs that use the connection stop until you connect the server again; their rows read **Reconnect needed**. A run that is already going keeps the password it opened with until it ends, six hours at most; the sync stops at its next run.

## When a sync stops working

When a run cannot read the server, the folder row's **Source** cell replaces the circling arrows with a red warning sign that reads **Sync failed**, or with a red unplugged plug that reads **Reconnect needed**. Select the icon to read the cause, when the failures began and whose connection the sync uses. The files synced so far stay in place.

- **Reconnect needed** means the server refused the saved password, or the connection was disconnected. The member the connection belongs to sees **Reconnect WebDAV server** in that dialog: the address and username are filled in, you enter the password, and the sync resumes at its next run, within about 15 minutes. Other members read whom to ask, or start a new sync import of the same item to take the sync over under their own connection. A project's sync cannot be taken over this way: its dialog, in the project's **Knowledge** tab, only names whom to ask.
- **Sync failed** covers what may pass by itself: Tale retries about every 15 minutes and clears the notice as soon as a run succeeds. The error details name the cause: a server that is off or unreachable, an expired certificate, a folder too large to list, a synced folder that was renamed, moved or whose share is not mounted, a folder that lists no files while Tale holds files from it, a server your administrator no longer allows (the message names the host; nobody is asked to reconnect, and the documents stay), a sync made for an address you have since replaced, or a project's sync whose member left the organization or may no longer change the project ([When the member leaves](/platform/automations/projects-from-folders#member-leaves)). A project's sync that the automation made follows a renamed folder and a new address, so for it the cause is a folder it cannot find by its id; [what each case does](/platform/automations/projects-from-folders#follows) lists them.

A server that is only away is never blamed on the password: a timeout, a refused connection or a server error fails one run, and the next run tries again.

A run that reaches its time limit of six hours is no failure either: it stops after the file it is on, keeps what it read and shows no warning sign, and the next run goes on. A restart of Tale stops a run the same way only while the file it is on, or its listing of the folder, ends within the 90 seconds a worker waits for its jobs by default. A restart during a longer listing or download cuts the run in the middle: that shows no warning sign either, and the sync goes on about 30 to 45 minutes later.

The member the connection belongs to is also notified in the bell and by email: at once when the server refuses the saved password, otherwise once the sync has been failing for an hour ([Get alerts by email](/platform/member/preferences#notification-email)).

## Give each folder its own project {#project-per-folder}

Instead of importing one folder into the library, an automation can make a project of every folder inside one NAS folder, named after it and filled with its own files only. It reads the NAS with the connection of the member you name, so that connection has to stay in place, and the server has to give its folders an id. [Turn every folder of your NAS into a project](/platform/automations/projects-from-folders) walks through it.

The sync of such a project knows its folder by the id the server gives it, not by its path. A folder renamed on the NAS is found again under its new name, and the project's files stay the same documents. The same holds when the folder above it is renamed and the automation names the new path, and when you connect the NAS again under another address. [What a rename, a move or a new address does](/platform/automations/projects-from-folders#follows) lists what each change does, and what a sync says when it cannot find its folder.

## Alternatives

- Copy the files from the NAS to your computer and use **Upload documents > From your device**. Nothing needs approval, and nothing stays in sync.
- Have the NAS push instead. Tale runs its own WebDAV server ([Open Tale documents through WebDAV](/platform/connectors/webdav)), and Synology's Cloud Sync can send a shared folder to it. That takes an app password, which Owners, Admins and Developers can generate. We have not run this combination; [Push instead: Cloud Sync into Tale's WebDAV server](/self-hosted/configuration/synology-nas#push-route) says what is known.
