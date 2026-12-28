# Auth & account

> **Prefix** `AUTH-` · **Reset** none · **Cost** 69 boxes

Exercise sign-in, the account/security model (password policy, 2FA, passkeys,
backup codes), the first-run and create-org wizards, the post-grace 2FA
enrollment wall, and role-based access. Auth is the dependency for every other
guide — run it first. Tale is offline-first: there is **no self-service
sign-up UI** and no forgot-password flow; F5/F6 mint accounts through the
Better Auth `/api/auth/sign-up/email` endpoint, which a real deployment closes
once it holds an account and the dev stacks of [SETUP.md](../setup.md) keep
open (`TALE_ALLOW_OPEN_SIGN_UP`).

## Scope & routes

| Surface                | Route                                    | Backing file                                         |
| ---------------------- | ---------------------------------------- | ---------------------------------------------------- |
| Login                  | `/log-in`                                | `app/routes/_auth/log-in.tsx`                        |
| 2FA challenge          | `/2fa`                                   | `app/routes/_auth/2fa.tsx`                           |
| 2FA enrollment wall    | `/2fa-enroll`                            | `app/routes/2fa-enroll.tsx`                          |
| First-run setup        | `/setup`                                 | `app/routes/setup.tsx`                               |
| Create-org wizard      | `/dashboard/create-organization`         | `app/routes/dashboard/create-organization.tsx`       |
| Forced password change | `/forced-change-password/{id}`           | `app/routes/forced-change-password.{-$id}.tsx`       |
| Account & security     | `/dashboard/{org}/settings/account`      | `app/routes/dashboard/$id/settings/account.tsx`      |
| Members & roles        | `/dashboard/{org}/settings/organization` | `app/routes/dashboard/$id/settings/organization.tsx` |
| Trusted headers card   | `/dashboard/{org}/settings/enterprise-sso` | `app/features/settings/trusted-headers/components/trusted-headers-section.tsx` |

> The members/roles UI was split out of the old `…/settings/people` page; it
> now lives on the **Organization** route (`members-settings.tsx`). `_auth` is
> a pathless layout that **rejects authenticated users** — it does not appear
> in the URL. `/2fa-enroll`, `/setup`, and `/forced-change-password/{id}` live
> at the root (not under `_auth`) because they require an **active** session.

## Preconditions

Bring the stack up and sign in per [SETUP.md](../setup.md). AUTH-F5/AUTH-F6
require a **fresh** account — POST `/api/auth/sign-up/email` directly (see
SETUP.md §2; the dev stacks leave that route open, AUTH-B8 closes it). 2FA tests (AUTH-F8, AUTH-F9, AUTH-B3, AUTH-B4) need a TOTP
generator — the e2e suite uses a dependency-free RFC-6238 implementation
([`tests/e2e/helpers/totp.ts`](../../e2e/helpers/totp.ts)); reuse it to
compute codes from the enrollment secret.

> **Agent note**: a freshly minted user with no org lands on
> `/dashboard/create-organization`; a user who already has an org is
> redirected straight to `/dashboard/{org}/chat`. `/log-in`, `/2fa`, and
> `/setup` redirect an already-authenticated user to `/dashboard/{org}/chat`
> (the `_auth` guard + first-run gate). Password policy = length + lower +
> upper + digit + special (e.g. `TaleE2E!Passw0rd`). The SSO button (AUTH-F12)
> is hidden unless an IdP is configured (`useIsSsoConfigured()`), so its
> absence is expected, not a bug. **SSO error surfacing
> (AUTH-F15/AUTH-F16/AUTH-B7) needs no live IdP**: a failed SSO sign-in is
> bounced back to `/log-in?error=<key>&error_code=AADSTS…&recovery=<key>` by
> `redirectWithError`, so you drive it by opening that URL directly while
> signed out. `error`/`recovery` carry key SUFFIXES resolved under the `auth`
> namespace (rendered via `auth.sso.errors.*`); a value with no matching key
> degrades to rendering the string verbatim.

## Functional tests

- [ ] `AUTH-F1` · **Login renders** — Open `/log-in` while signed out → URL
  stays `/log-in`. Visible: **Email** (`auth.email`), **Password**
  (`auth.password`), **Log in** (`auth.login.loginButton`), **Sign in with a
  passkey** (`auth.login.continueWithPasskey`)
- [ ] `AUTH-F2` · **Wrong password** — Fill a valid-looking email + wrong
  password → **Log in** → A `role="alert"` shows **Wrong email or password**
  (`auth.login.wrongCredentials`); URL stays `/log-in`
- [ ] `AUTH-F3` · **Valid login** — Submit correct credentials → **Log in** →
  URL becomes `/dashboard/{org}/chat`; **Signed in successfully** toast
  (`auth.login.toast.success`)
- [ ] `AUTH-F4` · **Logout** — User menu → **Log out**
  (`auth.userButton.logOut`) → confirm dialog **Log out**
  (`auth.userButton.logOutConfirm.confirm`) → URL returns to `/log-in`
- [ ] `AUTH-F5` · **First-run setup** — On a **fresh DB** open `/setup`;
  complete owner → workspace → finish → Owner created; lands on
  `/dashboard/{org}/chat`. Unreachable once any user exists (redirects to
  dashboard) — manual-only, needs an empty DB.
- [ ] `AUTH-F6` · **Create-org wizard** — Fresh user →
  `/dashboard/create-organization`; fill **Organization name**
  (`settings.organization.organizationName`) → **Next**
  (`common.actions.next`) → **Go to Home**
  (`onboarding.finish.goToDashboard`) → URL becomes `/dashboard/{org}` (a 16+
  char id); the new org's chat loads.
- [ ] `AUTH-F37` · **Connect a coding agent from the wizard's last step** —
  Reach **Step 2 of 2: Finish** (`AUTH-F5` or `AUTH-F6`) as an owner on a
  deployment where agents may sign in → under **Connect a provider** and
  **Invite teammates** a third row reads `onboarding.finish.agentItem` with
  **Connect an agent** (`onboarding.finish.agentCta`); a deployment that
  switched agent sign-in off, or a person who may not connect one, shows no
  such row. **Connect an agent** opens **Connect a coding agent** over the
  wizard (`SET-F89`) and does not mark onboarding complete. Run the commands
  for Claude Code or Codex and sign in → the dialog reads **Connected:**
  *agent*; **Done** → the row is a check with
  `onboarding.finish.agentConnected` naming the agent, focus rests on it, and
  **Go to Home** still lands on `/dashboard/{org}`. At 320 px in Deutsch and
  Français every row keeps its sentence over its button, none of them
  clipped.
