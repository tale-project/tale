# WebDAV file source — what a sync from a NAS or file server brings in, and when it stops

> **Prefix** `WDSRC-` · **Docs** [`webdav-import`](../../../../../docs/en/platform/knowledge/webdav-import.md)

A member can connect a WebDAV server of their own — a Synology NAS, Nextcloud, any server that
speaks WebDAV — browse it, import files from it once, or keep a folder in sync with the
knowledge base. These rules cover what a connection is, which servers a deployment lets a member
reach, what a sync reads and when it removes something, what happens when the server or its
password stops working, and how a folder's stable id is read. How a folder sync is scheduled,
claimed and reported is the cloud-drive engine's, shared with OneDrive and Google Drive; see
Not yet.

## Connecting a server

### WDSRC-R1 · A server is proven with the member's password before it is kept

Connecting asks the server for its top folder with the address and password given. An address that
is no WebDAV server, a password the server refuses, a certificate it cannot prove: none of them is
saved.

- **Example**: Ada types her NAS address and a mistyped password → the server refuses it, Ada is
  told the user name or password is wrong, and nothing is stored.

### WDSRC-R2 · The password is stored sealed and never read back

What a member can read of their own connection is the address and the user name. The password
appears in no answer, no log line and no error sentence.

- **Example**: Ada opens the WebDAV dialog again → it shows her address and user name, and asks
  for the password only if she changes the connection.

### WDSRC-R3 · A member can reach only the servers the deployment allows

A server on the public internet is reached over `https://`. A server on a private network (a NAS
at `192.168.1.20`), and any server over plain `http://`, only when an administrator has named its
host in `TALE_WEBDAV_SOURCE_HOSTS`. A cloud metadata address, and any other link-local, "this network"
or multicast address, is never reachable, named or not.

- **Example**: Ada enters `https://192.168.1.20:5006` on a deployment whose administrator named no
  hosts → she is told that address is on a private network and an administrator must allow it
  (`HOST_REFUSED`); nothing is dialled.

### WDSRC-R4 · A host taken off the list stops the syncs that used it

The list is read at every use, not when the connection was made. The members' files stay; the
sync fails with the sentence that names the host, and does not ask the member to reconnect.

- **Example**: The administrator removes `192.168.1.20` from the list → Ada's next sync run
  fails, her synced documents stay, and she is not told to reconnect.

### WDSRC-R5 · Disconnecting removes the saved password

The sealed password is replaced, not only flagged. Syncs that ran under the connection read as
needing a reconnect; the documents they brought in stay.

- **Example**: Ada disconnects → her next sync run reports that the server must be connected
  again, and her documents are still there.

## What a sync reads

### WDSRC-R6 · A listing that does not name the folder asked for is an error

A web page, a login screen or a multistatus without the folder itself is never read as an empty
folder, because a sync removes every document the listing does not name. Neither is an answer that
stops before its end, or one that holds an entry the server could not read or describe: the run
fails. Only an entry the server hides (403) or says is gone (404, 410) is left out.

- **Example**: A firewall answers Ada's sync with a login page → the run fails and her documents
  stay.
- **Example**: The NAS drops the connection half-way through a listing → the run fails; it does not
  read the half it got as a smaller folder.

### WDSRC-R7 · A folder too large to list in full fails the run

A folder with more than 10,000 entries (an answer past 8 MiB counts as more, and so does a listing
the server says it cut: another Tale lists at most 1,000), a tree of more than 20,000 files or 5,000
folders, or a walk of the tree that takes more than ten minutes is refused, and nothing is removed
because of it.

- **Example**: Noah syncs a share of 30,000 files → the run fails with a sentence asking him to
  select smaller folders, and no document is removed.
- **Example**: Mia syncs a folder of another Tale, and it grows past 1,000 files → that Tale lists
  1,000 and says it cut the list, the run fails with the same sentence, and no document is removed.

### WDSRC-R8 · A server's housekeeping folders and an editor's leftovers are not synced

`@eaDir` and `#recycle` on a Synology NAS, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `~$` lock
files and temporary downloads are skipped, so a share does not mirror its own thumbnails and
trash.

- **Example**: Noah syncs `Contracts`, which holds `@eaDir/` and `~$Offer.docx` beside `Offer.docx`
  → only `Offer.docx` becomes a document.

### WDSRC-R9 · A file whose size and modified time are unchanged is not downloaded again

The server's modified time and size stand in for a content hash. A file that moved on either is
downloaded again; one that did not is skipped on every run.

- **Example**: Mia's folder is synced again and one file is untouched since the last run → that
  file is skipped.

### WDSRC-R10 · Something is removed only when a listing that worked no longer names it

A file or folder that the listing of its folder no longer names is removed with its mirror. A
server that is unreachable, refuses access or fails, an entry it could not read, and a synced folder
or file it says is not there remove nothing.

- **Example**: Ada's NAS is switched off during a run → the run fails, and her documents stay; Noah
  deletes a file on the NAS → the next listing of its folder no longer names it, and its mirror is
  removed.

### WDSRC-R19 · A folder that is not found, or lists empty, fails the run and removes nothing

