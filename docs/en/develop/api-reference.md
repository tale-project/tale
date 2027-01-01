---
title: API reference
description: Call the REST API, choose the organization and project, read paginated results, and handle asynchronous work and errors.
i18nLintExclude:
  - terminology-loanword
---

The REST API lets you read and change Tale resources with an API key: projects, files, tasks, automations, runs and chat threads. Start with [your first API request](/get-started/developers) to verify access, then use the operation-specific sections below.

Your instance serves the field-level OpenAPI schema at `/openapi.json` and an interactive reference at `/docs`. Use that instance’s schema when generating a client. This page explains permissions, scope, asynchronous work and errors that apply across those operations.

## A worked request

Set `TALE_URL` to your application origin, `TALE_API_KEY` to your key, and `TALE_ORG_SLUG` to the intended organization. Keep secrets in the environment. Begin with an identity check before creating resources:

```bash
curl --fail-with-body --compressed "$TALE_URL/api/v1/me" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG"
```

A `200` response identifies `user`, the selected `organization`, all current `organizations`, deployment `capabilities`, and this `key`'s name and expiration. Check the organization and role before continuing. The examples below use placeholder project, file, and run IDs: obtain actual IDs from a previous response rather than copying a display name or guessing an ID.

### Read every page of a list

List responses use named collections, not a bare array. The instance's OpenAPI `200` schemas declare `x-tale-pagination`; use it to choose the correct loop.

| Family | Requests | Response and stopping rule |
| --- | --- | --- |
| Keyset | `cursor`, `limit` | Rows plus `isDone` and `continueCursor`; stop at `isDone: true` |
| Offset: website pages only | `cursor` or `offset`, never both | `pages`, `total`, `offset`, `hasMore`, plus `isDone` and a signed `continueCursor` |
| Unpaginated | No `cursor` or `limit` | Named array containing the complete set or the operation's bounded roster |

For keyset lists, send `continueCursor` back unchanged. Do not decode or increment it. At the last page it is empty; sending that empty value again returns `400 INVALID_QUERY`, not the first page. Each operation declares its limit ceiling: usually 100 or 200, and 500 for task comments. Larger query limits are clamped.

Contacts and products are ordered by `updatedAt`, then `id`, both descending. Editing a record while you page can move it ahead of your cursor, so that pass may miss the change. For a full reconciliation, compare each record’s `updatedAt` and repeat complete passes; a cursor does not provide a snapshot of a changing directory. Hub documents, projects, project files, and websites use newest-first `createdAt` order.

Contacts, products, documents, knowledge entries, threads, messages, websites, and notification exports put their keyset rows under `page`. Runs, deliveries, task comments, projects, and project files use their resource name, such as `runs` or `files`. Run lists are newest first, default to 50, and accept limits of 1–200. `GET /api/v1/runs` lists accessible runs across automations.

Automations, agents, skills, folders, models, browser sessions, versions, and triggers are unpaginated. A website-page request with both `cursor` and `offset` receives `400 INVALID_QUERY`; the signed next-offset cursor also works with the normal keyset loop.

## Authentication

Create keys in **Settings > API > REST** as an Owner, Admin, or Developer, or as a member an Admin granted a competence that is used with a key (`tale:models.api`, `tale:notifications.export`, or `tale:rest.act-as`); anyone else is refused with `403 API_KEY_CREATE_FORBIDDEN`; [API keys](/platform/admin/api-keys) explains the UI. A key appears once and acts as the user who created it, unless an Owner or Admin made it for someone else (below). This REST surface does not create, list, rotate, or revoke keys.

An Owner or Admin can also create a key for another member, a team, a project, or the organization. Such a key works in that one organization only, needs no `X-Organization-Slug`, and answers `403 ORG_FORBIDDEN` to a header naming another organization. A member's key acts as the member. A team's, a project's, or the organization's key acts as its own identity, with the role it was created with: a team's key reaches what that team reaches, and a project's key reaches its own project alone — the routes under `/api/v1/projects/{projectId}`, `GET /api/v1/projects`, `GET /api/v1/me`, and the model endpoints — while every other route answers `403 API_KEY_SCOPE_FORBIDDEN` (contract 3.21.0).

