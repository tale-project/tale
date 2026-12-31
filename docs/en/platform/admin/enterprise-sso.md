---
title: Enterprise SSO and provisioning
description: Connect your identity provider, test sign-in, and manage member roles and teams with SSO, SCIM or a trusted proxy.
---

Enterprise SSO lets members sign in through your identity provider (IdP). SCIM lets that provider create, update, and deactivate members without waiting for them to sign in. An organization has one connection; you can enable sign-in, provisioning, or both in **Settings > Enterprise SSO** as an Admin or Owner.

## Before you start

You need permission to register an application with your IdP, its client credentials or SAML metadata, and the public Tale address members will use. Keep a working administrator session open while testing so you can correct the connection if a test sign-in fails.

Choose a **Display name** members will recognize. When more than one organization on the deployment has SSO enabled, it appears in the organization picker on the public sign-in page, so avoid internal or confidential information.

<Frame caption="Choose the protocol first. Tale shows the relevant fields and the callback address to register with your identity provider.">

![Enterprise SSO settings with Microsoft Entra ID selected, a redirect URL, and issuer and client credential fields.](/images/platform/settings-enterprise-sso.webp)

</Frame>

## Choose the protocol

| Protocol | Use it when | Information to prepare |
| --- | --- | --- |
| **Microsoft Entra ID** | Your organization uses Entra; optional team sync uses Microsoft Graph. | Tenant issuer URL, client ID, client secret. |
| **Generic OIDC** | Your provider supports OpenID Connect discovery. | Issuer URL, client ID, client secret. |
| **OAuth2** | Your provider has no OIDC discovery document. | Client credentials and authorization, token, and userinfo endpoint URLs. |
| **SAML 2.0** | Your IdP uses SAML assertions. | IdP metadata or its entity ID, sign-on URL, and signing certificate. |

## Connect an OIDC or OAuth2 provider

1. Select the protocol in Tale and open **Setup guide** to find the callback URL.
2. Register a web application with your IdP. Copy the callback URL exactly, including scheme, host, and path. Register each additional callback URL Tale shows if members use several deployment domains.
3. Enter the client ID and secret in Tale. For OIDC, enter the issuer URL; Tale discovers the endpoints. For OAuth2, enter the three endpoint URLs yourself.
4. Review **Scopes** and **Advanced**. Request the identity claims your provisioning rules need. Map nonstandard claim names where necessary; claim paths can use dots, such as `realm_access.roles`. A claim whose own name contains dots, such as the namespaced claim `https://example.com/roles`, is read as written.
5. Select **Test connection**, resolve any error, then **Save** in the header. Continue with a real sign-in test below.

When a connection maps the email claim, the provider's answer must carry that claim. Tale matches the person by that address alone: a sign-in whose answer lacks the claim is refused and nothing is changed, and Tale does not fall back to the plain `email` or `preferred_username` claim, which a person may be able to edit at the provider. Without a mapping, Tale reads `email` and then `preferred_username`. A deployment operator can also declare the connection with the Tale CLI, including a setting that marks the mapped address as verified; see [sign people in through an OpenID Connect provider](/self-hosted/install/cli-install#managed-oidc-sign-in). This page does not show that setting. Saving the form keeps it while the email mapping stays; clearing the mapping drops it, and the CLI sets it again.

For Entra, use a tenant-specific issuer such as `https://login.microsoftonline.com/{tenant-id}/v2.0`, register the callback as a Web redirect URI, and copy the client secret's value rather than its ID. Microsoft's [application registration guide](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) explains the provider-side setup. Group-to-team sync requires the Microsoft Graph `GroupMember.Read.All` permission and admin consent. App roles you define in the app registration and assign to users or groups in the enterprise application arrive in the sign-in token, so an **App role** rule matches the role's **Value** (for example `Administrator`) and needs no Graph permission.

For Google, choose **Generic OIDC** with issuer `https://accounts.google.com`; see Google's [OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect). Standard Google OIDC does not provide group memberships, so signing in with Google alone does not enable group-to-team sync.

<Note>
Microsoft 365 file import has a separate consent flow under Knowledge. Do not add `Files.Read` or `Sites.Read.All` to SSO scopes just to let members sign in. Configure import access through [connector OAuth apps](/platform/admin/connectors).
</Note>

## Connect a SAML provider