A server knows a file by its path, so a synced folder that was renamed or moved, a share that is not
mounted at the moment, and one that was deleted look alike, and so does a tree that lists empty. Such a
run fails with a sentence that says what to do; the sync stays and the documents stay. When the folder
is back at its path, or files return, the next run heals it. Stopping the sync (documents stay) or
deleting its folder (documents go) is how its owner says the files are gone for good. A project's
sync has no folder of its own to delete and no screen that stops it, so for a tree that lists
empty its sentence says to archive the project, which stops the sync trying, and does not say to
stop the sync or to delete a sync folder. A project's sync made with its folder's id is not at the
mercy of a rename (WDSRC-R36); a tree that lists empty fails it the same way.

- **Example**: Ada's encrypted share is not mounted after the NAS rebooted → her sync fails with
  "not found on the server … nothing was removed"; once she unlocks the share the next run succeeds
  by itself, and no document was lost.
- **Example**: Mia empties the whole synced folder on purpose → the sync fails and tells her to stop
  it or delete its folder; her documents stay until she does.

## Which server a sync belongs to

### WDSRC-R11 · Two servers never share a document, even at the same path

A synced file is known by its server and its path. Two servers holding `/Shared/plan.pdf` are two
documents; a second member who syncs the same folder of the same server takes the sync over, unless
a project syncs it: that sync stays the project's (WDSRC-R23).

- **Example**: The Zurich NAS and the Bern NAS both hold `/Shared/plan.pdf` → Tale holds two
  documents, one per server.

### WDSRC-R12 · A library sync made for another address fails and removes nothing

A member's connection can move to another address. Library syncs made for the old address then fail
with a sentence that says so, and their documents stay until the member connects the old address
again or stops them and starts new ones. A project's sync is not made for an address and goes on
(WDSRC-R38). Such a library sync goes on holding its folders against a project's sync of the same
member until it is stopped (WDSRC-R23).

- **Example**: Ada changes her connection from the NAS's LAN address to its public name → her
  existing library syncs fail with "another server address" and nothing is deleted.

## When the password stops working

### WDSRC-R13 · A refused password marks the connection and tells its owner at once

A sync run asks the server for its top folder first. A refused password marks the connection as
needing a reconnect and notifies the member who owns the sync straight away, as for a drive whose
access was withdrawn. A refusal met only below the top folder is asked of the top folder too: where
it accepts the password, it was that folder's permission, and the connection is not marked.

- **Example**: Ada changes her NAS password → the next run marks her connection and she is told
  to reconnect, instead of an unexplained failed listing an hour later.

### WDSRC-R14 · A server that is only away is retried and never blamed on the password

A timeout, a refused connection or a server error fails the run, and the next run tries again.
The connection stays usable.

- **Example**: The NAS restarts for an update → one run fails as unreachable, the next succeeds,
  and Ada is never asked to reconnect.

### WDSRC-R39 · A refused certificate is said by its cause, never by the names it holds

A server whose certificate Tale does not trust fails with a sentence that gives the cause code
(`ERR_TLS_CERT_ALTNAME_INVALID`, `CERT_HAS_EXPIRED`, `DEPTH_ZERO_SELF_SIGNED_CERT`) and what to do
about it, and nothing of the address that was asked for or of the names the certificate holds. The
sentence is kept with the sync and read by everyone who can open its project, who are not the member
who connected the server.

- **Example**: Ada reaches her NAS by its IP address and its certificate names `nas.example.com` →
  the run fails and says the certificate is not trusted, with the code for a name that does not
  match; neither the address nor the name is in it, so a project open to every member shows nothing of
  her network.

## Starting an import

### WDSRC-R15 · A sync import registers the sync and reads the files in the background

Choosing Sync answers at once: it asks the server, with the member's own connection, for each ticked
folder or file (one the account cannot see registers nothing), creates the sync of each, creates
the folder it fills and queues the first run. The files arrive as that run reads them.

- **Example**: Noah ticks a folder of 3,000 files and chooses Sync → he is told the sync started
  within a moment; the documents appear as the run works through them.

### WDSRC-R16 · A one-time import brings in at most 500 files

Picked folders are expanded on the server. More than 500 files in one one-time import is refused
(`TOO_MANY_FILES`) before any file is downloaded, with the advice to select fewer or to sync.

- **Example**: Noah ticks a folder of 800 files and chooses One-time import → nothing is imported
  and he is told to select fewer files or keep the folder in sync.

### WDSRC-R17 · A refusal from the server never ends the member's session

The server's refusals — wrong password, forbidden folder, not WebDAV, unreachable — come back as an
ordinary answer with a code, never as a 401 or 403, which the app reads as "your session ended".

- **Example**: Ada's NAS refuses the password → the dialog says so and she stays signed in to
  Tale.

## Who may use it

### WDSRC-R18 · Only a member who may write to the knowledge base can connect, browse or import

Every door of the file source (reading or changing the connection, listing a server's folders,
importing, stopping a sync) turns away a member whose role cannot write to the knowledge base with
the app's own refusal (`RBAC_FORBIDDEN`), before the server is dialled or anything is read.

