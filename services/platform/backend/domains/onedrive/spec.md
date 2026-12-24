# OneDrive — what a sync keeps in step, and who is told when it stops working

> **Prefix** `ODRIVE-`

A person who has connected their Microsoft account can import files from OneDrive and
SharePoint once, or keep a folder in sync: files added or changed in the folder are imported
again, and files removed from it are removed from Tale. These rules cover what a sync keeps
in step, what it never touches, what happens when the folder is gone, and who is told when a
sync keeps failing. The connection itself is in the cloud import spec; see Not yet.

## What a sync keeps in step

### ODRIVE-R1 · A sync removes a document whose file disappeared from the synced folder

Only documents the sync itself imported are removed.

- **Example**: A folder is kept in sync. Someone deletes `draft.docx` in OneDrive → at the
  next sync the document `draft.docx` is removed from Tale.

### ODRIVE-R2 · A sync never touches a document that someone uploaded or another sync owns

- **Example**: Mia uploads a file by hand into the folder a sync files into → the sync leaves
  her file alone, however the OneDrive folder changes.

### ODRIVE-R3 · A file that has not changed is not downloaded again

A file is unchanged when Microsoft's fingerprint of its content is the same. For a file
without one, its size and the time it was last changed are compared.

- **Example**: A sync runs every hour over a folder of 200 files, one of which changed → one
  file is downloaded.

### ODRIVE-R4 · Synced files keep their folders, under the place the sync files into

A subfolder of the synced folder becomes a subfolder under the destination, not beside it.

- **Example**: A synced OneDrive folder has a subfolder `2026`, and the sync files into the
  library folder `Finance` → the files of `2026` land in a subfolder `2026` under `Finance`.

## When the synced folder is gone

### ODRIVE-R5 · When the synced folder was deleted at the source, its documents are removed

A sync whose folder no longer exists, or sits in the provider's trash, removes the documents
it had imported and reports that the source was deleted. A folder that still exists and is
merely empty is treated as emptied: its documents are removed the usual way. A listing that
fails while the folder still exists removes nothing and fails the run.

- **Example**: Mia deletes the OneDrive folder a sync was following → at the next run the
  documents the sync had imported are removed, and the sync shows that its source is gone.

## When a sync is stopped

### ODRIVE-R6 · Stopping a sync also ends a run that is in progress

This holds when the sync is cancelled, when the folder it files into is deleted, and when a
file that was synced on its own is moved to the trash. A sync that is switched on again starts
clean.

- **Example**: A sync is half-way through a large folder when Mia cancels it → the run is
  recorded as cancelled, and the sync is off.

## Being told about a failing sync

### ODRIVE-R7 · The owner of a sync is told at once when its account must be reconnected

The notice of a failing sync, this one and the one of ODRIVE-R8, quotes the synced folder's name and
the run's reason cleaned, for every provider: the drives' as well as the WebDAV source's. The name
loses its control characters and the marks that redraw the text beside it, its double quotes become
single ones and it is cut at 80 characters, and the reason goes through the same cleaning, so that a
name or a sentence a server chose cannot pass for Tale's own words.

- **Example**: Mia's Microsoft access is withdrawn. Her sync runs → she gets a notification
  that the account must be reconnected.
- **Example**: Mia's OneDrive folder is named `Plans "2026"`, and her Microsoft access is
  withdrawn → the notice names the folder `Plans '2026'`.

### ODRIVE-R8 · A sync that keeps failing for another reason is reported after an hour

A failure that may pass, such as an outage at the provider, is not reported at first. Once
the sync has been failing for an hour, its owner is told, once. The same cause is not
reported again. When the failure turns into "the account must be reconnected", that is
reported at once.

- **Example**: Microsoft's service is down for ten minutes → Mia is told nothing. It is down
  for two hours → she is told once.

### ODRIVE-R9 · A sync that works again clears its failure notice

The first successful run after a failure marks the notice as read and refreshes the page that
shows the sync.

- **Example**: Mia reconnects her account and the next sync succeeds → the notification about
  the failing sync is cleared.

## A sync that files into a project

The WebDAV file source can keep a folder of a member's server in sync into one project instead of the
library: the project IS its server folder, and only people who can read the project find what is in
it. It is this engine, told where to file; the drives always file into the library. How such a sync
is registered is in the WebDAV file source spec.

### ODRIVE-R10 · A sync for a project files into that project and nowhere else

The folders and documents it creates belong to the project: they carry its id and no team, because
the project decides who sees them. None of them is in the library. A sync with no project files into
the library, as before.

- **Example**: Ada's project Alpha syncs the NAS folder Contracts, which holds `Offer.pdf` and a
  subfolder `2026` → both land in Alpha's files, none in the library, and a search of Alpha finds the
  offer.