- [ ] `AUTH-F7` · **Change password** — `/dashboard/{org}/settings/account` →
  **Change password** (`auth.changePassword.title`); fill **Current password**
  (`auth.changePassword.currentPassword`), **New password**
  (`auth.changePassword.newPassword`), **Confirm new password**
  (`auth.changePassword.confirmPassword`) → submit → Success toast; **log out
  and re-login with the new password succeeds** (the old password is rejected
  with `auth.login.wrongCredentials`)
- [ ] `AUTH-F8` · **Enroll 2FA** — Account → **Enable two-factor**
  (`twoFactor.enrollment.enableButton`); confirm **Password**
  (`twoFactor.confirmPassword.label`); read secret under **Can't scan?…**
  (`twoFactor.setup.manualEntry`); enter **Verification code**
  (`twoFactor.setup.verifyCodeLabel`) → **Verify and enable**
  (`twoFactor.setup.verifyButton`) → **Two-factor authentication enabled**
  toast (`twoFactor.enrollment.enabled`); **Save your backup codes**
  (`twoFactor.backupCodes.title`) view shows codes. Reload Account → 2FA shows
  as enabled.
- [ ] `AUTH-F9` · **2FA login** — Log out, then log in with password again →
  URL becomes `/2fa`; correct TOTP → **Verify**
  (`twoFactor.verify.submitButton`) → URL `/dashboard/{org}/chat`
- [ ] `AUTH-F10` · **Passkey register** — Account → **Add a passkey**
  (Passkeys section) → Platform-authenticator (WebAuthn) prompt; on success
  the passkey is listed. Manual-only — needs a real authenticator.
- [ ] `AUTH-F11` · **Forced change** — With a mid-session password-expiry
  policy active, trigger expiry → Redirects to `/forced-change-password/{id}`;
  the app is blocked until the password is changed. Manual-only — needs a
  mid-session policy.
- [ ] `AUTH-F20` · **Admin-set password releases on first login** — As an
  admin, **Settings > Members** → **Add member** with an address and a
  password; in a second browser profile log in as that member → the wall
  (`auth.forcedChange.title`) with **An administrator set your password.**
  (`auth.forcedChange.descriptionAdminSet`). Fill both fields → **Update
  password** (`auth.forcedChange.submit`) → lands on `/dashboard/{org}/chat`
  **and stays there**: no bounce back to the wall, no manual reload. Log out
  and back in with the new password → straight to the dashboard, no wall.
- [ ] `AUTH-F38` · **A pending change holds outside the screen** — Sign in as
  a member whose password an admin just set and stay on the wall. In
  DevTools: `fetch('/api/app/organizations')` and a `POST` to
  `/api/auth/api-key/create` both answer 403 `PASSWORD_CHANGE_REQUIRED` with
  `data.reason` `admin_set`; `/api/app/users/password-expiry` answers 200.
  Then, in a tab that is already open on a page of the app, have the admin
  reset the password again and sign in with it in another tab: the next
  request of the open page opens the wall, with no error toast. Change the
  password → both calls answer 200 again.
- [ ] `AUTH-F12` · **SSO** — With an IdP configured, click **Continue with
  SSO** (`auth.login.continueWithSso`) on `/log-in` → OAuth round-trip →
  `/dashboard/{org}`. Manual-only — button is hidden unless
  `useIsSsoConfigured()` returns true. The organization picker
  (`auth.login.ssoTitle` / `auth.login.ssoDescription`) appears only when
  more than one organization has SSO enabled; with a single enabled
  organization the button opens that organization's IdP directly and a typed
  e-mail rides along only as `login_hint` — an unknown domain ends on the
  IdP's own error, never on a Tale-side picker. Signed in so, open the
  account menu → it offers **Log out** (`auth.userButton.logOut`); confirm
  it (`auth.userButton.logOutConfirm.confirm`) → `/log-in`, and the
  dashboard's address opens the log-in form too: the session has ended.
  Tale sends the IdP no logout, so a second **Continue with SSO** may sign
  you straight back in through the IdP's own session — not a finding.
- [ ] `AUTH-F13` · **Idle sign-out** — Open `/log-in?reason=idle` (the idle
  watchdog appends `?reason=idle`) → A `role="status"` notice reads **You were
  signed out because your session was inactive for too long.**
  (`common.sessionIdle.signedOutNotice`)
- [ ] `AUTH-F14` · **RBAC add member** — Owner:
  `/dashboard/{org}/settings/organization` → **Add member**
  (`settings.organization.addMember`) opens the **Add member** dialog
  (`dialogs.addMember.title`); fill name/email/role=**Member**
  (`roles.member`)/password → submit → **New member created and added
  to organization** toast (`toast.success.newMemberCreated`); signing in as
  that member, the **Add member** button is NOT visible (admin-gated)
- [ ] `AUTH-F15` · **SSO error surfaced** — Signed out, open
  `/log-in?error=sso.errors.userNotAssigned&error_code=AADSTS50105&recovery=sso.errors.recovery.contactAdmin`
  → A `role="alert"` (`aria-live="assertive"`) block shows **"Your account is
  not assigned to this application. Contact your administrator to request
  access."** (`auth.sso.errors.userNotAssigned`) and the recovery hint
  **"Contact your administrator for access."**
  (`auth.sso.errors.recovery.contactAdmin`). URL stays `/log-in`; no live IdP
  needed.
- [ ] `AUTH-F16` · **SSO conditional-access / MFA** — Signed out, open
  `/log-in?error=sso.errors.mfaRequired&error_code=AADSTS50076&recovery=sso.errors.recovery.completeMfa`
  → The dedicated conditional-access UI (`ConditionalAccessError`) renders a
  `role="alert"` with the mapped message + recovery, a **Complete multi-factor
  sign-in** button (`auth.sso.actions.completeMfa`) and a **Try again** button
  (`auth.sso.actions.tryAgain`). Clicking **Try again** strips the
  `error`/`error_code`/`recovery` params → URL returns to a clean `/log-in`
  and the alert clears. CA code set = AADSTS50076/50079/53003.
- [ ] `AUTH-F17` · **Org-switch interstitial** — With ≥2 orgs: user-button
  dropdown → pick the other organization → The switch stages through
  `/dashboard/switching?to={targetOrgId}` showing a centered spinner labelled
  **Switching organization…** (`navigation.orgSwitcher.switchingLabel` /
  `navigation.orgSwitcher.switchingTo`), then lands on the target org's
  dashboard — the URL's org id changes and the org name in the user button
  matches the target. No flash of the old org's content after landing.