- **Example**: A member with the plain `member` role opens the WebDAV dialog → every door refuses
  them and nothing is dialled; an editor, a developer, an administrator and an owner are let in.

## A project's sync

A project can be given the documents of one folder of a member's server, and the project IS that
folder: its files sit at the project's root. Its sync is the cloud-drive engine's, told to file into
the project instead of the library: where it files and when it waits are in the OneDrive spec. What
is the file source's own is who may register it, what it checks of the server first, and how a
connector finds the syncs of one parent folder again.

### WDSRC-R20 · A sync is registered into a project only by someone who can change it

A member whose role can write to the knowledge base and who can change the project, which must be
in their organization and not archived. Anyone else is refused with the project's own answer
(`PROJECT_NOT_FOUND`, `PROJECT_FORBIDDEN`, `RBAC_FORBIDDEN`, `PROJECT_ARCHIVED`), before the server
is dialled.

- **Example**: Mia, a plain member, is asked to register a sync into the project Alpha → refused,
  and the NAS is not asked. Ada, an editor of Alpha's team, registers it.
- **Example**: Alpha was archived. Ada registers a sync into it → refused until it is restored.

### WDSRC-R21 · A project's sync is registered only for a folder the connection can see

The member's saved connection is used and its password proven at the server's top folder; the path
must name a folder the account can read. A refused password marks the connection as needing a
reconnect, as in every door of the file source; a refusal met only below the top folder is that
folder's permission and marks nothing. The whole server, a file and a path that leaves the
connected folder are refused, and nothing is registered.

- **Example**: Ada asks for `/Projects/Alpha`, which her account may not read → refused as
  forbidden, nothing is registered, and her connection stays usable.

### WDSRC-R22 · A project has one sync, and asking again does not make another

The project is the key. When it already has a sync, that sync is the answer and the server is not
asked: `existing` for the same folder, `other_folder` for another — pointing a project's sync at
another folder is not done here. A sync made with its folder's id (WDSRC-R24) is the same folder
whenever the id is the same, whatever path or address it is asked for now: it answers `existing` and
writes down where the folder sits now, its name and the folder it sits under, and nothing else; a
different id answers `other_folder`. A sync made without an id is a server and a path, so the same
path on another address than the one the member's saved connection names is another folder. A stopped
sync is answered as stopped, not woken. A new sync queues its first run and makes no folder: its
files will sit at the project's root, so it has no library path (`item_path` is empty) and the
server folder's name is only what notices call it.

- **Example**: The connector registers Alpha for `/Projects/Alpha` twice → there is one sync, and
  the second answer says it already existed.
- **Example**: The NAS folder was renamed to `/Projects/Alpha 2027` and the connector asks again with
  the folder's id → the answer is the first sync, which now says its folder is called `Alpha 2027`,
  and the project is the same.
- **Example**: Ada connected the NAS again under a new address, and the connector asks for
  `/Projects/Alpha` with the same id → the answer is the first sync, and nothing is written.
- **Example**: The connector asks, for Alpha's project, for `/Projects/Beta`, which has another id →
  the answer says it is another folder, and Alpha's sync is as it was.

### WDSRC-R23 · A server folder is synced once per organization

A server folder that the library or another project already syncs is refused
(`SYNC_CONFIG_CONFLICT`), and nothing is changed. The files of a sync known by a path are one
document each of the organization, which cannot be kept up to date in two places, and a project's
folder is the project's alone, which a library sync of it would show to everyone who reads the
library. So is a folder inside a synced one and a folder that holds one, whichever of the two is
registered second: a project's sync is refused before the server is dialled, and the library's sync
import before anything is registered. A sync of any status holds its folder, a stopped one included,
because its documents are where they were, with one exception: a library sync that was stopped
releases its folder to a project's sync known by its folder's key, whose files are named by the key
and never meet a document of the library (WDSRC-R35). The documents the library sync brought in stay
in the library, and a library sync of that folder is refused again as long as the project keeps it.
A library sync that the same member made for another address of the server still holds the folder
for such a sync, since it runs again, and mirrors the whole tree into the library, the moment that
address is connected again (WDSRC-R12). Another organization's server and path are its own. A
project's sync made with its folder's id names no server, so it holds the path its folder was last
seen at, and a path of any server meets it. A folder that the server gives another id than the
sync's own, at the very path the sync last saw its folder, is not that folder: it took the name of
one that was renamed or deleted, and it gets a sync of its own. A folder above or inside the held one
stays held whatever its id.

- **Example**: Noah's library sync holds `/Projects/Beta`. The connector registers a project for
  the same folder → refused, and Noah's sync is as it was. Noah stops the library sync → the
  project's sync is registered, and the documents his sync brought in stay in the library.
- **Example**: Alpha's project syncs `/Projects/Alpha`. Noah picks `/Projects` for a library sync →
  refused, nothing is registered, and Alpha's sync is as it was. Alpha's sync is stopped, and the
  library is refused still.
- **Example**: Ada's library sync of `/Projects` was made for the NAS's LAN address, and she has
  connected the NAS again under its public name, so it fails. The connector registers Alpha's
  project's sync for `/Projects/Alpha` under Ada's connection → refused, until Ada stops the
  library sync; connecting the LAN address again would have mirrored all of `/Projects` into the
  library, beside the project.