### ODRIVE-R11 · A sync leaves a document of the same file in the other place as it is

A source file a sync knows by its path is one document of the organization. When the same file is
already a document of the library or of another project, a project's sync neither adopts, moves nor
refreshes it; and when it is already a document of a project, the library's sync of the same server
does not either, whether it is a run or a one-time import. A project deleted with its content leaves
its documents in no project, expired, which the next sync of the same file meets as the library's
until the retention sweep removes them, which it does only while the organization's documents
retention is on. Either way the document stays where it was and the file is left out of the run
(ODRIVE-R19). So a folder, or a folder inside it, is not to be
synced into the library and into a project at once, whichever came first. A project's sync that knows
its files by the key of its folder has ids of its own (WDSRC-R35) and never meets the library's
document of the same file: registration, which refuses the second sync of a folder (WDSRC-R23), is
what keeps the two places apart.

- **Example**: Noah mirrors the whole share into the library. Alpha's sync, made without its folder's
  id, finds `Offer.pdf` there → the library's document is untouched, and the run leaves one file out.
- **Example**: Alpha, made without its folder's id, already mirrors `Offer.pdf`. Noah syncs the whole
  share into the library → Alpha's document stays in Alpha, bound to Alpha's sync, and the library's
  run leaves one file out.

### ODRIVE-R12 · An archived project pauses its sync, and a restored one resumes it

While the project is archived its sync's run contacts no server and writes nothing, and says it is
paused instead of failing; a failure that was open stays as it was, and nobody is told. When the
project is restored the next scan runs the sync again, with nothing to set up.

- **Example**: Mia archives Alpha → the next run reports paused and the NAS is not asked. Ada restores
  it → the next run brings in what changed meanwhile.

### ODRIVE-R13 · A project's sync reads only its own project's documents

To decide what left the folder it looks at the documents of its own project, never at the
organization's. A project's sync does not slow down as the organization's projects grow. A library
sync of a source that can hold a project's sync (the WebDAV source) reads the library's documents
alone, never a project's, for none of them is its own to remove; the drives' syncs read what they
always read.

- **Example**: Ada's organization has forty projects, each with a sync → Alpha's run reads Alpha's
  documents, not the other thirty-nine projects'.
- **Example**: The same organization also syncs a library folder of the NAS → its run reads the
  library's documents of the NAS, not the forty projects' files.

### ODRIVE-R14 · A project's sync is made by one door and no run or import changes it

A run only reads its sync: it never makes, re-binds or wakes it, and the one thing it writes is the
name its folder has now (ODRIVE-R18). A run whose project was deleted meanwhile stops, so no library
sync of the same folder appears in its place. Choosing the same server folder for the library leaves
the project's sync as it is (the library's import is refused, WDSRC-R23), and deleting a library
folder whose path matches stops no project's sync.

- **Example**: Noah selects Contracts for the library while Alpha already syncs it → Alpha's sync keeps
  its owner and project, and nothing new is registered.

### ODRIVE-R15 · A project's synced folder has no folder of its own in the project

The files at the top of the server folder become documents of the project with no folder, and each
of its subfolders a folder at the top level of the project's tree: no folder named for the server
folder lies between. A server folder renamed on the server therefore renames and moves nothing in the
project. What a library sync keeps as its `item_path`, the library path it files under, a project's
sync does not have — it is empty, because the project's root is where it files — and its name for
the server folder is only what notices call it. A folder the sync emptied is removed, up to and
including the folder at the top.

- **Example**: Ada's project Alpha syncs the NAS folder Contracts, which holds `Offer.pdf` and
  `2026/Plan.pdf` → Alpha's files hold `Offer.pdf` at the top and a folder `2026` holding `Plan.pdf`;
  there is no folder `Contracts`.
- **Example**: Noah deletes `2026` on the NAS → the next run removes `Plan.pdf` and the emptied folder
  `2026`, and `Offer.pdf` stays.

### ODRIVE-R16 · A project's sync leaves what a person put in the project alone

A run removes only the documents it made, which carry its own id, and the folders those leave empty.
A file a person uploaded to the project, at the root or in a folder, is never removed, replaced or
renamed by a run, whatever the server folder does, and a person's file with the name of a server
file stays beside it. A folder that still holds a person's file or folder is kept, and so is a
person's folder that holds nothing of the sync's.

- **Example**: Mia uploads `Notes.docx` to the root of Alpha. The NAS folder loses `Offer.pdf` → the
  next run removes the offer, and `Notes.docx` is still at the root.

### ODRIVE-R17 · The notice of a failing project sync opens that project's Files tab

A project's sync has no row in the library, so the library's listing shows nothing wrong. The
notification and the e-mail open the project's **Files** tab, where the sync is marked as failed
and its reason and way back are read.

