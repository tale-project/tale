# Erasure — what a request to erase a person's data does, and what stops it

> **Prefix** `ERASE-` · **Docs** [`admin/governance/data-subject-requests`](../../../../../docs/en/platform/admin/governance/data-subject-requests.md)

An admin can file a request to erase the data of one person, for example after that person
asked for it. The request leaves a receipt that shows how far it got. These rules cover what
stops an erasure, what a retry does, what an erasure does to the work the person started, and
what it ends before it deletes their documents.
Who can file and approve a request, and the full list of what is erased, are not covered; see
Not yet.

## Legal holds

### ERASE-R1 · Data under a legal hold is not erased

A request for a person who is under a hold, or in an organization that is, is filed as
blocked (`LEGAL_HOLD_BLOCKS_ERASURE`): the receipt exists and records the hold, and nothing is
erased. A hold that is placed after the request was filed stops it the same way when it comes
to run, and that is written to the audit log.

- **Example**: The organization is under a legal hold. Ada files a request to erase Noah's
  data → the receipt reads blocked, and Noah's data is untouched.

### ERASE-R2 · A blocked receipt says whether the hold still applies

Each time a blocked receipt is read, the holds are checked again. It names the hold that
still covers the person, or says that the hold has been released.

- **Example**: The hold on Noah is released. Ada opens the blocked receipt → it says the hold
  was released, so she can retry.

## Retrying a request

### ERASE-R3 · Retrying a request that was blocked when filed starts its approval again

It does not run at once. Where the organization requires a second admin's approval, it waits
for that approval; where it requires a waiting period, the period starts over.

- **Example**: The organization requires two admins for an erasure. Ada retries a request that
  was blocked when she filed it → it waits for another admin's approval.

### ERASE-R4 · A request that got part of the way is retried at once, unless it ran too long

A request that started and did not finish, or was blocked when it came to run, is run again
without a new approval. A request that was stopped for running too long is not: what it erased
by then is not known, so its retry is refused and a new request is filed instead
(`NOT_RETRIABLE`). A request that has finished in the meantime is not run again either
(`NOT_RETRIABLE`).

- **Example**: An erasure removed most of Noah's data and failed on one step. Ada retries it →
  it runs again straight away.
- **Example**: An erasure of Noah's data ran too long and was stopped. Ada retries it →
  refused, and she files a new request.

## What an erasure does

### ERASE-R5 · An erasure removes or strips the person's name from the work they started

| What the person started | What happens to it |
| --- | --- |
| automation runs | deleted unless preserved by an unresolved legacy execution hold (`ERASE-R9`) |
| runs of a project agent | kept, with the person's identity replaced by a pseudonym |
| finished model API and direct automation model requests | deleted |
| model API and direct automation model requests still in progress | kept, with the person's identity replaced by a pseudonym |
| finished model calls Tale made for them (a chat title, Improve with AI, a transcription, the embeddings of their uploads and searches) | deleted |
| such model calls still in progress | kept, with the person's identity replaced by a pseudonym, so their cost is booked under it |
| a website scan a usage limit stopped while it was theirs to pay for | kept, no longer naming them: it resumes as the organization's |
| the versions of automations they saved or whose tests they checked, and the deploys, triggers (and the member they named in one), project installs and deletions they made | kept, with the person's identity replaced by a pseudonym; version document/package content and test reports stay unchanged |

The receipt counts each of these steps. Automation runs are retired before their model
requests lose the identity, so an admitted call that finishes later books only under the
pseudonym. A failed prerequisite keeps the affected cleanup partial and retryable.

- **Example**: Noah started twelve automation runs. Ada's erasure of Noah completes → the
  twelve runs are gone, and the receipt counts them.

### ERASE-R6 · A review that waited on the erased person is handed to the next reviewer

A task or document that was waiting for that person's review does not stay stuck: it goes to
whoever is next in line for it, and what still names the person is then replaced by a
pseudonym. A review that was given to someone else in the meantime stays with them. When the
hand-over fails, the person's name is still removed.

- **Example**: A task was waiting for Noah's review when his data is erased → the review goes
  to the next reviewer, and the task no longer shows Noah's name.

### ERASE-R11 · An erasure ends the person's cloud connection and syncs before their documents

A sync files what it reads as the member whose connection it runs under, and an erasure leaves
the member's seat as it is, so the member may still sync into a project. The erasure therefore
deletes the person's OneDrive, Google Drive and WebDAV connections first, so that a sync run
that starts later finds no connection to run under, then their syncs, so that none is started,
and only then their documents. The receipt counts the connections, the syncs and the documents
as separate rows.

- **Example**: Noah is an editor and lends his NAS connection to forty project syncs. Ada's
  erasure of Noah deletes the connection and the forty syncs, then the files they brought in →
  no sync starts afterwards and fills a project with Noah's files again.

## Filing a request

### ERASE-R7 · A request states one of the listed reasons

A reason that is not on the list is refused.

- **Example**: A request arrives with a reason the form does not offer → refused.

### ERASE-R8 · Too many requests in a short time are refused, and the refusal is recorded

A request over the limit is written to the audit log as denied. When the limit itself cannot
be checked, the request fails with an error; it is not recorded as a denial.

- **Example**: A script files erasure requests in a loop → after the limit they are refused,
  and each refusal is in the audit log.

## Preserved automation runs

### ERASE-R9 · An erasure preserves held runs and deletes other eligible runs

The erasure removes the person's unheld automation runs in this organization and counts
deleted and preserved runs separately. Any preserved legacy run keeps the receipt partial
with an execution-hold reason. A stop request or a retry does not release that hold, erase
its evidence or allow its task to restart. This is separate from a legal hold. Summary counters
and the category breakdown read both historical count shapes and agree on erased rows.

- **Example**: Noah started two runs and one is held after an upgrade. Ada's erasure removes
  the unheld run → the receipt shows one erased, one preserved and a partial result.

### ERASE-R10 · An erasure removes the runs that replay the person's runs

A run someone started by running one of the person's runs again carries what that run was
given, and a run started from one of its steps carries its results too. The erasure removes
each such run with the person's runs, and the runs that replay those in turn, also when the
person's run itself was deleted first, unless an execution hold preserves it; the receipt
counts them with the person's runs, and a held one among the held.

- **Example**: Ada ran Noah's failed import again after fixing it. Ada's erasure of Noah
  removes Noah's run and Ada's replay of it → the receipt counts both.

## Not yet

- **Who can file, approve and retry a request**, and the second admin's approval itself: see
  the approvals spec for who can decide an erasure approval.
- **Everything else an erasure removes**: chats, documents, files, preferences, the person's
  name and id in other people's mentions of them, and the rest (`service.ts`). An integration
  lane covers the hand-over of reviews; the guard does not read it.
- **The waiting period** before an approved request runs, and the receipt's states.
- **A sync run that is already under way** when an erasure starts is not stopped by it: it keeps
  the token it holds and goes on filing what it reads as the person, after their connection and
  syncs are deleted, until it ends. A run of a library sync (OneDrive, Google Drive or WebDAV, not
  a project's) that was claimed before the erasure and has not begun to import also writes its sync
  row again when it does, so that row, now under the erased person's id, outlives the erasure; a
  project's run in the same place finds its row gone and stops. `ERASE-R11` covers the runs that
  start later.
- **A request that takes too long**: one still running more than 35 minutes after it started
  is marked as failed with a message, and the audit log records it
  (`recoverStuckErasureRequests` in `service.ts`). Only the integration lane holds this; its
  retry is `ERASE-R4`.