- **Example**: Mia deletes `/Projects/Alpha` and makes another folder of that name, to which the
  server gives another id. The connector registers a project's sync for the new folder → it is
  registered, and Alpha's sync, which cannot find its folder any more, is as it was.

### WDSRC-R24 · A sync made with its folder's id and parent is known by the folder's key

Both are optional and stored as given; the parent must be the folder the root sits directly under,
and any other is refused (`SYNC_PARENT_MISMATCH`). Given both, the sync is known by the folder's key
(WDSRC-R33), not by a path, and the server must say that the folder at the path has that id, or
nothing is registered (`SYNC_REMOTE_ID_MISMATCH`): the list the call was made from is older than the
server. Every run then finds the folder by the id (WDSRC-R36). Given one of them, or neither, the
sync is what a library sync is, known by `webdav:<server>#<path>`, and follows nothing.

- **Example**: The connector registers `/Projects/Alpha` with the server's id `oc-fileid:8841` and the
  parent `/Projects` → both are kept and read back, and the sync is known by the key of that id. It
  names `/Archive` as the parent → refused.
- **Example**: Noah deleted `Alpha` and made another folder of that name after the connector listed
  it, and the connector registers the folder with the old id → the server gives the new folder another
  id, so nothing is registered.

### WDSRC-R25 · The syncs of the projects under one parent folder can be listed

Asking for a parent folder answers the organization's syncs that record it as the folder their root
sits directly under, each with its project, the server's id of the folder, its name, where it was
last seen and its status — stopped and failing ones too — in the order of their names. The path is
read however it is written. Another organization's syncs are never in the answer, nor are the library's.

- **Example**: Alpha and Beta sit under `/Projects`, Gamma under `/Archive`, and another
  organization also has a `/Projects` → asking for `/Projects` answers Alpha and Beta, once each.

### WDSRC-R26 · Stopping a project's sync takes the right to change its project

Whoever may stop a library sync may stop a project's only when they can change that project and it
is not archived; the refusal is the project's own. A library sync is stopped as it always was.

- **Example**: Noah, an editor in Legal, asks to stop the sync of Alpha, a Finance project →
  refused as no project access. Ada, an editor in Finance, stops it.

## A folder's stable id

Some servers give a folder an id that outlives its name: Nextcloud and ownCloud, another Tale's
WebDAV door. Tale reads it where the server serves one, never asks a server for one when it reads
the files of a sync (WDSRC-R29), and never takes a path for an id. What a feature does with an id
(naming a project after a folder) is not covered here; a project's sync that follows its folder by
the id is the next section's.

### WDSRC-R27 · A folder's id is read from the properties a server serves it under

Tale asks for `oc:fileid`, `DAV:resource-id` and `oc:id`, takes the first the server gives, and
keeps it with its source (`oc-fileid:1234`), so a server that changes the property it serves never
hands out one key for two folders. A property the server could not give, an empty value, one with a
control character or a broken character in it and one over 200 characters count as no id. The
characters are counted as a folder's key writes them (WDSRC-R33), where a `:` takes three, so no id
makes a key longer than a project can store.

- **Example**: Ada's Nextcloud answers `oc:fileid` 1234 for `Alpha` → Tale knows `Alpha` as
  `oc-fileid:1234`; her NAS answers none → Tale knows no id for her folders.
- **Example**: Noah's server answers `oc:fileid` with 70 colons, which a key writes as 210
  characters → Tale takes it for no id, and reads his folder as one without.

### WDSRC-R28 · A server that refuses the request for ids is asked again without it

Only a read that wants ids names the id properties. A server that answers that request with
anything but a listing is asked once more with the ordinary request, and reads as a server with no
ids: it refused or failed on what was asked, and may still answer the ordinary request. An answer
the ordinary request would meet as well is the failure itself and is not asked twice: a refused
password (401), a folder that is gone (404, 410), a method the server does not offer (405), a limit
on requests (429) and a web page where the server should be (200). Tale only asks: nothing on the
server changes.

- **Example**: Mia's server answers the request for ids with 400 → Tale asks again plainly, lists
  her folders and reports that the server serves no ids.
- **Example**: A firewall in front of Noah's NAS answers the request for ids with 406 and lets the
  ordinary one through → his folders are listed without ids, and the import dialog still opens.

### WDSRC-R29 · A sync asks a server for ids only to find a project's folder

The requests that read the files of a sync (the check of the connection, a listing, a stat, the walk
of a tree) name no id property, so a server that dislikes them cannot make a sync fail, and a server
without ids syncs as it always did. The one request that names them is a project's, at the start of a
run, for the id of its folder (WDSRC-R36); a server that refuses it is asked again without it
(WDSRC-R28), and then the folder is looked for in its parent, which fails the run when the server
gives no id (WDSRC-R37).

- **Example**: Noah's NAS refuses any request that names a property it does not know → his library
  sync lists and mirrors his folder as before.
- **Example**: Ada's project syncs a folder of her Nextcloud → each run begins with one request for
  the folder's id, and its files are read with requests that name none.