- [ ] `AUTH-F18` · **Native application sign-in** — Start an OIDC authorization from a registered test application while signed out; finish native password plus TOTP, passkey or configured SSO → the original signed request resumes at **Continue with Tale** (`auth.oauth.title`), the reviewed application and signed-in email appear, and **Allow and continue** (`auth.oauth.allow`) returns once to the application. Repeat with **Cancel** (`auth.oauth.cancel`) → no application session; retry succeeds. Tab order reaches both actions with visible focus, including at a narrow viewport.

- [ ] `AUTH-F19` · **A new member reaches a connected application** — As an admin, add a colleague under **Settings > Members** with a new address and password, hand the credentials to a second browser profile, and start an OIDC authorization from a registered test application there (`AUTH-F18`'s flow) → the application receives the identity on the first attempt and its `email_verified` claim is true; no verification mail exists to wait for. The same account also receives its organization's notification mirror.

- [ ] `AUTH-F28` · **OIDC acr agrees with discovery** — `curl
  <site>/api/auth/.well-known/openid-configuration | jq
  '.acr_values_supported, .claims_supported'` and, with `AUTH-F18`'s test
  application, decode the ID token it receives → discovery lists
  `acr_values_supported: ["0"]` and `acr` under `claims_supported`; the
  token's `acr` is exactly `"0"` (never `urn:mace:incommon:iap:bronze`), so a
  relying party cross-checking the two sees no mismatch.
- [ ] `AUTH-F21` · **Trusted headers card** — As an admin open
  `/dashboard/{org}/settings/enterprise-sso` → below the SSO form the
  **Trusted headers** card (`settings.enterpriseSso.trustedHeaders.section`)
  shows a **Disabled** badge, the switch off, the ceiling **Member**, the
  hand-off URL of this instance as a copyable pill, the five header names, and
  **No keys yet**. Flip the switch and pick **Editor** → the badge reads
  **Enabled** and both survive a reload. **Create key**
  (`settings.enterpriseSso.trustedHeaders.createKey`) → name it → the dialog
  shows a key starting with `thk_` exactly once, with the copy-now warning;
  **Done** → the list shows the name, the eight-character prefix and
  **Never used**; a reload never shows the plaintext again.
- [ ] `AUTH-F22` · **Proxy hand-off signs a member in** — With the card on
  (ceiling Editor) and a key copied, from a terminal send
  `GET /api/trusted-headers/authenticate` with the key in the
  `Remote-Internal-Secret` header, `Remote-Email` set to a NEW address,
  `Remote-Name`, `Remote-Role` set to admin and `Remote-Teams` set to
  `Finance,Operations` → 302 to `/dashboard` with a Set-Cookie session
  token and no body of its own. Paste the cookie into a fresh browser
  profile → the person is signed in to THIS organization only, **Settings >
  Members** lists the new address as **Editor** (the asserted Admin was
  capped), the Team switcher offers **Finance** and **Operations**, and the
  card's key row now reads **Last used** with a relative time. Send the same
  request again with `Remote-Role` set to member → **Members** now lists the
  address as **Member** and **Settings > Logs** shows `update_member_role`.
- [ ] `AUTH-F23` · **Embedding card** — On the same page the **Embedding**
  card (`settings.enterpriseSso.embedding.section`) starts **Disabled** with
  an empty origin list. Type a line that is not an origin → the field shows
  the https hint and **Save origins** stays disabled; replace it with the
  origin of a test host page (https, no path) → **Save origins** enables and
  saves; switch the card on → the badge reads **Enabled**. Reload any app
  page and read its response headers → the CSP names frame-ancestors with
  'self' and the listed origin and there is no X-Frame-Options header;
  switch the card off → within a few seconds the CSP is back to
  frame-ancestors 'none' and X-Frame-Options DENY.
- [ ] `AUTH-F24` · **Proxied visitor signs in without a sign-in page** — With
  the card on and a browser extension injecting the key header and
  `Remote-Email` on every request to the dev origin, in a fresh profile open
  `/` → the dashboard opens directly: no sign-in page, no hop through the
  hand-off address, and the account menu offers **no Log out**. Clear the
  session cookie and open `/log-in` → the page hands off by itself and lands
  on the dashboard. Change the injected key to a wrong value, clear the
  cookie and open `/log-in` → the form, with the refusal ("key is unknown or
  revoked") rendered in the page — no bare error page, no redirect loop.
  Trigger the inactivity sign-out (or set the `tale_handoff_hold=1` cookie
  and open `/log-in?reason=idle`) with the headers on → the inactivity
  notice and a **Continue with automatic sign-in** button, and nothing signs
  in until it is pressed.
- [ ] `AUTH-F25` · **An API key's life reaches the audit log** — Under
  `/dashboard/{org}/settings/api` create a REST key, then revoke it from its
  row menu → `/dashboard/{org}/settings/logs` → **Audit logs** shows **API
  key created** (`settings.logs.audit.actionLabels.api_key.created`) and
  **API key revoked** (`settings.logs.audit.actionLabels.api_key.revoked`)
  with the resource type **API key**
  (`settings.logs.audit.resourceTypeLabels.api_key`), both naming you and
  the key's name; the created row's detail carries the key's start and its
  last four characters and never the key itself. With a second organization
  you belong to, the same two rows appear in its log.
- [ ] `AUTH-F26` · **A WebDAV app-password's life reaches the audit log** —
  Under `/dashboard/{org}/settings/api/webdav` generate an app-password with
  a label, then revoke it → **Audit logs** shows **WebDAV app password
  created** (`settings.logs.audit.actionLabels.webdav_app_password.created`)
  and **WebDAV app password revoked**
  (`settings.logs.audit.actionLabels.webdav_app_password.revoked`) naming
  the label; the created row's detail carries the four-character prefix and
  nothing of the password.
- [ ] `AUTH-F27` · **A connector credential's life reaches the audit log** —
  Under `/dashboard/{org}/settings/connectors` add a credential to a
  connector, rename it, add a second one and make it the default, then delete
  the first → **Audit logs** shows **Connector credential created**
  (`settings.logs.audit.actionLabels.connector_credential.created`),
  **Connector credential updated**
  (`settings.logs.audit.actionLabels.connector_credential.updated` — one row
  per change; the default switch lists **isDefault** under changed fields)
  and **Connector credential deleted**
  (`settings.logs.audit.actionLabels.connector_credential.deleted`), each
  naming the credential and, in its detail, the connector and auth method;
  no row carries the secret or the connector's configuration.
- [ ] `AUTH-F29` · **Add a passkey a day after signing in** — Signed in with
  a password, date your session back past a day:
  `docker exec tale-db psql -U tale -d tale_app -c "UPDATE \"session\" SET
  \"createdAt\" = now() - interval '25 hours' WHERE \"userId\" = (SELECT id
  FROM \"user\" WHERE email = '<you>')"`. On
  `/dashboard/{org}/settings/account` choose **Add a passkey**
  (`twoFactor.passkeys.addButton`) → the dialog first asks for **Password**
  (`twoFactor.confirmPassword.label`), focused, under **You signed in a while
  ago. Confirm your password to add a passkey.**
  (`twoFactor.passkeys.confirmPasswordDescription`), with no passkey name yet.
  Enter the password → **Confirm** (`twoFactor.confirmPassword.submit`) → the
  same dialog asks for **Passkey name** (`twoFactor.passkeys.nameLabel`),
  focused; **Add a passkey** → the browser's passkey prompt opens (Chromium's
  devtools **WebAuthn** panel can stand in an authenticator) and, completed,
  the passkey is listed. "Session is not fresh" never shows. With a session
  under a day old the dialog opens on **Passkey name** directly. Repeat with
  Deutsch and Français → the password step is localized.
- [ ] `AUTH-F30` · **Register a passkey on the enrollment wall after the
  grace** — With **Require two-factor authentication** on and a grace of 0
  days for the organization, sign in as a member with a password and no
  second factor → `/2fa-enroll`. Date that session back as in `AUTH-F29`,
  then choose **Register a passkey instead**
  (`twoFactor.enroll.usePasskeyButton`) → the password step; **Confirm** →
  **Passkey name**; **Add a passkey** and complete the prompt → **Passkey
  registered** (`twoFactor.passkeys.registered`) and the dashboard opens; a
  reload stays there. A member who signs in only through SSO (exemption off)
  instead reads **You signed in a while ago. Sign in again, then add your
  passkey.** (`twoFactor.passkeys.signInAgainDescription`) with **Sign in
  again** (`auth.accountUnavailable.signInAgain`), which ends the session and
  opens `/log-in?redirectTo=…`.

- [ ] `AUTH-F31` · **Recognize the deployment in the authenticator** — On a
  client's test deployment (`TOTP_CLIENT_NAME='Example plus'`,
  `TOTP_ENVIRONMENT=te`), scan a new enrollment from Account and from the
  required enrollment screen → the authenticator offers
  `Example plus Tale Platform TE` with your e-mail, and its code completes
  verification. With `TOTP_ENVIRONMENT=pr` it offers
  `Example plus Tale Platform`, and with neither set `Tale Platform`. A
  previously saved entry keeps its name and still signs in; rename it in the
  authenticator app if needed.