| Header | Rule |
| --- | --- |
| `Authorization: Bearer <key>` | The only supported API-key location; preserve the whole opaque string, including its `tale` prefix |
| `X-Organization-Slug: <slug>` | Select a current membership; always send it in reusable integrations |
| `x-api-key` | Rejected with `401`, even beside a valid Bearer header; it cannot turn an API key into an app session. On the Anthropic-compatible [model endpoint](#model-endpoints), the refusal says to pass the key as an auth token instead: `ANTHROPIC_AUTH_TOKEN` for Claude Code, `authToken` or `auth_token` for the Anthropic SDKs, with `ANTHROPIC_API_KEY` unset (contract 3.6.0) |

A user with exactly one organization can omit the organization header. With several memberships, every request needs it, including reads. The dashboard's selected organization never selects API scope. Slugs are matched without regard to case; blank or whitespace-only values count as absent.

| Organization selection | Result |
| --- | --- |
| Several memberships, no slug | `400 ORG_SLUG_REQUIRED` |
| Unknown slug, or a value that cannot be a slug | `404 ORG_SLUG_INVALID` |
| Existing organization without membership, or with a disabled one | `403 ORG_FORBIDDEN` |
| Membership, but a personal key whose holder an Owner or Admin blocked there | `403 API_KEY_BLOCKED` |
| Membership, but a personal key whose holder may not hold one there | `403 API_KEY_NOT_ADMITTED` (contract 3.57.0) |
| Any selection, but a key made with a password an administrator set and its maker has not changed yet | `403 PASSWORD_CHANGE_REQUIRED` (contract 3.59.0) |
| Valid membership that admits the key | Request proceeds under that organization and role |

Each of these refusals except `PASSWORD_CHANGE_REQUIRED` lists the organizations you can select in `data.organizations`, as `slug` and `name` pairs. Disabled memberships are left out, and so are the organizations that blocked its holder or don't admit the key, so the list is empty when none remains. Retry with one of the listed slugs. `PASSWORD_CHANGE_REQUIRED` applies in every organization and carries `data.reason` `admin_set` instead: the maker has to change the password, which revokes the key, and then create a new one.

A personal key works in an organization only while its holder is an Owner, Admin, or Developer there, or holds a live `tale:models.api`, `tale:notifications.export`, or `tale:rest.act-as` grant there; a role in another organization doesn't count. The check runs on every request, so a grant or its revocation counts from the next one ([Where your key works](/platform/admin/api-keys#where-your-key-works)).

`GET /api/v1/me` also returns the membership list as `organizations`; for a key that works in one organization only, that is the one organization, with the role the key acts with. Its `key.expiresAt` is epoch milliseconds, or `null` for a non-expiring key: rotate unattended credentials before expiry causes `401`. `key.name` identifies the credential in use, and `key.owner.kind` says whose it is: `user` for a person's own key, `member`, `team`, `project`, or `organization`, with the team or project under `key.owner.team` and `key.owner.project`. A team's, a project's, or the organization's key has no address, so its `user.email` is empty.

Check both the role and the resource scope before offering an operation. Project readers can chat, comment, and create tasks, and they can change and start the tasks they created or are assigned to; changes to other resources and to other people's tasks require edit access.

| Capability returned by `/me` | What it permits |
| --- | --- |
| `developer` | The Owner, Admin, and Developer roles can start arbitrary live runs, cancel or delete runs, bind or unbind triggers, delete automations, and install or uninstall project automations. These REST operations return `403 ROLE_FORBIDDEN` without it. MCP also checks this capability for saving, deploying, and other privileged tools, using its own error envelope. Validation and mock tools remain available to members. Project access is checked separately. |
| `deploymentEditor` | The operator allowlist permits browser-session import and revocation. An administrative role alone does not grant this capability. |
| `notificationExport` | The key may export members’ notifications through `GET /api/v1/notifications/sync`. Owners and Admins have it through their role; any other member only while an Admin’s `tale:notifications.export` grant is live — see [Delegate the export without an Admin role](#delegate-the-export-without-an-admin-role). Without it, the export returns `403 ROLE_FORBIDDEN`. |
| `skillPublish` | The key may share a skill with the whole organization through `PUT /api/v1/skills/{slug}`. Every member may while the organization has no skill sharing policy; under one, only the roles it admits and members holding a live `tale:skills.publish` grant — see [Save and synchronize skill bundles](#save-and-synchronize-skill-bundles). Without it, such a save returns `403 SKILL_PUBLISH_FORBIDDEN`. |
| `actAs` | The key may name an `actor` — the verified member a relayed gesture is recorded for — on `POST …/runs/{runId}/asks/{askId}` and `POST …/tasks/{taskId}/review`. Owners and Admins have it through their role; any other member only while an Admin’s `tale:rest.act-as` grant is live — see [Name the member the gesture is for](#name-the-member-the-gesture-is-for). An `actor` sent without it returns `403 ROLE_FORBIDDEN`. |
| `modelApi` | The key may call the [compatible model endpoints](#model-endpoints): the organization has turned them on, and the key holder may call them. Owners, Admins, and Developers may through their role; any other member only while an Admin's `tale:models.api` grant is live. Without it, those routes answer `403 MODEL_API_DISABLED` or `403 MODEL_API_FORBIDDEN` (contract 3.6.0). |

## What every request is held to

### JSON and query validation

Send JSON encoded as UTF-8. Invalid UTF-8, NUL characters, unpaired UTF-16 surrogates in keys or values, and integer values beyond 2^53 − 1 return `400 INVALID_BODY`. Represent large identifiers as strings. Nested validation issues include the full field path, such as `messages.0.createdAt`. IDs are strings and timestamps are epoch milliseconds. A timestamp you send is a whole number of milliseconds from `0` to `8640000000000000` (275760-09-13, the latest instant a JavaScript `Date` can hold); any other value returns `400 INVALID_BODY`. A skill’s `updatedAt` records when its `SKILL.md` was written.

| Input | Rule |
| --- | --- |
| Unknown body key | `400 INVALID_BODY`, with the key named in the issue |
| Duplicate JSON key | Last value wins |
| Unknown, repeated, or blank query parameter | `400 INVALID_QUERY` |
| Query on a write operation | Rejected; writes take no query parameters |
| Query `limit` outside its range | Clamped to the operation's range |
| Body number outside its range | `400 INVALID_BODY`; search `limit` and `maxOutputTokens` are examples |
| `Content-Type` | Bodies are parsed as JSON regardless of this header; this surface does not return `415` |
| `Accept` | JSON operations return JSON even when this header requests another format or excludes JSON; there is no `406` |

### Request-size and arrival limits

| Body | Maximum |
| --- | --- |
| Default JSON request | 1 MiB |
| Inline document content | 32 MiB |
| Model endpoint request | 32 MiB |
| Contact bulk import | 8 MiB |
| Conversation snapshot | 8 MiB |
| Staged conversation upload | 30 MiB |
| Skill save | 4 MiB |
| Delivery claim, failure report, or acknowledgement | 64 KiB |

An oversized body receives `413 BODY_TOO_LARGE`. When the declared length exceeds the cap, the platform rejects before reading the body; otherwise it stops at the first chunk over the cap. It never buffers the complete oversized body. Upload-specific rules can be lower than these transport limits.

Headers and body must finish arriving within 15 minutes. A 30 MiB body needs roughly 35 KB/s to meet that deadline. A slower request receives `408 REQUEST_TIMEOUT` and the connection closes. Use a faster link, smaller supported requests, or the two-step project upload, which transfers file bytes outside this JSON arrival window.

### Methods and response identifiers

Existing read routes accept `HEAD`, with the uncompressed `GET` length and no body; `HEAD` is never compressed. `OPTIONS` is keyless and returns `204` with `Allow`. An unsupported verb on an existing route returns `405 METHOD_NOT_ALLOWED` and its allowed verbs. One trailing slash is tolerated.

The production REST surface is server-to-server and does not enable CORS. Keep API keys behind your own backend. The keyless status JSON is a separate CORS-enabled surface.

Every API response includes `X-Request-Id`. To correlate a request with logs, send up to 255 characters drawn from letters, digits, `_`, `-`, and `=`. An invalid value is replaced by a fresh UUID; the response contains the value actually used. `429`, `500`, `413`, and `414` also include `requestId` in the JSON envelope. Two refusals are the exception, because the edge's HTTP parser answers them before a request exists to log: the bare `431` for headers over the 64 KiB budget and the bare `400` for a control character in a header value carry no `X-Request-Id`, no envelope and no `X-Tale-Api-Version` — there is nothing to quote, and the request itself is what to change.

`Idempotency-Key` is read only by the operations that declare it — a run start, a chat send; the OpenAPI document lists them, and the webhook endpoints read it as a delivery id under their own rule. Any other operation ignores the header: its at-most-once guard is the natural key its body names — a contact's `externalId`, a task's `(externalSystem, externalId)`, a project's `externalItemId`. An `Expect: 100-continue` draws one `100 Continue` from the edge as soon as it starts forwarding the body; the platform's own verdict — a `413` for a declared length over the cap — still arrives before a body byte is read.

Responses from `/api/v1` and webhook routes include `X-Tale-Api-Version`; see [Versioning](#versioning). Keyless `/api/health`, `/status`, `/status.json`, and `/openapi.json` do not implement that contract and have no version header.

<Accordion title="Advanced HTTP and proxy behavior">

The URL, including query, is limited to 32 KiB; a larger one gets `414 URI_TOO_LONG` before route lookup. Request headers have a 64 KiB edge budget. HTTP/1.1 permits a few KiB of slack before a bare `431`, so a 66 KiB URL can still reach the platform and receive `414`. HTTP/2 enforces the header budget exactly by closing the connection without a response.

Header control characters below 0x20, except tab, and DEL are rejected before the platform: HTTP/1.1 receives a bare text `400` with no `X-Request-Id`; HTTP/2 resets the stream or closes a connection carrying a body.

Malformed HTTP/1.1 chunk framing, such as a non-hexadecimal chunk size or missing CRLF, receives `400 BODY_CHUNK_MALFORMED` at the edge. Correct the HTTP client or intermediary that encoded the request; retrying the same malformed bytes will not help.

For an oversized declared body, the HTTP/1.1 edge may drain up to 256 KiB before delivering the refusal, although the platform reads none. If a body ends before its declared length, HTTP/2 returns `400 BODY_LENGTH_MISMATCH`, unless the platform's over-cap `413` won the race. HTTP/1.1 waits for the missing bytes until the 15-minute arrival deadline.

Edge refusals have their own request ID and no `X-Tale-Api-Version`: the proxy does not know the application contract. Examples include a dot-segment `404`, `413 BODY_TOO_LARGE` for a body over the proxy's own 64 MB cap, `BODY_LENGTH_MISMATCH`, `BODY_CHUNK_MALFORMED`, and `502`/`503`/`504 UPSTREAM_UNAVAILABLE` during a restart. A `503 DATABASE_UNAVAILABLE` is the platform's own answer while its database restarts, and so is a `503 KNOWLEDGE_DATABASE_UNAVAILABLE` while a knowledge database does not answer, so both carry the platform's request ID and `X-Tale-Api-Version` like any other platform response. Do not assume every intermediary response has the API's JSON envelope.

</Accordion>

## Caching, compression and partial reads

### Reuse unchanged responses

Every JSON read — a `GET` that returns **200** — carries an `ETag` computed over its bytes and `Cache-Control: private, no-cache`: keep the answer, and send the tag back as `If-None-Match` on the next read. An unchanged resource returns **304** with no body, so a poller that watches a finished run, an idle thread or a document's indexing state spends a round trip instead of the payload.

Send the tag back exactly as you received it: behind the compressing edge the tag of a compressed answer reads `"…-gzip"` or `"…-zstd"`, and that form matches, as does the weak `W/"…"` form; the 304 carries the tag the API computed. File content — `GET /api/v1/projects/{id}/files/{documentId}/content` and a Hub document's `GET /api/v1/documents/{id}/content` alike — honours `If-None-Match` and `If-Modified-Since` against the `ETag` and `Last-Modified` it issues, the same way — a mirror re-downloads a file only when its bytes changed.

The date is judged at the whole-second precision an HTTP date carries, and `If-None-Match` decides alone when both travel; on a content-only Hub document `Last-Modified` is the document's own `updatedAt`, which a title or metadata patch moves too, so a mirror that tracks bytes sends the `ETag`. A **304** still counts as one request against the [rate limits](/develop/rate-limits).

```bash
# The first read answers 200 and its ETag; the repeat with that tag answers 304
curl -sS --compressed -D - -o /dev/null "https://your-host.example.com/api/v1/projects/<projectId>/runs/<runId>?fields=status,finishedAt" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: $TALE_ORG_SLUG" \
  -H 'If-None-Match: "<etag from the previous answer>"'
```

### Request compression

JSON and text responses are compressed when the request offers `gzip` or `zstd` in `Accept-Encoding` — `curl --compressed` does, and every HTTP library can — above a floor of about 512 bytes; `br` is not served. A compressed answer's `Content-Length`, when present, is the compressed size (a large answer streams without one) and its `ETag` reads with the `-gzip`/`-zstd` suffix, as above; a `HEAD` is never compressed and reports the uncompressed length. Request compression for large JSON responses when your HTTP client supports it. The benefit depends on the response content; it does not reduce the number of requests charged to your rate budget.

### Read only the fields you need

Where a resource is large and a read needs only part of it, the operation says so: a run read takes `?fields=status,finishedAt` (any keys of the run, comma-separated) and returns exactly those keys, and a run listing that inlines full rows through `?include=` reads at most 25 rows per page and returns at most 8 MiB of them — it ends at the last row that fits, `isDone: false`, with a `continueCursor` at that row, so keep following the cursor until `isDone`.

## Sign in to an application with Tale

Tale is also an OpenID Connect issuer. A registered application sends you through Tale's native login and consent; it receives a signed identity with a verified email and membership in the one organization bound to its client. An API key does not authenticate a person for this flow.

Register the application with an active Owner or Admin session whose selected organization equals `TALE_ORG_ID`. `TALE_ORIGIN` is your Tale origin and `TALE_SESSION_COOKIE` is that session's cookie header. Use the application's exact HTTPS callback; HTTP is accepted only on loopback for local development:

```bash
curl -sS --compressed -X POST "$TALE_ORIGIN/api/app/identity/clients?orgId=$TALE_ORG_ID" \
  -H "Cookie: $TALE_SESSION_COOKIE" \
  -H "Origin: $TALE_ORIGIN" \
  -H "Content-Type: application/json" \
  -d '{"key":"office-app","name":"Office application","redirectUri":"https://office.example.com/api/auth/oauth2/callback/tale"}'
```

The first response is **201** with `{ "created": true, "client": { "client_id": "…", "client_secret": "…", … } }`. Store the secret in the application's secret environment. Repeating the same key and configuration returns **200**, `created: false`, and the same client ID without the secret. A changed callback or policy returns **409** so a rerun cannot silently redirect an existing integration.

| Purpose          | Endpoint or requirement                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| Issuer           | `https://your-host.example.com/api/auth`                                     |
| Discovery        | `GET /api/auth/.well-known/openid-configuration`                             |
| Authorization    | `GET /api/auth/oauth2/authorize`                                             |
| Code exchange    | `POST /api/auth/oauth2/token`, `client_secret_basic` or `client_secret_post` |
| Signing keys     | `GET /api/auth/jwks`                                                         |
| Current identity | `GET /api/auth/oauth2/userinfo`, bearer access token                         |
| Requested scopes | `openid profile email tale:organization`                                     |

Use a maintained OIDC client with authorization code flow, S256 PKCE, one-use state and a nonce. Validate the issuer, audience, RS256 signature, expiry and nonce of the ID token, then require `email_verified: true`. The `https://tale.dev/organization` claim contains `{ "id", "slug", "role" }` for the registered organization. Every ID token also carries `acr: "0"`. Discovery lists `"0"` under `acr_values_supported` and `acr` under `claims_supported`. Tale asserts no stronger authentication context, MFA enforcement included, so do not gate on `acr`. Releases from v0.5.45 documented `urn:mace:incommon:iap:bronze` while the token already carried `"0"`; a relying party pinned to the URN must accept `"0"`. Discovery's `prompt_values_supported` names what the issuer honours — `none`, `login`, `consent`; `select_account` and `create` are not offered.

The ID token carries the standard claims of the scopes you request, with the values userinfo returns, so you can read them without a userinfo request. `email` adds `email` and `email_verified`. `profile` adds `name`, split into `given_name` (every word but the last) and `family_name` (the last word) when the name has two or more words, and `picture` when the account has one.

Tale rechecks current membership and native MFA enforcement before issuing tokens and when reading userinfo; the application remains responsible for its own account access policy. Codes, access tokens and ID tokens expire after five minutes, and a code can be redeemed once. For applications, dynamic registration, implicit grants and refresh tokens are disabled; [coding agents](#coding-agents) are the exception.

An application's access tokens serve only native userinfo, and the one resource audience is the MCP endpoint, for coding agents. Use native API keys for REST requests.

### Handle identity-provider errors

Errors follow RFC 6749 and RFC 6750 — what a maintained client expects. `userinfo` returns **401** `invalid_token` with a `WWW-Authenticate: Bearer` challenge for an invalid or expired access token — every five-minute expiry walks this path, so treat it as a sign-in, not a retry — and **401** with the bare challenge when the token is missing; a token without the `openid` scope returns **403** `insufficient_scope`.

The token and authorization endpoints answer `{ "error", "error_description" }`: a grant other than `authorization_code` is `unsupported_grant_type`, a malformed request — a missing `grant_type` included — `invalid_request`, with the description naming the parameter (`grant_type is required`, `client_id is required`, `response_type must be one of "code"`). A body of the wrong media type on a JSON-only endpoint (a form posted to `register`) returns **400** `invalid_request` naming the type it takes — there is no 415 on this surface.

An authorization request whose `client_id` names no registered client is redirected to the issuer's own error page — never to the `redirect_uri` it sent — with `error=invalid_client` and a description that says the client is unknown, so a mistyped id is not mistaken for a missing one. Discovery lists `https://tale.dev/organization` under `claims_supported`; it also advertises the provider's introspection, revocation and end-session endpoints, which the flow above does not need.

### Coding agents sign in to the MCP endpoint {#coding-agents}

The same server signs coding agents in to the [MCP endpoint](/develop/mcp-endpoint#sign-in), through the same authorization and token endpoints, with a different kind of client. An agent identifies itself by a client metadata document at an HTTPS address it controls, or registers itself; it is not one of the application clients above. Its scopes are the agent scopes (`tale:mcp`, `tale:automations.write`, `tale:automations.deploy`, `tale:settings.read`, `tale:settings.write`, `tale:subscriptions.connect`) and `offline_access`, never `openid`, `profile`, `email` or `tale:organization`: an agent that asks for those beside the agent scopes is given the agent scopes alone, and one that asks only for those is refused with `invalid_scope`. No tool takes `tale:subscriptions.connect` yet: an agent may ask for it, but is not given it. The authorization request names the MCP endpoint as its `resource`; the access token lasts five minutes, the refresh token thirty days without use and is replaced each time it is used, and no ID token is issued.

An application registered under this section cannot ask for an agent scope or name the MCP endpoint: the request is refused with `invalid_scope`. Registration by agents is limited to 10 an hour per source address and 500 a day across the deployment ([Rate limits](/develop/rate-limits)). [Connected agents](/platform/admin/connected-agents) lists the connections an agent's sign-in creates.

### Rotate or disable an application client

For a reviewed client key, `POST /api/app/identity/clients/office-app/rotate-secret?orgId=<orgId>` with `{}` returns a new `client_secret` once and retires the old secret. `POST /api/app/identity/clients/office-app/status?orgId=<orgId>` with `{ "disabled": true }` blocks new authorizations; `false` restores the same client. Both require the same current organization, administrator session, Origin header and JSON content type as registration. Deleting an organization removes its clients and consent grants.

## Endpoint groups

For a project resource under `/api/v1`, put its project ID in the URL. These request bodies do not accept `projectId`; strict schemas reject it with **400**. The resource must belong to the named project and be visible to the key holder, otherwise the call returns **404**. Responses may include `projectId` as resource metadata. Organization catalogs, such as automation definitions and skill bundles, keep their organization paths.

Every **201** that creates one addressable resource carries `Location` — the resource's own path, relative to the request URL — so a generic client follows it whatever shape the body has (`{id}` on a contact, `{project}` on a project, `{task}` on a task); the bulk contact import creates many and carries none.

Automation authoring is separate from this REST surface. Use the [MCP endpoint](/develop/mcp-endpoint) or the app’s editor to save, validate, test, and deploy definitions. `tale deploy` releases deployment configuration; it is not a REST authoring endpoint.

| Resource | Route and scope |
| --- | --- |
| Automations | `/api/v1/automations/...`<br>Organization definitions, versions, triggers and the projects each is installed in; delete a definition; start and list runs that have no project. |
| Project automations | `/api/v1/projects/{id}/automations/...`<br>List installed automations, install or uninstall one, start and list this project's runs. |
| Runs | `/api/v1/runs`, `/api/v1/projects/{id}/runs`, and one run at `/api/v1/projects/{id}/runs/{runId}` or `/api/v1/runs/{runId}`<br>List runs across automations; read one in full — status, output, trace, effects; `POST .../cancel` a live one and `DELETE` a finished one; read the question a waiting run asks at `GET .../ask` and answer it at `POST .../asks/{askId}`; use the project path for a project run. |
| Threads | `/api/v1/projects/{id}/threads/...` or `/api/v1/threads/...`<br>The key holder's project chats or chats with no project: list, create, read, archive or restore, delete, send messages, poll the turn and cancel it. |
| Models | `GET /api/v1/models`<br>Configured chat models available to the key holder in this organization — plus `harnesses`, the agent runtimes a project agent may run on — with `contextWindow`, `maxOutputTokens` (absent when the catalog declares no ceiling — then no cap check applies to a send), capabilities, optional `pricing` when the catalog publishes rates, and `default: true` on the organization's pick when one is configured and accessible. |
| Teams | `GET /api/v1/teams`<br>Every team of the organization — `id`, `name` and whether the key holder is a `member` — as a complete set: the ids a team audience takes (`teamIds` on a project or a Hub document, `teams` on a skill). Teams are created and staffed in the app (Settings > Teams) or by an identity provider; nothing on this surface writes one. |
| Agents | `/api/v1/projects/{id}/agents/...`<br>List, read, create, update (conditionally, with `expectedUpdatedAt`) and delete agents within the required project. A `PUT` that names the configuration already stored writes nothing and leaves `updatedAt` alone. |
| Skills | `/api/v1/skills/...`<br>List, read, create or update, and delete organization skill bundles; read any file of a bundle — a validated read (`ETag` and `Last-Modified` on the bytes; `If-None-Match` / `If-Modified-Since` answer **304**), so a mirror re-downloads only what changed. Every skill names its version (`etag`, `updatedAt`) and a save can be guarded with `If-Match`; a skill keeps no version history on this surface — the read answers the current bundle only. |
| Knowledge entries | `/api/v1/knowledge-entries/...`<br>Topic-keyed facts: list (`?topic=`, `?status=`), create, supersede, delete, and one topic's version history at `GET .../{id}/versions`. |
| Knowledge search | `POST /api/v1/projects/{id}/knowledge/search` or `POST /api/v1/knowledge/search`<br>Search one project's indexed files, or visible non-project Hub documents and websites. |
| Documents | `/api/v1/documents/...`<br>Knowledge-base documents: CRUD (a `PATCH` returns the updated document), `GET .../content` for the bytes, plus `POST .../retry-indexing`; every file-backed document carries its `indexing` state. Hub only — project files live under Projects. |
| Websites | `/api/v1/websites/...`<br>Crawled sources: CRUD (a `PATCH` returns the updated website) plus `.../pages` — each page with its `status` (`discovered` until a fetch stores it, `active` from then on), `failCount`, and, when its last attempt failed, `lastError`, `lastErrorKind` and `lastErrorAt`, so a page the fetch guard refused (a redirect into a private address) is told apart from one nobody has fetched yet; `?state=failed` or `?state=skipped` narrows the window to the pages in that state (`total`, `hasMore` and the cursor then count that state alone, and a cursor minted under one state is refused under another), and every window carries `counts`, the failed and the skipped pages' numbers — `.../sync` and `.../search`. Search returns `{results, total}` — each result its `url`, `title`, `content`, `chunkIndex` and `score` — a shape of its own, not the `{hits, diagnostics}` of the knowledge-search endpoints; its `limit` (1–100, default 10) is a body field, refused with **400**, `INVALID_BODY`, when out of range — never clamped. On the website, `crawledPageCount` counts the pages the crawler attempted, stored or not, and `failedPageCount` those whose last attempt failed; the three counts are stamped by the corpus → row sync, which runs after discovery, after every stored batch, at each link's end and at the scan's end (`metadata.lastStatusSyncAt` says when) and which `POST .../sync` forces, and `lastScannedAt` is when the last scan ended. Discovery honours `robots.txt` `Disallow` rules on every path a URL can enter by, listed URLs excepted, and a page a rule covers leaves the index on the next scan; `POST /api/v1/websites` refuses an `http://` domain (`WEBSITE_DOMAIN_INVALID` — the crawler dials https only) and drops a trailing dot, so `example.com.` is `example.com`; a page's `lastError` is one line naming the cause, never a framework call log. |
| Browser sessions | `/api/v1/browser-sessions/...`<br>Browser cookies for [video ingestion](/self-hosted/configuration/video-ingestion). Organization members can read the masked list. `POST .../import` and `DELETE .../{id}` require an allowlisted deployment editor; check `capabilities.deploymentEditor` in `/me`. Sessions last 14 days by default and at most 180 days. |
| Products | `/api/v1/products/...`<br>Product catalog entries: CRUD (a `PATCH` returns the updated product). |
| Contacts | `/api/v1/contacts/...`<br>Contact records: CRUD (a `PATCH` returns the updated contact) plus `POST /api/v1/contacts/bulk`. |
| Conversations | `/api/v1/conversations/...`<br>Mirror external conversations into Inbox as versioned snapshots, read a source's snapshot receipt, peek at a source's delivery queue, claim native replies, acknowledge or fail their delivery, re-drive a dead-lettered one, and queue a mirrored conversation to a team; exact schemas are in the running instance’s `/docs`. |
| Notifications | `GET /api/v1/notifications/sync`<br>Read-only export of one verified member’s personal or organization feed; Owners and Admins, or a member an Admin granted `tale:notifications.export`. Signed pagination, localized text, stable IDs and content/read-state hashes. |
| Projects | `/api/v1/projects/...`<br>The machine endpoint for external workers: list projects or look one up by external id, create, archive and restore, delete; prepare folders, upload, download and delete files, index a file now, delete folders. |
| Tasks | `/api/v1/projects/{id}/tasks/...`<br>Idempotent task creation from an external ref, state reads, workflow starts (answering the `runId` to poll), comments, and the task’s review — read at `GET .../review`, decided for a member at `POST .../review` — within the named project. |
| Metrics | `/api/v1/metrics/...` and `GET /api/v1/projects/{id}/metrics`<br>Read-only usage and cost, chats, runs and projects for any days, narrowed by team, project, source, AI provider and more, plus the PDF report at `GET /api/v1/metrics/report`. For Owners and Admins; one project's metrics for every key that may read the project. See [Read metrics through the API](/develop/metrics-api) (contract 3.56.0). |
| MCP | `POST /api/v1/mcp`<br>The [MCP endpoint](/develop/mcp-endpoint) — same key, JSON-RPC instead of REST. |
| Model endpoints | `/api/v1/openai/...` and `/api/v1/anthropic/...`<br>OpenAI- and Anthropic-compatible calls to the organization's models, off until an Admin turns them on; see [Compatible model endpoints](#model-endpoints). |
| Webhook trigger | `POST /api/projects/{id}/automations/webhook/{token}` or `POST /api/automations/webhook/{token}`<br>Start a deployed automation using its token; the [Webhooks page](/develop/webhooks) covers project and non-project URLs. |

### Avoid overwriting a concurrent edit

Use `expectedUpdatedAt` in a contact, product, or document `PATCH` when your change depends on the last row you read. A stale value returns `409 CONTACT_STALE`, `PRODUCT_STALE`, or `DOCUMENT_STALE`. Reload the resource, merge your intended change with the intervening edit, then submit the new precondition.

For Hub documents, `If-Match` offers a representation-level guard: send the strong `ETag` returned by the document’s `GET`. The comparison runs inside the document’s write transaction. A mismatch returns `412 PRECONDITION_FAILED`, includes the current tag in `data.etag`, and writes nothing. A tag list or `*` is accepted; a weak `W/` tag never matches. The tag covers the whole read, including `indexing`, so indexing progress can invalidate it even when the document row’s `updatedAt` has not changed.

A successful contact, product, document, or website `PATCH` returns `200` with the updated resource; a document `PATCH` also carries the new representation's `ETag`, the value the next `If-Match` sends. For contacts, products, documents, and projects, a patch that leaves all stored values unchanged performs no write and preserves `updatedAt`. Preconditions are checked first: a no-op body does not bypass a stale `expectedUpdatedAt` or `If-Match`.

### Edit contacts, products, and website identity

Contacts and products share one editing vocabulary. Strings are trimmed; a contact's `email` is stored lowercase, so duplicates match case-insensitively, and the part before `@` is at most 64 characters. A second contact with the same `email` or `externalId` returns **409**, `CONTACT_DUPLICATE_EMAIL` or `CONTACT_DUPLICATE_EXTERNAL_ID`; a second product with the same `name` — compared without regard to case — or `externalId` returns **409**, `DUPLICATE_PRODUCT_NAME` or `DUPLICATE_PRODUCT_EXTERNAL_ID`, on create and on a `PATCH` that renames onto either.

`null` clears any optional field, and on `PATCH` a blank string reads as `null` — a blank required field (a product's `name`) returns **400**, `INVALID_BODY`; on create and bulk import a blank string — or `null` — reads as the field left out, so a CSV-shaped row or a JSON export imports cleanly (the OpenAPI document declares the optional create fields nullable for that reason). A bulk import carries at least one row — an empty `contacts` array returns **400**, `INVALID_BODY`, never a **201** that created nothing. A contact is filed under at least one of `name`, `email` and `externalId`: a patch that would clear the last one returns **400**, `CONTACT_IDENTITY_REQUIRED`.

Read a contact bulk-import result row by row. `POST /api/v1/contacts/bulk` accepts an object containing only `contacts`, an array of 1–500 rows. It validates rows independently and returns `201` even when some fail:

| Response field | How to use it |
| --- | --- |
| `success`, `failed` | Counts of accepted and rejected rows |
| `created[]` | Each created contact’s `id` and original zero-based `index` |
| `errors[]` | Original `index` and `contact`, human-readable `error`, stable `errorCode`, and field `issues` for schema failures |

A malformed email, unknown row key, or missing identity produces an `INVALID_BODY` row error; duplicate identities have their own codes. Correct only the failed rows before resubmitting. Invalid batch structure, transport limits, or invalid JSON encoding still reject the whole request before row processing.

The contact list’s `source` filter accepts the same closed source enum as writes, including `manual_import`, `api_import`, `shopify`, `hubspot`, `webhook`, and `custom`. Use the full enum in the instance’s OpenAPI schema; an unknown value returns `400 INVALID_QUERY`.

`PATCH` merges `metadata` per RFC 7396 — contacts, products and documents alike: sent keys are set, omitted keys stay, a key sent as `null` is removed, and the whole field sent as `null` clears it — while `address` is replaced whole, an address being a unit. `address` and `metadata` (a document's `metadata` too) are bounded to 64 KiB of JSON, 8 levels of nesting and 500 keys in total; a larger value returns **400**, `INVALID_BODY`, naming the path.

A product’s `price` and `stock` are numbers within the safe-integer range, negative values included (a correction booked through the API); the app’s product form and file import refuse negatives and a non-integer stock. A product’s `currency` is an ISO 4217 code (`USD`, `EUR`), accepted in any case and stored uppercase. Its `imageUrl` must be an absolute HTTP or HTTPS URL with a public host. Relative paths, other schemes, private or loopback IP literals, single-label names, and cloud metadata hosts return `400 INVALID_BODY`. Validation examines the URL without a DNS lookup and does not fetch the image. The operator setting `TALE_ALLOW_PRIVATE_CRAWL_HOSTS=1` allows private-network targets but never metadata hosts.

An image uploaded through the product form is a separate case. The app accepts PNG, JPEG, WebP, GIF, or SVG files up to 5 MiB, checks their bytes, and returns a stable protected URL. REST product reads expose that address as an absolute URL. You may send it back in `imageUrl`, including on a private deployment, if it belongs to this organization and you uploaded it or a current product already uses it. An inaccessible or missing image returns `404 FILE_NOT_FOUND`; an altered managed URL returns `400 INVALID_BODY`. Viewing its bytes requires an authorized app session; the URL is not a public sharing link, and a REST API key does not grant access to this app route. Set `imageUrl` to `null` on PATCH to remove the product’s image. Uploading image bytes uses the app form, not a REST product upload endpoint.

A website's `domain` is immutable: `PATCH /api/v1/websites/{id}` accepts the stored value echoed back (a client may send the resource it read) and returns **400**, `WEBSITE_DOMAIN_IMMUTABLE`, for any other. `POST /api/v1/websites` stores the host as given — `www.` is kept — and the `www.` and apex spellings count as one site: a domain already registered under either spelling returns **409**, `WEBSITE_DUPLICATE_DOMAIN`, with `data.websiteId` and `data.domain` naming the existing row.

The one exception is a URL list posted onto a domain registered as a list under the same spelling, which extends it and returns **200** with the existing id; a list posted onto a whole-site crawl is the same **409** — the crawl keeps its kind and nothing is queued — so read `kind` before you post, or re-post under the spelling the 409 names.

A website’s `status` describes its scan lifecycle. Filter with `GET /api/v1/websites?status=` using `scanning` (a registered site starts here), `active`, `error`, or `deleting`; other values return `400 INVALID_QUERY`, and so does `?scanInterval=` outside its seven values. `active` means a finished scan has stored at least one page, not that every page was refreshed. `error` means the scan failed or no pages remain stored after attempted fetches; inspect `metadata.lastSyncError`. A failure of the embedding model opens with `The embedding model could not embed the pages [<class>]:`, where the class is one of `credential`, `credit`, `unresolved`, `dimension`, `throttled` or `upstream`, followed by the provider's own sentence.

Each page’s `lastErrorKind` helps distinguish a network or TLS failure (`network_error`, `tls_error`), a refused target (`private_ip`), an HTTP failure (`http_error`), extraction or rendering failures, content that cannot be turned into text (`unsupported_content`), and a `robots_noindex` refusal — the origin answered `X-Robots-Tag: noindex` or the page carries a `<meta name="robots" content="noindex">` tag. A failed refresh can retain previously indexed content, so inspect page failures alongside the site’s status.

`POST /api/v1/websites/{id}/search` performs keyword search over that site’s stored chunks. Its BM25 `score` is unbounded and comparable only within one response. Deployments without ParadeDB use substring matching and report `0` for every hit. For semantic similarity and `minSimilarity`, use `POST /api/v1/knowledge/search` with `corpus: "web"`; that searches the visible web corpus, not one selected site.

### Save and synchronize skill bundles

`PUT /api/v1/skills/{slug}` creates the skill when the slug is free — **201** — and updates it in place otherwise — **200** — so the status is the create-or-update signal, the same convention as materializing a task, and a sync that mirrors bundles from elsewhere needs no read first: `description` and `body` are required, an omitted `icon`, `labels`, `teams`, `visibility` or `disableModelInvocation` keeps its stored value, `null` clears `icon` or `labels`, and `disableModelInvocation: false` drops the flag.

The body is Markdown of at most 507,893 bytes of UTF-8 — bytes, not characters: the composed `SKILL.md`, frontmatter included, is capped at 512 KiB and this budget always fits inside it — and a body that does not end with a newline gets one appended, so a `GET` reads it back one byte longer. The save rewrites `SKILL.md` only — every other file of the bundle stays, and frontmatter keys the body does not carry (`license`, `recommended-packages`, community keys) are preserved; replacing a whole bundle is the app's zip upload.

Every skill names its version: `etag`, the quoted SHA-256 of its `SKILL.md`, and `updatedAt`, when that file was last written — the tag moves with every save of the document and with nothing else.

A save whose composed `SKILL.md` is byte-identical to the stored one writes nothing: it returns **200** with the stored `etag` and `updatedAt` and adds no history entry — the no-op documents and knowledge entries already follow — so a mirror that re-pushes an unchanged bundle leaves `updatedAt` a change signal; the preconditions are still evaluated first, so a stale `If-Match` on an identical body is still **412**.

`GET /api/v1/skills/{slug}` carries the tag as `ETag` and returns **304** to an `If-None-Match` that names it — the weak `W/"…"` and the edge's `"…-gzip"` forms included — with the same `Cache-Control: private, no-cache` as its **200**. `GET /api/v1/skills` also returns `failures` — bundles on disk that could not be read, each with `slug`, `path` and `message`; normally an empty array — so a listing never fails because one bundle is broken.

Guard an update or a delete with `If-Match`: the `etag` you last read — a skill whose document changed since returns **412**, `SKILL_STALE`, with the current tag in `data.etag`, and nothing is written, so reload and merge before saving again (a guarded `PUT` of a skill that is not there is the same **412** with `data.etag: null`, while a guarded `DELETE` of one answers the plain **404**, `SKILL_NOT_FOUND` — already gone is done); a weak tag (`W/"…"`) never matches, and the body is validated before the precondition is evaluated. Send `If-None-Match: *` to create only: a slug that already has a bundle then returns **412**, `SKILL_EXISTS`, and nothing is written.

`GET /api/v1/skills/{slug}/files/{path}` reads any file of the bundle — `SKILL.md` included — as raw bytes named by `Content-Disposition`, with `path` exactly as `files[].path` lists it (`/` raw or `%2F`); the read is validated — the `ETag` is the file's bytes, `Last-Modified` its modification time, and `If-None-Match` or `If-Modified-Since` answers **304** —; a path the list would never carry returns **404**, `SKILL_FILE_NOT_FOUND`, and a bundle the file layer refuses — a planted symlink, a file over the 4 MiB staging cap — **422**, `SKILL_MALFORMED`.

A raw dot-segment in the URL (`../`, or `%2e%2e/` — the dots encoded, the slash not) never reaches the route: the edge refuses it first with its own **404**, `NOT_FOUND`, an `X-Request-Id` of its own and no `X-Tale-Api-Version`; a spelling whose slashes are encoded too (`%2e%2e%2f…`) reaches the route and reads as `SKILL_FILE_NOT_FOUND`. Every skill carries `canEdit` — whether this key may edit the bundle; shipped skills are organization bundles an administrator may overwrite — so check it before a save that means to replace one. Skills support `org` and `team` visibility; `teams` must name teams in this organization.

Every skill also says who created it and who last edited it. `origin` is `release` for a skill a managed configuration release installed, `builtin` when no creator is recorded (the document skills an organization starts with), and `member` otherwise, with `owner` the creator's user ID. `ownerName` is the creator's display name while they are a member of the organization, and is absent once they have left. `updatedBy` and `updatedByName` name the member whose write through Tale produced the stored `SKILL.md`; they are absent when nobody has edited the skill since it was created, and when its file changed outside Tale since the last edit. A save that changes the skill is recorded in the organization's audit log as the key holder: `skill.created`, `skill.updated`, and `skill.sharing_changed` when `visibility` or `teams` changed (contract 3.4.0).

An organization can reserve organization-wide skills with its [skill sharing policy](/platform/admin/governance/policies-and-limits#skill-sharing): to Editors and above, or to Owners and Admins, plus members holding a live `tale:skills.publish` grant. A key holder outside that set gets **403**, `SKILL_PUBLISH_FORBIDDEN`, for a save that would create a `visibility: org` skill, widen one to `org`, or change an `org` skill in place; nothing is written, and the refusal is recorded in the audit log as `skill.publish_denied`. Saving with `visibility: team` and the holder's own `teams`, a byte-identical save, and `DELETE` stay open. `capabilities.skillPublish` in `GET /api/v1/me` answers the question before the first save (contract 3.5.0).

`private` skill visibility is retired: it cannot be set, and a bundle that already carries it keeps it only when the save omits `visibility`. A slug is at most 64 characters of lowercase letters, digits and single hyphens, and `anthropic` and `claude` are reserved; `PUT` refuses a malformed one with **400**, `INVALID_SKILL_SLUG`, naming the rule it breaks, while `GET` and `DELETE` answer it as absent with **404**, `SKILL_NOT_FOUND`.

### Mirror conversations and deliver replies

Create the contact with `POST /api/v1/contacts` first. A conversation snapshot links `externalContactId` to that contact's `externalId` in the organization. An unknown contact returns **404** `CONTACT_NOT_FOUND`; an ambiguous match returns **409** `CONTACT_AMBIGUOUS`. A snapshot cannot move an existing source conversation to another contact: changing its `externalContactId` returns **409** `CONVERSATION_CONTACT_CONFLICT`.

`POST /api/v1/conversations/sync` compares the integer `version` with the stored snapshot:

| Incoming snapshot | Result |
| --- | --- |
| Newer version | Apply it. |
| Older version | Ignore it. |
| Same version, different content | **409** `CONVERSATION_SNAPSHOT_CONFLICT`. |
| `deleted: true`, version equal to or newer than stored | Close the mirror. Repeating this after closure changes nothing. |

Closing preserves the conversation and messages in the Inbox. This API does not hard-delete them.

`GET /api/v1/conversations/sync` also reports the linked `externalContactId`, the bound row's `contactId`, and `contactStatus`: `active`, `trashed`, or `missing` — and `sourceDeleted` with the Inbox `status`, so an engine that resumes from the receipt knows a teardown landed: a content snapshot onto a torn-down mirror answers **409** `CONVERSATION_CLOSED` at any version (mirror the source conversation under a new `externalId` to start again). The binding keeps the original contact row. Deleting that contact moves it to trash and frees its email and external ID, but recreating those identifiers never transfers the old conversation’s history. A contact re-keyed in the CRM (a `PATCH` of its `externalId`) keeps its conversations: a snapshot naming the current id applies and the receipt follows it, while the id it no longer carries returns **409** `CONVERSATION_CONTACT_CONFLICT` naming the id the conversation is bound to. `GET /api/v1/conversations?source=` lists every conversation you mirrored under a source — `conversationId`, `externalId`, `externalContactId`, `contactId`, `contactStatus`, `version`, `sourceDeleted`, `status`, `subject` — newest first as a keyset page under `conversations` (the same `?cursor=` loop as every list), and `?contactStatus=trashed` finds the mirrors a deleted contact froze.

A newer content snapshot for a trashed contact returns `409 CONVERSATION_CONTACT_TRASHED`. Restore the contact — `POST /api/v1/contacts/{id}/restore`, which applies the create's own rule (a live contact that has since taken its email or `externalId` refuses the restore with the create's **409**), or the app's trash — before sending more content, or close the mirror with `deleted: true` at an equal or newer version; a closed mirror is not reopened by the restore, so a later content snapshot answers the same 409 while the contact stays in the trash. Older snapshots remain ignored, and same-version repeats still follow the version rules above; deleting the contact does not turn every replay into an error.

A mirror belongs to the integration that created it, and an integration is defined by whom its key belongs to, not by the key itself. A personal key, and a key an Owner or Admin made for a member, act as that person; a key made for a team or for the organization acts for that team or organization. When you replace such a key, the new one continues the existing mirrors and claims the replies already queued for them, without creating a second conversation. A key that belongs to someone else returns **403** `INTEGRATION_NOT_OWNED`. Tale cannot tell a replacement from a second integration, so two keys made for the same team or organization share their mirrors; to keep two integrations apart, give each its own team or member. Uploads are not shared: an upload stays with the key that staged it, so a replacement key stages its own attachments.

Claim replies written in the Tale Inbox through `POST /api/v1/conversations/deliveries/claim`. Before including one in a later source snapshot, acknowledge its delivery under its `externalId`, then set `taleMessageId` to the reply's `messageId`. An unacknowledged reply returns **409** `DELIVERY_UNACKNOWLEDGED`. Without `taleMessageId`, a message is treated as originating in the source system, regardless of `isCustomer`.

A claim must name a source you have mirrored. An unknown source returns **404** `CONVERSATION_SOURCE_NOT_FOUND`; one that belongs only to other integrations returns **403** `INTEGRATION_NOT_OWNED`. A source typo therefore produces an error rather than an apparently healthy empty queue.

A claimed delivery includes `attempts`, `leaseExpiresAt`, `lastErrorCode`, and `firstClaimedAt`. Use `GET /api/v1/conversations/deliveries?source=` to inspect the queue without claiming replies. It returns status (`queued`, `leased`, `failed`, `delivered`), attempt counts, and timestamps, but no claim token or message body. Entries are ordered oldest-due first in `{deliveries, isDone, continueCursor}`; pass `?cursor=` for subsequent pages.

Filter with `?status=failed` to find dead-lettered deliveries. `POST /api/v1/conversations/deliveries/{id}/retry` retries one and records the same audit action as **Retry** in the Inbox. A delivery that is not dead-lettered returns **409** `DELIVERY_RETRY_UNAVAILABLE`.

Queue a mirrored conversation to a team with `POST /api/v1/conversations/assignment`: `{source, externalId, teamId}`, where `teamId` comes from `GET /api/v1/teams` and `null` clears it. The team's members can then open the conversation in the Inbox, and each of them is notified. As in the Inbox, only admin and owner keys may assign; an editor key returns **403** `ROLE_FORBIDDEN` and can route its source with a [conversation routing rule](/platform/admin/governance/policies-and-limits) instead. A team outside the organization returns **400** `TEAM_NOT_IN_ORG`, a mirror no snapshot created returns **404** `CONVERSATION_NOT_FOUND`, and one that belongs to another integration returns **403** `INTEGRATION_NOT_OWNED`.

Stage attachments through `POST /api/v1/conversations/uploads` before referencing them in a snapshot. Invalid attachments prevent the snapshot from being applied:

| Problem | Response |
| --- | --- |
| Unstaged, expired, malformed, or cross-organization `storageId` | **400** `ATTACHMENT_NOT_STAGED`. |
| Attachment staged by another service user in the organization | **403** `ATTACHMENT_NOT_OWNED`. |
| Declared `size` differs from the uploaded bytes | **400** `ATTACHMENT_SIZE_MISMATCH`. |

`replyConstraints` limits message length, attachment count, attachment size, and file extensions for replies a person writes in the Inbox. These limits apply when composing a reply, not when accepting a source snapshot.

`GET .../deliveries/{id}/attachments/{index}` returns `DELIVERY_NOT_FOUND` if the claimed delivery does not exist. A missing attachment position, or an index outside the integers 0 through 9, returns `ATTACHMENT_NOT_FOUND`.

There is no staged-upload delete route. Unbound uploads become eligible for cleanup after their two-hour window plus a 24-hour grace period; cleanup runs on a later upload in the organization. Bound attachments follow their message's lifetime. All conversation request bodies are strict: unknown keys, including those inside messages and attachments, return **400** `INVALID_BODY` with the field name.

### Create searchable knowledge and Hub documents

`POST /api/v1/documents` can store text directly as `content`. This inline content remains readable but is not indexed. Knowledge search finds only file-backed documents, so `POST .../retry-indexing` returns `{"status": "skipped", "reason": "content-only"}` for an inline document.

Other skip reasons are `untracked-blob`, `unsupported` (terminal indexing failure; inspect `indexing.errorCode`), and `in-progress` (a fresh indexing job is already queued or running). For `in-progress`, poll the document. Retrying a file that previously opted out of indexing opts it back in and returns `indexing`.

A project file is not this endpoint's — it returns **404**, `DOCUMENT_NOT_FOUND`, like any id outside the Hub — but has the same retry at `POST /api/v1/projects/{id}/files/{documentId}/retry-indexing`, which lifts the bind-time `skipRagIndexing` opt-out (see **Verify what landed** below). Either retry runs through the same guards as the app's **Index now**, a budget of 10 per user per minute included (**429**, `RATE_LIMITED`). Its `fileId` alternative requires the key holder's own unbound Hub upload in the selected organization, created through the app; REST does not mint one.

Use `POST /api/v1/knowledge-entries` to create searchable text. It creates a file-backed Hub document with `sourceProvider: knowledge` and starts indexing. An entry allows at most 8,000 characters, with one active entry per topic. The **201** response `{id, documentId}` already contains the document ID: poll `GET /api/v1/documents/{documentId}` to follow indexing.

A `PATCH` supersedes the active entry and re-indexes under the same `documentId`. If `topic` and `content` are unchanged after trimming, it creates no version and returns the existing entry ID. A `PATCH` of a superseded row returns **409**, `KNOWLEDGE_ENTRY_SUPERSEDED`, naming the topic's active row in `data.activeId` (and its direct successor in `data.supersededBy`) — update that row, no chase down the chain. An entry created or superseded over this door reads `source: "api"` (the app's form writes `manual`, the assistant's capture `chat`, and an agent granted `knowledge_entry_write` `agent` since contract 3.23.0), so the Knowledge entries table tells them apart. Deleting the entry trashes its backing document. Entries follow the teams of their document: lists leave out an entry the key's holder may not read, and reading, changing or deleting it answers **404**, `KNOWLEDGE_ENTRY_NOT_FOUND`. Creating an entry under its topic, or renaming one to it, answers **409**, `KNOWLEDGE_ENTRY_DUPLICATE`, which says only that the topic is taken.

The entry endpoints need the knowledge write grant — a read-only member returns **403**, `KNOWLEDGE_ENTRY_FORBIDDEN` — and an object store that does not accept the content within 30 seconds returns **503**, `KNOWLEDGE_ENTRY_STORE_TIMEOUT`, with nothing written. That document refuses a direct `DELETE /api/v1/documents/{id}`, or a `PATCH` of its title or content, with **409**, `DOCUMENT_HAS_KNOWLEDGE_ENTRY` and `data.entryId` — the entry is the way to change it. `GET /api/v1/knowledge-entries?topic=<topic>&status=superseded` lists one topic's replaced versions, each stamped with `supersededAt`, and `GET /api/v1/knowledge-entries/{id}/versions` returns the whole chain from any of its rows, newest first.

`GET /api/v1/documents` lists Hub documents newest first. Choose the folder scope explicitly when reproducing the app’s folder view:

| `folderId` query parameter | Documents returned |
| --- | --- |
| Omitted | All visible Hub documents, including those inside folders. |
| `root` | Only documents that are not in a folder. |
| A folder ID | Documents directly inside that folder. |

Read a document's bytes at `GET /api/v1/documents/{id}/content` — the same download choreography as a project file (`Content-Disposition`, `Range`, `HEAD`), and a content-only document returns its inline text there too, typed as its `mimeType`; `GET /api/v1/documents/{id}` carries `content` only for a content-only document, `null` for a file-backed one. Every document returns `contentHash` — the SHA-256 the platform computed for its bytes (a knowledge entry's content, a synced file), `null` otherwise — as a field of its own, never a key in your `metadata`.

A document `PATCH` that changes nothing — an empty body, or every field already at its value — writes nothing and leaves `updatedAt` alone, so a no-op retry never invalidates another client's `expectedUpdatedAt`; a controlled record's content, MIME type, extension or source provider is refused with **400**, `DOCUMENT_RECORD_FROZEN` (in review or approved) or `DOCUMENT_RECORD_REPLACEMENT_REQUIRED` (a draft — use the replacement flow), and a `teamIds` entry the key holder is not a member of with **403**, `TEAM_ACCESS_DENIED` (a team that is not the organization's is **400**, `TEAM_NOT_IN_ORG`; a repeated id collapses to one).

Every file-backed document carries `indexing` — `status` is `pending`, `queued`, `running`, `completed`, `failed`, `unsupported` or `skipped`, with `indexedAt`, `error` and `errorCode` when set — so poll the document after a create or a `retry-indexing` instead of sleeping. An upload already attached to any document, thread or conversation cannot be reused here. A missing upload, another user's upload or a bound upload returns **404**, `FILE_NOT_FOUND`. Project, chat and conversation uploads cannot become Hub documents through this route. Trashed or expired documents, including files deleted with their project, stay out of this Hub surface. Files you keep when deleting their project are detached and remain in the Hub.

Branch on `indexing.errorCode`, not the wording of `error`. The OpenAPI schema enumerates the closed set:

| Status and codes | Recovery |
| --- | --- |
| `unsupported`: `unsupported_type`, `image_no_vision`, `empty`, `not_text`, `malformed` | Replace or re-export the source in a supported format. For `not_text`, export actual UTF-8 text. `malformed` currently identifies an unreadable PDF; corrupt Office files can instead report `indexer_error`. The retry route skips terminal codes, including older rows still marked `failed`. |
| `failed`: `embedding_upstream`, `indexer_error`, `index_rebuilding` | The background job retries these failures. Poll before requesting another attempt. |
| `failed`: `usage_limit` | A budget cap that binds whoever the file is indexed for — its uploader, a synced drive's owner, the organization for an emailed attachment — is reached. Indexing resumes by itself within the hour after the cap resets or is raised, after what it already stored; a `retry-indexing` before that waits again. |
| `failed`: `embedding_not_configured`, `embedding_provider_refused`, `index_repair_failed` | Ask the operator to correct provider configuration, permissions, or index health, then retry. `embedding_provider_refused` also covers a model that answers vectors of another width than the settings state, and an embedding credential the platform cannot use (none configured, deleted, disabled, or unreadable); saving corrected embedding settings, or adding or repairing the credential the embedding model uses, re-queues every document that failed on the embedding model. |
| `failed`: `secret_detected`, `pii_blocked` | Correct the source or the organization’s approved content policy before retrying. |
| `failed`: `pii_scan_failed` | The organization’s PII protection, in any mode (mask, block or tokenize), could not scan the document, so it was not indexed: either the protection could not be started, or part of the text could not be scanned whole. `error` says which without quoting the document; the cause is in the platform log. Once the operator has fixed it, save the PII protection under **Settings > Governance > Guardrails**: every save, an unchanged one included, re-queues every document the protection could not scan, to run 15 seconds later once the saved policy is in effect. `retry-indexing` re-runs a single document. |
| `failed` with no `errorCode` | The platform settled the failure without classifying it, usually because the indexing run stopped before it finished (a lost job or a stopped worker). Don't wait for an automatic retry: request `retry-indexing`. |

`POST` and `PATCH` bodies are strict: `projectId` is refused with **400**. Create project files through the project upload and file routes below.

## Mirror a member’s notifications

`GET /api/v1/notifications/sync`, added in API contract 1.8.0, exports the notifications a particular member can see. Use it for a one-way mirror in another application. The caller’s API key must belong to an Owner or Admin of the selected organization, or to a member an Admin granted the `tale:notifications.export` capability (API contract 1.14.0). Any other role alone, Developer included, is insufficient.

### Delegate the export without an Admin role

A mirror worker does not need an Admin account. The Admin role also manages members, administers single sign-on and SCIM, and can reset lower-ranked members’ passwords, so run the worker as an ordinary member and grant that member the one capability the export checks. The grant is an entry in the organization’s competence register: it applies only in that organization, is audited, can carry an expiry, and is revoked automatically when an Admin removes the member or SCIM deprovisions them.

An Owner or Admin grants it under **Settings > Governance > Competences** ([Competences](/platform/admin/governance/competences)), or over HTTP from an active session. `TALE_ORIGIN` is your Tale origin and `TALE_SESSION_COOKIE` that session’s cookie header; `TALE_ORG_ID` and `TALE_WORKER_USER_ID` are the `organization.id` and `user.id` that `GET /api/v1/me` returns for the worker’s key:

```bash
GRANT_BODY=$(jq -n --arg user "$TALE_WORKER_USER_ID" \
  '{userId:$user,competence:"tale:notifications.export",evidence:"Notification mirror worker"}')
curl -sS --compressed -X POST "$TALE_ORIGIN/api/app/governance/competences?orgId=$TALE_ORG_ID" \
  -H "Cookie: $TALE_SESSION_COOKIE" \
  -H "Origin: $TALE_ORIGIN" \
  -H "Content-Type: application/json" \
  -d "$GRANT_BODY"
```

The response is **201** with `{ "recordId": "…" }`. Add `expiresAt`, a future instant in whole epoch milliseconds no later than `8640000000000000`, to end the grant on its own; without it, the grant does not expire. A past instant returns **400** `COMPETENCE_EXPIRY_IN_PAST`, and a value that is not a whole number in that range **400** `invalid body`. While a grant is live, granting it again returns **409** `COMPETENCE_ALREADY_GRANTED`. Any other name under `tale:` returns **400** `COMPETENCE_CAPABILITY_UNKNOWN`, a user outside the organization **400** `COMPETENCE_USER_NOT_MEMBER`, and a session without the Owner or Admin role **403** `COMPETENCE_FORBIDDEN`. Before the first page, confirm with the worker’s key that `GET /api/v1/me` reports `capabilities.notificationExport: true`.

To withdraw the right, find the grant’s `id` in `GET /api/app/governance/competences?orgId=<orgId>&userId=<userId>` with the same session, then send `POST /api/app/governance/competences/<recordId>/revoke?orgId=<orgId>`. The worker’s next export request returns `403 ROLE_FORBIDDEN`. A revoked grant stays in the list as the audit trail; grant the capability again to restore the export.

### Select the recipient and stream

Set `TALE_RECIPIENT_EMAIL` to the intended member’s verified email address. The recipient must have exactly one matching, active membership in the selected organization. The endpoint checks membership and verification again on every page. Organization notifications use the recipient’s role for visibility: an administrator caller cannot export security notifications to a recipient who could not see them in Tale.

| Query parameter | Rule |
| --- | --- |
| `recipientEmail` | Required valid email, at most 320 characters; matching ignores case. |
| `stream` | Required: `personal` for the member’s personal feed, or `organization` for organization notifications visible to them. Read both separately for a complete mirror. |
| `locale` | Optional `en`, `de` or `fr`. Defaults to the organization’s language, with English message fallback. |
| `limit` | Default 100, maximum 100, minimum 1. Whole numbers outside the range are clamped. |
| `cursor` | Omit on the first request; pass the preceding `continueCursor` unchanged for the next page. There is no numeric `offset` parameter. |

```bash
curl --fail-with-body --silent --show-error --compressed --get \
  "$TALE_URL/api/v1/notifications/sync" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "recipientEmail=$TALE_RECIPIENT_EMAIL" \
  --data-urlencode 'stream=personal' \
  --data-urlencode 'locale=en' \
  --data-urlencode 'limit=100'
```

A successful request returns `200` with `{recipientId, page, isDone, continueCursor}`. Missing, disabled, unverified or ambiguous recipients return `recipientId: null`, an empty `page`, `isDone: true` and an empty cursor. This is not an invitation or account-creation operation.

### Read rows and complete a scan

| Row field | Meaning |
| --- | --- |
| `id` | Stable source ID in the form `<organizationId>:<stream>:<notificationId>`. Use it for matching and upserts within that recipient’s mirror. Organization notification IDs can be shared by recipients; keep their mirrors separate. |
| `version` | A 64-character hexadecimal SHA-256 hash of the exported row before the hash is added. Content or read-state changes change it; localized title/body changes can also change it. This is a change marker, not an incrementing sequence. |
| `title`, `body` | Text rendered from Tale’s notification catalogs and parameters, limited to 500 and 8,000 UTF-16 code units respectively. Keep the chosen locale stable across scans. |
| `path` | The same organization-scoped `/dashboard/...` destination used by the notification bell, including encoded identifiers and query parameters. Resolve it against the Tale browser origin, not an internal API transport URL. The user still needs access and any required private network connection. |
| `createdAt` | Creation time in epoch milliseconds. |
| `read` | Whether the intended recipient has read the notification in Tale. |

Personal pages are ordered by descending notification sequence; organization pages by descending creation time and ID. Both expose signed keyset cursors. A cursor is scoped to the organization, recipient and stream; never reuse it for another recipient or swap streams with it.

To keep the mirror consistent:

1. Start each stream without a cursor and upsert rows by `id`, comparing `version` for changes.
2. While `isDone` is `false`, send the returned cursor. At `true`, stop; do not send the empty final cursor.
3. Finish both streams successfully before retracting destination rows absent from this scan. If any page fails, preserve the previous mirror and recover the failed scan.
4. Begin later scans from the first page to notice read-state or text changes in older notifications. A cursor is a pagination position, not a change-feed checkpoint.

Reading the export never marks a Tale notification read and never deletes it. The endpoint provides no acknowledgement or write-back operation. Changing the destination’s read state does not change Tale’s.

### Recover an export request

| Response | Action |
| --- | --- |
| `401 UNAUTHORIZED` | Replace the missing, invalid or expired API key. |
| `403 ROLE_FORBIDDEN` | Use an Owner or Admin key in the selected organization, or have an Admin grant the key’s user `tale:notifications.export`; `capabilities.notificationExport` in `GET /api/v1/me` confirms it. An expired or revoked grant no longer permits the export. Recipient membership does not grant the caller export permission. |
| `400 INVALID_QUERY` | Correct missing or invalid recipient/stream/locale fields, unknown or repeated parameters, or blank cursor/limit. Inspect `data.issues`. |
| `400 INVALID_LIMIT` | Supply an integer limit. |
| `400 INVALID_CURSOR` | Restart the affected stream without a cursor. A removed or changed recipient can invalidate a cursor because membership is checked again. |
| `200`, `recipientId: null` | Check the recipient’s current membership and verified email. An empty completed page is not proof that an account exists. |
| `429 RATE_LIMITED` | Respect `Retry-After` and the [shared API budget](/develop/rate-limits); retain the previous mirror while waiting. |

The normal organization-selection errors also apply. Never replace a failed export with an empty successful result in the destination.

## Manage a project's agents

Every agent belongs to a project. The project ID is required in the URL for every operation; responses include both `projectId` and the agent's `id`. These are the same agents managed in the project's **Agents** tab, with the same access rules.

| Operation               | Route                                           | Success        |
| ----------------------- | ----------------------------------------------- | -------------- |
| List the roster         | `GET /api/v1/projects/{id}/agents`              | `200 {agents}` |
| Create                  | `POST /api/v1/projects/{id}/agents`             | `201 {agent}`  |
| Read                    | `GET /api/v1/projects/{id}/agents/{agentId}`    | `200 {agent}`  |
| Save full configuration | `PUT /api/v1/projects/{id}/agents/{agentId}`    | `200 {agent}`  |
| Delete                  | `DELETE /api/v1/projects/{id}/agents/{agentId}` | `204`          |

Choose an existing project, an agent runtime `GET /api/v1/models` lists under `harnesses` — the ones the platform runs with its own credentials — and a model available to it. This example creates a Claude Code agent and reads back its configuration; it does not start a task.

```bash
: "${BASE:?Set BASE to your Tale origin}"
: "${TALE_API_KEY:?Set TALE_API_KEY}"
: "${ORG_SLUG:?Set ORG_SLUG}"
: "${PROJECT_ID:?Set PROJECT_ID to an existing project ID}"
: "${MODEL_ID:?Set MODEL_ID to a model served by your harness}"
AGENT_URL="$BASE/api/v1/projects/$PROJECT_ID/agents"
AGENT_BODY=$(jq -n --arg model "$MODEL_ID" \
  '{name:"Reviewer",harness:"claude-code",model:$model,skills:[],connectors:[]}')
AGENT_ID=$(curl -fsS "$AGENT_URL" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: $ORG_SLUG" \
  -H 'Content-Type: application/json' -d "$AGENT_BODY" | jq -er '.agent.id')
curl -fsS "$AGENT_URL/$AGENT_ID" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: $ORG_SLUG" \
  | jq '.agent | {name, handle, harness, skills, connectors}'
```

```json
{
  "name": "Reviewer",
  "handle": "reviewer",
  "harness": "claude-code",
  "skills": [],
  "connectors": []
}
```

### Save a full agent configuration

`POST` and `PUT` require `name`, `harness`, `model`, `skills` and `connectors`; a `harness` outside the eligible set returns **400**, `PROJECT_AGENT_HARNESS_INVALID`, with the set in `data.harnesses`. Optional fields are `modelProvider`, `tools`, `secrets`, `connectorCredentials`, `gitIdentity` and `instructions`. A `PUT` saves the full configuration: omitted provider/instructions reset to `null` and omitted tools/secrets to empty lists. Omitted `connectorCredentials` and `gitIdentity` keep what is stored, because dropping a pin would widen the agent to the connector's default; send `{}` or `null` to clear them. It updates an existing agent; it does not create one at an unknown ID. Pass the `updatedAt` you last read as `expectedUpdatedAt` to make the save conditional: an agent that changed since returns **409**, `PROJECT_AGENT_STALE`, with the current `updatedAt` in `data`, and nothing is written — reload it and merge before saving again.

An agent whose `managed` is `true` is the organization's [standard agent](/platform/projects/project-agents#standard-agent): Tale set it up in a project without agents of its own and keeps its runtime, model and instructions in line with the organization's settings. A `PUT` of it returns **409**, `PROJECT_AGENT_MANAGED`, and writes nothing; `DELETE` removes it like any other agent (contract 3.9.0).

### Validate models, grants, and limits

A project holds at most 50 agents. Names are unique within the project without regard to case, up to 120 characters; each equipment list allows 25 entries and instructions allow 20,000 characters. An invalid configuration or an exceeded limit returns **400**; a name another agent of the project already carries returns **409**, `PROJECT_AGENT_NAME_TAKEN` — the class every other duplicate on this endpoint returns, so reuse the existing agent rather than retrying.

Every agent also has a `handle`, what you type after `@` to mention it. It is the agent's current name in lowercase letters, digits and single hyphens, so "My Opus Agent #3" answers to `my-opus-agent-3`. A handle is unique in its project: when another agent already holds it, or a member or an automation of the organization already answers to it, the agent gets the next free one, `-02`, then `-03` and on. The same happens when a member or an automation comes to answer to an agent's handle later. Renaming an agent gives it the handle of its new name, unless only upper and lower case or punctuation changed. Keep the agent's `id` when you need to address it later; the handle follows the name (contract 3.24.0).

`model` must be a model the organization's catalog lists (name `modelProvider` when several providers serve it) and `tools` must name known tool grants — a wrong value returns **400** with `PROJECT_AGENT_MODEL_INVALID`, `PROJECT_AGENT_PROVIDER_UNKNOWN` or `PROJECT_AGENT_TOOL_UNKNOWN` naming what to fix, instead of an agent that fails at its first task. A model that takes no tools is refused with **400**, `CHAT_MODEL_TOOLS_UNSUPPORTED`, because an agent always offers its own (contract 3.60.0). A model your own model access hides is refused with **400**, `PROJECT_AGENT_MODEL_ACCESS_DENIED`, naming it in `data.model` and the policy in `data.policy` (contract 3.61.0). `task_start_agent` lets the agent put another agent of the same project to work on a task (contract 3.8.0). `secrets` contains organization secret names, never values; a name the organization has not stored is refused with **400**, `PROJECT_AGENT_SECRET_UNKNOWN`, naming it in `data.secrets` (the app's dialog prunes such names; the API does not, so a typo never yields an agent that runs without its credential).

`connectorCredentials` pins which of the organization's credentials the agent acts as, per connector: `{"forgejo": "Client A"}` (contract 3.49.0). Only a connector that opens a Git host, GitHub or Forgejo, takes a pin. When the agent is equipped with it, its sandbox gets that credential's Git access instead of the default's, and the agent's connector calls from the sandbox act as it too. A connector the agent does not pin uses the default. A pinned credential that is later deleted hands the agent nothing and fails those calls; it never falls back to the default. A pin on any other connector, or a name the organization does not hold for that connector, returns **400**, `PROJECT_AGENT_CREDENTIAL_UNKNOWN`, naming it in `data.connectorCredentials`, and only organization Owners and Admins may change the pins (**403**, `PROJECT_AGENT_CREDENTIALS_FORBIDDEN`). `gitIdentity` is the `{name, email}` the agent's commits carry, or `null`; the [project-agent guide](/platform/projects/project-agents#repository-access) explains both.

`task_update_metadata` is an optional project-agent grant (contract 3.10.0) for changing an existing task’s priority and agent assignment without execution. Its request names `taskId`, `priority` and/or `agentId`, plus the current value of each touched field in `expected`; `null` clears a value and omitted fields stay untouched. Build `expected.assignee` as `{type, id}` from `task_get`’s `assigneeType` and `assigneeId`, or use `null` when unassigned; an absent priority is `null`. A stale value refuses the whole request. The [project-agent guide](/platform/projects/project-agents) explains the protected review and live-run states. `task_upsert_by_external_ref` still uses `priority` only when creating a task.

The same grant sets what a task waits for. `blockedBy: {add?, remove?}` names up to 20 task IDs in all, alone or beside `priority` and `agentId`, and needs no `expected`; the request applies as a whole or not at all. Adding a link that exists, or removing one that does not, changes nothing. The blocked task must be in `backlog`, `todo` or `in_progress` (`TASK_METADATA_BLOCKERS_PROTECTED`), and both tasks in one project (`TASK_DEPENDENCY_PROJECT_MISMATCH`, which also answers an unknown ID). A link from a task to itself (`TASK_DEPENDENCY_SELF`), to a task that already waits for it (`TASK_DEPENDENCY_CYCLE`), to an archived task (`TASK_ARCHIVED`) or with a managed review context at either end (`TASK_DEPENDENCY_REVIEW_CONTEXT`) is refused. The answer carries the task's blockers as `blockedBy`, in the shape of `task_get`. The argument has no contract version of its own: a platform that does not know it refuses the request with `invalid_args`. No REST operation sets or returns these links.

`task_delegate_review` is a separate, explicit project-agent grant for one captured pending agent-to-agent handoff. Pass `{taskId, reviewerAgentId, expected: {approvalId, runId, evidenceRevision, reviewer: {kind: "agent", agentId}}, reason}` with full native UUIDs and a nonempty reason of at most 2,000 characters. Unknown fields are refused. It requires a live project-wide manager run, its current grant, a current eligible independent recipient and unchanged captured source and evidence. The implementation agent of the captured source is refused as the manager. It preserves implementation ownership, status, future routing and permissions, and starts no run. `task_get.reviewDelegation` exposes the validated historical handoff into the latest review gate; read `pendingReview` for current ownership. Identical replay requires the same still-authorized issuer and unchanged pending successor and evidence. Human and workflow reviews remain protected. See [review delegation](/platform/projects/task-automation#delegate-review).

`knowledge_entry_write` is an optional grant for project agents and automation agent steps (contract 3.23.0). It saves one fact as a knowledge entry in the organization's shared knowledge, keyed by its topic: pass `{topic, content, expectedVersionId?}`, with a topic of up to 120 characters and content of up to 8,000. A topic without an entry gets a new one. Changing an existing entry requires `expectedVersionId`, the version the agent read: the `id` that `knowledge_entry_find` returns since contract 3.23.0, or the `versionId` of the agent's last save. Without it, or when that version has been replaced since, nothing is saved, and the answer carries the current version and its text for the agent to merge its change into. When the topic belongs to an entry outside the agent's reach in knowledge search, the answer is `topic_taken`, without a version or text. Saving the current text again writes nothing. What an agent saves reads `source: "agent"`, names the agent in `createdBy` and is recorded in the audit log as `knowledge_entry.created` or `knowledge_entry.updated`. A run started by a member, who may only work on their own task, is refused (`member_run`). Saves by agents count against a rate limit per organization of their own, separate from edits by people. Indexing is asynchronous: `knowledge_entry_find` lists a saved entry at once, `rag_search` only once it has been indexed.

`task_review` adds an optional project-agent grant in contract 3.11.0. It decides only a pending native review assigned to the live reviewer agent, for a completed run by a different agent in the same project. Pass `taskId`, `expected: {approvalId, runId, evidenceRevision}` from the current `task_get.pendingReview`, `decision: "approve" | "request_changes"`, `feedback`, and `evidence: {checks, pullRequests}`. The request and its nested objects are strict: unknown fields are refused.

- `checks` requires 1–20 entries. Each requires `name` (1–200 UTF-16 code units after trimming surrounding whitespace), `outcome` (`passed` or `failed`), and `details` (1–2,000 UTF-16 code units after trimming surrounding whitespace).
- `pullRequests` requires a list of 0–10 entries. Each requires `url` (at most 2,048 UTF-16 code units, exactly `https://github.com/<owner>/<repo>/pull/<positive integer>`, where `<positive integer>` has no leading zero, without a trailing slash, query or fragment), `headSha` (40 or 64 lowercase hexadecimal characters), and `checks` (`passed`, `failed` or `pending`).
- `feedback` requires 1–8,000 UTF-16 code units after trimming surrounding whitespace.
- `approve` requires all supplied checks and pull requests to be `passed`. A failed check or a failed/pending pull request refuses approval; use `request_changes` when the result needs correction, not a fabricated passing attestation.

This minimal argument example has no pull request. Replace `taskId` and every `expected` value with the current task's identities and evidence revision; write feedback and checks for the result you actually examined. Parsing valid arguments does not establish review authority or commit a verdict.

```json
{
  "taskId": "task-id",
  "expected": {
    "approvalId": "approval-id",
    "runId": "implementation-run-id",
    "evidenceRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "decision": "approve",
  "feedback": "The reviewed result passed the targeted test.",
  "evidence": {
    "checks": [
      { "name": "Targeted test", "outcome": "passed", "details": "1 test passed." }
    ],
    "pullRequests": []
  }
}
```

Tale records the reviewer's external attestation; it does not verify current GitHub heads or checks itself.

The tool rechecks the current grant, live issuer authority, recorded reviewer, implementation run, and local evidence revision. A stale result requires another read; changing the current assignee does not establish independence. Approval moves the task to `done`; `request_changes` moves it to `todo` with feedback and no execution, even if the feedback contains a mention. Human competence requirements and workflow approval gates remain outside this tool. There is no public REST endpoint for an agent verdict.

Posting native review feedback creates a visible task comment with normal notifications and activity, but dispatches neither `comment.created` nor mentions. Posting it cannot start an event-triggered or mentioned agent/automation run. A later authorized comment edit that adds a mention can emit `comment.mentioned`.

Native refusals are workspace-tool results, not the REST error envelope or the domain's HTTP status: argument and domain refusals use `status: "invalid_args"` (domain codes appear in `message`), normally inside HTTP 200. The ordinary session-authority gate can first return `status: "unavailable"` with blocker `code: "run_ended"` for an ended issuer; a direct-domain fixture may instead report `TASK_REVIEW_FORBIDDEN`. A missing/unsettled source can return `TASK_REVIEW_SOURCE_REQUIRED`, and a changed latest run, assignment or evidence can return `TASK_REVIEW_STALE`, before the live-work gate reaches `TASK_REVIEW_BUSY`. Keep these preconditions valid when testing a busy refusal; do not infer the first refusal solely from the task having live work.

Since contract 3.25.0, an agent that is working other tasks is started all the same: each of its runs works in an agent worker of its own. Native `task_start_agent` and the automation step `task.start_agent` no longer answer `agent_busy` or `busyTaskId`. A start answers `started: true`, and a run that waits for a free worker carries `waitingReason`: `org_limit` (every agent worker of the organization is in use), `host` (the sandbox host is full), `destroy_pending` (the workspace it would use is being deleted) or `exec_limit` (its sandbox is still ending an earlier process). Such a run starts by itself; do not start it again. An agent that names itself for another task is refused with `self_start`. Native `task_get.agentRuns` carries `waitingReason` while a run waits. No REST operation changes.

Since contract 3.15.0, native `task_get.agentRuns` includes an explicit `retryPending` boolean. Only the newest failed run of an existing agent can have `true`, using the same armed-retry, retirement and retry-budget checks as the task card. Preserve that retry. `false` does not authorize a restart or supply a provider reset time; an absent field on an older platform is unknown. Reconcile the current task, assignee, runs and review before acting, and honor provider waits and admission `retryAfter`. This adds no public REST endpoint or raw error text.

Contract 3.13.0 adds guarded repair admission to the existing native `task_start_agent` grant: pass `{taskId, resumeFrom: {kind: "review_repair", approvalId, runId}, feedback?}` for a recorded native `request_changes` decision. The server derives the implementation agent, feedback and feedback comment ID. It atomically requires the same latest settled source, unchanged implementation assignment, `todo`, no newer review or intervening status/assignment/archive decision, and the existing admission limits. An explicit `agentId` must match that source; `moveToInProgress: false` is refused. Untagged `{approvalId, runId}` retains its separate pending-question meaning. `stale_repair` starts nothing; do not fall back to an unguarded start.

A successful repair returns `started`, `runId` and `repairReceipt` with `taskId`, `approvalId`, `sourceRunId`, `feedbackCommentId`, `implementationAgentId`, admitted `runId`, `managerAgentId`, original `issuerRunId` and `admittedAt`. The same manager agent may recover it from a later live authorized run with `replayed: true`; every call rechecks current delegation and project authority, and replay has no effects. `task_get.reviewDecision` exposes one latest validated native verdict receipt, or `null` behind a newer pending, human or workflow review or unavailable metadata. It is historical evidence, not current task state; `null` does not prove a verdict was uncommitted. These additions create no public REST repair endpoint and do not make a verdict dispatch work.

Contract 3.12.0 also extends the native task tools. `task_find` accepts `reviewerAgentId` and returns `pendingReview: null` or `{approvalId, runId, reviewer}` per task. The filter matches the captured pending agent reviewer and is part of the signed cursor’s query identity; keep it unchanged when paging. It does not filter by the implementation assignee.

For a captured agent review with a usable source, `task_get.reviewFiles` returns `{expected, files, page, maxStageBytes}`. It lists up to 50 attachments and outputs; pass `page.continueCursor` back as `reviewFileCursor` while `page.isDone` is false. The cursor is bound to the task, reviewer, approval, source run and evidence revision. Entries carry their stored metadata and `unavailableReason`, or an explicit invalid-metadata reason when no safe file identity exists. An absent stored `runId` is not inferred. If the review changes while `task_get` reads it, the call reads the task once more and answers the current review with its files. A second change, or a `reviewFileCursor` from the earlier review, is refused with `TASK_REVIEW_STALE`; call `task_get` again without the cursor.

The same `task_review` grant accepts `{operation: "stage_file", taskId, expected: {approvalId, runId, evidenceRevision}, fileId}` to stage one listed, available file of at most 20 MiB. It accepts no caller path, storage reference or URL. The response names the server-selected local `path` and `bytes`; the agent must read that file before attesting to its contents. Current task membership, captured review, live issuer, grant and policy are checked before transfer and again before success. Protected document bindings keep their document access rules; unsupported or unavailable files are refused. A concurrent revocation or handoff can leave previously authorized bytes in the workspace while refusing success and any stale verdict. This is a native tool operation, not a new public REST file or verdict endpoint.

Native task reads also carry `labels`. Every `task_find` row and the task `task_get` returns carry the task's label names as its project spells them, sorted without regard to case, or `[]` for a task without labels; the compact `view: "occupancy"` leaves them out. The field adds to the tool answers without a contract version of its own, so `X-Tale-Api-Version` does not tell whether a platform sends it: read a missing `labels` as unknown, not as a task without labels. This changes no REST operation: `GET /api/v1/projects/{id}/tasks/{taskId}` still answers `labels` in the order the task carries them.

Every `task_find` row also carries `openBlockers`, the number of unfinished tasks the task waits for. `task_get` names them under `blockedBy`, one archived before it was finished with `archived: true`, and names under `blocks` the unfinished tasks that wait for this one; `blockedByTruncated` or `blocksTruncated` says that a list of more than 25 was cut. These fields have no contract version of their own either: read a missing one as unknown.

`task_get` names first what a decision needs: `task`, both ends of its links and the newest comments. `task.priority`, `task.assigneeType` and `task.assigneeId` are `null` when nothing is set, so `expected` can be built from them, and `task.commentCount` counts the whole discussion. The description is the field `description` near the end of the answer, no longer `task.description`. For the run of a project agent on a task, `project` leaves the project's instructions out, since its turn already opens with those of its own project: `project.instructionsOmitted` says how long they are, and `includeInstructions: true` returns them as `project.instructions`. An agent step of an automation gets them unless it passes `false`.

Only organization Owners and Admins may change secret grants, so an editor's full save must preserve existing grants.

Project readers can read the roster; writes require project edit access and an active project. An invisible or missing project, or an agent ID from another project, returns **404**. A multi-organization key must include `X-Organization-Slug` on reads and writes. [Project agents](/platform/projects/project-agents) explains how these agents work on tasks and in project chats. The chat API cannot choose which agent answers a chat.

## Read a project's dispatch and report on its gates {#dispatch}

A project's [dispatch](/platform/projects/dispatch) starts its ready work on the idle agents of its pool. Two operations reach it from outside:

| Operation | Route | Success |
| --- | --- | --- |
| Read what the dispatch does | `GET /api/v1/projects/{id}/dispatch` | `200` |
| Report on a gate | `POST /api/v1/projects/{id}/dispatch/gates/{key}` | `200 {held, changed}` |

The read answers what the project's **Dispatch** page shows: each agent of the pool with the runs it holds or why it is idle (`idle`: `model_capacity`, `host_pressure`, `org_limit`, `pacing`, `gated`, `no_ready_work`, `disabled` or `unknown`), the standing roles with their next and last occurrence, the models the organization waits on (`holds`), the gates as the next pass judges them, the organization's agent workers against the pool (`poolExceedsWorkers` is `true` when the pool can hold more runs at once than there are workers) and the last 20 passes. Each agent's `runCounts` counts every run it holds: `total`, `running`, `queued`, and `waiting` by the reason its runs wait (`{"model_capacity": 6}`). Its `runs` lists the 50 oldest of them at most (since contract 3.46.0), so an agent kept on hundreds of tasks reads in one small answer. Since contract 3.48.0 an agent's runs count on every board the dispatch serves, and each listed run names the `projectId` of its task's board. `sources` lists the other projects the dispatch serves, each with `reachable`, or `skipped` and why (`missing`, `archived`, `no_authority`), and the `statuses` and `labels` it takes work by; `reviewers` lists the agents that review the pool's work; `servedBy` lists the dispatches of other projects that serve this one, with `enabled`, `reachable` and `skipped`. A project without a dispatch answers `configured: false`, and still its `servedBy`. Project readers may read it. Another project is named only to a caller who may read it: a run on a board the caller may not read is counted in `runCounts` and not listed, and such a source or serving dispatch answers `name: null`.

A gate holds the ready work it governs while a signal from outside says so, such as a CI system whose runner queue is full. The dispatch declares each gate; a report then sets it. Send `{"state": "hold"}` or `{"state": "open"}`, or `{"value": 23}` for a gate that declares `holdAt`: at or above `holdAt` it holds, and once held it opens only below `recoverBelow` (half of `holdAt` unless declared). `reason`, up to 500 characters, is shown with the gate. A key the dispatch does not declare returns **404**, `DISPATCH_GATE_UNKNOWN`; a value for a gate without `holdAt` returns **400**, `DISPATCH_GATE_VALUE_UNJUDGED`. Reporting needs project edit access.

A gate nobody reports on within its `staleAfterSeconds`, 600 unless declared, opens again, or holds when it declares `whenStale: "hold"`: report on a schedule, not only when the signal changes. This example reports the depth of a CI queue from a job that runs every five minutes:

```bash
: "${BASE:?Set BASE to your Tale origin}"
: "${TALE_API_KEY:?Set TALE_API_KEY}"
: "${ORG_SLUG:?Set ORG_SLUG}"
: "${PROJECT_ID:?Set PROJECT_ID to the project whose dispatch declares the gate}"
: "${QUEUED:?Set QUEUED to the number of queued CI jobs}"
GATE_URL="$BASE/api/v1/projects/$PROJECT_ID/dispatch/gates/ci"
curl -fsS "$GATE_URL" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: $ORG_SLUG" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --argjson value "$QUEUED" '{value: $value, reason: "queued CI jobs"}')"
```

```json
{ "held": true, "changed": true }
```

A report that opens a gate asks for a pass at once, so the work it held starts without waiting for the next minute (contract 3.45.0).

## Automation names in URLs

An automation's name is a `/`-separated path — `billing/dunning` — and a path cannot travel inside one URL segment. In every `.../automations/{name}/...` URL, write the name with `__` in place of each `/`:

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/automations/billing__dunning/versions" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: $TALE_ORG_SLUG"
```

Responses always carry the real name (`"name": "billing/dunning"`); the `__` form exists only in URLs. Skill slugs are flat and need no encoding. Project agents use their project ID and agent ID.

### Read the version that will run

`GET /api/v1/automations` lists each automation with its `latestVersion`, `deployedVersion` and `projectIds` — the projects it is installed in, which the run routes below require — plus what a launcher needs without a second call: its `description`, the `inputs` schema a run must match (the deployed version's, else the newest saved one's) and its `trigger` — kind, switch, `nextRunAt` and health: `lastFiredAt`, `lastSkippedAt` and `lastSkipReason`, the same stamps `GET .../triggers` reads, so one listing call finds every binding that is enabled and not firing — or `null` when none is bound.

An automation installed only in projects the key holder cannot read is left out of the list, and `GET /api/v1/automations/{name}`, its versions and its triggers answer **404** `AUTOMATION_NOT_FOUND` for it, as for one that does not exist; an automation installed nowhere is the whole organization's.

`GET /api/v1/automations/{name}` returns the newest saved version by default (`?version=latest` spells the default out), which may be a draft; a live run executes the deployed one, so read the contract of the code that actually runs with `?version=deployed` (a number names any saved version). A version the automation does not have returns **404** `AUTOMATION_VERSION_UNKNOWN` — `?version=deployed` while nothing is deployed too — where an unknown automation returns `AUTOMATION_NOT_FOUND`.

`GET /api/v1/automations/{name}/versions` names the `deployedVersion` and marks each row `deployed`, and each row carries the version's test verdict: `testsPassed` is `null` until the tests were run (a document without tests stays `null`), else `true` or `false` for the last run — the save's, when the MCP `save_automation` saves a document with tests, or the deploy gate's, which persists a refusal — with `testsCheckedAt` saying when — `null` beside a verdict recorded before 0.5.24 kept the time, so branch on `testsPassed` for the verdict and on `testsCheckedAt` for its freshness only; the latest verdict wins. Each row also says who saved it (`createdBy`, and `createdByName` while that person is still a member — never an e-mail address), through which door (`createdVia`: `app`, `upload`, `mcp`, `rest`, `managed` or `system`; `viaInferred` when a version saved before doors were recorded had it read from `createdBy`) and client (`clientName`), which version it was based on (`basedOnVersion`) and restored from (`restoredFromVersion`), what it changed against the version before it (`changes`: counts and flags, never content), how its tests went in counts (`tests`) and when it last went live (`lastDeployedAt`); `latestVersion` names the newest. Without `limit` the answer is the whole history and `isDone` is `true`; with `limit` (1 to 200) it is a page, and `continueCursor` is the `cursor` of the next.

`DELETE /api/v1/automations/{name}` removes the automation, its versions, triggers and project bindings included — its runs stay: they remain listed by `GET /api/v1/runs`, readable by id, and still answered by name at `GET /api/v1/automations/{name}/runs` (and its project twin) under the name they ran as, which `GET /api/v1/automations/{name}`, its versions and its triggers then return **404** for — and returns **409** `AUTOMATION_HAS_ACTIVE_RUNS` while a run is in flight; it needs the developer capability. Creating and saving an automation is not on this surface: that is the [MCP endpoint](/develop/mcp-endpoint)’s `save_automation`, the app’s canvas, or a `tale deploy` configuration release — REST lists, reads, compares, runs, installs, deploys and restores versions of, and wires triggers for automations built there.

### Compare versions, deploy and restore

`GET /api/v1/automations/{name}/compare` says what one version changed against another: the nodes added, removed, renamed or changed and in which fields, and what changed in the input schema, the output, the description, the tests and what a version keeps beside its document. `from` and `to` take a version number, `latest` or `deployed`, and `from` also `previous` — the version saved before `to`, the default; `to` defaults to the latest. `format=unified` answers a patch over the two versions' YAML instead, and `both` answers both; a patch past 256 KB is cut, and `truncated` says so. A version the automation never saved, and `deployed` while nothing is live, answer **404** `AUTOMATION_VERSION_UNKNOWN`.

`GET /api/v1/automations/{name}/deployments` lists when each version went live, newest first and paged like the versions: what it replaced (`previousVersion`), whether it rolled back (`kind`), and who did it through which door and client. Beside the page it names what is `live` now, with its runs still going.

Two writes let a release pipeline promote a version. Both need the developer capability and run the version's own tests; putting a version live also draws one request from the execute budget, on top of the general one:

```bash
# Put v7 live, but only while v5 is the live version
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/automations/billing__dunning/deployments" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "version": 7, "expectedDeployedVersion": 5 }'
# → 200 { "name": "billing/dunning", "version": 7, "previousVersion": 5, "kind": "deploy", "deploymentId": "…", "trigger": null }
```

`POST …/deployments` puts a saved version live. An older version rolls back, and `kind` says which it was (`unchanged` when that version was live already). It answers **409** `AUTOMATION_TESTS_FAILING` (`data.report` lists the failing tests) or `AUTOMATION_INVALID` (`data.errors` lists the problems) when the version no longer passes. `expectedDeployedVersion` is the version you read as live, `null` for none: when another version went live meanwhile, the deploy answers **409** `AUTOMATION_DEPLOYMENT_STALE` and names the version that is live, so a pipeline never undoes a colleague's deploy. The answer's `trigger` says whether the automation's trigger will start the new version; one that is off does not.

`POST /api/v1/automations/{name}/versions/{version}/restore` brings an older version back as the newest, restored from it, after the checks and tests of any save: **201** with the new `version`, or **200** with `unchanged: true` when the latest version already holds that content and nothing was saved. It never deploys; the live version stays live. `baseVersion` is the latest version you read, and a version saved since refuses the restore with **409** `AUTOMATION_VERSION_STALE` and `data.latestVersion`.

### Run a version's tests

`POST /api/v1/automations/{name}/versions/{version}/tests` runs the tests in a saved version's document on the deterministic mocks, the ones [the editor runs](/platform/automations/testing). Nothing leaves Tale and nothing is stored, so any member's key may run them. The body is optional:

```bash
# Run two of v7's tests and read what each run returned
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/automations/billing__dunning/versions/7/tests" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "tests": ["late invoice", "paid in full"], "detail": ["output"] }'
# → 200 { "name": "billing/dunning", "version": 7, "passed": 1, "failed": 1, "results": [ … ] }
```

`tests` lists the tests to run, by the name the document gives each; leave it out to run all of them. A name no test bears, or two tests bear, answers **400** `INVALID_BODY` and names the tests there are. Each entry of `results` says whether its test passed and how long it took and, for one that did not, lists under `failures` what differed and where: each entry has a `kind` (`output`, `effect_missing`, `node_state`, `run_failed`, `timeout` and more) and the facts for it, with the engine's first sentence as `message`. `detail` adds to each result what its run returned (`output`), would have done (`effects`) and went through (`trace`, the run step by step under `run.record`); a run larger than 256 KB, or runs larger than 384 KB together, are left out and marked `detailOmitted`, and running that test alone reads it. A test stops after 10 seconds and a suite after 60; the tests the suite's time did not reach are named in `notRun` and count as failed.

When the whole suite runs to its end, the result is recorded on the version as its verdict, made by hand with the key: the answer carries `recorded` (`version`, `testsPassed`), and `GET …/tests` reads it back. A part of the suite, a version without tests (an empty report) and a suite the time ran out on record nothing. A version that no longer passes the checks answers **409** `AUTOMATION_INVALID` (`data.errors` lists the problems). The call draws one request from the execute budget, before anything is looked up, and one unit for each test from the organization's budget for runs that are never stored; when either is spent it answers **429** `RATE_LIMITED` with `Retry-After`.

`GET /api/v1/automations/{name}/versions/{version}/tests` reads what a version's tests found last: the verdict (`testsPassed`, `null` while none was recorded), when (`testsCheckedAt`), which act made it (`via`: `save`, `deploy` or `manual`) and who (`by`, and `byName` while that person is a member), and the `report` of that check — each test, whether it passed and, for one that did not, what differed. A report past 64 KB keeps each failure's `kind` alone (`trimmed: true`). A version never checked answers `null`s, not an error.

## Triggers

A trigger starts an automation without a call from you: on a schedule, from a webhook URL, or when the platform raises an event. Bind one with `PUT /api/v1/automations/{name}/triggers` — one trigger per automation, and the `PUT` replaces whatever was bound:

```bash
curl -sS --compressed -X PUT "https://your-host.example.com/api/v1/automations/billing__dunning/triggers" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "kind": "event", "event": "contact.created" }'
# → 200 { "name": "billing/dunning", "deployed": true }
```

### Choose the trigger kind

`kind` is `schedule`, `webhook` (the response carries the URL's `token` once — the [Webhooks page](/develop/webhooks) covers that endpoint) or `event`. A schedule runs on a repeat rule or on a cron expression, never both (contract 3.24.0):

- `repeat` is a `ScheduleRule`, the rule the app's schedule picker writes. A `daily`, `weekly`, `monthly` or `yearly` rule runs at one to twelve local `times`, written `HH:MM`; a `minutely` or `hourly` rule starts every few minutes or hours, at `minute` past the hour for `hourly`, optionally only on some weekdays and between two times (`window`). It needs a `timezone`. `startDate`, a `YYYY-MM-DD` day in that zone, is the first day it may run and the day "every 2 weeks" counts from; left out, it is today, so send back the one `GET .../triggers` reads to keep a rule in step.
- `cron` is a five-field expression, read in `timezone`, or in UTC without one.

```json
{
  "kind": "schedule",
  "repeat": {
    "frequency": "weekly",
    "interval": 1,
    "weekdays": [1, 2, 3, 4, 5],
    "times": ["09:00", "17:30"]
  },
  "timezone": "Europe/Zurich",
  "catchUp": "latest",
  "input": { "region": "emea" }
}
```

Weekdays count from 0 for Sunday. A local time the clock skips starts once, moved forward by the gap, and one it repeats starts once, at its first occurrence; a `minutely` or `hourly` rule, like a cron whose minute or hour starts with `*`, keeps its real-time spacing instead. `catchUp` decides what a schedule does with occurrences it missed while the platform was not running: `latest`, the default, starts the most recent one once, however late; `skip` starts it only when it is at most ten minutes late. Either way the others are counted, not run.

Every kind also takes `enabled` (left out, it is `true`) and `input`, a fixed input: a JSON object of at most 16 KiB that every run the trigger starts receives, with the trigger's own `trigger`, `firedAt`, `event` and `payload` set over it — it cannot name them. It is plain data; a template in it arrives as text. The `PUT` replaces the whole trigger, so a field it leaves out is reset.

A trigger that breaks a rule or could never fire is refused with **400** `AUTOMATION_TRIGGER_INVALID`, each problem under `data.issues` as `{ "path", "code", "message" }`: neither `repeat` nor `cron`, or both (`schedule.cron_or_repeat`); a cron that matches nothing, including a day no named month has (`0 0 30 2 *`); a time not written `HH:MM`, more than twelve times, an interval the rule does not offer, a day the month never has, or a window in which no start ever falls; a blank time zone or one that is not an IANA zone; a fixed input that is not an object, names one of the trigger's own fields or is larger than 16 KiB; a fixed input that names a member and differs from the one stored, in an automation with a **Projects from folders** step, unless you are that member or an Owner or Admin (`input.member_not_allowed`); an event the platform does not raise.

Each kind takes its own keys — `cron`, `repeat`, `startDate`, `timezone` and `catchUp` only with `schedule`, `event` only with `event`, `rotateToken` only with `webhook`, `enabled` and `input` with any — and a key that belongs to another kind is refused as an unknown key (**400** `INVALID_BODY`, naming it under `data.issues`), so a webhook trigger can never read back as one that also runs on a schedule. An event trigger binds one of the events the platform raises today, and the run's input is `{ "trigger": "event", "event": "<name>", "payload": <the event's data> }` beside any fixed input:

| Event                                                   | Raised when                                                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `contact.created`, `contact.updated`, `contact.deleted` | a contact is created, changed or deleted — through the API, the app or an import                                        |
| `conversation.created`                                  | a conversation opens in Inbox — an email arriving, or an external conversation mirrored in                              |
| `conversation.message_received`                         | a message lands on an existing conversation                                                                             |
| `project.created`                                       | a project is created                                                                                                    |
| `task.created`                                          | a task is created — on a board, through the API, or by an intake                                                        |
| `task.status_changed`                                   | a person moves a task to another status (an agent's own moves raise nothing, so an automation cannot re-trigger itself) |
| `comment.created`                                       | a task comment is added, except native `task_review` feedback (no event or mention dispatch; notifications and activity remain) |
| `comment.mentioned`                                     | an edit adds a new `@` mention to a task comment |

A comment event's `comment` carries `body` as stored, with each mention as a mention link, and `bodyText`, the same text with each mention as `@` and the current name. Match words such as a name against `bodyText` (contract 3.24.0).

### Check trigger health and pause safely

`GET .../triggers` reads the binding back — as `triggers`, a list of at most one, the one plural in the family — with what it was saved with (`repeat` and `startDate` or `cron`, `timezone`, `catchUp`, `input`), its next start (`nextRunAt`, `null` while it is switched off or for a webhook or an event) and its health: `lastFiredAt` is the last time this binding **started a run** — `lastRunId` names it, and both stay `null` until it has — while `lastSkippedAt` and `lastSkipReason` record the last time it came due, or an event arrived, and started nothing: `not_deployed` (nothing is deployed — deploy a version), `unusable_cron` (the schedule or its zone could not be read; the scheduler leaves the binding alone until it is edited), `start_refused` (the start was refused — the deployed version's `inputs` schema refused the run's input, or the run's project could not take it, such as an archived project for an event; `lastSkipDetail.code` says which), `missed_occurrences` (occurrences came due while the platform was not running, as `catchUp` describes) or `paused_after_failures` (a schedule that turned itself off after repeated failures — see below). `lastSkipDetail` holds the facts behind the reason: the `occurrence` it was about, a refusal's `code`, the `version` that refused it, its `message` and `issues`, and `missed` — `count` (up to 1,000, `capped` past it), `firstAt`, `lastAt` and the `policy` — when occurrences were missed. A pause after failures has no detail; its facts are the failure fields below. A webhook delivery the deployed `inputs` schema refuses is a different case: it is answered **400** `AUTOMATION_INPUT_INVALID` to the sender and starts nothing, and it moves none of these stamps — the binding did not come due, so a webhook whose every delivery is refused reads the same as one that has never been called. Verify deliveries from the sender's side.

A binding is alive when `lastFiredAt` keeps pace with its cadence; one whose `lastSkippedAt` is the newer stamp is coming due and not running, and the reason says what to fix. A rebind to another kind starts every stamp afresh. `enabled: false` pauses a trigger without losing it; `DELETE .../triggers` removes it — and, for a webhook, revokes the URL. So does binding another kind over a live webhook: the `PUT` still returns **200**, with `"revoked": "webhook"` beside the name, and the old URL is gone for good — a later webhook bind mints a different token.

A schedule whose runs keep failing pauses itself. `consecutiveFailures` counts the runs this binding started that failed in a row with a `failureCode` the next occurrence would repeat — `node_error`, `connector_error`, `llm_output_invalid`, `auth_error`, `missing_api_key`, `credit_exhausted`, `model_not_found` or `model_no_tools` — and `lastFailedAt`, `lastFailureCode` and `lastFailedRunId` name the last of them. A success sets the count back to `0`, and any other failure neither counts nor resets it. A schedule that has paused itself (`enabled: false` with `lastSkipReason: "paused_after_failures"`) is the exception: it keeps the count that paused it, even when a run still in flight at the pause succeeds afterwards, and only a `PUT` clears it. When a schedule's count reaches five, the platform sets `enabled: false` and `lastSkipReason: "paused_after_failures"`, writes an `automation.trigger.paused` audit row, and notifies the organization's Owners and Admins. Fix the automation, then `PUT` the trigger with `enabled: true`. Every `PUT` resets the count and clears that reason, and one that omits `enabled` turns the trigger back on, since `enabled` defaults to `true`. Webhook and event bindings keep the count but are never paused (contract 3.1.0).

The `PUT` also returns `deployed`: binding before deploying is accepted, and a trigger bound to an automation with no deployed version starts nothing — every occurrence is skipped as `not_deployed`, which the row's `trigger` on `GET /api/v1/automations` shows — until a version is deployed. A schedule's answer adds `nextRunAt`. When a version is deployed, the answer adds `warnings` for what that version would make of the trigger's input; the trigger is saved either way. `TRIGGER_INPUT_MISMATCH` means its `inputs` schema refuses what the trigger hands a run, naming the required fields it lacks under `params.missing` (a webhook's body is not judged), and `TRIGGER_INPUT_NOT_TEMPLATED` means the fixed input holds a template, which arrives as text.

## Start a run, then poll it

A run is durable and may take minutes, so starting one returns **202** with the run's identity, not its result:

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/automations/billing__dunning/runs" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "input": { "customerId": "cus_123" } }'
# → 202 { "runId": "...", "version": 2, "name": "billing/dunning", "mode": "live" }
```

### Interpret running and waiting states

Poll `GET /api/v1/projects/{id}/runs/{runId}?fields=status,finishedAt` until `status` leaves `queued`/`running`/`waiting` — naming the keys keeps the poll to a line instead of the whole run, and sending the answer's `ETag` back as `If-None-Match` turns an unchanged poll into a bodiless **304** ([caching](#caching-compression-and-partial-reads)); then read the run in full: it carries `output`, the per-node `trace`, and the `effects` it produced.

`waiting` covers two families and only one needs you: while a run is parked, `waitingFor` says on what — `approval` (a person's decision on a gate), `ask` (a question a person has to answer) and `in_doubt` (a write the run was making when its server stopped may or may not have reached its service, since contract 3.18.0) need a human; `agent` (an agent turn still running), `room` (an agent turn whose start waits for sandbox room, since contract 3.14.0) and `repeat` (a node polling until its `repeatUntil` condition holds) do not, and a run can sit in any of them for minutes while healthy. "Runs that need a person" is `waitingFor` in (`approval`, `ask`, `in_doubt`) — never `status=waiting` alone, which fills with polling runs. `detail` names the park (`approval:<approvalId>`, `agent:<nodeId>`, `room:<nodeId>`, `repeat:<nodeId>`, `in_doubt:<nodeId>`) and, once failed, the failure sentence. An `in_doubt` run is decided in the app, on the run's page: run the step again, skip it, or fail the run. The API reports the park but does not decide it.

A run can move to another server while it runs: a server that is being updated or restarted hands it on, and another server takes it over when the one stepping it stops responding. Steps it already finished do not run again. Since contract 3.18.0 a run reports `resumeCount`, how often it moved, and `lastResume`, the last move: its `reason` (`shutdown` or `lease_expired`) and its time `at`. `stalled: true` marks a `running` run that no server is stepping yet; another one takes it over within about a minute and a half. A run summary omits all three while they are unset.

Failed runs expose a stable `failureCode` alongside the human-readable `detail`. Non-failed runs return `null`; older failed records can also have no code. Run summaries omit an unset code.

Two codes concern an interrupted run (contract 3.18.0). `engine_incompatible` means this version of Tale could not read the run's saved progress and stopped the run rather than starting it over, so no step ran twice. `effect_in_doubt` means a person failed the run at a write that may already have reached its service; check that service before you start another run.

A run a trigger started (`startedBy: "trigger:<id>"`) also carries `startedVia` — `schedule`, `webhook` or `event` — read off the run's own input, so a listing tells a scheduled run from a webhook delivery, and an old run keeps its kind after the binding changes. Runs a person or an API key started omit it (contract 2.1.0).

| Failure family | Examples and next action |
| --- | --- |
| Automation engine | `node_error`, `connector_error`, `connector_unavailable`, `llm_output_invalid`, `approval_rejected`, `execution_limit`, `automation_deleted`, `engine_incompatible`, `effect_in_doubt`: inspect the failed node and its trace. Correct the input or definition; if a person rejected an operation, address their reason before requesting another run. |
| Model provider | Codes such as `credit_exhausted` or `rate_limited`: resolve the provider condition before another attempt. |
| Agent execution | Codes such as `harness_error`, `session_gone`, or `deadline`: inspect the agent’s detail and limits. The complete enum is in OpenAPI. |
| Budget limit | `budget_exceeded`: a budget limit refused an agent turn or an `llm` step’s call, or an agent turn used up the allowance it started with. Read `detail`, then wait until the limit resets or ask an administrator to raise it. |

A failure code identifies the cause; it does not make a whole-run retry safe. Earlier nodes may already have changed external systems. `startedAt` records when the start was accepted, before a worker claims it. There is no separate pickup timestamp, so `finishedAt - startedAt` includes queueing and other waits.

`POST /api/v1/projects/{id}/runs/{runId}/cancel` stops a run at its next node boundary; completed work is not undone. The response includes `cancelled` and the resulting `status`. A successful cancellation returns `cancelled: true`, `status: "cancelled"`, and clears the run’s `detail`. If the run already finished, `cancelled: false` accompanies its terminal status (`success`, `failed`, or `cancelled`).

### Retry a start without creating another run

A start is safe to retry when you name it: send `Idempotency-Key: <your key>` and a repeat within 24 hours — a retried timeout, a lost response — returns **202** with the run the first attempt started and `"duplicate": true`, so no second run exists; the same key with a different body returns **409** `IDEMPOTENCY_KEY_REUSED`. The key is scoped to the automation and the URL project, and a refused start remembers nothing, so the same key runs once the refusal is fixed.

An optional `Idempotency-Key` must contain 1–255 printable ASCII characters after surrounding whitespace is removed. A header that is present but blank, too long, or contains other characters returns `400 INVALID_HEADER` with the header named in `data.issues`; nothing starts. Reuse the same trimmed value and body for a retry. Omit the header only when you do not want replay protection.

### Choose live or mock execution

`mode` defaults to `live`; arbitrary live runs and run cancellation require `capabilities.developer` from `/me`. Project runs also require edit access to an active project, including `mode: "mock"`. Mock runs use deterministic mocks; a non-project mock run needs only membership. Starting a run needs no trigger. An automation with no deployed version returns **409** unless a saved version is explicitly selected for a mock run.

An unknown automation returns **404**. A live run can only use the deployed `version`; naming another saved version returns **409**. Use `mode: "mock"` to test another saved version. A missing body means `{}`, but malformed JSON returns **400** and starts nothing. When the automation declares an `inputs` schema, the input must match it before a run is created: a mismatch returns **400** `AUTOMATION_INPUT_INVALID` with every problem under `data.issues` (`path`, `message`), the way a refused body does. `input` defaults to `{}` only when it is absent — `null` is sent as null, for the schema to judge.

### Select scope and browse run history

The project in the URL is the context for the run's task and document tools. An automation with project bindings can run only in a bound project; one with no bindings runs in any project the caller can edit — installing it (`POST /api/v1/projects/{id}/automations/{name}`) lists it under that project and scopes it, it is not a gate a never-bound automation has to pass. `GET /api/v1/projects/{id}/automations/{name}/runs` lists that project's history for one automation, `GET /api/v1/projects/{id}/runs` for every automation.

Listings answer summaries — identity, scope, status and timing, each row naming the run as `id` and, under the name the start answered, `runId`, one value under both names — newest first as `{ "runs": [...], "isDone": ..., "continueCursor": ... }`: add `?status=failed` (one or more statuses, comma-separated) to narrow them, `?include=input,output` (also `trace`, `effects`, `checkpoints`) to inline the full-row fields a summary leaves out — an inlining page reads at most 25 rows, is bounded at 8 MiB of them, and ends early, `isDone: false`, when the next row would not fit — and pass `continueCursor` back as `?cursor=` until `isDone`.

`GET /api/v1/runs` is the cross-cutting view: every run the key holder can see, organization runs and the runs of visible projects alike, each row naming its `projectId`. For an automation with no bindings, `POST /api/v1/automations/{name}/runs` starts a non-project run; a bound automation returns **409** there. `GET /api/v1/automations/{name}/runs` and `/api/v1/runs/{runId}` expose only non-project runs. A project run requires its project URL for reading, cancellation and deletion. `DELETE /api/v1/projects/{id}/runs/{runId}` (or `/api/v1/runs/{runId}`) removes a finished run — stored input and output included — under the developer capability; a run still in flight returns **409** `RUN_ACTIVE`, so cancel it first.

### Read a run step by step

`GET /api/v1/runs/{runId}/record` (or the project form) answers the run's record: every step in the order it runs — the run input as `__start`, the version's steps, the document output as `__end` — with its status, times and attempts, the decisions that ran or skipped it (each condition explained with the values it read), why it produced no output, followed back to the cause, why it failed (a `reason` from a fixed list, with the `params` it is worded with), and glimpses of what it received and returned. The values themselves stay out of the record: read one step whole at `…/record/node?node=<path>`, and add `item` or `pass` for one of its items or passes. `…/record/items?node=<path>` pages a step's items and passes; `status=failed` keeps the ones that failed. `…/compare/{otherRunId}` compares two runs of the same automation step by step and names the first step where they went different ways; runs of different automations return **400** `RUN_COMPARE_MISMATCH`. Each read takes the same access as reading the run, and secrets are withheld everywhere.

To follow a run while it works, pass the record's `cursor` back as `since`: the answer then carries only the steps written since and the events since — merge steps by `path` and events by `id`. A record stays under 512 KiB and one step under 256 KiB; `truncated` says what was left out to fit. These reads need API contract 3.29.0.

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/runs/<runId>/record" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "format": 1, "nodes": [{ "path": "__start", "status": "succeeded", … },
#   { "path": "triage", "status": "skipped", "skip": { "reason": "when", … },
#     "decisions": [{ "kind": "when", "result": false, "explanation": [ … ] }] }, …],
#   "cursor": 1758210000000 }
```

### Run a run again

`POST /api/v1/runs/{runId}/replay` (or the project form) starts a new run of the same automation, in the run's own scope: with the run's input (`"kind": "again"`), with an `input` you send (`"edited"`), or from one step (`"from"` with `from`). A replay from a step reuses the steps the run finished outside that step and what it feeds — their results and their record, never their effects — and runs the rest; the new run's `replayOf` names the run it replays. `version` picks the version (`same` by default, or `deployed`, `latest`, a number) and `mode` the mode (the run's own by default). A live replay needs the developer capability and the deployed version, and a replay from a step of a mock run stays mock (**409** `REPLAY_MODE_MISMATCH`).

A step that writes runs again and writes again, under a new request key, so services that ignore repeated requests won't treat it as a repeat. Plan first: `GET …/replay` with the same request in the query answers what it reuses, what runs again, what each step does outside Tale, and `writesAgain`, the writes that go out a second time — or the `refusal` it would meet: the run has not finished (`REPLAY_RUN_NOT_FINISHED`), the version to run changed what a reused step computes (`REPLAY_GRAPH_CHANGED`, with the steps), no such step (`REPLAY_NODE_UNKNOWN`), or the run kept no input (`REPLAY_INPUT_UNAVAILABLE`). Send `Idempotency-Key` to make the replay safe to retry. These doors need API contract 3.29.0.

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/runs/<runId>/replay?kind=from&from=send" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "reuse": [{ "nodeId": "fetch", "status": "ok" }], "rerun": [{ "nodeId": "send", "effect": "write", … }],
#   "writesAgain": 1, … }
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/runs/<runId>/replay" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" -H "Idempotency-Key: fix-4711" \
  -d '{ "kind": "from", "from": "send" }'
# → 202 { "runId": "...", "version": 3, "mode": "live", "kind": "from", "reused": 1 }
```

## Act for a member: answer a run’s question, decide a task’s review

A run parked on `waitingFor: "ask"` waits on a person; a task in `in_review` can wait on a person or a designated agent. These two REST doors relay a person's gesture from another application and name that person as `actor`, so Tale records the person rather than the key. Both doors need API contract 1.16.0; contract 3.11.0 adds the explicit refusal of human approval while a task review belongs to an agent.

### Answer the question a run is waiting on

`GET /api/v1/projects/{id}/runs/{runId}/ask` answers the live question as `PendingAsk` — the sentence, an optional structured `questions` set, the node that asked and the `expiresAt` deadline — or `ask: null` when nothing waits on a person. Reading it takes the same access as reading the run.

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/projects/<projectId>/runs/<runId>/ask" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "ask": { "askId": "...", "question": "...", "expiresAt": 1758210000000, "taskId": "..." } }
```

Send the answer to `POST /api/v1/projects/{id}/runs/{runId}/asks/{askId}`. Tale records it, resumes the run in the same transaction, and puts the answer on the task timeline as the answerer’s own comment. For a `questions` set, send one line per question the way the app does: `<question> → <picked label>; <typed text> (in their own words)`.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/runs/<runId>/asks/<askId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "answer": "Book it in February.", "actor": { "email": "reviewer@example.com" } }'
# → 200 { "ok": true, "askId": "...", "runId": "...", "answeredBy": "<userId>", "actorUserId": "<userId>", "taskId": "..." }
```

A project run needs write access to an active project; an organization run needs membership. Without `actor`, the key answers as itself and `answeredBy` reads `api-key:<userId>`. A question that was already answered or closed returns **409** `HUMAN_ASK_NOT_PENDING`, one past its deadline **409** `HUMAN_ASK_EXPIRED` — the run then fails with `failureCode: "ask_expired"` — and a question this run did not ask **404** `HUMAN_ASK_NOT_FOUND`. A blank answer returns **400** `EMPTY_ANSWER`.

### Decide a task’s review

`GET /api/v1/projects/{id}/tasks/{taskId}/review` answers the task's status and its pending `TaskReview`, or `review: null`. Since contract 3.11.0, `reviewer` is `{kind: "user", userId}`, `{kind: "agent", agentId}`, or `null`; `implementationAgentId` identifies the actual source agent and `evidenceRevision` identifies the current local review evidence, both nullable. `requestedFor` remains the human compatibility field and is `null` for an agent; `agentSlug` is display text, never source identity. A `POST` on this path relays a human decision and requires `actor`:

Contract 3.12.0 adds `agentReviewBlockedReason`: `null`, `reviewer_unavailable`, `permission_missing`, `source_required`, `source_changed`, `self_review`, `human_policy`, or `policy_unavailable`. The same diagnosis appears in native `task_get.pendingReview`. It is derived from current authority and source, never a new review state or an automatic transfer. Source-less submissions and new reviews under a human independence or competence policy use the human chain; already captured agent reviews require explicit handoff.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>/review" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "decision": "approve", "actor": { "email": "reviewer@example.com", "userId": "<userId>" } }'
# → 200 { "task": { "id": "...", "status": "done" }, "decision": "approve", "approvalId": "...", "actorUserId": "<userId>" }
```

`approve` is the board’s move to Done: the member’s own right to change the task (an Editor or higher, or the member who created it or is its person assignee) and the organization’s `review_policy` apply exactly as there (**403** `REVIEW_INDEPENDENT_REVIEWER_REQUIRED` or `REVIEW_COMPETENCE_REQUIRED` when the policy refuses them), the review is recorded as approved by the member, and the task becomes `done`; a task with open subtasks returns **409** `TASK_HAS_OPEN_SUBTASKS`. `request_changes` needs `comment` and `workflowSlug`: it withdraws the review, puts the comment on the timeline and starts the workflow again on the task, which reads the comment as feedback; the answer carries the `runId` to poll, with `started: false` when a live run was reused. A task that is not in review returns **409** `TASK_NOT_IN_REVIEW`. Every decision is audited as `task.review_relayed`, naming the member and the key that relayed for them.

Human `approve` also reads the current policy strictly. Invalid or unreadable `review_policy` configuration returns **409** `TASK_REVIEW_POLICY_UNAVAILABLE`, even after an explicit agent-to-person transfer; no approval or completion is recorded. Restore valid configuration and read the review again. A genuinely absent optional policy remains supported. This refusal does not add a policy-approval gate to `request_changes` or withdrawal.

Approving a review assigned to an agent returns **409**, `TASK_AGENT_REVIEW_REQUIRED`. An Editor must explicitly [transfer the pending review](/platform/projects/tasks#transfer-review) to an eligible person before this human approval endpoint can accept it. Do not impersonate the agent in `actor` or treat a missing human `requestedFor` as an unowned review.

### Name the member the gesture is for

`actor.email` names the member by e-mail. Tale resolves it against the organization with the same rule as the notification export: exactly one active membership whose address is verified. No such member returns **404** `ACTOR_NOT_FOUND`, two **409** `ACTOR_AMBIGUOUS`, an unverified address **403** `ACTOR_UNVERIFIED`, a disabled membership **403** `ACTOR_DISABLED`. Every answer returns the resolved `actorUserId`; pin it as `actor.userId` on later calls, and an address that has since moved to another account returns **409** `ACTOR_REBOUND` instead of acting as its new holder. A member who may not see the project — or, on the review door, not change its task — returns **403** `ACTOR_FORBIDDEN`; the key holder's own access is checked first, so this code always speaks of the actor.

Naming an actor is a right of its own. An Owner or Admin key has it by role; any other key holder needs the `tale:rest.act-as` capability, granted and revoked exactly like the export capability in [Delegate the export without an Admin role](#delegate-the-export-without-an-admin-role), with `"competence":"tale:rest.act-as"` in the grant body. `GET /api/v1/me` answers it as `capabilities.actAs`; an `actor` sent without it returns **403** `ROLE_FORBIDDEN` before any member is looked up. The member’s own permissions still decide what the relayed gesture may do.

## Send a message, then poll the turn

Project chat follows the same 202-then-poll shape. Use a project you can read, create a thread, post a message, poll the generation, then read the messages:

### Choose a callable model

List models before sending a message. Each entry carries what a client needs to choose — `contextWindow`, `maxOutputTokens`, `capabilities` (`tools`, `vision`, `reasoning`), `pricing` when the catalog publishes one, `tags` — and `default: true` marks the organization’s pick for this key holder; it appears only when the organization pins a default model, so do not wait for it. Use an entry’s `id` as `model`; add its `providerSlug` when the same id is listed under more than one provider.

`maxOutputTokens` is omitted when the catalog declares no ceiling; the send route then has no catalog ceiling to enforce. Do not require this field when reading the model list.

The list respects the organization’s model-access policy and includes only models callable directly through REST; an empty list means no chat model is available to this key holder.

`capabilities` and `tags` describe the model, not what this surface can send it: the REST send is text only (`content`), so a `vision` model reads an image here only when the thread was continued from the app with an image attachment — a data URI pasted into `content` reaches the model as text and is answered as text, and nothing on the wire marks it; image input over REST is not offered in this version.

The list is the organization’s configured catalog, not a promise from the provider’s account: an operator excludes a model the provider’s plan does not cover through the credential’s model allowlist in Settings. The pair is checked on send, at the endpoint: an id the list does not carry returns **400**, `CHAT_MODEL_UNKNOWN`; an id several providers serve, with none named, **400**, `CHAT_MODEL_AMBIGUOUS` with the candidates in `data.providers`; a `providerSlug` the list does not carry **400**, `CHAT_PROVIDER_UNKNOWN`, and one that does not serve the chosen `model` **400**, `CHAT_MODEL_NOT_ON_PROVIDER`. A model whose provider listing says it takes no tools is not in the list, because a message always offers the model tools; naming one returns **400**, `CHAT_MODEL_TOOLS_UNSUPPORTED` (contract 3.60.0).

The 202 names the provider the turn runs on, and the turn never falls back to another provider behind your back.

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/models" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# No available model → 200 { "models": [] }
```

```bash
# 1. A thread of your own
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/threads" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" -d '{}'
# → 201 { "id": "<threadId>" }

# 2. Send a message — on this API the model is always explicit, never auto-selected
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/threads/<threadId>/messages" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "content": "Summarise this quarter for me.", "model": "<model-id>", "providerSlug": "<provider-slug>" }'
# → 202 { "threadId": "...", "status": "accepted", "model": "...", "providerSlug": "...", "messageId": "<assistantMessageId>", "poll": "/api/v1/projects/<projectId>/threads/<threadId>/generation" }

# 3. Poll until idle, then read
curl -sS --compressed "https://your-host.example.com/api/v1/projects/<projectId>/threads/<threadId>/generation" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "status": "queued", "messageId": "..." } … then { "status": "streaming", "messageId": "...", "text": "The quarter…", "textOffset": 0, "textLength": 12, "reasoning": "", "reasoningOffset": 0, "reasoningLength": 0, "cancelRequested": false, "updatedAt": 1774... } … then { "status": "idle", "lastMessageId": "<assistantMessageId>", "lastStatus": "complete" }

# 4. Read the reply by the id the 202 named
curl -sS "https://your-host.example.com/api/v1/projects/<projectId>/threads/<threadId>/messages/<assistantMessageId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "id": "<assistantMessageId>", "role": "assistant", "status": "complete", "finishReason": "stop", "parts": [ … ], "usage": { … }, … }
```

### Poll your accepted message

Keep the `messageId` returned by the send's `202`: this is the assistant message that will contain your result. Poll generation every two to five seconds and inspect its state:

Accepted chat messages share one oldest-first queue across the deployment’s organizations and keys. Each background worker replica runs up to 16 turns at once, or `WORKER_CONCURRENCY` turns when that is higher, and takes the next one as soon as a turn settles. Acceptance is not immediate execution; a quiet thread can wait behind work from other clients, for longer the more clients send at once. The API does not expose queue position or an estimated start time.

| Generation state | Meaning and next action |
| --- | --- |
| `queued` | Accepted and waiting for a worker; keep polling. Until a worker opens the turn this poll is its only view: `GET .../messages` does not list the turn yet (the page reads complete without it) and `.../messages/{messageId}` can answer **404** for the id the send named |
| `streaming` | The provider is producing output; `text` and `reasoning` contain the current partial result |
| `idle`, matching `lastMessageId` | Your turn has settled; `lastStatus` describes its outcome |
| `idle`, different `lastMessageId` | The summary refers to another message; read your saved message ID directly before drawing a conclusion |

Read the result at `GET /api/v1/projects/{id}/threads/{threadId}/messages/{messageId}`. To browse the transcript newest first, use `GET .../messages?order=desc`; a cursor stays bound to the direction in which it was issued. A later turn can change the latest-message summary, so a different ID is not evidence that your earlier turn never ran.

Set a timeout for each poll request and a separate overall deadline for your client; 30 seconds per ordinary poll is a reasonable starting point. The server has no fixed total turn deadline. It abandons a provider request after 180 seconds without activity, and each received byte, including reasoning output, resets that timer. High reasoning effort can therefore keep a turn active before any answer text appears. If you no longer need the turn, call `DELETE .../generation` rather than merely stopping your polling loop.

For incremental updates, send the previous `textLength` as `since` and `reasoningLength` as `reasoningSince`. The unit is UTF-16 code units — JavaScript `String.length`, an emoji counting two; not code points — so echo the lengths the poll answered rather than counting characters yourself. The response's `textOffset` and `reasoningOffset` locate the returned slices: the value you sent, one lower when that would have split a surrogate pair (the slice then re-sends the whole character), or 0 when a completed tool round reset that stream. Reassemble by one rule, `held = held.slice(0, textOffset) + text`, and none of the three cases needs its own handling.

If the send response was lost, read `.../generation` before sending again. `queued` or `streaming` identifies the active turn. When idle, inspect the latest assistant message or find your newest user message by its `content`; without a saved message ID, do not assume an unrelated latest result belongs to the lost request.

### Retry a send safely

A send is safe to retry when you name it: send `Idempotency-Key: <your key>` and a repeat within 24 hours — a retried timeout, a lost 202 — returns **202** with what the first attempt answered, the same `messageId` included, and `"duplicate": true`, so no second turn runs or bills; the same key with a different body returns **409**, `IDEMPOTENCY_KEY_REUSED`. The key is scoped to the thread and the URL project, and a refused send (a thread still mid-turn) remembers nothing, so the same key sends once the poll says idle.

An optional `Idempotency-Key` must contain 1–255 printable ASCII characters after surrounding whitespace is removed. A header that is present but blank, too long, or contains other characters returns `400 INVALID_HEADER` with the header named in `data.issues`; nothing starts. Reuse the same trimmed value and body for a retry. Omit the header only when you do not want replay protection.

### Understand assistant behavior and token limits

A turn is the complete handling of one accepted message, including model rounds and tool calls. REST chat uses the built-in workspace assistant with its instructions, safety rules, and tools: three retrieval tools, and the work tools your organization’s Chat tools policy allows, with which it makes the files it is asked for and returns them as `artifact` parts. These add roughly 3,000 prompt tokens per model round, more with the work tools, included in `usage.inputTokens`. A tool-using turn can take up to five rounds, thirteen with the work tools, each billing its full prompt. A project chat whose owner chose one of the project's agents in the app answers as that agent, with the agent's instructions and skills.

To choose skills for a message, start `content` with `/` and a skill’s name, such as `"content": "/docx Write the cover letter"`: the turn reads the skill before the model answers, and the reply’s parts begin with that `load_skill` call and its result. Up to four names may lead the content (`/xlsx /brand-voice …`). Only skills the key holder can use count, and `GET /api/v1/skills` lists them; any other name, and a `/` later in the text, is part of the message as written. Skills a conversation uses for every reply are chosen in the app, and a thread continued here reads them too.

Project threads can retrieve that project's files and the organization's knowledge hub, but not another project's files. Threads without a project can retrieve the hub only. The assistant chooses whether to search based on the question; naming a file or explicitly asking it to search helps express your intent, but no request field forces a retrieval call.

| Field | Behavior |
| --- | --- |
| `reasoningEffort` | `low`, `medium`, `high`, `extra`, or `max`; ignored when the model lacks `capabilities.reasoning` |
| `maxOutputTokens` | Budget for the whole turn across model rounds; must not exceed the model's declared ceiling from `/models` |

An excessive output budget receives `400 INVALID_BODY` naming the ceiling. Each round receives only the remaining budget; a round with no budget left does not start. Reasoning tokens count toward this budget and `usage.outputTokens`, and are billed at the output-token price. They can consume the entire allowance, leaving a billed `complete` response with no answer text and `finishReason: "length"`. Increase the output allowance or lower reasoning effort when your task needs room for a visible answer.

Thinking-budget providers using Anthropic-style extended thinking have one exception: a budget below 2,048 is raised to 2,048, allowing at least 1,024 for thinking and as much for the answer. Effort-based reasoning models, including the GLM and DeepSeek families, have no such floor.

Read `finishReason`, not just `status: "complete"` or the token count. The values are `stop`, `length`, `tool-calls`, `content-filter`, `cancelled`, and `other`; it is absent when the provider supplies none. When a round ends at the length cap, every tool call from that round is withheld, even if one call’s arguments are complete. Each withheld `tool-result` has `status: "invalid_args"`; its message distinguishes complete from truncated arguments. Final text can still look complete, so inspect the stopping reason and tool results.

An empty answer, or cancellation before any text, has no text part. `parts` can be empty or contain only reasoning and tool parts. Check for actual text before showing or exporting an answer.

Threads, messages, and generation status are visible only to their owning key holder. Sharing project membership does not reveal another user's chats. Use `GET /api/v1/projects/{id}/threads` to list yours and `GET /api/v1/projects/{id}/threads/{threadId}` to read one.

### Read language, status, usage, and message parts

`content` is trimmed; a blank prompt — nothing but whitespace and invisible format characters such as zero-width spaces — receives `400` without starting a turn (markdown that renders as nothing, an empty code fence say, is still a prompt). Optional `locale` is a BCP 47 language tag such as `de` or `en-GB`. It asks the assistant to answer in that language through system and message instructions. Organization-mandated instructions take precedence. Without it, the assistant uses the prompt's language.

Language is an instruction to the model, not a validated output guarantee. A model can answer in another language, especially with a short prompt and reasoning enabled; the response has no language-mismatch flag. If a specific language is required, inspect the answer before accepting it.

| Message status | Meaning |
| --- | --- |
| `pending` | Assistant row exists with empty `parts` while the turn runs; generation names its `messageId` |
| `complete` | Turn finished; inspect `finishReason` for truncation or other stopping conditions |
| `cancelled` | Stopped, with any partial output already received |
| `failed` | Failed, with `error` and `errorCode` when available |

| Usage field | Interpretation |
| --- | --- |
| `inputTokens`, `outputTokens` | Reported input and output counts |
| `reasoningTokens` | Share of output spent reasoning; absent means unreported, while `0` is a reported zero |
| `cachedInputTokens` | Share of input served from the provider's cache |
| `costEstimateCents` | Cost in fractional US cents, rounded to a millionth of a cent: the charge the provider reported, otherwise the tokens at the catalog price; absent when neither is known |
| `estimated: true` | Platform-estimated counts, typically when provider counts were lost to a cancellation or a failure mid-stream |
| `stepLimitHit: true` | The tool loop used its full round budget |

The usage ledger books the same figure. Cached input counts at the model's cache price where the catalog has one, and each model round is priced by the length of its own prompt. Estimated usage includes the whole prompt, including assistant tools. A failed turn still carries `usage` for what it consumed: its finished model rounds and, if the provider had already accepted the request, the round that failed, estimated where the provider reported no counts. A round the provider refused adds nothing, whether it answered an HTTP error status or reported a refusal such as a rate limit before any answer or positive reported usage, so a turn refused on its first round has no `usage`.

`parts` is an ordered list discriminated by `type`: `text`, `reasoning`, `attachment`, `tool-call`, `tool-result`, or `approval`. The OpenAPI schema types each variant as its own named schema (`TextPart`, `ReasoningPart`, `AttachmentPart`, `ToolCallPart`, `ToolResultPart`, `ApprovalPart`) behind a `type` discriminator with an explicit mapping, so a generated client gets a class per kind. Treat future unknown variants as opaque rather than failing the whole message.

A `reasoning` part is thinking, not the final answer. It may repeat instructions supplied to the model, including organization and project instructions and retrieval trust rules. Display it separately and only to an audience allowed to see those instructions.

### Respect thread scope and access

For a personal chat with no project, use `/api/v1/threads` and its corresponding detail, messages and generation paths. Those URLs cannot address project threads. A wrong project URL returns **404**. A thread you create answers as the built-in assistant, also in a project whose new chats start with one of its agents in the app. A thread whose owner chose a project agent in the app answers as that agent, and the message reads do not name it. `projectId`, `agentSlug` and `agentId` in create or message bodies answer **400**. Project readers, including Members, may create and send; an archived project refuses these writes with **403**.

An archived thread refuses a message with **409**, `CHAT_THREAD_ARCHIVED`, a sandbox thread with **409**, `CHAT_THREAD_NOT_DIRECT`, and a thread whose turn is still running — or whose accepted send is still queued — with **409**, `CHAT_TURN_IN_PROGRESS`; nothing is queued and the running turn keeps its `messageId`. Retry the last one once the poll says idle, never the other two.

### Rename, archive, delete, or stop a thread

The lifecycle is yours through the same URLs. `PATCH .../threads/{threadId}` with `{ "archived": true }` archives a thread out of the way and `false` restores it (a thread whose turn is running, or whose send is still queued, refuses the archive with **409** `CHAT_TURN_IN_PROGRESS` as the delete does — cancel first; restoring and renaming stay open mid-turn), and `{ "title": "Q3 review" }` renames it (send at least one of the two; a title is trimmed and 1–120 characters, on create and on rename alike); a thread created without a title is named by the assistant after its first message, and the thread’s `title` carries the name either way.

Archiving stamps `archivedAt` on the thread and leaves `updatedAt` alone — `updatedAt` is the last message activity, so a sync that watches it must read `archived` and `archivedAt` to see an archive or a restore. `DELETE .../threads/{threadId}` moves it to the trash (**409**, `CHAT_TURN_IN_PROGRESS` while a turn runs or a send is still queued); `DELETE .../threads/{threadId}/generation` asks the running turn to stop — **202** `{ "status": "cancelling", "messageId": "..." }`, then poll until idle; the stopped reply settles as `status: "cancelled"` with whatever had streamed.

A send that is still queued (the poll says `queued`) is stopped the same way: **202** naming the reply the send's 202 promised, the model is never called, and that reply settles as `cancelled` with empty `parts`. **404**, `CHAT_TURN_NOT_RUNNING` when nothing runs and nothing is queued — its `data.lastMessageId` and `data.lastStatus` name the newest assistant message the way an idle poll does, so a stop that lost the race against a fast model reads as "the reply is already there" without a second call. An archived project refuses all three with **403**.

### Recover from model and access failures

A model failure can appear as an assistant message with readable `error` text and, when available, `errorCode`. The model list is the organization’s configured catalog, not a promise from the provider’s account, so two codes mean the account rather than the request: `credit_exhausted` (the balance is spent) and `model_not_entitled` (the provider’s plan excludes this model). `error` is the provider's own answer prefixed with its HTTP status — a provider **429** can classify as `model_not_entitled` when the plan, not the rate, refused the model — so branch on `errorCode`, never on the sentence.

Pick another model or fix the account — waiting changes nothing, and neither is a `rate_limited`. The worker rechecks the accepted thread and project access before opening the turn. If the thread moves projects or access is lost while the request waits, it does not run or append an error in the new scope.

## Compatible model endpoints {#model-endpoints}

Three routes answer the OpenAI and Anthropic interfaces for the organization's models, so an SDK or a coding tool that speaks either one can use Tale as its model provider (contract 3.7.0). They are a bare model door: the request goes to the model it names and the answer comes back as the model sent it, with no assistant, thread, or Tale tool in between. They are off until an Admin turns on **Model endpoints for API keys**. Owners, Admins, and Developers may then call them; any other member needs a live `tale:models.api` grant. [Use Tale from your editor or a script](/develop/use-tale-from-your-editor#model-endpoints) covers client setup.

| Route | Serves |
| --- | --- |
| `POST /api/v1/openai/chat/completions` | OpenAI Chat Completions, streamed as server-sent events or answered whole, with tools and `tool_calls`, images, and files. A stream ends with `data: [DONE]`; its closing usage chunk comes only when `stream_options.include_usage` asks for it. |
| `GET /api/v1/openai/models` | The model ids the key holder may call, as an OpenAI list: `owned_by` is the provider slug, and `created` is always `0`. |
| `POST /api/v1/anthropic/v1/messages` | Anthropic Messages, streamed or whole, with tools, images, and documents. `anthropic-version` and `anthropic-beta` are passed on. |

Authentication is the same as on every other operation: `Authorization: Bearer <key>` and, for a key holder with several memberships, `X-Organization-Slug`. The routes share the general rate budget and answer with `X-Request-Id` like any other. They ignore query parameters, an Anthropic SDK's `?beta=true` included, and take bodies up to 32 MiB. Tale reads the fields it governs and relays the rest of the body as sent, so the strict body and query rules of the other operations do not apply here.

`model` is `<providerSlug>/<modelId>` on both interfaces: the provider's slug, a slash, and the model's id in that provider's catalog, such as `openrouter/anthropic/claude-sonnet-4.6`. Because a catalog id can contain slashes, the provider is the part before the first slash. Answers name the id the request sent. The key holder may call the organization's chat models that a credential with an API key or an environment variable serves, narrowed by the credential's model allowlist and the holder's model access; models behind a subscription credential and providers with an endpoint per credential, such as Azure, are not served. `GET /api/v1/models` gives each of these models' context window, capabilities, and prices under the same `providerSlug` and `id`.

Every request is held to the key holder's model access, checked against every budget cap that binds the holder, their teams, the organization, and the key, and booked under the person and the key. The organization's input guardrails judge every text it carries before it is relayed; the answers are not filtered. A person, and each key, may have eight requests running at once.

### Read a refusal in the interface's shape

Every refusal on these routes, the authentication, organization, rate-limit, and body-size refusals included, comes in the error shape of the interface, so a vendor SDK reads it as its own. `code` carries Tale's stable code. On the OpenAI routes:

```json
{ "error": { "message": "The model endpoints are not enabled for this organization. An admin turns them on under Settings → Governance → Models → Model access.", "type": "permission_error", "param": null, "code": "MODEL_API_DISABLED" } }
```

On the Anthropic route, which also sets a `request-id` header:

```json
{ "type": "error", "error": { "type": "permission_error", "message": "The model endpoints are not enabled for this organization. An admin turns them on under Settings → Governance → Models → Model access.", "code": "MODEL_API_DISABLED" }, "request_id": "<X-Request-Id>" }
```

| Status | `code` | Meaning |
| --- | --- | --- |
| **403** | `API_KEY_NOT_ADMITTED` | The personal key's holder may not hold a key in this organization ([Authentication](#authentication)). |
| **403** | `MODEL_API_DISABLED` | The organization has not turned the endpoints on. |
| **403** | `MODEL_API_FORBIDDEN` | The key holder's role cannot call them, and the holder has no live `tale:models.api` grant. |
| **403** | `MODEL_API_MODEL_FORBIDDEN` | The organization's model access blocks the model for the key holder. |
| **403** | `PASSWORD_CHANGE_REQUIRED` | The key was made with a password an administrator set and its maker has not changed yet ([Authentication](#authentication)). |
| **404** | `MODEL_API_MODEL_UNKNOWN` | No model the key holder may call has this id; `GET /api/v1/openai/models` lists them. |
| **400** | `MODEL_API_VISION_UNSUPPORTED` | The request carries images, and the model does not read them. |
| **400** | `MODEL_API_TOOLS_UNSUPPORTED` | The request offers tools, and the model takes none. |
| **400** | `MODEL_API_VENDOR_TOOL_UNSUPPORTED` | The request asks the model vendor to run a tool: OpenAI `web_search_options` or a tool whose type is not `function` or `custom`; Anthropic web search, web fetch, code execution, an MCP toolset, `mcp_servers`, or `container`. |
| **400** | `MODEL_API_GUARDRAIL_BLOCKED` | An input guardrail blocked a text in the request; nothing was sent to the model. |
| **403** | `MODEL_API_GUARDRAIL_UNSUPPORTED` | The organization's PII protection tokenizes, which a relayed answer cannot honour. |
| **503** | `MODEL_API_GUARDRAIL_UNAVAILABLE` | A moderation step failed under a fail-closed policy, or a guardrail setting cannot be read. Retry later. |
| **413** | `MODEL_API_TEXT_TOO_LARGE` | A guardrail is on, and the request carries more than 2 MB of text. |
| **429** | `BUDGET_EXCEEDED` | A budget cap that binds the key holder or the key is reached, or the request's worst case, its prompt and output cap at the model's price, does not fit what is left; a lower `max_tokens` fits more. The message names the cap, `Retry-After` names the time until a reached cap resets, and `x-should-retry: false` tells the SDKs not to retry. |
| **429** | `MODEL_API_CONCURRENCY_EXCEEDED` | The key holder, or the key, already has eight requests running. `Retry-After` asks for a two-second wait. |
| **503** | `MODEL_API_UNAVAILABLE` | Tale cannot serve the request right now, for example because the model gateway cannot serve the model. Retry shortly. |
| **400**, **413**, **422**, **429**, **503**, **529**, or **502** | `MODEL_API_UPSTREAM_ERROR` | The model vendor refused the request. The first six keep the vendor's status; any other refusal is answered as **502**. |
| **400** | `INVALID_BODY` | The body is not a request the route can relay, such as audio input or output, a role it does not relay, an image URL that is neither `data:` nor `https:`, more than eight answers (`n`), a file stored in the vendor account (`file_id`, a `file` source), a `service_tier` other than the default, or `store: true`. The message names the field, and so does `param` on the OpenAI shape. |
| **413** | `BODY_TOO_LARGE` | The body is over 32 MiB. |

## Search a project's files

Use the project search URL when results must come from one project. It searches only that project's indexed files and requires read access, including for an archived project. Hub or team documents, other projects, websites and email attachments are outside this search. Omit `corpus` or set it to `"documents"`; any other corpus or a `projectId` body field returns **400**.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/knowledge/search" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "query": "Q1 filing deadline", "limit": 10 }'
```

### Interpret search scores and failures

The body requires `query` (trimmed before it is checked) and also accepts `limit` (1–50, default 10) and `minSimilarity` (0–1). `limit` is the size of the page, not of the search: the platform fuses a wider candidate pool, checks every candidate against its live document, and only then cuts the page — so `limit: 1` returns the best readable passage (at equal `fusedScore` a passage the keyword leg ranked precedes one only the vector leg found, then the lower row identity — an exact term is stronger evidence than a nearest neighbour).

`minSimilarity` floors the dense (vector) leg only, before fusion; there is no default on this endpoint, so without it the nearest passages answer however weak, and the keyword leg is never floored (the built-in assistant's search applies the organization's configured floor instead — `minSimilarity` in its [`embedding.json`](/self-hosted/configuration/data-residency#the-organizations-embedding-model), 0.45 when unset). Hits come back in fused order, best first.

`fusedScore` is that order key and nothing more: Σ 1/(60+rank) over the legs that ranked the passage, divided by the best possible for that many legs — a rank, so the best candidate of a one-leg search scores 1.0 however weak the leg found it; comparable only within one response, never a confidence, and not stable across searches. Every candidate is checked against its live document before fusion, so a passage you cannot see never holds a rank.

What you can threshold on is `similarity` — the dense leg's cosine on the embedding model's own 0..1 scale, for the hits that leg ranked; a hit only the keyword leg found carries `similarity: null` and its `keywordScore` — keep those, an exact identifier or phrase match is stronger evidence than any cosine (in code: `hits.filter(h => h.similarity === null ? h.keywordScore !== null : h.similarity >= floor)`); a scale, not a calibrated confidence: a high similarity does not prove relevance, and an unfamiliar or misspelt token can score above a term that appears in the text, so a hit the keyword leg did not also match (`matchedLegs` without `documents:keyword`) deserves a second look before you trust it — beside `keywordScore` (the BM25 weight, unbounded, `null` when only the vector leg found it) and `matchedLegs` (`documents:keyword`, `documents:dense`, `web:keyword`, `web:dense` — which legs ranked it; `legs` is their count, 2 when the keyword and the vector leg agreed).

Each hit carries its passage, its leg `score` (the first matched leg's own number) and its `source`; `diagnostics.cached` and `diagnostics.reranked` are always `false` — Tale ships no semantic cache and no reranker, and both flags stay for compatibility; `diagnostics.legs` names every leg that ran with the admitted candidates it contributed, `0` when it ran and nothing survived (`documents:dense: 0` is a vector leg that found nothing in scope, never a missing one), and `diagnostics.dense` is `false` only when the corpus could not serve the vector leg at all, as `diagnostics.bm25` is for the keyword index; passages carry no control characters other than tab, line feed and carriage return; a passage repeated inside one document — an export of one line, a templated report — is indexed once, through its first occurrence, so a duplicate-heavy file neither crowds the vector leg nor ranks its copies one by one; a documents hit also carries `source.documentId` beside the blob `ref` the index keys it by: for a Hub hit (`source.projectId` null) it is the id `GET /api/v1/documents/{id}` takes, for a project hit the file id the project routes take (`GET /api/v1/projects/{projectId}/files/{documentId}/content`, `DELETE .../files/{documentId}`) — `/api/v1/documents/{id}` returns **404** for a project file.

A missing embedding model returns **409**, `EMBEDDING_NOT_CONFIGURED`; so does an embedding provider that refuses for account reasons — a spent balance, a spend limit, or a plan that excludes the model — as **409**, `EMBEDDING_CREDIT_EXHAUSTED`; a credential the provider rejects, or one it refuses the model, is **409**, `EMBEDDING_CREDENTIAL_REJECTED` — fix the provider settings. The same **409**, `EMBEDDING_CREDENTIAL_REJECTED`, answers when the platform has no usable credential to send at all: the provider has no default credential, or the one the embedding settings name was deleted, disabled or cannot be read; `error` names which. None of these is a rate limit: no wait lifts them, an admin has to act. Any other provider failure returns **503**, `EMBEDDING_UPSTREAM_ERROR`, with `Retry-After` — retry that one with backoff. So does a knowledge database that does not answer — the deployment's own or the one the organization brought, while it restarts or its host is down or refuses the connection — as **503**, `KNOWLEDGE_DATABASE_UNAVAILABLE`, with `Retry-After`. One that refuses its credentials or does not exist is not an outage: the search returns **500**, `INTERNAL_ERROR`, and the error is reported to whoever runs the deployment. Embedding the query is a model request the key holder pays for: a budget cap that binds the key holder, one of their teams, the searched project, the organization or the key returns **429**, `BUDGET_EXCEEDED`, before anything is searched — `data` names the cap and `Retry-After` the wait until its period resets.

To search visible non-project Hub and team documents or registered websites instead, use `POST /api/v1/knowledge/search` with `corpus` set to `"documents"`, `"web"` or `"all"` (the default). That URL excludes project files and email attachments. Both URLs find file-backed documents only — a document created with inline `content` never indexes.

## Mirror an external system into a project

The Projects group is built for an unattended worker that mirrors an external system — a CRM, a practice-management tool — into Tale: find or create the client's project, prepare its folders, upload files, verify. Every call acts as the key holder: a project that user cannot see returns as if it did not exist, and writes need an editing role (Editor or above — Member is read-only here) plus edit access on the project.

These routes, and the Tasks routes below, refuse to guess the organization: a key whose user belongs to several organizations must send `X-Organization-Slug` on every call — a request without it returns **400**. Mint machine keys for a dedicated user with exactly one membership and the question never comes up; the examples keep the header anyway — it is always membership-checked, never ignored.

### Find or create the project

A project carries its audience in `teamIds` — the teams that may see it; empty means the whole organization. Read the ids from `GET /api/v1/teams` (every team, by name, with `member: true` on the ones the key holder belongs to — a key holder who is not an organization admin may only name those), send them on `POST /api/v1/projects` or replace the whole set with `PATCH /api/v1/projects/{id} { "teamIds": [...] }` (an admin verb). A repeated id collapses to one, re-asserting the audience the project already carries is a no-op that leaves `updatedAt` alone, and an archived project refuses the change like every other write (**403**, `PROJECT_ARCHIVED`) unless the same body restores it.

`externalItemId` is your key, not Tale's — an opaque string (your CRM's record id), unique per organization, never interpreted by the platform. It is stored and compared after NFC normalization and trimming, so a key handed over in NFD by a macOS filesystem finds the project a worker created in NFC from a CSV, and a trailing newline from a shell variable never makes a second project.

One prefix is not yours to use: a key that begins with `webdav-folder:` belongs to the platform, which gives it to the projects that the automation in [Turn every folder of your NAS into a project](/platform/automations/projects-from-folders) keeps for the folders of a NAS. Creating a project and re-keying one refuse such a value with 400 `PROJECT_EXTERNAL_ITEM_ID_INVALID`, so a project made by hand never takes the place of a folder's project.

A legacy row whose key differed from another's only in normalization was released by the platform — its `externalItemId` is empty, the row that held the canonical spelling kept the key — so re-key it with `PATCH /api/v1/projects/{id}` when it is the one you meant. Look it up first; the lookup returns at most one project, and a match the key's user cannot see looks exactly like no match:

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/projects?externalItemId=crm-4711" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "projects": [] } — or [ { "id": "...", "name": "ACME Ltd", "externalItemId": "crm-4711" } ]
```

A match carries `archivedAt` when the project is archived — decide what your worker does with that case before it happens. Without `externalItemId`, the same route lists every project the key's user can see, newest first, keyset-paged like every other list — `{projects, isDone, continueCursor}`; pass `continueCursor` back as `?cursor=` until `isDone` (while more pages remain the answer also carries `cursor`, the same token under its pre-1.5 name — deprecated, read `continueCursor`; a lookup returns `isDone: true` with an empty `continueCursor`) — with archived projects left out unless you ask for them (`?archived=include`, or `?archived=only`).

Every row carries `createdAt` and `updatedAt`, so a worker can reconcile what it created:

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/projects?limit=50" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "projects": [ { "id": "...", "name": "ACME Ltd", "externalItemId": "crm-4711", "createdAt": 1774..., "updatedAt": 1774... } ], "isDone": true, "continueCursor": "" }
```

An empty lookup means create:

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ACME Ltd", "externalItemId": "crm-4711" }'
# → 201 { "project": { "id": "...", "name": "ACME Ltd", "key": "ACME", "externalItemId": "crm-4711" } }
```

`key` (the task-identifier prefix) and `description` are optional — the key derives from the name when omitted. A second create with the same `externalItemId` — the same after NFC normalization and trimming — returns **409**; the same string in another organization is fine, uniqueness is per organization. A key that is blank once trimmed returns **400**, `INVALID_BODY`.

An explicit project `key` contains 2–6 letters or digits, starting with a letter, and is normalized to uppercase; invalid keys answer **400**, without truncation. A name that yields no valid key creates a keyless project. A derived key that collides is re-derived until it is free; an explicit key that collides returns **409**, `PROJECT_KEY_TAKEN` — supply an unused one. The same `externalItemId` twice is **409**, `PROJECT_DUPLICATE_EXTERNAL_ID`.

### Create folders

Folder creation is get-or-create: the same name under the same parent — compared without regard to case, so `inbox` and `INBOX` are one folder — returns the existing folder with its stored name and `created: false` (**200**) instead of a duplicate, so a worker re-runs its setup step blindly after a crash; two workers creating the same folder at once get one folder.

A name is a name, never a path: a `/` or `\`, a control character, `.` or `..` returns **400**, `FOLDER_NAME_INVALID`, the sentence naming the rule broken and `data.issues` naming `name` — the same rule a file name follows, and like a file name the folder name is stored trimmed and NFC-normalized — and `parentId` is either a folder of this project or omitted for a root folder (a blank one returns **400**, `INVALID_BODY`). Folder names carry no platform-reserved meanings — the layout is yours:

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/folders" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "name": "2026-Q1" }'
# → 201 { "folder": { "id": "<folderId>", "name": "2026-Q1" }, "created": true }
```

`parentId` (a folder of this project) nests deeper; omit it for a root folder. A name is at most 128 characters, trimmed, and never a path — `a/b`, `.` and `..` answer **400**, `FOLDER_NAME_INVALID` — and a folder 20 levels deep takes no child (**400**, `FOLDER_DEPTH_EXCEEDED`).

The tree reads back one level at a time: `GET .../folders` lists the root folders, `GET .../folders?parentId=<folderId>` the children of one folder, and every folder carries its `parentId` (`null` at the root); `GET .../folders/{folderId}` resolves a single folder — the `folderId` every file in `GET .../files` carries — so a worker that did not build the tree can still discover it, and a path is the parent chain walked upward. A `parentId` or `folderId` that is not a folder of this project returns **404**, `FOLDER_NOT_FOUND`.

### Upload a file in two steps

Two REST calls surround one direct object-store upload: prepare the handoff, transfer the bytes, then bind them to the project. The shell example requires `jq`, an existing project folder, and a local file whose extension and MIME type are allowed. Run each command only after the previous one succeeds.

```bash
: "${TALE_URL:?Set TALE_URL to your Tale origin}"
: "${TALE_API_KEY:?Set TALE_API_KEY}"
: "${TALE_ORG_SLUG:?Set TALE_ORG_SLUG}"
: "${TALE_PROJECT_ID:?Set TALE_PROJECT_ID}"
: "${TALE_FOLDER_ID:?Set TALE_FOLDER_ID to a folder in this project}"
: "${FILE_PATH:?Set FILE_PATH to an existing local file}"
: "${FILE_MIME:?Set FILE_MIME, for example application/pdf}"

FILE_NAME=$(basename "$FILE_PATH")
FILE_SIZE=$(wc -c < "$FILE_PATH" | tr -d ' ')
UPLOAD_BODY=$(jq -n --arg name "$FILE_NAME" --arg type "$FILE_MIME" \
  --argjson size "$FILE_SIZE" '{fileName:$name,contentType:$type,size:$size}')
UPLOAD_JSON=$(curl --fail-with-body --silent --show-error \
  "$TALE_URL/api/v1/projects/$TALE_PROJECT_ID/uploads" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --header 'Content-Type: application/json' --data "$UPLOAD_BODY")
UPLOAD_ID=$(printf '%s' "$UPLOAD_JSON" | jq -er '.uploadId')
UPLOAD_URL=$(printf '%s' "$UPLOAD_JSON" | jq -er '.url')
FILE_REF=$(printf '%s' "$UPLOAD_JSON" | jq -er '.s3Ref')
printf '%s' "$UPLOAD_JSON" | jq '{uploadId,method,expiresAt,maxBytes}'
```


#### Send the bytes before binding

The returned `url` is a presigned URL for a direct `PUT` to object storage. Send no `Authorization` header: the signature already authenticates the request, and adding a second authentication method is rejected. If preparation included `contentType`, the PUT's `Content-Type` must match it exactly. Omitting `contentType` during preparation leaves no required content-type header. Use the returned `s3Ref` as `fileId` when binding the upload.

Include `fileName` during preparation, for example `"fileName": "ledger-2026-q1.pdf"`, to check the format and organization policy before requesting a signed URL. A rejected file type or a name without an extension returns **400** with `UPLOAD_POLICY_REJECTED` or `UNSUPPORTED_FILE_TYPE`. Specifying a MIME type does not replace the required extension.

`maxBytes` reports the permitted size for the declared type: at most 100 MiB (104,857,600 bytes), or a stricter organization limit. Include the optional `size` to check the planned upload before transferring it. Exceeding the platform cap returns **400** `FILE_TOO_LARGE`; exceeding organization policy or volume quota returns **400** `UPLOAD_POLICY_REJECTED`. `data.limitBytes` identifies the limit.

This pre-check avoids transferring an oversized file. Binding still checks the actual stored byte count against the current limits. It does not compare that count with the declared `size`, so understating the declaration cannot bypass the upload limit.

Transfer the bytes to the returned URL. Do not send the Tale API key to this URL: the signature already authenticates the object-store request. Wait for a successful upload before binding.

```bash
curl --fail-with-body --silent --show-error --request PUT "$UPLOAD_URL" \
  --header "Content-Type: $FILE_MIME" \
  --upload-file "$FILE_PATH"
```

```bash
BIND_BODY=$(jq -n --arg upload "$UPLOAD_ID" --arg ref "$FILE_REF" \
  --arg folder "$TALE_FOLDER_ID" --arg name "$FILE_NAME" \
  '{uploadId:$upload,fileId:$ref,folderId:$folder,fileName:$name}')
curl --fail-with-body --silent --show-error \
  "$TALE_URL/api/v1/projects/$TALE_PROJECT_ID/files" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --header 'Content-Type: application/json' --data "$BIND_BODY"
```

The binding response is `201 {file}` and includes the new document ID. Keep `file.id` for later listing, download, indexing, or deletion; it is different from `uploadId` and `s3Ref`.

#### Handle expiry, format policy, and abandoned uploads

The stored `mimeType` is resolved from the file extension, and downloads use it as `Content-Type`. A multipart media type or upload hint does not override the extension-based policy.

`uploadId` is single-use. Both it and the signed URL expire after 30 minutes; `expiresAt` is their shared deadline. After an interrupted upload, prepare a new one if that deadline has passed.

`fileName` must be a plain filename. Tale trims it and applies NFC normalization; path separators or control characters return **400**. An allowed extension is required during preparation and binding: `CON` and `attachment-4711` return `UNSUPPORTED_FILE_TYPE`, even when `contentType` is supplied.

Binding rechecks the upload policy. Supported extensions are `pdf`, `doc`, `docx`, `odt`, `ppt`, `pptx`, `xls`, `xlsx`, `csv`, `txt`, `md`, `json`, `yaml`, `yml`, `py`, `jpg`, `jpeg`, `png`, `gif`, `webp`, and `ac2` (Banana accounting ledger), subject to the organization's narrower policy. The `UNSUPPORTED_FILE_TYPE` message includes the sorted format list. Unsupported formats and excessive sizes return **400** with the relevant reason code.

If the bytes have not reached object storage, binding returns **404** `BLOB_NOT_FOUND` and leaves the upload ID usable. Complete the PUT, then bind the same upload again.

Without configured object storage, both preparation and binding return **503** `OBJECT_STORE_UNCONFIGURED`. Unbound blobs are cleaned up automatically: they become eligible 24 hours after the 30-minute upload deadline, and a later upload-preparation request in the same organization removes a batch of expired upload records and blobs. This also covers rejected bindings and clients interrupted between transfer and binding.

Until cleanup, these bytes remain in the bucket but do not appear in file lists or count against a quota.

#### Choose whether to index the file

Files that enter through this endpoint are project working material, not organization knowledge: they skip knowledge indexing by default (`skipRagIndexing` defaults to `true` on the bind; pass `false` to opt in), and they never appear under `/api/v1/documents` — that family stays the knowledge hub's surface.

A skipped file is still listed by the project's chat and reads **Not indexed** on the project's Knowledge tab: a search never finds it until it is indexed (**Index now** on its row, `POST /api/v1/projects/{id}/files/{documentId}/retry-indexing` from REST — the same core and the same 10-per-user-per-minute budget as the Hub document's retry, answering `{"status": "indexing"}` and lifting the opt-out, or `skipped` with its `reason` — or a bind with `skipRagIndexing: false`), but the assistant still reads it on request: the first `rag_fetch` on its id has Tale read the file — a PDF, Word, PowerPoint, or OpenDocument file of up to 50 MiB, a spreadsheet of up to 20 MiB, or a text file of up to 4 MiB, with at most 4 MiB of text — under the organization's secret scan and PII policy, waits up to 20 seconds for that read, and serves the checked text rather than answering that the file is unindexed.

### Verify what landed

Choose the file scope with `folderId`: omit it for all files in the project, use `folderId=root` for unfiled files at the project root, or pass a folder ID for that folder’s files. A folder outside the project returns **404**, `FOLDER_NOT_FOUND`.

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/projects/<projectId>/files?folderId=<folderId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "files": [ { "id": "...", "fileName": "ledger-2026-q1.pdf", "folderId": "<folderId>", "mimeType": "application/pdf", "size": 48213, "indexing": { "status": "skipped" }, "createdAt": 1774... } ], "isDone": true, "continueCursor": "" }
```

Each row carries the landed `size` and the file's `indexing` state in the vocabulary `GET /api/v1/documents` speaks: a file bound with the default `skipRagIndexing: true` reads `skipped`, and project search does not find it until it is indexed — `POST .../files/{documentId}/retry-indexing`, then poll the single-file read until indexing settles. The listing returns `{files, isDone, continueCursor}`: while `isDone` is `false`, pass `continueCursor` back as `?cursor=` unchanged (it is an opaque signed token) and cap the page with `?limit=` (max 100); while more pages remain the answer also carries `cursor`, the same token under its pre-1.5 name — deprecated, read `continueCursor`.

To monitor one file, read `GET /api/v1/projects/{id}/files/{documentId}`. It returns `{file}` with `id`, `fileName`, `folderId`, `mimeType`, `createdAt`, and `size` in bytes (`null` when unknown), plus indexing state when available. Send its `ETag` as `If-None-Match` for `304` while unchanged; after `POST .../retry-indexing`, poll this row until indexing settles. You do not need to rescan the file list. Missing, trashed, non-file, or out-of-project records return the opaque `404 FILE_NOT_FOUND`.

```bash
curl --fail-with-body --compressed "$TALE_URL/api/v1/projects/<projectId>/files/<documentId>" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG"
```

### Delete what you no longer need

Nothing this endpoint creates has to stay forever. A file goes with `DELETE .../files/{documentId}` — permanently: its document row, its search-corpus rows and its blob are purged through the same lane every hard delete uses, so the answer is **204** or a refusal, never a silent no-op:

```bash
curl -sS --compressed -X DELETE "https://your-host.example.com/api/v1/projects/<projectId>/files/<documentId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 204
```

A folder goes with `DELETE .../folders/{folderId}`, and everything beneath it goes too — every file in it and in its subfolders is purged first (their corpus rows released at once, so project search stops matching them), then the subtree. A protected controlled record or a legal hold anywhere beneath refuses the whole delete with **409** before anything is removed; a purge the object store could not finish returns **503**, `PURGE_INCOMPLETE`, with nothing removed — retry it. Both deletes need edit access to an active project; a file or folder of another project, or one already gone, returns **404** (`FILE_NOT_FOUND`, `FOLDER_NOT_FOUND`).

#### Archive, rename, or delete the project

The project itself has a lifecycle too, for organization admins (**403**, `ROLE_FORBIDDEN`, for anyone else). `PATCH /api/v1/projects/{id}` with `{ "archived": true }` archives it — it stays readable through this endpoint, refuses every write with **403**, `PROJECT_ARCHIVED`, keeps its `externalItemId` taken, and `{ "archived": false }` restores it.

The same `PATCH` carries the identity a mirror propagates when the source record changes: `name` (trimmed, never blank), `description` (`null` clears it) and `externalItemId` (stored NFC-normalized and trimmed; `null` releases the key, another project's key returns **409**, `PROJECT_DUPLICATE_EXTERNAL_ID`, with the key in `data`) — for editors with project edit access on an active project, every field optional and at least one required. A body that restores and renames applies the restore first, one that renames and archives applies the archive last; renaming an archived project the body does not restore returns **403**, `PROJECT_ARCHIVED`.

When "ACME Ltd" becomes "ACME Group" in the CRM, `{ "name": "ACME Group" }` is the whole move — nothing under the project is touched. `DELETE /api/v1/projects/{id}` removes it and frees the key: by default a cascade — every document expires into the retention pipeline, your own chats are trashed, every task is retired and its live runs cancelled — or, with the body `{ "mode": "detach" }`, the documents and chats are released into the organization instead. The project's run history goes with it either way, finished runs included — unlike an automation delete, which keeps its runs.

Agents and folders go with the project either way, and a cascade draws on the same per-user budget the app's delete does (5 per minute):

```bash
curl -sS --compressed -X DELETE "https://your-host.example.com/api/v1/projects/<projectId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 204
```

The delete is refused with **409**, before anything is written, while an automation is installed in the project — `PROJECT_HAS_BOUND_AUTOMATIONS`, with `data.automations` naming them; uninstall each via `DELETE /projects/{id}/automations/{name}` first — while a cascade would destroy a controlled record that is in review, approved or retains an approved version (`PROJECT_HAS_PROTECTED_RECORDS`, `data.documents` naming them), or while a legal hold covers one of its documents (`PROJECT_LEGAL_HOLD`).

## Materialize a task, then run it

The Tasks group turns an external item into a task on a project's board, starts a deployed workflow on it and reports back. A project-bound automation must be installed in this project first. Installing is idempotent: **201** on the first call, **200** when the binding exists. It requires the developer capability and edit access to an active project. Bind ahead of time if the worker's user lacks those permissions:

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/automations/vat-return" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{}'
# → 201 { "name": "vat-return", "added": true }
```

`GET /api/v1/projects/{id}/automations` lists the automations installed in that project. An automation without any project bindings can also run in an accessible project when the caller has the required edit permissions, but it is not part of that installed list. `DELETE /api/v1/projects/{id}/automations/{name}` uninstalls one again — **204**, or **404** `AUTOMATION_NOT_INSTALLED` when it was not installed there — under the same developer capability and edit access.

### Create or update the mirrored task

Task creation is idempotent per `(projectId, externalSystem, externalId)`: the first call creates (**201**, `created: true`) a task in `backlog` — the mirror's intake column, where the app's own Create task defaults to To do — and a repeat returns with the same task (**200**, `created: false`). Both keys are stored and compared after NFC normalization and trimming — the same rule as a project's `externalItemId` — so a padded or differently normalized repeat is still the same task, and a key that is blank once trimmed returns **400**. Take `projectId` from the URL; sending it in the body returns **400**. Every key holder who can read an active project may create a task, Members included (contract 3.6.0). A repeat changes the task it names, so it needs the right to change that task: an Editor or higher, or the member who created the task or is its person assignee. Anyone else gets **403**, `RBAC_FORBIDDEN`, and nothing is written.

For `externalSystem: "github"`, `"github-security"`, `"forgejo"` or `"glitchtip"` (the trackers the issue sync reads; the last three from contract 3.46.0), `externalState` never changes the Tale task's status. New tasks enter `backlog`; closing, resolving or reopening the upstream issue leaves local progress unchanged. The issue import automations display source status separately on the task.

For other source systems, `externalState` mirrors the source item's lifecycle: `closed` parks the task at `in_review` for a person to complete (only the workflow engine itself lands a close at `done`), and `open` reopens a task the mirror closed — one it parked at `in_review`, or a `done` one — back to `backlog`; a park a person or an agent made is theirs, `open` leaves it, and any move through the board ends the mirror's claim on a park it made. A cancelled task stays cancelled either way. A pending review owned by an agent keeps its status and reviewer. A custom-source sync records an upstream close or reopen separately, without approving or withdrawing that review. Once a task uses the validated source-status route below, subsequent intake refreshes preserve its status and archival instead of applying these open/closed rules.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/tasks" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "externalSystem": "crm", "externalId": "case-991", "title": "Prepare the Q1 filing" }'
# → 201 { "task": { "id": "<taskId>", "created": true } }
```

Repeating an active task’s external reference updates its title and description; omitting `description` clears it. Labels change only when supplied. An archived task stays unchanged. The task id stays the same, and `runWorkflowSlug` does not start another run on that repeat. Keep the repeated payload stable when retrying after a lost response.

### Bind a setup folder and choose automation ownership

`description`, `labels`, `externalUrl`, and `setupFolderName` are optional. `title` takes up to 200 UTF-16 code units (most emoji count as 2) and `description` up to 20,000; `labels` takes up to 50 names of up to 50 code units each. `externalUrl` must be an absolute `http(s)` URL. A value past its limit, or another scheme, returns **400** rather than a silently altered task. `setupFolderName` binds the task to one of the project's root folders by name — matched without regard to case — and stores that folder's id as the task's `externalUrl`: the Setup-folder binding a folder-driven automation reads off its task input, resolved again on every repeat.

A name no root folder of the project carries returns **400**, `SETUP_FOLDER_MISSING`, and nothing is created; sent beside `externalUrl`, it returns **400**, `INVALID_BODY`. Labels keep their spelling: a name is trimmed and NFC-normalized, matched against the project's catalog without regard to case, created with the spelling you sent when it is new, and read back as stored in the order you sent — so `["Bug", "P1"]` reads back as `["Bug", "P1"]`, while `["bug"]` on a project that already has `Bug` wears that existing label (two names differing only in case are one label, never two). Only an Editor or higher on the project creates labels this way; any other key holder names labels the catalog already has, and a new name returns **400**, `TASK_LABEL_UNKNOWN`, with nothing written.

Send `automationSlug` when the task belongs to an automation: it becomes the assignee, and the task modal's work panel — the Start button, run progress, and the operator questions a run asks — keys on that ownership (a later re-pick fills a missing attribution, but never overwrites an assignee). `runWorkflowSlug` starts a deployed workflow on a newly created task in the same call — the run starts inline, so the response carries its `runId` (the run id to poll; `executionId` repeats it and is deprecated), or `runId: null` if the slug has no deployed version or starting fails after the task is committed. A null run ID does not undo the saved task; inspect and correct the workflow, then use the explicit start route.

Start explicitly instead when you want to name the workflow in a separate call. The owning `automationSlug` must name an automation that exists — **404**, `AUTOMATION_NOT_FOUND`, otherwise — with a deployed version: one that is saved but not deployed returns **409**, `AUTOMATION_NOT_DEPLOYED`. A workflow bound to other projects returns **403**.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>/start" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "workflowSlug": "vat-return" }'
# → 200 { "started": true, "runId": "<runId>", "executionId": "<runId>" }
```

### Check whether a task run started

Starting requires the right to change the task — an Editor or higher, or the member who created it or is its person assignee (**403**, `RBAC_FORBIDDEN`, otherwise) — in an active project, and an active task — an archived task returns **403**, `TASK_ARCHIVED` (the task read carries `archivedAt` while it is; `PATCH …/tasks/{taskId}` with `{ "archived": false }` restores it — see below). It wraps the task as `{task: ...}` and needs no additional developer capability; the run log attributes the start to your key. Poll `GET /api/v1/projects/{id}/runs/{runId}` with the `runId` (`executionId` carries the same value and is deprecated).

The answer is **200** whether or not a run started, so branch on `started`, never on the status alone: with `started: false`, `reason: "already_running"` carries the in-flight run's `runId` — a task holds at most one live run, whichever automation started it, so that run may belong to another automation (its `name` says which); poll that run. A workflow bound to other projects returns **403**, `AUTOMATION_PROJECT_FORBIDDEN`. The `workflowSlug` names the automation as `GET /api/v1/automations` lists it — the `/` form (`billing/dunning`), never the `__` spelling the URL path takes — and must name one that exists — **404**, `AUTOMATION_NOT_FOUND`, otherwise — with a deployed version: one that is saved but not deployed returns **409**, `AUTOMATION_NOT_DEPLOYED` — the same two refusals the intake gives an `automationSlug`, judged before the execute budget is charged; `reason: "not_started"` is left for the one residual case, a deployment withdrawn between that check and the start.

A task with an active project-agent run refuses a workflow start with **409** `TASK_HAS_LIVE_RUN`. Wait for the agent to finish or cancel its run before starting the workflow. The same rule prevents an agent from starting while a workflow holds the task.

New work also returns **403** `TASK_AUTOMATION_DISABLED` when an administrator has turned off task automation, or **409** `TASK_AUTOMATION_UNAVAILABLE` when its policy cannot be read. Ask an administrator to enable task automation or restore the policy. Existing runs can finish, and comments are still saved.

Concurrent starts for the same task share the one in-flight run, whichever automation they name, including requests that arrive together. This is not `Idempotency-Key` support for task starts: once that run finishes, another start can create another run. Save the returned `runId` and inspect it before retrying an uncertain start.

### Synchronize validated source status

From contract 3.16.0, a custom source that validates its own business transitions can mirror all six Tale columns, including source-approved completion. First create the keyed task through intake. The projection requires its exact `externalSystem` and `externalId`, an active project, and the existing right to change the task. GitHub, GitHub security alerts, Forgejo, GlitchTip and tasks carrying an external issue snapshot cannot use this route (`TASK_EXTERNAL_REF_INVALID`).

Read `GET /api/v1/projects/{id}/tasks/{taskId}/status` before validating a board change. The response carries `task`, opaque `revision`, `statusChangedAt`, the current status `change`, and the last accepted `externalStatus` receipt. A later archive or restore advances `revision` while preserving the actual status actor in `change`. `change.origin` distinguishes `native` from `external`. A native person's `actor.userId` identifies the recorded actor; `actor.email` is present only while that person is a verified, active organization member. Check `actor.type`, `emailVerified` and `activeMember` before relaying an intent to the source. A missing or untrusted identity must not become the worker's identity.

After the source accepts or refuses the proposed business transition, project its accepted state with `PUT /api/v1/projects/{id}/tasks/{taskId}/external-status`. Replace `<observed-revision>` with the revision you validated and use your source's revision and lifecycle timestamp:

```bash
curl -sS --compressed -X PUT "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>/external-status" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "externalSystem": "quality-service", "externalId": "ticket:7", "expectedRevision": "<observed-revision>", "sourceRevision": "accepted:2", "sourceStatusAt": 1791229200000, "status": "done", "archived": false }'
# → 200, the updated status snapshot
```

`status` is `backlog`, `todo`, `in_progress`, `in_review`, `done` or `cancelled`. `archived` is optional; omission preserves current archival. Status and archival change atomically, even for an already archived task, while assignee, comments and other fields stay intact. Tale records the source decision as external evidence attributed to the key holder. It does not record a Tale human approval, start an agent, open a second review or create a local repeat copy. Leaving a pending human review withdraws it; a captured agent review refuses with **409** `TASK_AGENT_REVIEW_REQUIRED` until its native owner resolves or explicitly transfers it. Open subtasks still refuse terminal status with `TASK_HAS_OPEN_SUBTASKS`.

`revision` changes for lifecycle writes, not ordinary title, label or comment refreshes. A mismatched `expectedRevision` returns **409** `TASK_STATUS_CONFLICT`: reread and validate the newer intent before retrying. `sourceStatusAt` must increase for each source status or archival change, including returns to a previous state. Older observations, or conflicting state at the same timestamp, return **409** `TASK_EXTERNAL_STATUS_STALE`. A content-only `sourceRevision` may refresh at the same timestamp when status and archival match. An identical lost-response retry is a no-op only while that accepted projection is still the latest lifecycle revision. Persist receipts and periodically compare both sides so restarts, missed events and refused moves can be reconciled; explain a refusal to the user and project the source's accepted state using the fresh revision.

The accepted projection may also publish `workflow: { actions: [...] }`. Each action has an `id`, `title`, target Tale `status`, optional `description`/`i18n`, and `fields` using the maintained settings form shape (`key`, `label`, `type`, `required`, `default`, `pattern`, `options`, help and localized text). Types are `text`, `number`, `boolean` and `select`; text can declare `multiline: true`. The declaration is bound to the accepted `sourceRevision`. Limits are 16 actions, 30 fields per action, 1,000 select options, 4,000 characters per text/default, and 256 KiB per workflow. Use safe field patterns to enforce the source's narrower wire limits before a request is captured. Omission preserves the prior form; an empty actions array removes available actions.

The native task details render these actions, including same-column verification and guarded closure or reopening with required notes. A verified active member submits through session-only `POST /api/app/tasks/{taskId}/external-status-request?orgId={organizationId}` with `{requestId, expectedRevision, expectedSourceRevision, actionId, values}`. `requestId` is a fresh UUID and `values` is a declared string map; Tale validates required fields, patterns and choices and converts number/boolean values. The session supplies the actual person; neither API keys nor body actor claims can submit. This records immutable intent and advances `revision` without changing the column. One request may await validation; an identical retry keeps its id and body, while a different body under that id conflicts.

The `/status` snapshot includes `workflow` and its newest `request`: immutable `id`, `revision`, captured `statusChangeId`, `actionId`, target `status`, typed `input` including `move`, original `sourceRevision`/`sourceStatusAt`, verified current actor metadata, and a durable `decision` or `null`. Validate every source rule and the original source version using that actor and complete input. Compare `change.id` with `request.statusChangeId` to distinguish a newer independent column move from an earlier move superseded by the form; archival changes advance native CAS without changing status provenance. Persist the source decision under `request.id` before replying, so a lost response cannot execute it again. Then project current accepted state under fresh native CAS with paired `requestId` and `decision: {accepted, reason?}`. Refusals require a visible reason; an already settled decision cannot be contradicted. A truthful older acknowledgement may settle its own history after newer intent is reconciled, but never replaces the newest visible request. Pending and decided requests survive restarts and reloads.

### Archive or restore a task

`PATCH /api/v1/projects/{id}/tasks/{taskId}` with `{ "archived": true }` archives the task — the board's own archive: it stays readable here and refuses comments and starts with **403**, `TASK_ARCHIVED` — and `{ "archived": false }` restores it. Both are idempotent, so a mirror that supersedes a task (a re-delivery that opened a new one, a source record that was cancelled) retires the old task without reading it first. It needs an **active** project and the right to change the task, as an Editor or higher or as the member who created it or is its person assignee (**403**, `PROJECT_ARCHIVED` or `RBAC_FORBIDDEN`); the task itself may be archived, which is what the restore is for. The body takes exactly `archived`; title, description and labels travel through the intake's repeat. The answer is the task as it now stands.

```bash
curl -sS --compressed -X PATCH "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "archived": true }'
# → 200 { "task": { "id": "<taskId>", "status": "in_progress", "archivedAt": 1789921403000, ... } }
```

### Comment and read task state

Report back and read state — the comment posts as the key holder, indistinguishable from the same person commenting in the app, @mentions included. Project readers, including Members, may comment on an active task in an active project; an archived task refuses the comment with **403**, `TASK_ARCHIVED`, the way an archived project does with `PROJECT_ARCHIVED`. Reading a task or its comments is also allowed after archival. Every task URL is judged left to right: a project that is missing or invisible returns **404**, `PROJECT_NOT_FOUND`, and only a task that is missing or belongs to another project returns `TASK_NOT_FOUND`.

```bash
curl -sS --compressed -X POST "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>/comments" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -H "Content-Type: application/json" \
  -d '{ "body": "Filed. Confirmation 2026-8842." }'
# → 201 { "comment": { "id": "..." } }

curl -sS --compressed "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "task": { "id": "<taskId>", "title": "...", "status": "in_progress", "externalId": "case-991", "labels": [], "dueDate": 1790719200000, "repeat": null, ... } }
```

A task read also carries its schedule, which is read-only on this API. `startDate` and `dueDate` are epoch milliseconds and appear only when set. When you choose these dates in the app, it writes the midnight that starts the chosen calendar day in your browser’s time zone. `repeat` is always present: `null` when the task doesn't repeat, otherwise a `TaskRepeat` such as `{ "frequency": "weekly", "interval": 2, "weekdays": [2, 4], "timezone": "Europe/Zurich", "createOn": "dueDate" }`. `frequency` is `daily`, `weekly`, `monthly` or `yearly`, and `interval` runs from 1 to 99; `weekly` lists `weekdays` from 0 (Sunday) to 6 (Saturday), `monthly` takes a `monthDay`, and `yearly` a `month` and a `monthDay`. `createOn` appears, as `"dueDate"`, only when the next task is also created at the start of the due date; without it, the next task comes when this one is done or cancelled. When a repeating task closes, in the app or through an approved review here, or its due date begins under `createOn: "dueDate"`, its next task is created in `todo`, and `repeatNextTaskId` names it from then on. Deleting that next task removes `repeatNextTaskId`, but this task still never creates another one (contract 3.3.0).

### Read comments and download deliverables

A comment's canonical `body` is trimmed and takes 1 to 10,000 UTF-16 code units (most emoji count as 2). Comment writes also accept an optional `bodyByLocale`, which comment reads return when present. Supply equivalent nonblank translations for `en`, `de` and `fr`; additional language or language-region keys such as `nl`, `it` and `de-CH` are allowed. Each value is trimmed and held to the same limit, with at most 16 locales per comment. Render the reader's exact locale, then its base language, then `en`, then `body`. Attribution remains the key holder's. A plain-text edit in Tale clears the old translations so they cannot hide the edit.

A mention is stored as a Markdown link that names whom it mentions: `[@Ada Lovelace](mention:user/<userId>)`, or `agent/` with a project agent's ID, or `automation/` with an automation's store name. When you post `@` followed by an agent's `handle`, a member's email name, an automation's store name or an ID, Tale stores that link, and the mention keeps working after a rename. Text written before contract 3.24.0 keeps naming the agents it named: an agent still answers to its name as it was then, in lowercase with dots for spaces or without spaces. The text in brackets is the name when the comment was saved; `bodyText` returns the comment with each mention as `@` and the current name, so match words against `bodyText` and show `body`. A mention of someone who cannot open the task, of an agent of another project or of anyone outside the organization is stored as plain text and notifies nobody, and inside code a mention is plain text. Task reads return `description` in the same stored form, with `descriptionText` beside it. The task intake stores its description's mentions the same way and notifies nobody; a task whose `externalSystem` is `github`, `github-security`, `forgejo` or `glitchtip` keeps that tracker's `@names` as written (contract 3.24.0).

Task and workflow agents receive instructions to preserve the language established by the task title and description, falling back to the organization's default agent language. Generated title-template words, quarter identifiers, source-document languages and the run starter's UI locale do not establish the task language. The same policy applies to operator questions, resumed turns and related task creation. This is model guidance; localized progress snapshots let clients select a translation independently of the canonical task language.

Read the run output and task comments to collect the automation's results. Whether it also creates files, and where it stores them, depends on the workflow; starting a task does not by itself put files in the example quarter folder.

Comments arrive in pages, newest page first and chronological within each page. `limit` defaults to 200 and allows at most 500. While `isDone` is `false`, pass `continueCursor` unchanged as `cursor` to read older comments. It is an opaque signed token, not a page number.

The content endpoint streams the bytes itself (**200**, no redirect to follow), named by an RFC 6266 `Content-Disposition`, so a plain `curl -o` lands the file and `--fail-with-body` turns a refusal into a non-zero exit instead of a file full of JSON.

`Range` is honoured: a single byte range (`bytes=0-1023`, `bytes=1024-`, `bytes=-512`) returns **206** with `Content-Range`; a range starting at or past the end of the file — what `curl -C -` sends once the local copy is complete — returns **416** with an empty body and `Content-Range: bytes */<size>` naming the size, so a resuming worker learns it is done; several ranges or a `Range` the server cannot read are ignored and the whole file returns **200**.

A `HEAD` returns the same headers a `GET` carries — `Content-Length`, `Content-Type`, `ETag`, `Last-Modified`, `Accept-Ranges` — without the bytes and ignores `Range`, so a poller checks for a new version with `curl -I` (not `curl -X HEAD`, which waits for a body) and sends the `ETag` back as `If-None-Match` to get **304** while nothing changed:

```bash
curl -sS --compressed "https://your-host.example.com/api/v1/projects/<projectId>/tasks/<taskId>/comments?limit=100" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>"
# → 200 { "comments": [ { "id": "...", "authorType": "agent", "body": "Return prepared — key figures…", ... } ], "isDone": false, "continueCursor": "<opaque token>" }

curl -sS --compressed --fail-with-body "https://your-host.example.com/api/v1/projects/<projectId>/files/<documentId>/content" \
  -H "Authorization: Bearer $TALE_API_KEY" \
  -H "X-Organization-Slug: <org-slug>" \
  -o report.md
# → the file bytes (Content-Disposition carries the filename)
```

## Error model

API refusals normally use a flat JSON envelope. A conditional `304`, a `HEAD` response, or a refusal from an intermediary can have no JSON body:

```json
{ "error": "Automation not found", "code": "AUTOMATION_NOT_FOUND" }
```

The [compatible model endpoints](#model-endpoints) are the exception: under `/api/v1/openai` and `/api/v1/anthropic`, every refusal, the authentication and rate-limit ones included, takes the OpenAI or Anthropic error shape and carries the same `code` there.

`error` is a sentence for humans; `code` is the stable value to branch on — every refusal the API itself makes carries one, and the OpenAPI document lists the full set as the `Error.code` enum. The set is additive: a new code is a minor change, so treat a value you do not know as a generic refusal of the status you got. Some refusals add `data` — `issues` for a refused body, `retryAfterMs` for a rate limit, `providers` for an ambiguous model. Branch on the code where one is named below, on the status otherwise:

Read the exact error enum without a key:

```bash
curl --fail --silent --show-error "$TALE_URL/openapi.json" \
  | jq -r '.components.schemas.Error.properties.code.enum[]'
```

**400: correct the request before retrying.** Invalid bodies return `INVALID_BODY` with `data.issues`. Each issue has a field path, such as `price` or `contacts.2.email`, and a short message suitable for display: `is required`, `must be a string`, `must not be blank`, `must be at most 200 UTF-16 code units`, or `must be one of "a", "b"`. Unknown keys are reported under their own names. Branch on `code`, not this human-readable wording.

Body validation rejects missing required values, incorrect types, unknown keys, malformed JSON, invalid UTF-8, NUL characters, unpaired UTF-16 surrogates, integers beyond 2^53 − 1, and numbers outside the field's permitted range. A search `limit` in the JSON body is rejected when out of range; it is not clamped. The API reads JSON regardless of `Content-Type` and does not return 415 for these bodies.

| Other 400 code | Meaning and recovery |
| --- | --- |
| `INVALID_CURSOR` | The token did not come from this list. Restart pagination without it. |
| `INVALID_LIMIT` | A query `limit` is not an integer. Valid integers outside the range are clamped instead. |
| `INVALID_QUERY` | Another query parameter is invalid. Query failures name the parameter in `data.issues`; none silently restart at page one. |
| `AUTOMATION_INPUT_INVALID` | Correct the input against the automation's `inputs` schema using `data.issues`. |
| `AUTOMATION_TRIGGER_INVALID` | Correct a trigger that cannot fire, including an impossible date such as `0 0 30 2 *`. |
| `CONTACT_IDENTITY_REQUIRED` | Preserve at least one contact identity field. |
| `DOCUMENT_RECORD_FROZEN`, `DOCUMENT_RECORD_REPLACEMENT_REQUIRED` | Follow the controlled-record replacement workflow instead of editing protected content directly. |
| `ORG_SLUG_REQUIRED` | Supply the organization for a key holder with multiple memberships. |
| `INVALID_HEADER` | Use 1–255 printable ASCII characters after trimming for `Idempotency-Key`; `data.issues` names the header. |
| `INVALID_URL` | Remove NUL bytes (`%00`) from the path or query. This check runs before routing and authentication. |
| `BODY_CHUNK_MALFORMED` | Correct malformed HTTP/1.1 chunk framing in the client or intermediary. The edge supplies its own `requestId` and no contract version. |
| `BODY_LENGTH_MISMATCH` | Under HTTP/2, the body ended before its declared `Content-Length`. The edge response has a fresh `requestId` and no `X-Tale-Api-Version`. |

- **401** — missing or invalid API key (`UNAUTHORIZED`), with a `WWW-Authenticate: Bearer` challenge.
- **403** — the holder lacks the required role (`ROLE_FORBIDDEN`, `KNOWLEDGE_ENTRY_FORBIDDEN`) or project edit access, may not change another member's task (`RBAC_FORBIDDEN`), a document's or project's `teamIds` names a team the holder is not in (`TEAM_ACCESS_DENIED`), a skill save would share with the whole organization while the organization reserves that (`SKILL_PUBLISH_FORBIDDEN`), the project or task is archived for a requested mutation (`PROJECT_ARCHIVED`, `TASK_ARCHIVED` — a project's `teamIds` included), an automation cannot run in this project, or `X-Organization-Slug` names an organization the key holder is no member of (`ORG_FORBIDDEN`).
- **404** — the resource is absent, invisible to the holder, owned by another thread user, or belongs to a different project than the URL names; each family names its own code (`PROJECT_NOT_FOUND`, `DOCUMENT_NOT_FOUND`, `THREAD_NOT_FOUND`, …), an `X-Organization-Slug` that names no organization returns `ORG_SLUG_INVALID`, and an unknown route returns `NOT_FOUND` — once the key is checked: keyless, the endpoint's **401** comes first, so a path this endpoint never served (`/api/v1/openapi.json`, say) returns **401** without a key and **404** with one; the document itself lives at `/openapi.json`, outside the endpoint and keyless.
- **405** — the route exists, but not for that verb (`METHOD_NOT_ALLOWED`); `Allow` lists the verbs it serves.
- **409** — the state refuses the action: no deployed version, a bound automation called without a project URL, a run still in flight on delete (`RUN_ACTIVE`), an `Idempotency-Key` reused with a different body (`IDEMPOTENCY_KEY_REUSED`), an archived thread or a turn already running, a duplicate — a contact's `email` or `externalId` (`CONTACT_DUPLICATE_EMAIL`, `CONTACT_DUPLICATE_EXTERNAL_ID`), a product's `name` or `externalId` (`DUPLICATE_PRODUCT_NAME`, `DUPLICATE_PRODUCT_EXTERNAL_ID`), a knowledge entry's topic (`KNOWLEDGE_ENTRY_DUPLICATE`), a project's `externalItemId` (`PROJECT_DUPLICATE_EXTERNAL_ID`) —, a superseded knowledge entry (`KNOWLEDGE_ENTRY_SUPERSEDED`), a stale `expectedUpdatedAt` (`CONTACT_STALE`, `PRODUCT_STALE`, `DOCUMENT_STALE`), a document that backs an active knowledge entry (`DOCUMENT_HAS_KNOWLEDGE_ENTRY` — delete or update the entry instead), a delivery retry on one that is not dead-lettered (`DELIVERY_RETRY_UNAVAILABLE`), a newer conversation content snapshot bound to a trashed contact (`CONVERSATION_CONTACT_TRASHED`), or search without an embedding model.
- **412** — a precondition failed and nothing was written: `If-Match` on a skill whose `SKILL.md` changed since you read it, or with nothing stored (`SKILL_STALE` — `data.etag` names the current tag, `null` when nothing is stored); `If-None-Match: *` on a skill slug that already has a bundle (`SKILL_EXISTS`); a document `If-Match` that no longer matches its read representation (`PRECONDITION_FAILED`, with the current tag in `data.etag`).
- **413** — the body is too large (`BODY_TOO_LARGE`; the sentence names the cap): every JSON body at its cap (1 MiB unless the operation says otherwise — the caps are listed above), the webhook trigger at its 256 KiB (262,144 bytes) cap. An uploaded file that breaks the size or type policy is refused at the bind with **400** and a reason code instead.
- **422** — a skill bundle the file layer cannot read — a planted symlink, a file over the 4 MiB staging cap, a `SKILL.md` that does not parse (`SKILL_MALFORMED`): answered by the reads and, on `PUT`, only for the bundle already stored under the slug — the body you send is validated as **400** (`INVALID_BODY`, `INVALID_SKILL`), so a JSON body alone never provokes it.
- **429** — rate limit exceeded (`RATE_LIMITED`). `error` describes the wait; `requestId` identifies the request. Wait for `Retry-After` in whole seconds or `data.retryAfterMs` in milliseconds before retrying. See [Rate limits](/develop/rate-limits).

| Status | Meaning and recovery |
| --- | --- |
| **414** | the request URL (path and query) exceeds 32 KiB (`URI_TOO_LONG`); the envelope carries a `requestId`. |
| **408** | the request did not finish arriving within 15 minutes, headers and body together (`REQUEST_TIMEOUT`); the envelope carries a fresh `requestId` (the timed-out request never got one of its own) and the connection is closed — retry on a faster link or in smaller pieces. |
| **431** | the request headers as a whole exceed the edge's 64 KiB budget; answered without the envelope and with no `X-Request-Id` (the edge's parser writes it before any route runs) on HTTP/1.1 (which lets a few KiB of slack through first — a URL or header just past the budget still reaches the platform and is judged by its rules, a 66 KiB URL answering **414**), and on HTTP/2, where the budget is exact, by closing the connection. |
| **500** | internal error (`INTERNAL_ERROR`); the envelope carries a `requestId` to quote when you report it. |
| **503** | a dependency the request needed is down: the platform's database, while it restarts or cannot be reached (`DATABASE_UNAVAILABLE`, with `Retry-After` and a `requestId` — on any operation and the webhook trigger, the key check included, so a working key is never refused with **401** meanwhile), a knowledge database — the deployment's own or the one the organization brought — while it restarts or cannot be reached (`KNOWLEDGE_DATABASE_UNAVAILABLE`, with `Retry-After` and a `requestId`, on an operation that reaches the knowledge base, such as a search), the embedding provider (`EMBEDDING_UPSTREAM_ERROR`, with `Retry-After`), the object store behind a file download (`OBJECT_STORE_UNAVAILABLE`, with `Retry-After`) or a deployment without one (`OBJECT_STORE_UNCONFIGURED`), a document purge that could not finish (`PURGE_INCOMPLETE`), the people, agents and automations a comment or a new task's description mentions (`MENTION_DIRECTORY_UNAVAILABLE` — nothing is posted or created), or an object store that accepted a knowledge-entry write and never answered it within 30 seconds (`KNOWLEDGE_ENTRY_STORE_TIMEOUT` — nothing is written), or a write that kept conflicting with concurrent writes after the platform reran it (`HTTP_ERROR`, with `Retry-After` — nothing is applied) — retry with backoff. |
| **502**, **503**, **504** | answered at the edge while the platform restarts or cannot be reached (`UPSTREAM_UNAVAILABLE`, with `Retry-After`, a fresh `requestId` and no `X-Tale-Api-Version`), on every machine endpoint — `/api/*`, `/events`, `/status.json`, `/openapi.json`, `/.well-known/*`; a browser navigation gets the maintenance page instead — retry with backoff. |

Unbinding a trigger from an existing automation (`DELETE .../triggers`) returns **204** whether or not a trigger was bound; an unknown automation returns **404**. Deleting a resource returns **404** when it is absent, including a contact already moved to trash, a product already deleted or a knowledge entry already deleted. A contact's `DELETE` is a move to the trash (`POST /api/v1/contacts/{id}/restore` brings it back); a product's `DELETE` is permanent — products have no trash and no restore, and the name and `externalId` are free for a new product at once, which is a new row with a new id. It takes the product's uploaded image with it (as does a `PATCH` that replaces or removes `imageUrl`) unless another product still shows the same upload; under an active legal hold — the organization's, or a custodian hold on the image's uploader — the delete is refused with **409**, `LEGAL_HOLD_ACTIVE`, and a patch keeps the superseded image. Deleting an active knowledge entry retires every version of its topic and moves the Hub document behind it to the trash — and drops that document's passages from the search corpus at once; deleting that document directly is refused.

Cancelling an unknown run also returns **404**; `{cancelled: false}` means the run exists but has already finished; the accompanying `status` identifies its terminal state.

## Versioning

Three numbers describe a running instance, and they mean different things. The build (`GET /api/health` returns it) is the deployment's release. The REST prefix, `/api/v1/`, is the compatibility line: a route under it is served until a `/api/v2/` exists and the retirement of `/api/v1/` has been announced in the release notes at least two minor releases ahead, with `Deprecation` and `Sunset` headers on the retiring routes in the meantime.

The contract's own version is `info.version` in the OpenAPI document at `/openapi.json` — semver for the wire: a minor bump for an additive change (a new operation, field, header or error code), a major one for a removal or a changed meaning — and every response names the version the instance implements in `X-Tale-Api-Version`, so a client that pins to a version can tell when the instance moved. The document describes the routes and request and response schemas served by the running instance, with `servers` set to that instance; `/docs` renders it.

Use it as the contract for your client, and read each release's notes under **API contract changes** — every wire change to this surface is listed there with the old and the new behaviour ([release notes format](/self-hosted/operate/release-notes/format)). Published notes are available on [GitHub Releases](https://github.com/tale-project/tale/releases).

A few endpoints live outside that document on purpose: `GET /api/health` is the unauthenticated liveness probe (`{"status":"ok","version":"<build>"}`), `GET /status` and `/status.json` the deployment's own [status page](/develop/status-page), `/openapi.json` and `/docs` the contract itself; the [WebDAV](/develop/webdav-api) and OpenID Connect surfaces (above) speak their own protocols.

## Where this fits

This page is the REST half of the outside surface. The [MCP endpoint](/develop/mcp-endpoint) exposes the same platform to MCP clients — automation authoring lives there, not in REST. The [Webhooks page](/develop/webhooks) covers the inbound trigger that starts runs without a key. If you are building inside the product — project agents, automations — the [Platform tab](/platform) is your day-to-day; this page is for outside. To bring Tale into opencode, Claude Code, or a shell script, as their model provider through the [compatible model endpoints](#model-endpoints) or as a source of knowledge and tools, read [Use Tale from your editor or a script](/develop/use-tale-from-your-editor).
