# SSO — who an identity provider or a proxy can sign in, and as what

> **Prefix** `SSO-` · **Docs** [`admin/enterprise-sso`](../../../../../docs/en/platform/admin/enterprise-sso.md)

An organization can let its identity provider sign members in, map the provider's groups to
teams, and let an authenticating proxy hand its users in. These rules cover who gets signed in
and into which organization, what a sign-in changes about roles and teams, and what the proxy
hand-off accepts. Setting up the connection itself is mostly not covered; see Not yet.

## Signing in through the identity provider

### SSO-R1 · An existing account signs in through SSO only as a member of that organization

Someone who has an account on the deployment and no seat in the organization of the connection
is refused: no session is created and nothing is changed. The refusal says what to do next.

- **Example**: Zoe has an account in another organization. She signs in through Ada's
  organization's identity provider → refused, and she is not added to Ada's organization.

### SSO-R2 · Someone new to the deployment becomes a member of that organization

- **Example**: A new colleague signs in through the identity provider for the first time → an
  account is created for them as a member of that organization.

### SSO-R3 · An SSO sign-in opens the organization of the connection

The session starts in that organization, whichever one the person used last.

- **Example**: Mia belongs to two organizations. She signs in through the identity provider of
  the second → she lands in the second.

### SSO-R4 · A linked account cannot be taken over by another identity

Once an account is linked to an identity at the provider, a sign-in under a different identity
for the same email is refused before anything is changed, and so is the linked identity
arriving under another local email.

- **Example**: Mia's account is linked to her identity at the provider. A different identity
  there signs in with Mia's email → refused.

### SSO-R5 · A role mapped from the provider updates the member's role, never the owner's

When the connection assigns roles automatically, a member whose mapped role differs is moved
to it at sign-in, up or down. The owner's role is never changed, and a disabled seat is refused
(SSO-R29). With automatic assignment off, no role is touched.

- **Example**: The provider maps Mia's group to Editor, and she is a Member. She signs in →
  she is an Editor.

### SSO-R24 · A group role rule matches by group ID; older rules by name await review

A group rule names one group by the stable ID the provider gives it: the object ID at Entra, or
the value the groups claim or attribute sends. A group that only shares the name does not match.
A group rule saved before rules matched by ID keeps working by name and is marked for review; it
can be kept, moved, removed or switched to the ID, and no new or changed rule by name is saved.

- **Example**: Ada's rule gives Admin to the group with the ID of "Ops". Zoe belongs to another
  group that is also called "Ops" and signs in → the rule does not match her.
- **Example**: Ada has an older rule for the name "Ops". She changes the display name and saves →
  saved, and the rule stays marked. She changes its name to "Ops 2" through the API → refused.

### SSO-R19 · A mapped email claim is the only address an OIDC sign-in uses

When an OIDC or OAuth2 connection names the claim that carries the email, the provider's
answer must carry it. An answer without it is refused: no session is created and nothing is
changed. The person's own `email` or `preferred_username` is never used in its place, because
the person may be able to edit it at the provider.

- **Example**: Ada's connection reads the email from the claim `upn`. Zoe can edit her own
  `email` at the provider and sets it to Mia's address, but she has no `upn` → refused, and
  Mia's account is untouched.

### SSO-R20 · A connection can vouch for the address its mapped email claim carries

An operator can set an OIDC connection to trust the email it maps. A sign-in then marks that
address verified, for a person who is new and for one who is already a member. The setting
applies only to a generic OIDC connection that maps the email claim, and a save that asks for
it without one, or for another provider, is refused (`sso_trust_email_needs_email_claim`,
`sso_trust_email_unsupported`). A save that leaves the setting out keeps it, and one that
removes the mapping drops it.

- **Example**: Ada's connection trusts the claim `upn` it maps as the email. Mia signs in for
  the first time → her address is verified. On a connection without the setting it stays
  unverified.

### SSO-R21 · A person signed in through the identity provider can sign out of Tale

The session holds them to the organization of the connection, as a proxy's session does, but
names no role. Only a session a proxy signed in leaves signing out to the proxy, so the account
menu offers **Log out**, and it ends the session.

- **Example**: Mia signed in through her organization's identity provider. She chooses **Log
  out** in the account menu → she is on the sign-in page, and her session has ended.

### SSO-R23 · A person signed in through SSO stays signed in while they use Tale

Under an organization's session idle timeout, every request of a session from the identity
provider counts as a use, as it does for a session from a password, though the session lasts
longer: it is signed out only once nobody has used it for the timeout.

- **Example**: Mia's organization signs out sessions idle for 15 minutes. She signed in through
  its identity provider at nine and has worked in Tale ever since → at noon she is still signed
  in.