### WDSRC-R30 · A listing says whether its folders have ids, and never fails for want of them

The subfolders of a folder come back with the id of each, the id the server gives the folder itself
(none when it gives none, whatever it gives its folders) and one verdict: `provided` only when every
folder has an id and no two share one. Otherwise it is `none`, with the reason: the server serves no
ids (`unsupported`), only some folders have one (`missing`) or two share one (`duplicate`). A folder
with no subfolders is `provided` when the server serves an id for the folder itself, and
`unsupported` when it does not. An id is a key only under `provided`.

- **Example**: Noah's NAS serves no ids → the listing names his folders and reads `none`,
  `unsupported`; Mia's server gives `Alpha` and `Beta` the same id → `none`, `duplicate`.
- **Example**: Ada's Nextcloud gives `Projects` the id `oc-fileid:100` and its folders ids of their
  own → the listing carries `oc-fileid:100` for `Projects` beside them; a server that gives only the
  folders an id carries none for `Projects`.

### WDSRC-R31 · Subfolders are listed by name, without litter, and a cut list says so

Only the direct folders are listed, not files and not the housekeeping folders and leftovers a sync
skips (WDSRC-R8), by name. The answer is read as whole, bounded and from the named host as a sync's
listing is (WDSRC-R3, WDSRC-R6, WDSRC-R7), except that a folder of more than 10,000 entries is cut at
10,000, and one the server says it cut is taken as it came, each marked `truncated` instead of
refused, because reading removes nothing; an answer past 8 MiB or one that lists more than 20,002
items (the folder itself and its litter counted) is refused all the same. A folder missing from a
cut list is not known to be gone.

- **Example**: Noah's `Projects` holds `Beta`, `Alpha`, `@eaDir` and `notes.txt` → the listing names
  `Alpha` and `Beta`, in that order; a share of 12,000 entries answers 10,000 and says it was cut,
  and so does another Tale's folder of 1,200 folders, which lists its first 1,000.

### WDSRC-R32 · A folder is found again by its id, never by its name

Asked which subfolder of a folder carries a given id, Tale answers the one that does, under whatever
name it has now. The other folders may carry no id, or one of their own that two share: what counts is
that exactly one folder carries the id asked for. It answers nothing when no folder has it and when two
do, and it never falls back to a name. A listing that was cut (WDSRC-R31) is believed only when every
folder it holds has an id (WDSRC-R30), and when the id is not in what was listed it fails instead of
answering nothing, because the folder may be beyond the cut.

- **Example**: Ada renamed `Alpha` to `Alpha 2027` on her Nextcloud → asking `Projects` for
  `oc-fileid:1234` finds `Alpha 2027`, though another folder of `Projects` has no id; on a NAS that
  serves no ids it finds nothing.
- **Example**: Noah's `Projects` holds 12,000 folders and the one asked for is not among the first
  10,000 → the lookup fails and says the list was cut; it does not answer that the folder is gone.

### WDSRC-R33 · A folder's key is built on its member and ids, never an address, path or name

The key reads `webdav-folder:<scope>#<id>`. The scope is the first 16 hex digits of a digest of the
member and of the place the folders are listed in: the id the server gives that parent folder, and
only for a server that gives it none the connection's canonical address, so that two spellings of
one server still give one key. The id is the folder's own with its source, percent-encoded. The
key shows no address, path or name, because every reader of a project receives it with the
project. It survives a rename of the folder or of its parent and, where the server gives the parent
an id, a new address for the same server; another member, or another parent folder, gives another
key. The project a connector keeps for a folder carries this key as its external id, and the sync
made for that project is known by it: one definition builds both, each from the id the server gives
the parent when it is built. A key longer than the 256 characters a project can store is refused, not
cut, and no id a server gives makes such a key (WDSRC-R27).

- **Example**: Ada's NAS gives `Projects` the id `oc-fileid:100` and `Alpha`, inside it, the id
  `oc-fileid:1234` → Alpha's key for Ada is `webdav-folder:8d8127cc143d8dca#oc-fileid%3A1234`,
  whatever `Alpha` and `Projects` are called, and it is the same when she reaches the NAS by its
  host name instead of its IP address. Noah, reading the same folder with his own connection, has
  another key for it. The project Ada's connector keeps for Alpha carries that key, and the sync made
  for the project is known by the very same one.

### WDSRC-R34 · The folder browser carries the id a server gave an item

Each item the browser lists carries the id its server gave it (`remoteId`), when it gave one; an item
it gave none carries no `remoteId`. The item's `id` (its server and path) is unchanged.

- **Example**: Mia opens her Nextcloud in the import dialog → each folder is listed with its id;
  Noah's NAS lists the same folders without one.

## A project's sync follows its folder

A project's sync is made for one folder of a server that gives its folders an id, and it knows that
folder by a key built on the id, never by its path. The project keeps its documents when the folder is
renamed, when the folder above it is renamed and when the server is reached at another address. A
sync made without the folder's id, and every sync of the library, knows its folder by its path, as
before.

### WDSRC-R35 · A file of a project's sync is known by its folder's key, not a path

