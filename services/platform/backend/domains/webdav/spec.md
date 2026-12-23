# WebDAV — who can create an app password, and what revoking one does

> **Prefix** `WEBDAV-` · **Docs** [`connectors/webdav`](../../../../../docs/en/platform/connectors/webdav.md)

With WebDAV a person mounts their organization's documents as a network drive. The drive
signs in with an app password made for one device. These rules cover who can create an app
password, what is kept of it, what revoking one does, and the id a client may ask of a folder or
document. What the mounted drive can read and change is not covered; see Not yet.

## App passwords

### WEBDAV-R1 · Only owners, admins and developers can create an app password

Any other member is refused, and nothing is created.

- **Example**: Mia is a member. She generates an app password for her laptop → refused.

### WEBDAV-R2 · An app password is shown once, and only its first characters are kept on record

The audit log records that a password was created, with its label and its first characters,
never the password. A label is 1 to 64 characters; a request without a valid label is refused
with a message that names what is wrong.

- **Example**: Noah generates an app password labelled `MacBook` → he sees the password once,
  and the list afterwards shows `MacBook` with the password's first characters.

### WEBDAV-R3 · A person can revoke only their own app passwords

A password that belongs to someone else, or to another organization, is answered as not found,
and nothing is recorded.

- **Example**: Ada, an admin, revokes Noah's app password by its ID → not found.

### WEBDAV-R4 · Revoking an app password frees what the device had locked

The password is marked as revoked, the file locks its device was holding are released, and
the revocation is written to the audit log, all together. Revoking a password that is already
revoked changes nothing.

- **Example**: Noah's laptop had a document locked for editing when he revokes its password →
  the document is unlocked, and the laptop can no longer sign in.

## An item's id

A client that keeps its own copy of a folder (another Tale reading this one as a file source, a sync
client) can ask for the id of a folder or document, as it would of Nextcloud, to know it again after
a rename or a move.

### WEBDAV-R5 · A request that names an item's id is answered with it

A client that asks for `oc:fileid` is told the id of the folder or document it asks about. A request
for everything or for the names of everything does not list it. The organization root, `documents/`
and `.trash/` are no rows and have no id: the request finds it among what is not kept.

- **Example**: Noah's laptop asks for `oc:fileid` of `Contracts/` and of `Offer.pdf` → it is told one
  id each; a request for everything names none.

### WEBDAV-R6 · An item keeps its id when it is renamed or moved

The id is the folder's or document's own, never made from its name or its place, so a client that
kept it finds the item again after a rename or a move.

- **Example**: Mia renames `Contracts` to `Contracts 2027` and moves it into `Archive` → a request at
  the new address answers the id it had before, and the old address answers 404.

### WEBDAV-R7 · An id is given only for what the asker may already see

A folder or document the asker cannot see (another team's, a project's file, another organization's)
is neither listed nor found, so no id is told for it: the id adds nothing to what they could read.

- **Example**: Noah is not in the legal team → asking for `Legal/` answers 404 and no listing names
  its id; a member of the team is told it.

### WEBDAV-R8 · An item's id cannot be set or removed

The id is the server's own, so a request to set or remove it is refused as for every property the
server computes (403, `cannot-modify-protected-property`), and no answer says it was written.

- **Example**: Noah's sync client tries to give `Contracts/` the id `forged-1` → it is refused for
  `oc:fileid`, and the folder keeps the id it had.

## Not yet

- **Other id properties**: only `oc:fileid` is served; `DAV:resource-id` (RFC 5842) and `oc:id` are
  not.
- **A folder of more than 1,000 entries is listed cut**: the door answers the first 1,000 and says so
  in a `Tale-Truncated` header. A client that reads the header (another Tale reading this one as a
  file source does) knows the list is not whole; one that does not takes the 1,000 for the folder.
- **What a mounted drive can read and change**: which documents and folders it shows, and how
  a copy, a move or a delete there acts on documents (`handlers.ts`).
- **Signing in with an app password**, and the refusal after too many wrong attempts.
- **File locks**: how long one lasts and who can break it.