- **Example**: Mia, signed in through the identity provider, leaves Tale untouched for an hour →
  she has to sign in again.

## Teams from the provider's groups

### SSO-R6 · A sign-in puts a person in the teams linked to the groups they hold

A door that signs someone in, a trusted proxy included, reads the links of `SSO-R25`. A group no
link names is ignored. No sign-in creates or deletes a team, or finds one by its name. What a
group's ID is depends on the door:

- **Entra ID**: the group's object ID. A group held through another group counts.
- **OIDC, OAuth2 and SAML**: the value the groups claim or attribute sends.
- **A trusted proxy**: the `id` of an `id:name` entry in the teams header; an entry without one is
  its own ID.

A new link reaches each person at their next sign-in. A team SCIM manages is left to SCIM.

- **Example**: Ada linked the group `g-fin` to the team Finance. Mia holds `g-fin` and a group
  named `Legal` that no link names; a team named Legal exists → she joins Finance, and not Legal.

### SSO-R7 · A sign-in takes away only what a link granted, once no linked group grants it

A membership two links grant stays while the person holds either group. A membership an admin or
SCIM gave, or the sync by name of earlier versions, is never removed, and no link takes it over.

- **Example**: Mia is in Finance through the link of `g-fin`, and in Legal because Ada added her.
  She signs in holding neither group → she leaves Finance and stays in Legal.

### SSO-R8 · Groups Tale could not learn change nothing

An answer without groups means that the person holds none. When the groups could not be read, the
provider says it left them out because there are too many, or the proxy sends no teams header, every
membership stays. The sign-in succeeds either way.

- **Example**: Mia is in Finance through a link. Microsoft Graph fails while she signs in → she is
  signed in and still in Finance.

### SSO-R9 · Team sync writes what it changes to the audit log

Each membership it grants or removes is recorded as done by the sync, with the links that decided
it. A sign-in that changes nothing records nothing.

- **Example**: Mia signs in with a newly linked group → the audit log records her membership, in
  the sync's name.

### SSO-R28 · The settings of the sync by name no longer apply

**Sync IdP groups to teams** and **Exclude groups** are ignored in a connection saved before, and
its next save drops them. The teams and memberships that sync made stay, and admins edit those teams
like any other.

- **Example**: A stored connection has the switch on and no team is linked. Mia signs in with the
  group `finance` → she joins no team, and none is created.

## Two-factor authentication

### SSO-R10 · An SSO sign-in starts the two-factor grace period once

When the organization requires two-factor authentication, a person's grace period starts at
their first SSO sign-in and is not restarted by later ones. Someone the policy exempts gets
none.

- **Example**: The organization requires two-factor authentication. Mia signs in through SSO
  on Monday and again on Tuesday → her grace period still counts from Monday.

## Signing in through a trusted proxy

### SSO-R11 · A proxy's hand-off needs a live key of an organization that accepts it

A hand-off with no key, with an unknown key, or with the key in the wrong header is refused,
and so is the key of an organization that has switched trusted headers off. Each refused key
counts against the network address it came from; past the allowance, further attempts are
refused without being checked. A hand-off that names no email is refused.

- **Example**: A proxy presents its key after Ada switched trusted headers off → refused, and
  nobody is signed in.

### SSO-R12 · A proxy signs in members, and adds people the deployment has never seen

A member of the key's organization is signed in to it. An email the deployment has never seen
becomes a new member of that organization. Someone who has an account and no seat in that
organization is refused, and nothing is changed.

- **Example**: Zoe has an account in another organization. A proxy holding Ada's key hands her
  in → refused, and she is not added.

### SSO-R13 · The role a proxy names moves a member's seat, never an owner's

The role is first held to the organization's ceiling. A member whose seat differs is moved to
it and the change is written to the audit log. An owner keeps the Owner role whatever the
proxy names, and a disabled seat is refused (SSO-R29).

- **Example**: Ada is the owner. The proxy hands her in as Member → she is signed in, still as
  Owner.

### SSO-R14 · A proxy's headers sign someone in only on a page load

A request that changes something, and a request made from another site, are never signed in by
the proxy's headers. A request that already carries a session is left to that session.

- **Example**: A page on another site makes the browser send a request that carries the
  proxy's headers → no session is created.

### SSO-R15 · A hand-off page can be framed only by the origins the organization allows

Without an embedding policy, every answer of the hand-off forbids framing. With one, the
allowed origins are named on every answer, refusals included. An unknown key never unlocks
framing.

- **Example**: Ada's organization allows `https://portal.example`. The hand-off is opened in a
  frame on another site → the browser refuses to show it.

## Disabled members