- **Example**: Alpha's sync has failed for an hour, and Ada's account runs it → her notification
  opens Alpha's **Files** tab, where the failed sync is marked; Noah's failing library sync still
  opens the Documents list that holds it.

### ODRIVE-R18 · A run first asks where its synced folder is, when its source can say

A source that knows its folder by an id that outlives the folder's name (a project's WebDAV sync) is
asked at the start of every run where the folder is now. The run then lists, files and removes by what
it finds there, so a folder that was renamed is the same folder and none of its documents is touched.
When the source cannot find the folder, the run fails before it lists anything, with the source's own
sentence, and removes nothing; the failure is told like any other, and the first run that finds the
folder again ends it. A source that cannot find a folder by an id is not asked and runs as it always did.

- **Example**: Ada's project Alpha syncs a NAS folder that Noah renames overnight → the next run finds
  the folder under its new name, brings in what changed and keeps every document it had.
- **Example**: Noah moves the folder out of the one it sat in → the run fails and says the folder is no
  longer there, nothing is removed, and Alpha's **Files** tab marks the sync as failed until the folder
  is found again.

### ODRIVE-R19 · A sync that left some files out says so, and is not a failed sync

A run that reached its source but could not bring in some of its files, such as a file that is
already a document elsewhere (ODRIVE-R11), one that is too large, or one the server refused, is not
a failed run. The sync stays on, brings in every other file, and tries again at the next scan, and
nobody is notified, since nothing has to be reconnected. A reader of a project's sync is told that it
left files out, which is not that it is healthy: how many, and the first few by name with their
reason, until a run brings in every file. A sync that waits for an archived project says it is paused
instead (ODRIVE-R12), and one that stopped working is a failed sync before it is this. The drives'
syncs say no more than they did: their rows keep how many files were left out, and neither a name,
a vendor's answer nor a `partial` listing.

- **Example**: Alpha's sync of the NAS folder `Clients` brings in `Offer.pdf` and finds `Annex A.txt`
  already a document of the library → `Offer.pdf` arrives, Alpha's **Files** tab says one file of the
  server folder could not be synced, its dialog names `Annex A.txt` and the reason, and nobody gets a
  notification.
- **Example**: Ada deleted Alpha with its content, and her automation made it again while the folder
  was still on the NAS → the new project's sync says that `Annex A.txt` is a document a deleted
  project left behind, and goes on saying so at every scan until the retention sweep has removed it,
  which it does only while the organization's documents retention is on; then it fills the project.

### ODRIVE-R20 · A project's sync stops while its member may not sync into the project

A project's sync reads the server with one member's connection and files what it reads as that
member, for everyone who can open the project, so each run asks again what registering the sync
asked (WDSRC-R20): that the member has a seat that is not disabled, a role that adds files to the
knowledge base, and a place in the project's teams. When they have not, the run fails before the
server is asked anything, with the sentence that says which and that nothing was removed, and
removes nothing. A run that is going asks again at every heartbeat, five minutes apart: when they
may no longer, it finishes the file in hand, begins no other, removes nothing and fails with the
same sentence. The one exception is a run that is already removing what left the folder when the
answer comes: it completes that removal and then fails with the sentence. A question that cannot be
answered leaves the run going and is asked again. The sync goes on by itself at the first run after
they may again. The notice of that failure goes only to a member who can still open the project, and
a notice nobody was given is not counted as told: the first failed run after they may read the
project again tells them. A library sync is not asked: it runs as it did. A project that is deleted
while its run is going ends the run the same way at the next heartbeat, with the sentence that says
the project was deleted and nothing removed; the sync's row went with the project, so nobody sees
that failure.

- **Example**: Mia leaves the organization, and Alpha's sync runs under her connection → Alpha's next
  run fails with the sentence that the member is no longer active, the NAS is not asked, no file
  is removed, and Mia is told nothing. Her seat comes back → the next run reads the folder again.
- **Example**: Ada deletes Alpha while its first fill is under way → at the next heartbeat the run
  finishes the file in hand and ends with the sentence that the project was deleted, nothing is
  removed, and the sync's row, which went with the project, shows that failure to nobody.

### ODRIVE-R21 · A WebDAV sync runs in a slot of its own and within a time limit