The id Tale keeps for such a file is the folder's key (WDSRC-R33) and the file's path below the
folder, each name written as a web address writes it. It holds no address, no name of the folder and
no ancestor of it, so a renamed folder, a renamed parent and a server reached at a new address leave
every id as it was, and with it every document, its history and what people changed in it. Where the
folder is on the server is read when a run starts, never from an id. A library sync keeps knowing a
file by its server and its path (WDSRC-R11).

- **Example**: Ada's project Alpha mirrors `/Projects/Alpha/2026/plan.pdf` as
  `webdav-folder:8d8127cc143d8dca#oc-fileid%3A1234/2026/plan.pdf` → when the folder becomes
  `/Projects/Alpha 2027`, or the NAS is reached by its host name instead of its IP address, the file
  keeps that id and its document stays the same one.
- **Example**: Noah's library sync of `/Shared` still knows `plan.pdf` as
  `webdav:https://nas.example.com:5006#/Shared/plan.pdf` → the id names the server and the path, as
  it always did.

### WDSRC-R36 · A project's sync finds its folder by its id at the start of every run

The run asks the server for the folder where the sync last saw it, with its id. A folder that is there
with that id is the one, and the run goes on. Otherwise, because the folder was renamed or another
folder took its name, the run looks for the id among the folders directly inside the folder the sync
sits under and goes on with the one that has it, whatever its name is now. The name it has now is
written to the sync, which is what notices call it. The run never looks for a name. Its documents
keep their ids, their history and what people changed in them, and only what changed on the server
is brought in again. Two folders that swapped names are each found by their own id. A library sync
keeps knowing its folder by its path (WDSRC-R19).

- **Example**: Ada's project Alpha syncs `/Projects/Alpha`, and Noah renames it `Alpha 2027` on the
  NAS → at the next run the sync finds the folder by its id under its new name, Alpha's documents are
  the same documents, and nothing is downloaded again.
- **Example**: Noah swaps the names of `Alpha` and `Beta` on the NAS → each project's sync finds its
  own folder by its own id, and each project keeps its own documents.

### WDSRC-R37 · A project's sync that cannot find its folder fails and removes nothing

A folder that was moved out of the folder it sat in or deleted, a name that another folder took while
none inside the parent has the id, a server that no longer gives the folder an id, a parent that is
gone itself, a parent that holds more than one listing carries and shows the id in none of it, and a
server that cannot answer: the run fails before it reads anything, with a sentence that names the
cause, or the causes the server's answer cannot tell apart: a folder that no folder of the parent
has the id of reads alike when it was moved out, deleted or given no id any more. A parent too large
to list is said to be so in the words of a sync, never with the advice to select a subfolder. No
document is removed, no folder is taken for the sync's by its name, and the next run looks again.
The sync stays until its owner stops it. No screen stops a project's sync, so for a folder that may
be gone for good the sentence says to archive the project: the sync of an archived project rests
(ODRIVE-R12). When the parent was renamed, the sentence says to name its new path as the base folder
of the automation, after which the sync goes on with the documents it has.

- **Example**: Noah moves `Alpha` from `Projects` into `Archive` → Alpha's sync fails and says that no
  folder inside `/Projects` has the folder's id, and to archive the project if the folder is gone for
  good; every document stays, and the project's **Files** tab marks the sync as failed.
- **Example**: Mia deletes `Alpha` and makes another folder named `Alpha` → the sync does not take it
  for the old one: it fails the same way, and the new folder's files are not brought into the project.
- **Example**: Noah renames `/Projects` to `/Clients` → every project's sync fails and says that
  `/Projects` was not found, and once the automation's base folder is `/Clients` the syncs go on with
  the documents they have.

### WDSRC-R38 · A project's sync keeps its documents when the server is reached elsewhere

The run reads the server through the member's connection as it stands when the run starts, and nothing
that names the sync or one of its files holds an address (WDSRC-R35). When the member connects the
same server again under a new address, its IP address first and its host name once it has a
certificate, the next run finds the folder by its id through the new address and goes on with the
documents it has. A library sync is made for one address and fails when the connection moves
(WDSRC-R12).

- **Example**: Ada connected her NAS as `192.168.1.20`, and a month later, with a certificate in
  place, connects it again as `nas.example.com` → her projects' syncs run through the new address and
  keep every document, while a library sync made for the old address fails until she connects it
  again.

## Not yet

- **How a folder sync is scheduled, claimed, reported and removed** (the 15-minute scan, the
  failure notices and the bell, "Stop syncing"): the cloud-drive engine in `domains/onedrive`,
  shared with OneDrive and Google Drive.
- **More than one server per member**, a connection shared by the whole organization, and syncing
  from an S3 bucket or an SMB share.
- **A private certificate authority per connection**: a NAS certificate that no public authority
  signed is trusted deployment-wide with `NODE_EXTRA_CA_CERTS`, not per connection.
- **Folders nested deeper than 20 levels** are not read: the hub's own folder-depth cap is the same, so
  Tale could not file them. A folder moved on the server from within the cap to below it leaves the
  sync's listing, and its mirrors go with it.
