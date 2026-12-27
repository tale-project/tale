# API keys — whose a key is, what it reaches, and whose limits its spend counts toward

> **Prefix** `APIKEY-` · **Docs** [`admin/api-keys`](../../../../../docs/en/platform/admin/api-keys.md)

An API key lets a program call Tale's REST API, its MCP server and its model endpoints. A person
can make their own key, which works in each of their organizations that lets them hold one — or,
signed in through single sign-on or an authenticating proxy, in that one organization. An Owner or Admin can also make a
key for another member, for a team, for a project or for the organization itself; such a key
works in that one organization only. These rules cover who can make which key, what a key acts
as and reaches, when it stops working, who sees it, and whose limits its spend counts toward.
A project's own limit, which binds its keys too, is the governance spec's (`GOV-R14`).

## Who can make a key, and for whom

| Key for          | Who makes it                  | Acts as                              | Works in                         |
| ---------------- | ----------------------------- | ------------------------------------ | -------------------------------- |
| Yourself         | anyone the create rule admits | you, with your role                  | every organization of yours that admits it (`APIKEY-R14`) |
| Yourself, signed in through single sign-on or a proxy | anyone the create rule admits here | you, with your role here | this organization |
| Another member   | an Owner or Admin             | that member, with their role         | this organization                |
| A team           | an Owner or Admin             | its own identity, with a chosen role | this organization                |
| A project        | an Owner or Admin             | its own identity, with a chosen role | this organization                |
| The organization | an Owner or Admin             | its own identity, with a chosen role | this organization                |

### APIKEY-R1 · Only owners and admins make a key for someone or something else

Anyone the create rule admits may make a key of their own (`API_KEY_CREATE_FORBIDDEN`), bound to
one organization when they signed in through single sign-on or a proxy (`APIKEY-R13`). A key for
another member, a team, a project or the organization is made by an Owner or Admin of that
organization (`API_KEY_OWNER_FORBIDDEN`).

- **Example**: Mia, a member, opens Create API key → she can make only her own key. Ada, an
  admin, can also make one for Mia, the Finance team, the Launch project or Acme.

### APIKEY-R2 · A key made for a member acts as that member, in this organization only

The key has the member's live role and teams, and stops working when they leave or are disabled
here — or once whoever made it is no longer an Owner or Admin above them: a key never carries
more authority than its maker could hand out today, and the keys a maker made end when the maker
leaves. It authenticates as an identity of its own, so it never works in another organization the
member belongs to, not even on an image that does not know about it. The member is told the key
exists, sees it in their list and can end it. Its spend counts toward the member's own limits.

- **Example**: Ada makes "Billing sync" for Mia → Mia gets a notification; the key reads what
  Mia can read in Acme, and Mia's limits apply to what it spends.

### APIKEY-R3 · An admin makes a key only for a member whose role is below their own

Acting as someone takes more authority than they hold. A key for yourself is made as your own
key (`API_KEY_MEMBER_SELF`), bound here after single sign-on (`APIKEY-R13`); one for an admin or
the owner, by an admin, is refused (`API_KEY_MEMBER_FORBIDDEN`), and so is one for someone who is
not an active member (`API_KEY_MEMBER_NOT_FOUND`). The member picker offers only the members
below you, and whenever it leaves someone out it says why.

- **Example**: Ada, an admin, picks Olav, the owner → refused. Olav picks Ada → allowed.

### APIKEY-R13 · A key you make while signed in through single sign-on works here alone