- [ ] `AUTH-F32` · **Backup codes name their deployment** — On the same
  deployment, **Download** (`twoFactor.backupCodes.downloadButton`) the codes
  at the end of the required enrollment, and again after **Regenerate backup
  codes** (`twoFactor.enrollment.regenerateButton`) in Account → both files
  are `exampleplus-tale-platform-te-backup-codes.txt` and hold the ten codes,
  one per line. With `TOTP_ENVIRONMENT=pr` the file is
  `exampleplus-tale-platform-backup-codes.txt`, and with neither set
  `tale-platform-backup-codes.txt`.
- [ ] `AUTH-F33` · **A role change reaches the other session within a
  second** — Two browsers on a deployment with more than one API replica if
  you have one: A as an owner, B as a member A promoted to Admin, with
  **Settings → Members** open in B. In A, set B back to Member → within about
  a second B's next navigation within Settings is refused, and B can still use
  what a member may. Then **Disable** B in A → B's next navigation is refused
  within about a second; **Enable** B again → B works again just as quickly.
  Finally, in a third browser signed in as B, change B's password → the
  sessions it ends are signed out on their next request, B's first browser
  included.

- [ ] `AUTH-F34` · **A coding agent's consent page** — With agent sign-in on
  (the default) register an app
  (`POST /api/auth/oauth2/register`: a redirect to
  `http://127.0.0.1:54545/callback`, the six `tale:` scopes and
  `offline_access`), sign in as the owner of Acme who is a plain member of Beta
  and has a switched-off seat in Zed, and open the app's authorize URL (PKCE
  S256, `resource` the MCP endpoint) → `/oauth/consent` shows, top to bottom: a
  bot mark joined to Tale's by a dashed line, **Connect {app} to Tale**, who you
  are signed in as, the **Unverified app** badge with its note, where you go
  back to (**this computer (127.0.0.1)**), **Organization** with Acme chosen and
  Beta and Zed unavailable, each saying why, **Access** with **Edit
  automations** chosen, **Also allow** unchecked, **What {app} can do** (two
  lines with a check, four with a dash), the duration line, and **Connect** over
  **Cancel**.
- [ ] `AUTH-F35` · **More access asks for the password, and what was chosen
  stays** — With the session set back 25 hours (`UPDATE "session" SET
  "createdAt" = now() - interval '25 hours'`) and a fresh authorize URL (the
  signed request lives five minutes): the **Confirm it’s you** block shows and
  **Connect** is unavailable; choose **Read and test** → the block goes and
  **Connect** is available; choose **Edit and deploy** and **Change settings**
  (**Read settings** checks itself and cannot be unchecked) → five lines have a
  check; type the password and **Confirm** → the page loads again with **Edit
  and deploy**, **Read settings** and **Change settings** still chosen, no
  block, and **Connect** available.
- [ ] `AUTH-F36` · **Connecting and declining** — **Connect** → **Connecting…**
  shows, then the browser goes to the app's address with a `code` and the
  `state` the app sent; from a fresh request **Cancel** → it goes there with
  `error=access_denied` and no `code`.

## Boundary & error tests

- [ ] `AUTH-B1` · **Empty login** — `/log-in` with both fields empty → **Log
  in** button is **disabled**; no auth request is sent.
- [ ] `AUTH-B2` · **Weak new password** — AUTH-F7 change-password dialog: new
  password `abc` → Policy errors listed (length/upper/digit/special); the
  submit is blocked.
- [ ] `AUTH-B3` · **Wrong TOTP** — At `/2fa`, enter a wrong 6-digit code →
  **Verify** → Invalid-code error (`twoFactor.errors.invalidCode`); URL stays
  `/2fa`. Manual-only — needs a 2FA-enabled account.