- **Writing back to the server**: the source is read-only; nothing Tale does changes the NAS.
- **Renames and moves inside a synced folder**: a file is known by its path below its folder, so a
  file renamed on the server is a removal and a new document, and a renamed subfolder is the removal
  of everything in it and the new documents of what it holds under its new name, with the history of
  the old ones gone. A library sync's folder is known by its path too, so a renamed synced folder fails
  its sync until it is stopped and started again for the new name. Only a project's sync follows its
  folder by its id (WDSRC-R36).
- **Undecided: should a project's sync keep reading the folder it finds at its last place when the
  server stops giving ids?** It fails instead (WDSRC-R37), because it cannot tell whether the name still
  belongs to its folder: a swap of two names would otherwise bring one folder's files into the other's
  project and remove the project's own. A server that gives ids at first and none later is read as a
  fault of the server: the owner is told after an hour, and the sync goes on when the ids return.
- **Undecided: what should a new address do to the projects of a server that gives the base folder
  no id?** Their keys are built on the address (WDSRC-R33), so a new address finds no project for any
  folder. A connector that makes a project for each such folder asks first whether a sync holds the
  folder, and the old project's sync does, with the same id (WDSRC-R23, CONN-R48): it makes none, every
  folder fails alone and the run fails, while the old projects' syncs go on through the new address
  (WDSRC-R38). Handing the old sync to a project of the new key is not decided.
- **Undecided: should a run say that the parent's list was cut, when it was and a folder in it has no
  id?** WDSRC-R32 believes a cut list only when every folder in it has an id, and otherwise answers
  that no folder has the id, so the sentence of WDSRC-R37 reads like a folder that is gone, and does
  not say that the list was cut. Nothing is removed, and the next run looks again.
- **A run does not say that it followed a rename**: the sync writes the folder's new name and nothing
  else, and no notice or count tells a person. The connector sees the new name in the folder list it
  reads, and the notices that name a sync read it from the sync.
- **A Synology's own ids**: no Synology has been tried, so whether its WebDAV server serves any of the
  properties in WDSRC-R27 is not known; a server that serves none is read as any other that serves none.
- **Undecided: may a listing in which only some folders have an id still key those that do?**
  WDSRC-R30 reads such a listing as `none` (`missing`) as a whole, the reading that never keys a
  folder from a listing that cannot be trusted; a caller that wants to key the folders that have an id
  must decide what that means for the others. The lookup of one folder by its id is decided
  (WDSRC-R32): it finds the folder that has the id when exactly one does, whatever the others have.
- **Undecided: is a folder with no subfolders `provided` or `none`?** WDSRC-R30 reads it as
  `provided` when the server serves an id for the folder itself and as `unsupported` when it does not,
  the only thing there is to observe. A caller that wants an empty base folder to mean "nothing to
  key" whatever the server serves must decide it, and the rule, the verdict and its test change with
  the answer.
- **One failed request for ids reads as a server with none**: a server that fails the request for ids
  once (a 503 while it is busy) and then answers the ordinary one is read, for that listing, as a
  server with no ids (WDSRC-R28); the next listing asks again and reads it right.
- **Undecided: should the sentence of a failing project sync name the NAS path to everyone who can open
  the project?** The failure is kept with the sync and read in the project's Files tab by everyone who
  can open the project, not only by the member whose connection it runs under, and its sentences name
  the path they concern: the base folder when the folder of the project cannot be looked for in it
  (WDSRC-R37), and the path of a request the server refused or did not find. A library sync's failure
  is worded the same way for the readers of the library. The other reading words a project's failure
  without the path, which takes from the member who has to find the folder the one thing that tells
  it from the others. A refused certificate is already said by its cause alone (WDSRC-R39).
- **A server that gives a deleted folder's id to a new one**: a project's sync takes the folder at its
  last place that carries the id it holds as its own folder (WDSRC-R36), and believes the id
  completely. On a server whose ids are recycled numbers, the sync of a deleted folder's project
  would mirror the new folder that took the id, and remove the files it held, with nothing to say
  so. Tale cannot tell such a server from one that does not; the operator's check, which asks for a
  second id after a delete, is the only guard.
- **One request per folder, on a new connection each time**: the guarded client dials afresh for
  every request, so a share of thousands of folders costs a handshake for each.
- **Undecided: should registering a project's sync again start one a person stopped?** It answers
  the sync as stopped (WDSRC-R22), so a stopped project sync stays stopped, and nothing in the app
  starts it again.
- **Undecided: should the project's Files tab offer to stop its sync?** Nothing in the app stops a
  project's sync; the stop door answers a member who can change the project (WDSRC-R26). The folders
  the sync fills stay refused for a delete (FOLDER-R9) until it is stopped, so the refusal says why
  and names no control, and a failing sync's other members are told to ask its owner.
