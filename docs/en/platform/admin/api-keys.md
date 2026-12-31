---
title: API keys
description: Create, verify, rotate, and revoke credentials for software that calls Tale.
---

Create an API key when a script or service needs to call Tale's REST API. A key you create for yourself belongs to you, not to the organization whose settings page created it: it acts as you, follows your current permissions, and works in each of your organizations [that lets you hold a key](#where-your-key-works), or, [after an SSO sign-in](#your-key-after-sso), in that one organization. A REST call names the organization it addresses with the `X-Organization-Slug` header; a key whose holder belongs to one organization may omit it. Owners, Admins, and Developers manage their keys under **Settings > API > REST**, and so does a member an Admin granted a competence that is used with a key: **Call models over the API**, **Export notifications**, or **Act for another member**. Tale refuses anyone else a new key with `403 API_KEY_CREATE_FORBIDDEN`.

Owners and Admins can also create a key for another member, a team, a project, or the organization itself. Such a key works in that one organization only; [Create a key for someone else](#create-a-key-for-someone-else) explains what each one acts as and reaches. A member an Admin made a key for finds it under **Settings > API > REST** as well.

<Frame caption="Settings > API > REST — where keys are created, rotated, and revoked.">

![The Create API key dialog asks for a descriptive name, whom the key belongs to, and an expiry before a key is generated.](/images/get-started/settings-api-keys.webp)

</Frame>

## Create a key

1. Select **Create API key**.
2. Enter a **Key name** that identifies the caller, such as `Billing sync` or `Document import`.
3. As an Owner or Admin, choose under **Belongs to** whom the key is for. **You** is preselected, and reads **You — this organization only** [after an SSO sign-in](#your-key-after-sso); the other choices are described [below](#create-a-key-for-someone-else).
4. Choose **Expiration**: 7, 30, or 90 days, one year, a **Custom date**, or never. The form starts at 30 days and names, under the field, the day the key will expire. With **Custom date**, pick that day in the **Expiration date** calendar, among the available dates. An expiring key must last at least 24 hours and at most 365 days; after a clock change, the earliest available date may be later than tomorrow.
5. Create the key and copy its secret into the caller's approved secret store before closing the confirmation.

The complete secret is shown once. The table later shows only a masked fragment, whom the key belongs to, the day it expires, the creation date, and when it was last used. It lists your own keys and the keys an Admin made for you in this organization; Owners and Admins also see every key made here for a member, a team, a project, or the organization, the keys members made for themselves after an SSO sign-in included. Under **Belongs to**, a team's, a project's, or the organization's key shows the role it acts as, and a key made for a member shows who made it.

Owners and Admins can also pick **All keys in this organization** above the table. The list then adds the keys members made for themselves after a password sign-in, which work here because they are members. Each is marked **Personal key** and shows its holder's name and email under **Belongs to**. Such a key also works in its holder's other organizations, and its last use may have been there, so **Last used** reads **Not available**. The row offers no way to revoke it: only its holder can. Disabled and expired keys, the keys of disabled or former members, and the own keys of a member [blocked here](#block-a-members-own-key) are not listed, since they cannot act here; blocked keys stay in that member's **Personal API keys**, where you lift the block. Your own keys stay listed, each one blocked here marked **Blocked in this organization**.

<Warning>

Anyone holding a key can act with its owner's permissions. Keep it out of source code, chat messages, screenshots, and logs. Use an account with only the access the integration needs.

</Warning>

## Where your key works {#where-your-key-works}

Each organization decides who may hold a key there. A key you created for yourself works in an organization while you are one of its Owners, Admins, or Developers, or while an Admin's grant there gives you **Call models over the API**, **Export notifications**, or **Act for another member**. Your role or grant in another organization doesn't count: if you are an Admin in one organization and a Member without such a grant in a second, the key works in the first only.

Elsewhere, Tale refuses the key's requests with `403 API_KEY_NOT_ADMITTED` on the REST API, the MCP server, and the model endpoints. The REST API and the MCP server also list the organizations where the key works. Ask an Admin of the organization that refused it for the role or [competence](/platform/admin/governance/competences); the same key then works from its next request. If the role or grant is taken away, the key stops there with its next request.

This doesn't affect a key an Owner or Admin created for a member, a team, a project, or the organization.

## Your key after an SSO sign-in {#your-key-after-sso}

A sign-in through your organization's SSO, through its authenticating proxy, or with a passkey you added during such a sign-in covers that one organization. A key you create for yourself in such a session therefore works in that organization only: **Belongs to** reads **You — this organization only**, the key acts as you with your current role there, and it needs no `X-Organization-Slug`. It works while you are an active member who [may hold a key there](#where-your-key-works) and ends when you leave, and it shares your rate-limit allowance like every key of yours. You revoke it under **Settings > API > REST**, where the organization's Owners and Admins see it too and can revoke it, except that an Admin can't revoke an Owner's key; its creation and revocation are logged in that organization alone. Such a session never creates a key that works in several organizations, and can't revoke one you created earlier: for that, sign in with your password, if your account has one.

## Create a key for someone else {#create-a-key-for-someone-else}

Owners and Admins choose under **Belongs to** whom a new key is for:

- **Another member**: the key acts as that member, with their current role and teams, in this organization only, and its usage counts toward their limits. You can choose a member whose role is below yours; whenever the **Member** picker leaves someone out, it says why. The key works only while you are still an Owner or Admin above that member: it stops if you leave, lose that role, or the member reaches your role. The member gets a notification, sees the key in their list, and can revoke it. Hand the secret to them through a secure channel.
- **A team**, **A project**, or **The organization**: the key belongs to that team, project, or organization rather than to a person, and keeps working after you leave. It acts with the role you choose under **Acts as**: Member, Editor, or Developer, and Admin for the organization's key only. The role can't be above your own.

<Frame caption="A key for the organization itself acts with the role chosen under Acts as.">

![The Create API key dialog for a key that belongs to the organization itself, acting as a Developer and expiring in 30 days.](/images/platform/settings-api-keys-organization.webp)

</Frame>

| A key of | Reaches |
| --- | --- |
| A team | What a member of that team with the chosen role reaches: the team's projects, documents, and inbox, and everything the organization shares with all its members |
| A project | That project only: the routes under `/api/v1/projects/{projectId}`, `GET /api/v1/projects`, which lists only that project, `GET /api/v1/me`, and the model endpoints. Every other route answers `403 API_KEY_SCOPE_FORBIDDEN`. Through the chat assistant it reads its project's files and tasks, but none of the organization's contacts, products, websites, or inbox |
| The organization | What a member with the chosen role reaches across the organization |

These keys need no `X-Organization-Slug`; a header naming another organization answers `403 ORG_FORBIDDEN`. A key ends when what it belongs to does: when its member leaves the organization or its team or project is deleted, the key is revoked and the audit log records why; when the organization is deleted, its keys are deleted with it.

## Verify the caller

Follow the authenticated request in the [API quickstart](/get-started/developers). Confirm the returned identity and organization before starting a write or import. After an authenticated request, check **Last used** in the key table.

A successful authentication does not guarantee permission for every resource. Project access and the key owner's current role still apply. If a request fails, use the API's error response to distinguish an expired or revoked key from missing resource permissions.

## Rotate without an outage

1. Create a replacement key before the old one expires; the **Expires** column shows when that is.
2. Update the caller's secret store and restart or reload it as its configuration requires.
3. Run an authenticated request with the replacement and check that it works.
4. Revoke the old key only after every dependent caller has moved.

Tale does not automatically rotate keys. Key creation and revocation happen in this UI, not through `/api/v1`. A caller can inspect its key's name and expiry through `GET /api/v1/me` and alert the responsible person before expiration.

## Revoke a key

Open its row menu, select **Revoke key**, and confirm. Future requests with the key can no longer authenticate, calls to the model endpoints included; an answer that is already streaming finishes. Revocation cannot be undone; create a new key if you revoke the wrong one. Creating and revoking a key each leave a row in the audit log under **Settings > Governance > Logs**, in every organization you belong to.

An Owner or Admin can revoke any key made here for a member, a team, a project, or the organization, and a member can revoke the keys made for them. A member's own keys, which **All keys in this organization** lists, are theirs to revoke, except one made [after an SSO sign-in](#your-key-after-sso), which belongs to this organization like a key made for them; to stop the others in this organization alone, [block them](#block-a-members-own-key); to end the member's access here altogether, disable or remove the member. Such a key is managed in its organization only: its creation and revocation are logged there, naming who made or revoked it.

Do not use an old **Last used** date as the only reason to revoke a key. A monthly job or a recovery process may legitimately be idle. Check the caller identified by the name first.

## Block a member's own keys {#block-a-members-own-key}

A member's own key works in each of their organizations [that lets them hold a key](#where-your-key-works). An Owner or Admin can stop all of a member's own keys in this organization alone: under **Settings > Members**, open the member's row menu and select **Personal API keys**. The dialog lists the member's own keys that are still valid, each marked **Works here** or **Blocked here**. Above the list it says whether the member is blocked here. Select **Block** there, also when the list is empty, and confirm with **Block all keys**. The block holds for the member, not for a single key: it covers every key they made for themselves, including one made [after an SSO sign-in](#your-key-after-sso) and any they make later. The next request with one of these keys to this organization is refused with `403 API_KEY_BLOCKED`. The block does not reach the member's other organizations, where their personal keys keep working.

While blocked, the member cannot create a key in this organization for anyone or anything else either. Keys they made earlier for others keep working; revoke those you no longer want. The block stays when the member leaves and joins again. While the block stands, the dialog shows who placed it, their role, and the date. **Lift block** lets all of the member's keys in again; when you may not lift the block, the dialog says so instead of showing the button.

An Admin sees an Owner's keys but cannot block them, and cannot lift a block that an Owner placed; an Owner can block any other member and lift any block but one on themselves. Nobody blocks their own keys: revoke them instead. A key made here for a member, a team, a project, or the organization is revoked, not blocked. Each block and each lift leaves a row in the audit log naming who did it and which member it holds for. The member is told in their notifications, and their own list under **Settings > API > REST** marks their keys **Blocked in this organization**.

## Understand permissions and limits

Role changes take effect for existing keys on subsequent requests. Disabling the owner's membership removes their access; a key does not preserve the role it had when created. Losing the role or competence that let you create keys leaves the ones you hold in place: **Settings > API > REST** keeps listing them for you to revoke, but offers no new one. If Tale cannot check your access, **Settings > API** says so and offers **Try again** instead of turning you away; the pages it could confirm stay open.

Give an integration the narrowest access that works. A notification mirror, for example, does not need an Admin account: an Admin can grant an ordinary member the `tale:notifications.export` capability, which permits that export and none of the other rights of the Admin role. The grant applies only in that organization, can expire, and ends when the member is removed. Grant it under [Competences](/platform/admin/governance/competences), where an integration that relays people's answers and review decisions gets `tale:rest.act-as` the same way; [Delegate the export without an Admin role](/develop/api-reference#delegate-the-export-without-an-admin-role) covers the API side.

REST rate limits apply to the authenticated key holder. Several keys owned by the same person do not provide separate rate-limit allowances, while a key an Owner or Admin made for a member, a team, a project, or the organization has an allowance of its own. See [Rate limits](/develop/rate-limits). A [budget rule](/platform/admin/governance/policies-and-limits) can additionally cap what requests authenticated with one key may spend: their usage counts toward the key, and a send or a model call over the cap is refused with `429 BUDGET_EXCEEDED`. Automation runs started with the key count toward it as well, alongside the personal limits of the member the key acts for. A key made for a member counts toward that member's limits, like their own key. A team's, a project's, or the organization's key spends under its own name: no personal, role, or default limit applies to it, but the organization's limits and any rule for the key do, a team's key also counts toward, and is held to, its team's limit, and a project's key its project's. The usage metrics list such a key as a row of its own, never as an active person. [How usage is counted](/platform/admin/governance/usage-attribution) has the full rule.

A key can also call the organization's models from tools such as opencode or Claude Code, through the [model endpoints](/develop/use-tale-from-your-editor#model-endpoints), once an Admin turns them on under [Models](/platform/admin/governance/content-models#model-endpoints). Its holder must be an Owner, Admin, or Developer, or hold **Call models over the API**, and a team's, a project's, or the organization's key must act as a Developer or an Admin. While you create a key, the dialog says in one line when it will not be able to call them. Those calls count toward the key's budget rules like its chat messages, and they appear as **Direct API** in the usage metrics under the person and the key.

A coding agent that supports it can sign in to the MCP endpoint itself and needs no key; [Connected agents](/platform/admin/connected-agents) covers how a person connects one and ends it. API keys authenticate software calling Tale. [Connector credentials](/platform/admin/connectors) serve the other direction: they let Tale call an external service. [Use Tale from your editor or a script](/develop/use-tale-from-your-editor) shows where a key goes in opencode, Claude Code, and a shell script.