1. Choose **SAML 2.0**. Copy the **SP metadata URL** and **ACS (reply) URL** into your IdP's SAML application. Use the service-provider metadata for its entity ID/audience and set the Name ID format to email address.
2. Under **Import IdP metadata**, import the IdP's metadata URL or select **Upload XML**. Review the entity ID, sign-on URL, and signing certificate filled in by the import. You can also enter them manually.
3. Under **Advanced**, map email, name, and groups if the IdP uses different attribute names. Keep **Require signed assertions** enabled.
4. Save the connection, then test a sign-in through the IdP.

If your IdP encrypts assertions, add a matching **SP certificate (PEM)** and **SP private key (PEM)** under **Advanced**. The certificate is published in SP metadata; the private key is stored as a secret and is not shown again. Configure the IdP to encrypt before enabling **Require encrypted assertions**. Tale refuses that setting without a decryption key and rejects unencrypted assertions when it is enabled.

Both IdP-initiated and Tale-initiated SAML are supported. For a sign-in started in Tale, finish in the same browser so the callback can validate the cookie created at the start.

## Assign roles and teams at sign-in

| Setting | What it controls |
| --- | --- |
| **Default role** | Role for newly provisioned members when no role rule matches; initially Member. |
| **Auto-assign roles from the IdP** | Maps groups, app roles, job titles, or claims to Tale roles. Review who could match an Admin rule before enabling it. |

Role rules are checked from top to bottom, and the first rule that matches decides the role. A person who matches several rules — for example, someone with both an `Administrator` and an `Employee` app role — gets the role of the rule higher in the list, not automatically the most privileged one. Put the most privileged rules first: drag a rule by its handle or use its **Move up** and **Move down** arrows, then save.

An **IdP group** rule matches one group by its **Group ID**, never by its name, because several groups can share a name. For Entra, enter the group's object ID. For generic OIDC, OAuth2 and SAML, enter the value the IdP sends in the groups claim or attribute, exactly as sent; wildcards do not apply. If your IdP can send either names or IDs there, configure it to send IDs.

Group rules saved before Tale matched by ID keep working by name and are marked for review. For each one, check at your IdP which group you mean, select **Match by group ID**, enter the ID and save. Until you switch it, such a rule can only be moved or removed. Review Admin rules first.

A **Claim** rule reads the value at its **Claim path**, where dots lead into nested claims, as in `realm_access.roles`. Tale first looks for the name as written, so a claim or SAML attribute whose own name contains dots, such as `https://example.com/roles` or `urn:oid:1.3.6.1.4.1.5923.1.1.1.1`, is read whole. A rule whose claim the sign-in does not carry matches no one, and the next rule is checked.

Teams follow links between an IdP group and a team, never names. At sign-in, a person joins the teams linked to the groups they hold, and leaves a team that a link gave them once none of their groups is linked to it. Tale creates and deletes no team at sign-in, ignores a group without a link, and never removes a membership that you or SCIM gave. The settings page cannot make these links yet, so manage [team members](/platform/admin/teams) by hand or through SCIM until it does.

A link compares the same group ID as an **IdP group** rule. For Entra, groups nested in other groups count for teams, while role rules read direct memberships only. If Tale cannot read the groups, or the IdP leaves them out because there are too many, team memberships stay as they are.

Earlier versions matched teams by group name, with the settings **Sync IdP groups to teams** and **Exclude groups**. Both are gone and no longer have any effect. The teams and memberships they created stay, and you manage them like any other team.

## Provision members through SCIM

1. In **SCIM provisioning**, select **Generate token** and copy it immediately; it is shown once.
2. Enter the token as a bearer credential and the displayed **SCIM base URL** in your IdP's provisioning configuration.
3. Provision a test user and group. Confirm the member and team appear in Tale, then test updates and deactivation before enabling a wider rollout.

SCIM Users map to members and Groups to teams. Deactivation (`active: false`) disables the member's access; reactivation restores their previous role. Deleting a SCIM user removes their organization membership but preserves their account. Provisioning them again starts with the connection's default role.

The organization owner cannot be deactivated or removed through SCIM. Groups can contain only members of this organization. A username change is refused if the new email is in use or the account belongs to multiple organizations, protecting its shared sign-in identity.

Tale looks up users by `userName` and groups by `displayName`, with the `eq` operator. Keep these as your IdP's matching attributes. Tale refuses any other filter with an `invalidFilter` error.

## Sign members in through an authenticating proxy

An application that already authenticates its users can hand them into this organization through its reverse proxy, so members never see Tale's sign-in form. The **Trusted headers** card on the same page holds the switch, the role ceiling and the keys the proxy presents.

