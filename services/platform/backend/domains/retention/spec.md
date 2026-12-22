# Retention — what the automatic cleanup deletes, what it spares, and what it records

> **Prefix** `RETAIN-` · **Docs** [`admin/governance/policies-and-limits`](../../../../../docs/en/platform/admin/governance/policies-and-limits.md)

An organization can set how long each kind of data is kept. A cleanup runs on a schedule and
deletes what is older than that. These rules cover what the cleanup spares, what it records
about what it destroyed, and what happens when it fails part-way. The periods themselves and
the trash are not covered; see Not yet.

## What the cleanup spares

### RETAIN-R1 · The cleanup never deletes the data of a person under a legal hold

Data created or owned by a held person is left out of every pass, however old it is. In the
audit log, the cleanup stops at the first entry that is by the held person or about them, and
keeps everything from there on.

- **Example**: Noah is under a legal hold. The retention period for documents is one year, and
  Noah has a document from three years ago → it is not deleted.

### RETAIN-R2 · An organization under a hold loses nothing to the cleanup

The run is recorded as started and completed, and destroys nothing.

- **Example**: The whole organization is under a legal hold → last night's cleanup is on
  record, with nothing deleted.

### RETAIN-R3 · A category that is switched off, or has no period, is left alone

- **Example**: The organization has set no period for its audit log → the cleanup deletes no
  audit entries.

### RETAIN-R4 · An organization without a valid retention policy is not cleaned up at all

Nothing is deleted and nothing is recorded for it.

- **Example**: An organization's retention settings are damaged → the cleanup skips it.

### RETAIN-R5 · A minimum for the audit log below 180 days is not accepted

A deployment can give an organization bounds for its retention periods. Bounds that put the
audit log's minimum below 180 days are not applied: the reason is written to the server log,
and the organization is treated as having no bounds at all.

- **Example**: A deployment sets a 179-day minimum for an organization's audit log → the
  bounds are ignored, and the server log says the minimum must be at least 180 days.

### RETAIN-R10 · A file in a chat is kept for as long as the chat is kept

The cleanups of temporary files delete only loose files: an upload that never reached a chat,
a file whose chat no longer exists, and a file an agent made that no chat holds. A file in a
chat that still exists is left alone, however old: one sent in the chat, made in it, or added
to its message box. So is a file in a chat in the Trash or waiting out its recovery window,
because restoring a chat restores its files. When the chat is deleted for good its files are
loose, and the next cleanup deletes the ones older than the period. The files of a task's
discussion or of an agent run's transcript are not chat files.

- **Example**: Mia sent a contract in a chat nine days ago, and the organization deletes
  temporary uploads after seven days → the contract is still in the chat, and it opens. Noah
  added a file to a new chat last week and closed the tab without sending → the cleanup deletes
  it.
- **Example**: Mia's chat is deleted for good → her contract is loose from then on, and the
  next cleanup deletes it, because it is older than seven days.

## What the cleanup records

### RETAIN-R6 · Each run records the policy it enforced and what it destroyed, per category

A run opens with an entry that states the policy in force and the holds in effect. For each
category it destroyed something in, it writes one entry with the counts, in the same step as
the deletion, so the record and the deletion stand or fall together. A category that
destroyed nothing gets no entry.

- **Example**: A run deletes 40 old conversations and nothing else → the audit log has the
  run's opening entry and one entry for conversations, with 40.

### RETAIN-R7 · A cleanup that fails says so, and carries on with the next organization

When one record that was due could not be deleted, the run is recorded as failed, with that
record counted apart from what was destroyed. An error in one organization's run is charged to
the category it happened in, and the cleanup moves on to the next organization.

- **Example**: A file store error keeps one document from being deleted → the run is recorded
  as failed with one record not destroyed, and the other organizations are still cleaned up.

## What goes with a deleted record

### RETAIN-R8 · Deleting an old conversation also removes its email content from search

The bodies of the emails that were indexed for search are released with the conversation, and
its emailed attachments with it. A conversation kept because of an attachment loses nothing.

- **Example**: A two-year-old conversation is deleted by the cleanup → its emails no longer
  turn up in knowledge search.

### RETAIN-R9 · Hiding an expired document also retires the knowledge entries it backed

- **Example**: A document behind a knowledge entry passes its retention period → the document
  is hidden, and the entry goes with it.

## Not yet

- **The periods**: which categories exist, their defaults and limits, and who can set them
  (`routes.ts`).
- **The trash**: how long a deleted record can be restored, and emptying it.
- **How much one run deletes** before leaving the rest to the next run.
- **Automation runs and the audit chain**: the order in which the two are locked when runs are
  deleted. Its tests are about that order, not a rule a reader would look up.
- **Undecided: does a file added to an existing chat and never sent belong to the chat?** The
  page names the chat when it registers such a file, so RETAIN-R10 reads it as in the chat and
  keeps it for as long as the chat. Reading the chat's messages instead would show that none holds
  it and let the cleanup delete it, at the price of a scan of the messages that the cleanup does
  not make.
- **A chat forked from another**: it shows the original's attachments, but those files stay bound
  to the original chat, so they live as long as the original does, not the fork.