### SSO-R29 · A disabled seat stays disabled at every sign-in

Single sign-on and a trusted proxy both refuse someone whose seat in the organization is
disabled, whatever role the provider or the proxy names and whether or not roles are assigned
automatically. Nothing is changed and no session is created or renewed, also when the seat is
disabled while the sign-in runs. The person is told that their access to the organization is
switched off and that an administrator can restore it; a proxy's request is answered 403. Only
an Owner or Admin who selects a role, or a SCIM reactivation, restores the seat.

- **Example**: Ada disables Zoe. The proxy hands Zoe in as Editor → refused, and she is still
  disabled. Ada selects Member for her → Zoe signs in again.

## Linking groups to teams

### SSO-R25 · An admin links an identity-provider group, by its ID, to an existing team

The ID is compared exactly as the provider sends it, never by name. One group may be linked to
several teams and one team to several groups. A link moves nobody when it is made. Refused are a
team the organization does not have (`sso_group_link_team_not_found`), a team SCIM manages
(`sso_group_link_team_scim_managed`) and a pair that is linked already
(`sso_group_link_exists`). Each link made is written to the audit log.

- **Example**: SCIM manages the team Finance. Ada links a group to it → refused, and nothing is
  changed.

### SSO-R26 · Deleting a link ends at once the memberships it alone granted

A membership that another link still grants stays, and so does one an admin gave. The team may
end up empty. The link and each membership that ends are written to the audit log. A link the
organization does not have is answered as not found (`sso_group_link_not_found`).

- **Example**: Mia is in Finance through one link, Noah through two. Ada deletes the link they
  share → Mia is no longer in Finance, and Noah still is.

### SSO-R27 · A link ends with its team, and what it granted ends with the membership

Deleting a team deletes its links. Removing someone from a team or from the organization
forgets what links had granted them there: if an admin adds the person again, no link takes that
membership away. A team SCIM starts to manage loses its links and keeps its members.

- **Example**: A link put Mia in Finance. Ada removes her and later adds her by hand. Ada
  deletes the link → Mia stays in Finance.

## The connection's settings

### SSO-R16 · Requiring encrypted SAML answers needs a key that can decrypt them

Turning the requirement on without a private key stored or supplied in the same save is
refused (`sso_sp_key_required`).

- **Example**: Ada turns on **Require encrypted assertions** and has never uploaded a key →
  refused.

### SSO-R17 · Settings that cannot be read are never overwritten

When the stored connection cannot be read, a save is refused (`sso_config_unreadable`) instead
of replacing it.

- **Example**: The stored connection is damaged. Ada saves a change → refused, and the stored
  connection is left for an operator to repair.

### SSO-R22 · Only owners and admins can read and change the connection's settings

Members, editors and developers are refused, whether they read the settings or change them, and
so is a disabled seat. The sign-in page still discovers the connections with nobody signed in.

- **Example**: Mia is a Member. She asks for her organization's SSO settings → refused.

## Discovering connections

### SSO-R18 · One organization's unreadable connection does not hide healthy connections

The sign-in page and another organization's settings discover only readable enabled
connections. An unreadable connection is skipped; deployment and database failures still
fail the request. Selecting an organization explicitly still refuses its own unreadable
connection instead of using another organization's provider.

- **Example**: Ada's connection is healthy and Zoe's stored connection is damaged → the
  sign-in page still offers Ada's provider and her settings still load. A sign-in explicitly
  naming Zoe's organization is refused until its connection is repaired.

## Not yet

- **Testing a connection before it is saved** (`admin-routes.ts`, `admin.ts`).
- **The sign-in protocols themselves**: the checks on a SAML or OIDC answer, and that a SAML
  request is answered once (`saml-request-cache.ts`, `shim.ts`).
- **Which organization a sign-in page offers** when several have SSO turned on (`routes.ts`).
- **Sessions a proxy already started** when its key is revoked: they stay signed in, as the
  user docs say. No test holds it.
- **Signing out at the identity provider**: **Log out** ends the session in Tale alone. Tale
  sends the provider no logout (OIDC RP-initiated logout, SAML single logout), so the next
  **Continue with SSO** may sign the person straight back in through the provider's own session
  (#5137).
- **The rest of group links** (#5412). Decided, and not what Tale does today:
  - **Teams the old sync created** (#5712): none is deleted automatically. They become ordinary
    teams of the admins, who review them once: link the team to a group, keep it as it is, or
    delete it after seeing what it is shared with.
  - **Removing a member a link granted** (#5713): an admin can, and is warned that the next
    sign-in adds the person back while they hold the group.
  - **SCIM** does not follow group links: the identity provider decides which groups it pushes
    (#5138).