A sign-in through single sign-on or an authenticating proxy covers one organization, and never
makes a key that works in several organizations (`ORG_FORBIDDEN` at the personal-key door). The key
its person makes for themselves is bound to that organization instead: it acts as them, with
their live role, while they stay an active member there who may hold a key (`APIKEY-R14`), since
no one above them made it.
Whether they may make one is the create rule read for this organization alone — Owner, Admin or
Developer here, or a live grant here of a competence used with a key — checked again as the key
is bound (`API_KEY_CREATE_FORBIDDEN`). They get no notification of their own key; they see it in
their list and end it there, and an Owner or Admin sees and ends it like every key bound here,
except that an Admin ends no Owner's own key: an Admin acts on nothing of a role above theirs
(`APIKEY-R3`). The key shares its person's request budget, like every key of theirs, while a key an
Owner or Admin made for someone has a budget of its own. Such a session ends none of the person's
keys that are not bound here (`ORG_FORBIDDEN` at the personal-key door), so their list offers no
way to. A password sign-in still makes a key bound to no organization, at the personal-key door
(`API_KEY_MEMBER_SELF` at the organization's).

- **Example**: Ada, an admin of Acme and Beta, signs in to Acme through single sign-on and creates
  "Laptop" for herself → it works in Acme alone, with Ada's role there; Olav, Acme's owner, sees
  it in Acme's list and can end it. Made after a password sign-in, it would work in Beta too.
- **Example**: Olav, Acme's owner, signs in through single sign-on and creates "CI deploy" → Ada
  sees it in Acme's list with no way to end it; another Owner of Acme can.

### APIKEY-R4 · A team's, a project's or the organization's key acts with the role it was given

Such a key is not a person: it acts as an identity of its own, which no member list, picker or
e-mail reaches and which can never be made a member (`MEMBER_ADD_FORBIDDEN`), and it keeps working
when the person who made it leaves. Its role is Member, Editor or Developer — or Admin for the
organization's key alone (`API_KEY_ROLE_FORBIDDEN`) — on every door it reaches, the MCP tools
included.

- **Example**: Ada makes the Finance team's key as an Editor → it edits what an editor of the
  Finance team can. She cannot make it an Admin.

## What a key reaches

### APIKEY-R14 · Your own key works only where you may hold one

Each organization decides for itself who may hold a key there: its Owners, Admins and Developers,
and a member holding a live grant there of a competence used with a key (Call models over the API,
Export notifications, Act for another member) while their seat is not disabled. A role or a grant
in another organization never counts. Every call of a person's own key is judged by this rule on
REST, the MCP server and the model endpoints, so a role or grant given or taken away counts from
the next call, with no new key. Where the holder may hold none, the call is refused
(`API_KEY_NOT_ADMITTED`): the answer names the roles and competences it takes and lists the
organizations where the key works. Membership is judged first, then a block (`APIKEY-R11`), then
this right. The key someone made for themselves after single sign-on (`APIKEY-R13`) is judged the
same way in its one organization, and its refusal lists none. A key an Owner or Admin made for a
member (`APIKEY-R2`), and a team's, a project's or the organization's key, never is: an Owner or
Admin there decided on it. Making a key of your own takes the right in at least one of your
organizations, since the key belongs to you; connecting a coding agent takes it in the
organization you connect to (`AGCONN-R7`).

- **Example**: Mia is an Admin of Beta and a Member of Acme without a grant. Her own key works in
  Beta; its call to Acme is refused with `API_KEY_NOT_ADMITTED`, listing `beta`. Ada grants her
  Export notifications in Acme → the next call works, as a Member; Ada revokes it → the call
  after that is refused again.

### APIKEY-R5 · A key made for others works in its own organization alone

It needs no `X-Organization-Slug`. A slug naming another organization is refused with its own
organization listed (`ORG_FORBIDDEN`), and `GET /me` lists that one organization, with the role
the key acts with, and names whose key it is.

- **Example**: Acme's own key sends `X-Organization-Slug: beta` → 403 `ORG_FORBIDDEN`, listing
  `acme`.

### APIKEY-R6 · A team's key sees what its team sees; a project's key reaches its project alone

A team's key sees the team's projects, documents and inbox. A project's key reaches its project,
the project list (which shows that project only), `GET /me` and the model endpoints; any other
route is refused (`API_KEY_SCOPE_FORBIDDEN`). Through the chat assistant it reads its project's
files and tasks, and none of the organization's contacts, products, websites, inbox, knowledge
entries or hub documents. Organization-wide knowledge entries stay out of both search and
listing, including the user-keyed sandbox entry finder. The organization's key sees what its role
sees across the organization.

- **Example**: The Launch project's key calls `GET /contacts` → 403 `API_KEY_SCOPE_FORBIDDEN`.

## When a key stops working

### APIKEY-R7 · A key ends when it is revoked or when what it belongs to is gone

Deleting the team or the project, or removing the member, revokes its keys at once, each recorded
in the audit log by the system with the reason; the team's delete confirmation says how many keys
it ends. Deleting the organization deletes its keys with it. A revoked key, or a team's or
project's key whose team or project is gone, is refused on its next request.

- **Example**: Ada deletes the Finance team → its key is refused from the next call on, and the
  audit log records the revocation by the system.

### APIKEY-R10 · A key expires on the day its maker picks, at most a year away, or never

The choices are 7, 30, 90 or 365 days, a day picked in a calendar between tomorrow and a year
from today, or never (`API_KEY_EXPIRY_INVALID`). A picked day is the day the key stops working
where its maker is, even with a clock change in between. The calendar offers only the days on
which a lifetime of 24 hours to 365 days can end, so after a clock change the first day may be
the one after tomorrow, and a form left open is checked again when it is sent. The list shows
when each key expires.

- **Example**: Ada picks Custom date and November 20 → the key works until then, and the list
  says so.

## Seeing and ending keys

### APIKEY-R8 · Admins see every key working here and end those made here; members see theirs

Everyone sees their own keys, each one this organization blocked marked so (`APIKEY-R11`). An
Owner or Admin also sees every key bound to the organization, and a member's own keys from that
member's row in Settings > Members; a member sees the keys made for them here. A key bound to an
organization is ended at that organization's door, never through a person's own key settings
(`API_KEY_ORGANIZATION_MANAGED`), and the audit log names who made and who ended it. A member's
own key is theirs alone to end; an Owner or Admin blocks the member in their organization instead
(`APIKEY-R11`), or cuts it off here by disabling or removing the member.

An Owner or Admin can also list every key that works here (**All keys in this organization**,
`GET /api/app/api-keys?scope=all`). It adds each member's own key, marked as a personal key, with
its holder's name and e-mail. Such a row is read-only, since only its holder ends it, and shows no
last use: the key may have been used in another organization, and nothing records its use here
alone. A disabled or expired key, a former or disabled member's key, and the own keys of a member
this organization blocked (`APIKEY-R11`) are not listed, since none of them can act here; they
stay in the member's row, where the block is lifted, and the viewer's own blocked keys keep their
place and their mark. Anyone else who asks for every key gets the keys they see already; any other
list is refused (`INVALID_QUERY`).

- **Example**: Mia opens Settings > API > REST → she sees her own keys and "Billing sync", and
  can end it; she does not see the Finance team's key.
- **Example**: Ada, an admin, picks All keys in this organization → she also sees Mia's own key
  "Laptop", with Mia's name and e-mail; it offers no way to end it.
- **Example**: Ada blocks Mia here → All keys in this organization no longer lists Mia's "Laptop",
  while Mia's own list still shows it, marked as blocked in this organization; Ada lifts the block
  → it is listed again.
- **Example**: Olav, the owner, blocks Ada here → Ada's All keys in this organization still lists
  her own key "Sync", marked as blocked in this organization.

### APIKEY-R11 · An Owner or Admin blocks a member's own keys in this organization alone

A person's own key works in each of their organizations that admits it (`APIKEY-R14`). An Owner or
Admin of one of them can block the person there, from the member's row in Settings > Members. The
block names the person, not a key: from the next request on, the organization refuses every key
they made for themselves (`API_KEY_BLOCKED`), the keys they make later and the key they made here
after single sign-on (`APIKEY-R13`) included. The refusal lists the organizations the key still
works in, and the door's other refusals for the key list only those too; the refusal of a key made
after single sign-on lists none. While blocked, the person makes no key in the organization, for
themselves or for anyone or anything else (`API_KEY_BLOCKED`). The keys they made for others
before keep working. They can still make a personal key, which serves their other organizations and
is refused here.

The block never reaches the person's other organizations. It outlasts their leaving and rejoining
this one, and goes with the organization. Nobody blocks themselves, and an Admin does not block an
Owner. A block holds against anyone ranked below the person who placed it: an Owner lifts any
block, an Admin only one that an Admin placed on someone they may block; when the placer's role is
unknown, the block counts as an Owner's (`API_KEY_BLOCK_FORBIDDEN`). An Owner who blocks someone
an Admin blocked takes the block over. A block is set on a member (`API_KEY_MEMBER_NOT_FOUND`
otherwise). Set through a personal key, it acts on that key's holder; a key bound to an
organization, one made after single sign-on included, names nobody to block (`API_KEY_NOT_FOUND`).
Each block and each lift is one audit row naming who did it and whom it holds for; the holder is told in the bell, and their own key list
marks each of their keys as blocked in that organization. Lifting the block lets all of them in
again. Blocking or lifting again changes nothing and records nothing.

- **Example**: Ada, an Admin of Acme, blocks Mia → the next call of Mia's own key "CI deploy" to
  Acme is refused with `API_KEY_BLOCKED`, it still works in Beta, Mia's other organization, and
  Mia's bell says that Ada blocked her API keys in Acme.
- **Example**: Mia then makes a new personal key "CI deploy 2" → Acme refuses it too, and Beta
  accepts it.
- **Example**: Olav, Acme's owner, blocks Mia → Ada cannot lift the block; Olav can.

## Whose limits a key's spend counts toward

### APIKEY-R9 · A key that is not a person spends under its own name

No personal, role or default limit applies to it. The organization's limits and the limits set
for the key itself do, a team's key counts toward, and is held to, its team's limit, and a
project's key its project's (`GOV-R14`), whatever it calls. A limit
set for the key counts everything its identity spends, whether or not the booking names the key
(a run its REST comment started), and the key stays itself after it is revoked: the work it
started before keeps spending as the key. On the usage page its spend is a row of its own, never
an active user.

- **Example**: The Finance team's key spends 30 → the Finance team's total grows by 30, and no
  member's own total changes.

## Not yet

- **Showing where a key is not admitted**: Settings > API, `GET /me`, All keys in this
  organization and a member's Personal API keys do not yet say that a key's holder may hold none
  here (`APIKEY-R14`); the refused call does.
- **Renaming a key, or changing its role or expiry** after it is made: make a new key and end the
  old one.
- **Revoking a key, or blocking it here, stops what it would start, not what it started**: a run
  in flight, a REST message already accepted or an answer already streaming finishes and spends
  as the key.
- **Where a refused key still works, on the model endpoints**: their refusal keeps the code and
  the message in the interface's own error shape but drops the list of organizations, which
  only REST and MCP return.
- **What a project's key starts in its project**: an agent run or an automation it starts there
  runs with that agent's or automation's own equipment, which may reach beyond the project.
- **The Personal API keys dialog still speaks of one key**: its **Block** and **Lift block** sit on
  a key's row and act on the person, so every row changes with it.
- **The live-schema proof**: the binding table's constraints and the cascades, and the blocks
  table with the move of the earlier per-key blocks into it, are proven against Postgres by the
  `backend:integration` check, not by a test named here.
