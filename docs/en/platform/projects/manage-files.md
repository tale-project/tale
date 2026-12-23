---
title: Manage project files
description: Upload and organize reference files, check indexing, and understand the difference between deleting a file and moving it to Knowledge.
---

The project’s **Knowledge** tab holds files that its chats can retrieve. Upload a reference once and use it across conversations in that project. You need project edit access to add, organize, or remove files.

<Frame caption="Files belong to the project, and their indexing badges show whether chat can search their text.">

![The Knowledge tab of Website relaunch contains two indexed files, a New folder button, and file and folder upload controls.](/images/platform/project-knowledge-files.webp)

</Frame>

## Upload into the right folder

1. Open the project and select **Knowledge**.
2. Select a folder, or leave the root selected.
3. Click **Add file** or drop files onto the upload area.
4. Check that each file appears in the intended folder and finishes indexing.

**New folder** creates a folder at the root. A folder’s **New folder inside** action creates a subfolder. **Upload folder** imports a folder from your device and recreates its structure under the selected location. A folder upload is limited to 200 files and 200 MB; split larger folders and check the report for skipped files.

## Check whether chat can read a file

| Status | Meaning and action |
| --- | --- |
| **Queued** | The file is waiting to be processed. |
| **Indexing…** | Tale is preparing its text for search. |
| **Indexed** | The text is searchable; verify a question against the original file. |
| **Failed** | Open the failure detail when available and use **Retry indexing**. Ask an admin if the failure returns. |
| **Not supported** | These contents cannot be indexed. Supply readable text or a supported format; retrying the same file cannot help. |
| **Not indexed** | The file is stored but not searchable. Use **Index now** when offered, or convert a format without a text extractor. |

An integration can upload a file without indexing it. Such a file is still visible in the tree, and the assistant can still read a supported file when it is named: Tale reads it the first time the assistant asks, under your organization’s secret scan and privacy (PII) policy. It does not appear in text search until it is indexed.

When not every file arrives, the upload report lists the rest with a reason: **Skipped** files failed the type or size check before uploading, and **Not added** files were refused by Tale, which says why. Per-file and storage limits may be restricted further by organization policy. When an upload fails, first try a small supported file. An admin can check [Policies and limits](/platform/admin/governance/policies-and-limits), storage, and the embedding model.

## If files or folders don't load

When the tab cannot load the project's files or folders, a notice above the tree says what failed and offers **Try again**. Tale never shows the project as empty because a read failed:

- If only the folders fail to load, every file that loaded stays listed. Files at the root stay in place, and files inside folders appear under **Files inside folders** until the folders load.
- If only the files fail to load, the folders stay visible and the notice says the files are missing.
- If a refresh fails after the tree has loaded, the tree keeps what it showed, and the notice says it may be out of date.

**Try again** repeats only the read that failed, and the tree keeps its expanded and selected folders. If it keeps failing, ask an administrator to check that Tale's services are running.

A file's **Version history** works the same way. If its versions cannot be loaded, the dialog says so and offers **Try again**; versions it already listed stay listed, and the notice says they may be out of date. A link that opens a file's version history directly is kept when the file cannot be looked up: it stays in the address, and the notice above the tree offers **Try again**. Tale says that the file has no version history yet only when the lookup finds no such file.

## Ask about the files from a project chat

Open **Chats** in this project, start a chat, and ask about the file by name or topic. The assistant can retrieve this project’s files and the organization’s Knowledge documents that you can access. It cannot retrieve another project’s files from here.

The organization’s general chat does not search project files. Files also stay out of the organization’s document list and WebDAV library while they belong to the project. Project access determines who can read them; project files do not have separate team tags.

## Replace a controlled file without losing its review history

Uploading another file with the same name creates a separate document; a matching filename is not a revision link. For a file whose approval must remain tied to exact bytes, use the row menu’s **Mark as controlled** action.

A controlled record starts as a draft. **Replace file** updates a draft or opens the next draft from an approved version while preserving that approved version. **Submit for review** freezes the draft for the named reviewer. See [Controlled documents](/platform/knowledge/documents#revising-a-controlled-document) for the complete lifecycle and reviewer rules.

## When a server folder fills the project

A project can hold the documents of one folder of a WebDAV server, such as a Synology NAS. The folder's files sit at the top of the **Knowledge** tab and its subfolders directly under them, with no folder named for the server's, and Tale reads the server about every 15 minutes. [How a sync works](/platform/knowledge/webdav-import#how-a-sync-works) explains the runs.

A line above the files says how the sync is doing: **Kept in step with a folder on a server**, **The sync with the server folder failed**, **The server connection has to be made again for the sync to resume**, **2 files of the server folder could not be synced** (or another number), or **Paused while this project is archived**. When a sync failed, the server icon beside the line opens the cause. The member whose connection the sync uses can connect the server again there, and everyone else reads whom to ask; a new sync import of the same folder does not take a project's sync over. When a run went through but left some files out, the icon carries a warning sign instead: select it to see the first files and why each one stayed out, for example a file that is already a document of the library or of another project. The rest of the folder is in the project, Tale tries again about every 15 minutes, and nobody is notified.

The folders the sync fills cannot be renamed or deleted while it is active, because the next run would rebuild them; a delete answers that the folder is kept in step with a server. What you add yourself stays yours: files at the top or in a folder, and folders that hold none of the sync's files. A run never changes or removes them, and a file of yours with the name of a server file stays beside it.

## Move to Knowledge or delete

**Remove from project** moves the file to the organization’s Knowledge library. It does not delete the file.

<Warning>

Removing a file from the project makes it visible to everyone in the organization. Use this only when you intend to publish it to that wider audience. Read the confirmation before proceeding.

</Warning>

To remove a file entirely, use **Delete** in its row menu and read the deletion confirmation. Folder deletion removes its contained files and subfolders as well as their search entries. These actions cannot be undone through the file tree. Legal holds and protected controlled records can block deletion.

**Delete** is offered for files uploaded here and for files an agent wrote into the project, such as readings or generated reports. A file synced from a connector offers no Delete in the project, because the next sync would restore it; remove it at its source instead. A file a project's WebDAV sync keeps offers no **Remove from project** either: it would go back to the project at the next run and fail the sync while it sits in the library.

If a file serves several unrelated projects, consider keeping an appropriately scoped copy in the [Knowledge library](/platform/knowledge/documents). Avoid maintaining several conflicting copies of the same policy.