- **Undecided: who takes over a project's sync when its owner's connection is gone?** Another
  member's sync import of the folder is refused (WDSRC-R23), and registering the project again
  answers the sync it has (WDSRC-R22), so only the owner reconnecting resumes it. If the owner has
  left the organization or lost the right to sync into the project, every run fails with the
  sentence that says so and removes nothing (ODRIVE-R20), and nothing hands the sync to another
  member: the way out is to delete the project, and only then to name another member in the
  automation, because the first member's syncs hold their folders until their projects are gone;
  the automation then makes the project again under the new member's connection, which reads the
  files again. The delete dialog keeps the project's files unless its box to delete them too is
  ticked, and the files it keeps move to the library, where every member can read them, whatever
  teams the project was open to; so the way out ticks the box, which hides every file of the project
  at once, those a person added by hand included, and removes them for good only when the
  organization's documents retention is on. The new member's project is not held back by the hidden
  files: its files carry other ids (WDSRC-R33).
- **Undecided: should a project's sync drop its files when its folder, found by its id, lists
  empty?** A tree that lists empty fails the run and removes nothing (WDSRC-R19), because a share that
  is not mounted lists empty too. For a project's sync that found its folder by the folder's id, so
  the folder is there, a person who moved every file out for good has no way to say so in the app: the
  run fails at every scan, the files stay, and the only exits are archiving the project, which also
  stops every later update, and deleting it. The other readings are to prune after a number of empty
  runs in a row, which a share that stays unmounted for hours would reach, or to let the owner confirm
  that the folder is empty for good.
- **Undecided: should removing a member delete their saved server connection?** The address, the
  user name and the sealed password stay with a member who is removed, disabled or demoted. No run
  of a project's sync that starts while the member may not sync into the project uses them
  (ODRIVE-R20); a run that is already going learns it at its next heartbeat, five minutes apart at
  most, and finishes the file in hand with them. The automation's run refuses a removed or disabled
  member before it opens them. A member who is still active but lost the role or the teams is
  refused later: the automation's run opens their connection and lists the base folder on the server
  first, and only then fails with `FOLDER_PROJECTS_MEMBER_CANNOT_SYNC` (CONN-R45). An erasure
  deletes them, but a member who is added again finds the NAS connected, and their projects' syncs
  go on. The drives' saved grants are kept the same way.
- **Undecided: what should erasing a project sync's owner leave?** Erasing a member deletes every
  sync that runs under their connection, a project's included, and removes every document they
  created, which is every file that sync mirrored: the project loses its whole server folder at
  once, with no notice, while the server still holds the files. A library sync's files go the same
  way. Handing the sync to another member, or pausing it, instead of removing it would keep the
  project's content.
- **Undecided: who is told when the server is away, and how often?** Every project's sync is its own
  failure episode with its own notice. With one connection and N projects under it, an outage fails
  N runs on each 15-minute scan and, after the hour, tells the owner N times (one bell row per sync):
  with 40 projects, 40 notices and 40 top-folder checks per scan from one account. The engine keeps
  no episode per server.
- **The same server folder in the library and in a project**: a folder must not be synced into the
  library and into a project at once, and WDSRC-R23 refuses the second sync of a folder, of a folder
  inside it and of one that holds it. A file of a sync known by a path is one document of the
  organization (`documents_org_external_unique`), and one that meets a document in the other place
  fails there and leaves that document as it is (ODRIVE-R11). A file of a project's sync known by its
  folder's key has an id of its own (WDSRC-R35), so it never meets the library's document of the same
  file: two syncs registered at the same moment, and a one-time import into the library of a project's
  file, mirror the file twice, and so does a project's sync registered for a folder whose library sync
  was stopped, which leaves the documents it brought in beside the project's. Mirroring a file in two
  places on purpose is not what the identity was built for.
- **A library sync of another member for another address of the server**: a library sync holds a
  folder against a project's sync of its own member under any address (WDSRC-R23), because one member
  has one connection. A sync another member made for another address of the same server cannot be
  told from one made for a different server that has a folder of that name, so it is not held, and it
  mirrors its tree into the library if that member connects the old address again.
- **A project's folder meets a library sync of another server's path**: a sync known by its folder's
  key names no server, so WDSRC-R23 holds it by the path its folder was last seen at, on any server,
  and a library sync of `/Projects` on a second server is refused beside it. The path is as old as the
  last run or call that wrote it, so a folder renamed on the server is held by its old name until then,
  and a sync that cannot find its folder holds its last place against a library sync, which names no
  id, until it finds its folder again or its project is deleted. A project's sync for a folder of
  another id at that place is not refused (WDSRC-R23).
- **No screen registers a project's sync**; the connector does, through the door above.
- **A project's sync registered during a rolling release**: an instance still on the previous image
  knows no project, would pick the sync's job up and run it as a library sync. Nothing prevents the
  connector from registering one before every instance serves the new image; the migration's header
  says to wait.
- **A known limitation: a project deleted with its content** hides its documents at once, as
  expired, and removes them for good only when the retention sweep runs, which it does only while the
  organization's documents retention is on; the shipped policy has it off. The documents still hold
  their source ids, and the member is part of the key of every file of a project known by its
  folder's key (WDSRC-R33, WDSRC-R35): a project made again for the same folder under the same member
  meets them as documents outside the project, so every file of it is left out (ODRIVE-R11), at every
  scan, until the sweep has removed them, while a project made under another member meets none of
  them. Archive a project instead of deleting it; the connector's guidance says so.