- [ ] `AUTH-B4` · **Backup-code reuse** — Sign in once with a backup code,
  then attempt to reuse the same code → Second use rejected (single-use).
  Manual-only — needs enrolled backup codes.
- [ ] `AUTH-B5` · **Illegal org name** — `/dashboard/create-organization` →
  **Organization name** = `@@@` → Inline error **The name needs at least one
  letter from A to Z or a digit…**
  (`settings.organization.companyNameCharacterError`), because the slug is
  made from those and `@@@` has none; **Next** stays **disabled**
  (client-side). Then **Organization name** = `Müller AG` → the error clears
  and **Next** is **enabled**: accented letters and punctuation are fine in a
  name, and the slug folds `ü` to `u`.
- [ ] `AUTH-B6` · **Reserved org name** — Create-org wizard → **Organization
  name** = `default` → Blocked **client-side**: inline **This name is reserved
  by the platform.** and **Next** stays **disabled** (the server-side
  `settings.organization.nameReserved` guard backs it as defense-in-depth);
  org is NOT created. `default` is the only reserved slug.
- [ ] `AUTH-B7` · **Unmapped SSO code** — Signed out, open
  `/log-in?error=Some+plain+reason&error_code=AADSTS999999` → A standard
  `role="alert"` renders the `error` value **verbatim** (a missing i18n key
  degrades to the string itself); the dedicated conditional-access UI is
  **not** shown (AADSTS999999 ∉ the CA set), so there is no **Complete
  multi-factor sign-in** button.
- [ ] `AUTH-B8` · **Sign-up on a deployment that has accounts** — On a stack
  that does NOT opt in (a managed instance, or boot mode A/B with
  `TALE_ALLOW_OPEN_SIGN_UP=0`), from a shell inside an agent session container
  — the sandbox network reaches the backend directly —
  `POST http://backend-api:3005/api/auth/sign-up/email` with a new address →
  **403** carrying `SIGN_UP_CLOSED`, and the backend log carries one
  `[sign-up] refused` line; no account appears in **Settings > Members**.
  Adding that same address through **Settings > Members** still works.
- [ ] `AUTH-B9` · **Organization creation limited to named creators** — With
  `TALE_ORGANIZATION_CREATORS` set to the owner's address only (a managed
  instance declares its organization creators in the specification; boot mode A/B sets the
  variable), sign in as another member → the organization picker shows no
  **Create organization** entry and `/dashboard/create-organization` says you
  cannot create an organization on this deployment; from that session
  `POST /api/auth/organization/create` → **403** carrying
  `ORGANIZATION_CREATION_FORBIDDEN`, and the backend log carries one
  `[organizations] refused` line. Sign in as the owner → the entry is back and
  creating an organization works. Unset the variable and restart → every
  member sees the entry again.

- [ ] `AUTH-B10` · **Door refusals** — Repeat the request of AUTH-F22 (a)
  without the key header → 401 "Missing trusted-header key" and no
  cookie; (b) with a made-up key → 401 "Invalid or revoked trusted-header
  key"; (c) with the card switched off → 403 "disabled for this organization"
  while the session from AUTH-F22 keeps working; (d) switched on again but
  with `Remote-Email` naming an existing member of ANOTHER organization → 403
  "not a member of the organization" and no new membership anywhere; (e)
  after **Revoke** on the key → 401 again, the list is empty, and **Settings >
  Logs** shows `trusted_header_key_created`, `trusted_headers_sign_in` and
  `trusted_header_key_revoked` rows.
- [ ] `AUTH-B11` · **A member held to a stricter organization** — As an admin,
  `/dashboard/{org}/settings/governance/security-monitoring` → **Password
  policy → Minimum length** (`governance.passwordPolicy.minLength`) = 20 →
  **Save**; in a second browser profile sign in as a **Member** of that
  organization → `/dashboard/{org}/settings/account` → **Change password**
  (`auth.changePassword.title`) → type `Tale-Passw0rd!2` as the new password →
  the list shows **At least 20 characters**
  (`auth.changePassword.requirements.length`) unmet and the submit stays
  disabled; a new password of 20 or more characters that meets every listed
  rule enables it, and the change succeeds. Set the minimum length back
  afterwards.