1. Turn on **Accept sign-ins from a trusted proxy** and choose the **Highest role a proxy may assert**. The role header is capped at this role; Owner is never assertable. On every sign-in the member's seat follows the asserted role, with two exceptions: an Owner seat never changes, and a disabled member stays disabled and is refused.
2. Select **Create key**, name it after the proxy that will hold it, and copy the key immediately; it is shown once. An organization holds at most 10 live keys.
3. Configure the proxy to send its sign-ins to the **Hand-off URL** with the key in the key header and the identity headers listed under **Header names**. A member who arrives through the proxy is signed in on the app's first request and never sees a sign-in page; the app offers them no sign-out, since the proxy owns that session. Pointing the proxy's `/log-in` at the same address remains supported.

To show the pages inside the application's own page, turn on **Allow embedding in a frame** under **Embedding** and list the page's origin under **Allowed origins**; Tale then admits that origin as a frame ancestor. A frame carries the signed-in session only when the surrounding page is on the same site as Tale.

The key decides the organization: a member signs in, an address Tale has never seen becomes a new member with the asserted role, and an existing account from another organization is refused. Turning the switch off refuses every key without revoking one. **Revoke** stamps a key so the proxy can no longer sign anyone in; sessions it already started stay signed in. The operator's [authentication configuration](/self-hosted/configuration/authentication) covers header names and proxy requirements.

A member whose role is **Disabled** cannot sign in to this organization through SSO or the proxy, whatever role the IdP or the proxy sends. The sign-in page tells them that their access is switched off. To restore it, an Owner or Admin selects a role for them, or SCIM reactivates them.

## Verify and troubleshoot

Open a separate browser session and choose **Continue with SSO**. The organization picker appears only when more than one organization on the deployment has SSO enabled; select the organization by its display name there. Otherwise the button opens the one enabled organization's identity provider directly, and an address typed into the e-mail field is passed along only as a login hint — Tale does not route by e-mail domain. Complete sign-in, then check the expected role and team memberships. **Test connection** checks connection details; it does not prove that a real user receives the right access.

| Symptom | What to check |
| --- | --- |
| Redirect mismatch, including `AADSTS50011` | Compare the registered callback with Tale's exact URL; check domain, scheme, path, and trailing slash. |
| Sign-in fails with “Single sign-on failed due to a server error” | The sign-in page never says why. Open the [audit log](/platform/admin/governance/audit-logs) and open the failed event shown as “sso login failed” (`sso_login_failed` in an export) and read its **Error** field. When it says “carries no email for the signed-in user”, check that the provider sends the claim the connection maps as the email, and that the requested scopes include it. A person without that claim cannot sign in. |
| Connection test fails | Check issuer/endpoints, client ID, secret value and expiry, and required provider consent. |
| Browser-binding error | Start sign-in again in the same browser and allow the cookies needed across redirects. |
| Wrong role or missing team | Inspect the IdP's actual claims, role rules and their order, exclusions, and group permissions. An **App role** rule matches the app role's Value, not its display name or ID. |
| SCIM cannot connect | Check the base URL, bearer token, and whether provisioning is enabled. |
| The IdP reports an `invalidFilter` error | Set its matching attribute to `userName` for users and `displayName` for groups. |
| Proxy sign-in is refused | Check that the card is on, the key is not revoked, and the proxy sends the email header and the key on the hand-off request. |
| A member of several organizations reads “This session is limited to the organization that signed you in.” | A sign-in through SSO or the proxy covers only the organization it signed the member in to. **Sign in to this workspace** ends the session and opens the sign-in page, where the member signs in with a password or the other organization's own SSO. A member the proxy signed in gets no such button, because the proxy would sign them in to the same organization again. |
| A member's API key is refused in another organization with `403 ORG_FORBIDDEN` | A key a member creates for themselves after signing in through SSO or the proxy works only in the organization that signed them in: in the member's own list, its **Belongs to** reads **You — this organization only**, and this organization's Owners and Admins see it under the member's name. They find it under **Settings > API > REST** and can revoke it there, except that an Admin can't revoke an Owner's key. A key created after a password sign-in works in each of the member's organizations [that lets them hold a key](/platform/admin/api-keys#where-your-key-works); [Your key after an SSO sign-in](/platform/admin/api-keys#your-key-after-sso) has the details. |
| Missing redirect URL or server-configuration warning | Ask the deployment operator to check [authentication configuration](/self-hosted/configuration/authentication). |

**Disable sign-in** stops new SSO sign-ins while keeping active sessions. **Remove** deletes the connection configuration and credentials. Arrange another working sign-in method before using either action.
