# WebDAV file source — what a sync from a NAS or file server brings in, and when it stops

> **Prefix** `WDSRC-` · **Docs** [`webdav-import`](../../../../../docs/en/platform/knowledge/webdav-import.md)

A member can connect a WebDAV server of their own — a Synology NAS, Nextcloud, any server that
speaks WebDAV — browse it, import files from it once, or keep a folder in sync with the
knowledge base. These rules cover what a connection is, which servers a deployment lets a member
reach, what a sync reads and when it removes something, and what happens when the server or its
password stops working. How a folder sync is scheduled, claimed and reported is the cloud-drive
engine's, shared with OneDrive and Google Drive; see Not yet.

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

A folder with more than 10,000 entries (an answer past 8 MiB counts as more), a tree of more than
20,000 files or 5,000 folders, or a walk of the tree that takes more than ten minutes is refused,
and nothing is removed because of it.

- **Example**: Noah syncs a share of 30,000 files → the run fails with a sentence asking him to
  select smaller folders, and no document is removed.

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

### WDSRC-R10 · Something is removed from Tale only when a listing that succeeded no longer names it

A file or folder that the listing of its folder no longer names is removed with its mirror. A
server that is unreachable, refuses access or fails, an entry it could not read, and a synced folder
or file it says is not there remove nothing.

- **Example**: Ada's NAS is switched off during a run → the run fails, and her documents stay; Noah
  deletes a file on the NAS → the next listing of its folder no longer names it, and its mirror is
  removed.

### WDSRC-R19 · A synced folder that is not found, or lists no file at all, fails the run and removes nothing

A server knows a file by its path, so a folder that was renamed or moved, a share that is not mounted
at the moment, and one that was deleted look alike, and so does a tree that lists empty. Such a run
fails with a sentence that says what to do; the sync stays and the documents stay. When the folder
is back at its path, or files return, the next run heals it. Stopping the sync (documents stay) or
deleting its folder (documents go) is how its owner says the files are gone for good.

- **Example**: Ada's encrypted share is not mounted after the NAS rebooted → her sync fails with
  "not found on the server … nothing was removed"; once she unlocks the share the next run succeeds
  by itself, and no document was lost.
- **Example**: Mia empties the whole synced folder on purpose → the sync fails and tells her to stop
  it or delete its folder; her documents stay until she does.

## Which server a sync belongs to

### WDSRC-R11 · Two servers never share a document, even at the same path

A synced file is known by its server and its path. Two servers holding `/Shared/plan.pdf` are two
documents; a second member who syncs the same folder of the same server takes the sync over.

- **Example**: The Zurich NAS and the Bern NAS both hold `/Shared/plan.pdf` → Tale holds two
  documents, one per server.

### WDSRC-R12 · A sync made for another address fails and removes nothing

A member's connection can move to another address. Syncs made for the old address then fail with
a sentence that says so, and their documents stay until the member connects the old address again
or stops them and starts new ones.

- **Example**: Ada changes her connection from the NAS's LAN address to its public name → her
  existing syncs fail with "another server address" and nothing is deleted.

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
- **Renames and moves**: a file or folder is known by its path, so a file renamed on the server is a
  removal and a new document, and a renamed synced folder fails its sync until it is stopped and
  started again for the new name.
- **One request per folder, on a new connection each time**: the guarded client dials afresh for
  every request, so a share of thousands of folders costs a handshake for each.