- [ ] `AUTH-B12` · **A session that ends under an open tab** — As an admin,
  load `/dashboard/{org}/chat` in tab 1 and visit a project's **Overview** and
  the **Documents** page; in tab 1's DevTools block the request URL
  `*/api/auth/get-session*` (Network → request blocking) so the tab holds
  instead of opening sign-in (AUTH-B14); in a second tab **Log out**
  (`auth.userButton.logOut`). Back in tab 1, without reloading, with the
  console open and within five minutes of that load (the cached session's
  lifetime) → (a) the project → **Environment** shows **Admin access
  required** (`projectSecrets.errors.accessDeniedTitle`) and no editor;
  (b) **Documents** → **Upload documents** → **From your device**
  (`documents.upload.fromYourDevice`) → a small TXT → **Upload** → the row
  fails with no **Retry**, and the footer has no **Retry upload**
  (`documents.upload.retryUpload`); (c) **Settings → Data residency** reads
  **You're not allowed to manage this organization's data residency.**
  (`settings.dataResidency.orgStorage.errors.forbidden`), never the server's
  English sentence; (d) **Settings → Governance → Policies & limits** leaves no
  `Failed to preload policies-limits policies` warning (the `[auth] Session
  re-check … failed` warnings are the block's); (e) **Settings → Account** →
  change **Name** → **Save** → the error toast names **Your session has
  ended. Sign in again.** (`common.errors.sessionEnded`), never "send an API
  key". Remove the block and reload tab 1 → `/log-in`.
- [ ] `AUTH-B13` · **A lapsed session's toasts, in each language** — As an
  admin with **Manage account → Language** (`auth.userButton.language`) on
  Deutsch, visit `/dashboard/{org}/contacts`, `/dashboard/{org}/products`,
  `/dashboard/{org}/websites`, `/dashboard/{org}/settings/branding` and
  `/dashboard/{org}/settings/teams` in tab 1, and open a project's
  **Environment** tab (`projectSecrets.title`) in tab 2, where it stays open;
  hold both tabs as in AUTH-B12 (block `*/api/auth/get-session*` in each
  tab's DevTools) and **Log out** in a third tab. In tab 1, within five
  minutes of those visits, do
  (a) contacts **Add contact** (`contacts.addButton`) → **From your device**
  (`contacts.importMenu.fromDevice`) → a one-row CSV → **Import**
  (`contacts.import.import`); (b) products **Add product**
  (`products.addButton`) → **From your device**
  (`products.importMenu.fromDevice`) → a one-row CSV → **Import**
  (`common.actions.import`); (c) **Add product** → **Manual entry**
  (`products.importMenu.manualEntry`) → a name → **Create**
  (`common.actions.create`); (d) a product's **Edit** (`common.actions.edit`)
  → a new name → **Save** (`common.actions.save`); (e) websites **Add
  website** (`websites.addButton`) → a domain → **Save**; (f) branding
  **Reset** (`common.actions.reset`) → **Reset**; (g) in tab 2, on the
  **Environment** tab that stayed open, **Add variable** (`envEditor.add`) →
  a name and a value → **Save** (`envEditor.save`); (h) back in tab 1, teams
  **Create team** (`settings.teams.createTeam`) → a name → **Create team**;
  (i) a team's **Edit** (`common.actions.edit`) → a new name → **Save
  changes** (`settings.teams.saveChanges`); then switch the language to
  Français and to English and repeat (a), (h) and (i) → every error toast
  keeps its localized title (`contacts.import.error`,
  `products.import.error`, `products.create.toast.error`,
  `products.edit.toast.error`, `websites.toast.addError`,
  `toast.error.brandingUpdateFailed.title`, `envEditor.saveError`,
  `settings.teams.teamCreateFailed`, `settings.teams.teamUpdateFailed`) with
  **Deine Sitzung ist beendet. Melde dich erneut an.**, **Ta session a pris
  fin. Reconnecte-toi.** or **Your session has ended. Sign in again.**
  (`common.errors.sessionEnded`) beneath, never "send an API key", never
  Better Auth's "Unauthorized", never a `{"code":…}` payload and never
  English under a German or French title; (g), (h) and (i) each raise that
  one toast and no second one.
- [ ] `AUTH-B14` · **A lapsed session preserves drafts until you choose sign-in** — As an
  admin, open `/dashboard/{org}/products` in tab 1, choose **Add product** →
  **Manual entry**, and type a name and description without saving. In tab 2,
  **Log out** (`auth.userButton.logOut`). Trigger a request in tab 1, including
  a background refresh → **Your session has ended** (`auth.sessionLapse.title`)
  asks before leaving and warns that signing in may lose unsaved changes.
  Choose **Stay here** (`auth.sessionLapse.stayHere`) → both values remain and
  focus returns to the field you were editing, where the text can be copied;
  repeated refused requests do not reopen the confirmation. Copy the work and
  close the product dialog → the standing notice shows its title and
  **Your page is still open. …** (`auth.sessionLapse.paused`) above the page
  header, whose controls stay usable; at a phone's width (375 px) it keeps to
  its title and **Sign in** (`auth.sessionLapse.signIn`), and the header's
  navigation and actions still respond. Reach **Sign in** in it by keyboard
  → the confirmation reopens. Confirm →
  `/log-in?redirectTo=<products page>&reason=session-ended` shows
  **Your session has ended. Sign in again.** (`common.errors.sessionEnded`);
  sign in → back on the products page, where copied input can be re-entered.
  Repeat with Deutsch and Français → the decision and standing notice are
  localized. Repeat while delaying the session recheck and typing before its
  answer → the new draft is also retained. Restore the session in another tab
  before confirming → the recheck keeps the page open and removes the notice.
  Layout on real devices: in the app installed on a notched iPhone (**Add to
  Home Screen**), end the session the same way and choose **Stay here** → the
  notice sits directly above the shell's header, with no blank band as tall
  as the notch between them; press its **Sign in**, then **Stay here** → the
  page does not move behind the confirmation or when it closes. Signed in
  again, open an organization whose shell shows a banner with no notice above
  it — **Two-factor authentication required in … days**
  (`twoFactor.grace.titleOther`, inside a 2FA policy's grace window) or
  **Knowledge search is off** (`settings.dataResidency.orgEmbedding.banner.title`,
  a provider but no embedding model) → the banner's words sit below the
  notch, and the shell's header (a chat's own header on a chat) directly
  below the banner, with no blank band between them, and the band under the
  status bar wears the banner's tint; reload with the network throttled, so
  the banner arrives after the page → the header moves down by the banner's
  height alone and its title never passes under the notch; end the session
  there → the notice clears the notch and the banner under it takes no
  second pad.
  At 375 px, end the session while tab 1 shows `/dashboard/changelog`, then
  while it shows `/dashboard/create-organization` with a name typed into the
  wizard → the notice stands in the flow above the page, never over it:
  **Back** (`changelog.viewer.back`) can be pressed, and the organization
  wizard keeps the typed name and scrolls to its last control.
- [ ] `AUTH-B15` · **A live session the backend has no user for** — Signed in
  as an admin, in Chromium's devtools → **Network**, override the response of
  `/api/app/users/me` with `{"user":null}` (**Override content**), then open
  `/dashboard/create-organization` → the page reloads once, after about 8 s,
  and then shows **Your account could not be loaded.**
  (`auth.accountUnavailable.description`) with **Try again**
  (`common.actions.tryAgain`) and **Sign in again**
  (`auth.accountUnavailable.signInAgain`), never a loading frame that stays;
  the Network panel shows no `/api/app/users/me` or `get-session` request
  repeating on its own. Remove the override and choose **Try again** → the
  organization wizard opens. Override again and reload; once the message is
  back, choose **Sign in again** → the log-in form shows and stays: the
  session has ended, so the log-in page does not send you back. Remove the
  override and sign in → back on `/dashboard/create-organization`. Repeat
  with Deutsch and Français → the message and both actions are localized.
- [ ] `AUTH-B16` · **A passkey list that fails to load** — Signed in with a
  password and at least one passkey, in Chromium's devtools → **Network**,
  block `*/api/auth/passkey/list-user-passkeys*`, then open Account → once
  the retries give up (a few seconds) the Passkeys section says **Couldn't
  load your passkeys.** (`twoFactor.passkeys.errors.listFailed`) with **Try
  again** (`common.actions.tryAgain`), and never **You haven't added a
  passkey yet.** (`twoFactor.passkeys.empty`); **Add a passkey**
  (`twoFactor.passkeys.addButton`) stays. Unblock, Tab to **Try again** and
  press Enter → it stays focused and busy until the list is back, then the
  passkeys are listed and the focus rests on the Passkeys section, never on
  the page. Repeat with Deutsch and Français → the notice and **Try again**
  are localized.
- [ ] `AUTH-B17` · **A wrong password before adding a passkey** — In
  `AUTH-F29`'s password step, enter a wrong password → **Confirm** → the field
  says **Wrong password. Repeated failed attempts temporarily lock your
  account.** (`twoFactor.confirmPassword.wrongPassword`) and the dialog stays
  on the password step; `/dashboard/{org}/settings/logs` lists a **Login
  attempt** (`settings.logs.audit.actionLabels.login_attempt`) for you whose
  detail carries `passwordCheck: reauthenticate`. Keep failing until the account locks (5
  attempts under the default login policy) → the field says the account is
  temporarily locked and for how long (`auth.login.accountLockedSeconds`),
  and the log-in page in another browser profile refuses the same account
  too. Once the wait is over, the right password → **Passkey name**, and the
  log lists a **Login success**
  (`settings.logs.audit.actionLabels.login_success`) carrying
  `passwordCheck: reauthenticate`.
- [ ] `AUTH-B18` · **Wrong passwords in the two-factor prompts lock the
  account** — Signed in with a password, on `/dashboard/{org}/settings/account`
  choose **Enable two-factor** (`twoFactor.enrollment.enableButton`), enter a
  wrong password → **Confirm** (`twoFactor.confirmPassword.submit`) → the
  field says **Wrong password. Repeated failed attempts temporarily lock your
  account.** (`twoFactor.confirmPassword.wrongPassword`), never Better Auth's
  English "Invalid password"; `/dashboard/{org}/settings/logs` lists a
  **Login attempt** (`settings.logs.audit.actionLabels.login_attempt`) whose
  detail carries `passwordCheck: two_factor_enable`. Keep failing until the
  account locks (5 attempts under the default login policy) → the field says
  the account is temporarily locked and for how long
  (`auth.login.accountLockedSeconds`), and the log-in page in another browser
  profile refuses the same account. After the wait, the right password opens
  the authenticator setup and no **Login success** row appears for it. With
  two-factor on, **Disable** and **Regenerate backup codes** answer a wrong
  password the same way.
- [ ] `AUTH-B19` · **A wrong current password locks the account** — In
  **Change password** (`auth.changePassword.title`), fill a wrong **Current
  password** (`auth.changePassword.currentPassword`) and a valid new one →
  submit → the field says **Current password is incorrect**
  (`auth.changePassword.validation.currentIncorrect`) and the log lists a
  **Login attempt** carrying `passwordCheck: change_password`. Keep failing
  until the account locks → the field says the account is temporarily locked
  and for how long (`auth.login.accountLockedSeconds`), no toast appears, and
  you stay signed in; after the wait the right current password changes it.

- [ ] `AUTH-B20` · **Requests the consent page refuses** — Open the page ten
  minutes after authorizing → it says the request has expired and offers
  neither **Connect** nor **Cancel**; as a person who belongs to no
  organization, or only to ones where they are a plain member → it says none of
  your organizations lets you connect a coding agent, **Connect** is
  unavailable and **Cancel** works; with a session that belongs to one
  organization (an organization's own single sign-on) → it says the sign-in
  belongs to one organization and cannot connect a coding agent.

- [ ] `AUTH-B21` · **The consent page cannot read the application** — Start an
  authorization from a registered test application and, before **Continue with
  Tale** (`auth.oauth.title`) loads, block the browser's request to
  `/api/auth/oauth2/public-client` (developer tools → network request
  blocking) → the page says the request could not continue
  (`auth.oauth.failed`) and offers **Try again** (`auth.oauth.retry`) and
  **Cancel** (`auth.oauth.cancel`), both enabled, with no **Allow and
  continue**; **Cancel** returns once to the application with an access-denied
  answer. Repeat, lift the block and choose **Try again** → the notice goes,
  the application's name and your email appear, and **Allow and continue**
  works. While the request is still pending (a throttled network) **Cancel**
  is already enabled and **Allow and continue** is not.
- [ ] `AUTH-B22` · **The coding agent's consent page cannot read the app** —
  Start a coding agent's connection as AUTH-F34 describes with a proxy rule or
  local override that answers `/api/app/agent-connections/consent-context` with
  `503` (blocking the request instead opens the app's own **Can't reach Tale**
  screen) → after a few seconds the page says Tale could not read the app's
  details (`agentConnections.consent.errors.clientUnavailable`) and offers **Try
  again** (`auth.oauth.retry`) and **Cancel** (`agentConnections.consent.cancel`)
  with no **Connect**; **Cancel** returns once to the agent with an
  access-denied answer. Repeat, lift the rule and choose **Try again** → the
  organization and access choices, and **Connect** works. Answer it with `404`
  instead → the same notice with **Connect** unavailable and **Cancel** alone,
  since asking again would not change the answer.
- [ ] `AUTH-B23` · **A dashboard entry that cannot read or open your
  organizations** — Signed in as an admin of two organizations, with a proxy
  rule or local override that answers `/api/app/organizations` with `500`,
  open `/dashboard` → after a few seconds (the read and its three retries) the
  page says **Your organizations could not be loaded.**
  (`auth.dashboardEntry.organizationsFailed`) with **Try again**
  (`common.actions.tryAgain`) and **Sign in again**
  (`auth.accountUnavailable.signInAgain`), never a loading frame that stays.
  Answer it with `403` and `{"error":"FORBIDDEN","message":"Not here."}`
  instead and reload → the same notice with **Not here.** under it, at once.
  Lift the rule and choose **Try again** → the notice stays, with **Try
  again** busy, until the list is back, then the organization you used last
  opens. Then, in Chromium's devtools → **Network**, block
  `*/api/auth/organization/set-active*` and open `/dashboard` → the page says
  that organization, by name, could not be opened
  (`auth.dashboardEntry.openFailed`, **Acme could not be opened.** for Acme)
  with **Couldn't reach Tale. Check your connection and try again.**
  (`common.errors.connectionLost`) under it; unblock and choose **Try
  again** → that organization opens. Block it again, reload and choose
  **Sign in again** → the log-in form shows and stays. Repeat with Deutsch
  and Français → the notices and both actions are localized.
- [ ] `AUTH-B24` · **Two-factor changed in another tab** — Signed in with a
  password and two-factor on, open `/dashboard/{org}/settings/account` in two
  tabs. Turn it off in the first with **Disable**
  (`twoFactor.enrollment.disableButton`). In the second, which still shows it
  on, choose **Regenerate backup codes**
  (`twoFactor.enrollment.regenerateButton`), enter the password and
  **Confirm** → the prompt closes, a toast says **Couldn't generate new
  backup codes.** (`twoFactor.errors.regenerateFailed`) and **Two-factor
  authentication was turned off while this page was open.**
  (`twoFactor.enrollment.disabledElsewhere`), never Better Auth's English
  "Two factor isn't enabled", and the section offers **Enable two-factor**
  (`twoFactor.enrollment.enableButton`). Turn it on in the first tab as in
  `AUTH-F8`, then choose **Enable two-factor** with the password in the
  second → the prompt closes, a toast says **Two-factor authentication was
  turned on while this page was open.**
  (`twoFactor.enrollment.enabledElsewhere`), never "TOTP is already enabled",
  and the section shows **Regenerate backup codes** and **Disable**. On the
  enrollment wall of `AUTH-F30`, open `/2fa-enroll` in two tabs, enroll in
  the first, then submit the password in the second → the same toast, and
  the second tab leaves the wall for the dashboard. Repeat with Deutsch and
  Français → the toasts are localized.
- [ ] `AUTH-B25` · **A session one organization signed in opens another
  workspace** — As a member of organizations A and B, sign in through A's
  single sign-on (`AUTH-F12`) → on A's dashboard the account menu offers
  **Log out** (`auth.userButton.logOut`). Open `/dashboard/{B}` from the
  address bar, as a bookmark would → **Access denied** (`accessDenied.title`)
  says **This session is limited to the organization that signed you in.**
  (`common.errors.organizationSessionRestricted`), never **You're not a
  member of this workspace.** (`accessDenied.noMembership`), and offers
  **Sign in to this workspace** (`accessDenied.signInToWorkspace`). Choose it
  → the log-in form shows and stays: the session has ended. Sign in with a
  password → back on `/dashboard/{B}`. With a session the proxy hand-off
  minted for A (`AUTH-F22`) → the same sentence and no button, since the
  proxy would sign you in to A again. Signed in with a password as someone
  who belongs to A alone, open `/dashboard/{B}` → **You're not a member of
  this workspace.** and no button. Repeat with Deutsch and Français → the
  sentence and the button are localized.
- [ ] `AUTH-B26` · **First-run setup that cannot check the install** —
  Signed out, on an install that already has accounts, block
  `*/api/app/users/has-any` in DevTools (Network → request blocking) and open
  `/setup` → once the read's retries give up (a few seconds) the page says
  **Couldn't check whether this install is already set up.**
  (`onboarding.statusFailed`) with **Try again** (`common.actions.tryAgain`),
  never the first-run wizard's **Create your owner account**
  (`onboarding.account.heading`). Unblock and choose **Try again** → the
  notice stays, with **Try again** busy, until the read answers, then the
  log-in form opens. Repeat with Deutsch and Français → the notice is
  localized.
- [ ] `AUTH-B27` · **Someone else signs in where a person is still signed
  in** — With a second account in the org, signed out, open `/log-in` in
  two tabs of one browser. Sign in as the owner in the first → the
  dashboard. In the second, whose form still shows, sign in as the second
  account → its dashboard, never **Wrong email or password**
  (`auth.login.wrongCredentials`) nor **Repeated failed attempts will
  temporarily lock the account.** (`auth.login.lockoutAdvisory`). Reload the
  first tab → it is signed in as the second account too: one browser holds
  one person. Sign out and open `/log-in` in two tabs again; sign in through
  an organization's single sign-on (`AUTH-F12`) in the first, then with that
  person's own password in the second → **This session is limited to the
  organization that signed you in.**
  (`common.errors.organizationSessionRestricted`) and no lockout advisory;
  another person's email and password in that tab still sign them in.
  Repeat with Deutsch and Français → the sentence is localized.
- [ ] `AUTH-B28` · **The SSO step before its organization list answers** —
  Signed out, on a deployment where two organizations enable SSO, block
  `*/api/app/sso/discovery/selectable` in DevTools (Network → request
  blocking) and open `/log-in?method=sso` → while the read and its retries
  run, the picker shows masked rows; once they give up (a few seconds; a
  blocked request reads as a lost connection, so the offline notice may cover
  the page meanwhile) the step says **Couldn't load the organizations.**
  (`auth.login.ssoOrganizationsFailed`) with **Try again**
  (`common.actions.tryAgain`). At no point does it say that no organization is
  available (`auth.login.ssoNoOrganizations`) or send you to an administrator.
  Unblock, Tab to **Try again** and press Enter → the notice stays, with **Try
  again** busy, until both organizations appear, and the focus is on the
  first one, not lost to the page. Repeat with Deutsch and Français → the
  notice is localized.

## Accessibility (WCAG 2.1 AA)

- [ ] `AUTH-A1` · **Field labels** → The Email and Password inputs each have
  an associated `<label>` (queryable by `getByLabel`)
- [ ] `AUTH-A2` · **Error announced** → The wrong-credentials notice is
  `role="alert"`; the idle notice is `role="status"`
- [ ] `AUTH-A3` · **Keyboard** → Tab order Email → Password → **Log in**;
  Enter in the form submits.
- [ ] `AUTH-A4` · **2FA input** → The verification-code input has an
  accessible name (`twoFactor.setup.verifyCodeLabel`); backup codes are
  `select-all` and copyable by keyboard.
- [ ] `AUTH-A5` · **Dialog focus** → The logout / add-member / change-password
  dialog traps focus and returns it to the trigger on close.
- [ ] `AUTH-A6` · **A coding agent's consent page by keyboard and screen
  reader** → Tab goes organization → access level → extras → **Connect** →
  **Cancel**, each with a visible focus; the radio groups move with the arrow
  keys; choosing a level is announced politely with the new list; the
  unverified warning is read as a note; with the password block showing,
  **Connect** is described by **Confirm it’s you**; at 320 px and 200 % zoom
  nothing scrolls sideways, in German and French nothing is clipped, and in
  dark mode every word is readable.

## Performance

- [ ] `AUTH-P1` · **Valid login → chat** → `/log-in` submit → first
  `/dashboard/{org}/chat` paint < 3 s.
- [ ] `AUTH-P2` · **2FA verify → chat** → Correct TOTP at `/2fa` →
  `/dashboard/{org}/chat` paint < 2 s.
- [ ] `AUTH-P3` · **Account page load** → `/dashboard/{org}/settings/account`
  first paint < 2 s (warm worker)