A sync of the WebDAV source reads a server somebody else runs, so it takes one slot of a worker for
itself, and a slow one holds no other. An organization runs at most four at once across every
worker, so a first fill of forty projects, or a server that is away for each of them, leaves slots
for the other organizations: the rest wait their turn in the queue. A run has six hours. When it
reaches them, or its worker is shutting down, it finishes the file in hand and begins no other. It
keeps what it read, removes only what left the folder and stamps that it stopped. It is stamped as
stopped only when it was told to stop before it had read every file: a run that had read them all
ends as any run does, whether it left files out or not, even when the signal came during its last
file. A stopped run's stamp carries none of the reasons why files of that run failed, and the next
run says them again. A stop is not a failure: the server answered, so no failure episode opens (and
one that was open ends), nobody is told, and the next scan's run goes on with the rest. A run whose
worker was killed stops counting against its organization within about two minutes. At the end of a
run, whatever it did, the source lets go of what it kept for it. The drives' syncs run as they did,
but for the cleaned name and reason in their failure notices (ODRIVE-R7).

A shutdown reaches a run only between two files, and a worker waits for its jobs no longer than its
stop drain (`SHUTDOWN_DRAIN_MS`, 90 seconds by default on a worker). A run whose file in hand, or
whose listing, ends within it stops as said. A run whose listing or download outlasts it is cut by
the exit: it stamps nothing, its row still reads running, and the next scans' jobs find it claimed
and do nothing until its claim goes stale, 30 minutes after its last heartbeat, so the sync goes on
30 to 45 minutes after that heartbeat. Either way no failure is shown and nobody is told. Only the
queue calls a stop at the six hours a failure: pg-boss records such a job as failed ("handler
execution exceeded") and frees its slot at that moment, while the run still finishes the file in
hand and stamps its stop, and the sync's row, its notices and its Files tab treat it as no
failure.

- **Example**: Ada's organization syncs forty projects for the first time → four run at once and the
  others wait; another organization's sync starts at once in a free slot.
- **Example**: A share of 20,000 files takes more than six hours to read → the run stops after the
  file in hand and is not marked as failed, and the next scan's run goes on with the files not read;
  after two such stops nobody has been told that the sync is failing.
- **Example**: A worker is restarted while a run downloads a file that takes five minutes → the exit
  comes after 90 seconds, in the middle of the file: the run stamps nothing and its row reads
  running, no job takes the sync up until that claim has gone stale, and the sync goes on 30 to 45
  minutes after the run's last heartbeat, with nobody told.

## Not yet

- **A library sync outlives its member's seat**: a sync of the library is not asked whether its
  member is still a member (ODRIVE-R20), so a drive's sync, or a WebDAV sync of the library, whose
  member left goes on under the grant they saved and files as them. **Undecided: should a library
  sync stop when its member may no longer add files to the library?**
- **A library sync that left files out is not marked**: the listings tell the folder row of a WebDAV
  library sync `partial`, as they tell a project's sync, but only a project's **Files** tab marks it.
  **Undecided: should the library mark a synced folder whose last run left files out?** A file that
  can never be brought in, such as one that is too large, would keep the mark for as long as it stays
  in the folder. A drive's folder is not told at all (ODRIVE-R19).
- **A run in flight hides what the last one left out**: a run's claim stamps the row `running` until
  it ends, so for the seconds or minutes a run takes, a sync that left files out reads as kept in step
  again, and says so again once the run ends (a Files tab that is open is told at the end of every run that
  leaves files out, or that ends the mark). A failure is told by the row's status and keeps showing.
- **Connecting a Microsoft account, and renewing its access**: see the cloud import spec.
- **Browsing OneDrive and SharePoint**, the limits of a listing, and the request allowance
  per organization (`routes.ts`, `core/onedrive/list_files.ts`).
- **A one-time import**: which files it brings in, and what it does when the connection ends
  part-way. It follows the Google Drive spec's rules; its tests are not named here.
- **The size limit of one imported file**, and the words a refused file carries.
- **Two runs of one sync at the same time** (`service.ts`).
- **Indexing and billing of a project's synced documents**: the indexer reads the project, and the
  spend it books, from the document that holds the file, so a mirror is indexed and billed as the
  project's. No test of this workspace follows a mirror from the sync to the indexer or to the usage
  ledger.
- **A run already under way when its project is archived** finishes: the pause is decided when a run
  starts, and the run does not look again between files.
- **A member who disconnects their server connection during a run** does not stop it: the run
  holds the password it opened with until it ends, six hours at most, and the next run is refused
  (ODRIVE-R20 asks whether the member may sync, not whether the connection is still theirs to use).
- **A single file synced into a project**: only a folder can be registered for a project today, and
  nothing in the engine gives a project's file sync a rule of its own.
- **A person's folder that holds a mirror** is taken for the sync's, and is removed once it holds
  nothing, though a person made it: a folder with the name of a server subfolder (a folder name is one
  per place, without regard to case) that the sync files into, and a folder a person moved a mirror
  into. It is then the sync's (FOLDER-R9). **Undecided: should a folder a person made be kept when
  the last mirror leaves it?**
