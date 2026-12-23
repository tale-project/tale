// @vitest-environment node

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SKILL_BUNDLE_REFUSAL_CODES } from '../core/skills/bundle_zip.ts';
import { SKILL_ERROR_STATUS } from '../domains/skills/errors.ts';
import { REST_ERROR_CODES, isRestErrorCode } from './error-codes.ts';

const here = new URL('.', import.meta.url).pathname;

/** The door's handler sources — never its tests or its real-Postgres
 * check scripts, which carry codes of their own to compare against. */
function handlerSources(): string[] {
  return readdirSync(here)
    .filter(
      (name) =>
        name.endsWith('.ts') &&
        !name.endsWith('.test.ts') &&
        !name.endsWith('-check.ts'),
    )
    .map((name) => readFileSync(join(here, name), 'utf8'));
}

/** Every code literal a handler answers: `code: 'X'` in an envelope, the
 * third argument of `notFound(c, …, 'X')`, the code of a
 * `RestRefusal(…, 'X')` or `invalidQueryResponse(c, 'X', …)`. */
function literalCodes(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/code:\s*'([A-Z][A-Z0-9_]+)'/g)) {
    found.add(match[1] ?? '');
  }
  for (const match of source.matchAll(
    /(?:notFound|invalidQueryResponse|new RestRefusal)\(([^;]*?)\)/gs,
  )) {
    for (const code of (match[1] ?? '').matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)) {
      found.add(code[1] ?? '');
    }
  }
  found.delete('');
  return [...found];
}

/**
 * The domain modules a handler imports — the layers whose own error
 * classes reach the wire through `domainErrorResponse` /
 * `codedRefusalResponse`. Their `new XError('CODE', …)` literals are
 * codes the door can answer, so the registry must carry them too; the
 * runtime warn-once (`noteRestErrorCode`) only ever told an operator after
 * the fact. Modules are followed from the handlers through the backend's
 * own layers (`domains`, `core`, `auth`, `lib`), up to `IMPORT_DEPTH` hops:
 * one hop found the services the handlers name, but a service that
 * delegates to a helper (`core/knowledge_entries/helpers.ts`, thrown
 * through `domains/knowledge_entries/service.ts`) put its codes on the
 * wire unseen — `KNOWLEDGE_ENTRY_TOPIC_REQUIRED` reached a client with no
 * contract listing it, and the guard stayed green.
 */
const IMPORT_DEPTH = 2;
const BACKEND_ROOT = resolve(here, '..');

function backendLayerImports(fromFile: string, source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
    const spec = match[1] ?? '';
    const target = resolve(dirname(fromFile), spec);
    const inside = relative(BACKEND_ROOT, target);
    if (!/^(domains|core|auth|lib)(\/|$)/.test(inside)) continue;
    found.push(target.endsWith('.ts') ? target : `${target}.ts`);
  }
  return found;
}

function domainSourcesReachableFromHandlers(): {
  path: string;
  source: string;
}[] {
  const seen = new Map<string, string>();
  let frontier: string[] = [];
  for (const name of readdirSync(here)) {
    if (
      !name.endsWith('.ts') ||
      name.endsWith('.test.ts') ||
      name.endsWith('-check.ts')
    ) {
      continue;
    }
    const file = join(here, name);
    frontier.push(...backendLayerImports(file, readFileSync(file, 'utf8')));
  }
  for (let depth = 0; depth < IMPORT_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const path of frontier) {
      if (seen.has(path)) continue;
      let source: string;
      try {
        source = readFileSync(path, 'utf8');
      } catch (error) {
        // A directory import, or a module without the .ts suffix on disk —
        // nothing to scan there; the handler guard covers the door itself.
        console.warn(`[error-codes.test] skipped ${path}:`, error);
        continue;
      }
      seen.set(path, source);
      next.push(...backendLayerImports(path, source));
    }
    frontier = next;
  }
  return [...seen].map(([path, source]) => ({ path, source }));
}

/** Every SHOUTING code a domain module throws through one of its error
 * classes (`new ContactError('CONTACT_STALE', …)`), throws as a model
 * endpoint's refusal (`new ModelApiRefusal(403, 'MODEL_API_DISABLED', …)`,
 * the status first) or answers in a coded envelope. Lower-case codes are
 * the app doors' own vocabulary and are not the REST door's business. */
function domainCodes(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(
    /new [A-Z][A-Za-z]*Error\(\s*'([A-Z][A-Z0-9_]{3,})'/g,
  )) {
    found.add(match[1] ?? '');
  }
  for (const match of source.matchAll(
    /new ModelApiRefusal\(\s*\d{3},\s*'([A-Z][A-Z0-9_]{3,})'/g,
  )) {
    found.add(match[1] ?? '');
  }
  for (const match of source.matchAll(/code:\s*'([A-Z][A-Z0-9_]{3,})'/g)) {
    found.add(match[1] ?? '');
  }
  found.delete('');
  return [...found];
}

/**
 * Domain codes the REST door can never answer: thrown on paths only the
 * app doors reach (an interactive confirmation, a lane REST does not
 * mount), or already translated by the door before they surface. Listed
 * by hand so the guard stays honest — a code that becomes reachable is
 * moved into the registry, not left here.
 */
const APP_ONLY_CODES: ReadonlySet<string> = new Set<string>([
  // Saving and deploying an automation happen through MCP and the app,
  // whose envelopes are their own (answering its human asks moved onto
  // `POST …/runs/{runId}/asks/{askId}`, and its codes into the registry).
  // Managed adoption is app-only and refuses the existing tombstone too.
  'AUTOMATION_DELETED',
  'AUTOMATION_DEPLOY_REJECTED',
  'AUTOMATION_NAME_INVALID',
  'AUTOMATION_NAME_RESERVED',
  'AUTOMATION_NAME_TAKEN',
  // The editor's and a coding agent's compare-and-set: `baseVersion` on a
  // save, `expectedLatestVersion` on an MCP delete, `expectedDeployedVersion`
  // on an MCP deploy. No REST door saves, deploys or sends an expected
  // version, so none can answer them; MCP answers them as tool results.
  'AUTOMATION_DEPLOYMENT_STALE',
  'AUTOMATION_VERSION_STALE',
  // A project id the organization does not have: every REST door resolves
  // the URL project first (`loadRestProject` → `PROJECT_NOT_FOUND`), the MCP
  // store checks it before the run store does (`PROJECT_NOT_FOUND`), and the
  // webhook door folds it into its one 403 — only the app door's start with
  // a `projectId` in the body answers it. (`AUTOMATION_PROJECT_ARCHIVED` is
  // thrown by nothing and left the registry with it.)
  'AUTOMATION_PROJECT_UNKNOWN',
  // Deleting a provider credential the embedding model resolves: the
  // credential admin surface is the app's (`/api/app/provider-credentials`);
  // REST has no credential door.
  'CREDENTIAL_IN_USE',
  // Who a chat answers as, and who a project's new chats start with, are
  // chosen in the app (`/api/app/chat/threads/{id}/agent`,
  // `/api/app/projects/{id}/chat-agent`); a REST create never names an agent
  // (CHAT-R14), so none of these reaches a REST caller.
  'CHAT_AGENT_INVALID',
  'PROJECT_CHAT_AGENT_INVALID',
  'PROJECT_CHAT_AGENT_STALE',
  // A managed declaration creates an agent under the id it chooses
  // (`/api/app/projects/{id}/agents/{agentId}/configuration/agent`); a REST
  // create never names an agent's id, so another agent never holds it.
  'PROJECT_AGENT_ID_TAKEN',
  // The MCP dispatch store's own gates — answered as JSON-RPC results —
  // and the platform tools' refusal of a tool they do not serve.
  'FORBIDDEN_DEVELOPER_SETTINGS',
  'UNAUTHENTICATED',
  'UNKNOWN_METHOD',
  // The connector bridge and the in-sandbox doors — and Better Auth's
  // status names, which its `APIError` takes as the first argument
  // (`new APIError('CONFLICT', { code })`); the code beside it is what
  // a client branches on.
  'BAD_REQUEST',
  'CONFLICT',
  'SERVICE_UNAVAILABLE',
  'TOO_MANY_REQUESTS',
  // Better Auth's fresh-session refusal is emitted by the app-only
  // passkey/reauthentication doors; REST has no session-freshness route.
  'SESSION_NOT_FRESH',
  // Every password hash and check goes through the process's bounded hasher
  // (`auth/password-hasher.ts`), which refuses a check with a retryable 503
  // when its slots and queue are full. Only Better Auth's sign-in, sign-up
  // and password confirmations hash a password: the REST door authenticates
  // an API key and never reaches it.
  'PASSWORD_CHECK_BUSY',
  // Interactive confirmations the REST door supplies itself, or that
  // only the app asks for.
  'DEFAULT_ORG_PROTECTED',
  'ORG_CONFIRM_NAME_MISMATCH',
  'PROJECT_CONFIRM_PHRASE_MISMATCH',
  // Hub folder team sharing — no REST body carries teams.
  'FOLDER_TEAM_FORBIDDEN',
  'FOLDER_TEAM_INHERITED',
  'TEAM_INHERITED_FROM_FOLDER',
  // Documents: the REST door refuses a project file with the opaque 404
  // and carries no `teamIds`, so a project+team clash never reaches the
  // domain; a blank title is trimmed and refused at the door (`nonBlank`),
  // so the domain's own title check cannot fire; detaching a document
  // from its project is the app's own action, and so is its refusal for a
  // file the project's sync keeps (`DOCUMENT_SYNC_MANAGED`); and a bare file
  // row's delete (`FILE_BOUND_TO_DOCUMENT`) is the app's files lane — REST
  // deletes the document, never the row.
  'DOCUMENT_NOT_IN_PROJECT',
  'DOCUMENT_SYNC_MANAGED',
  'DOCUMENT_SCOPE_CONFLICT',
  'DOCUMENT_TITLE_INVALID',
  'FILE_BOUND_TO_DOCUMENT',
  // Product-image intake and bare-file deletion are app-only. The REST
  // binding adapter translates its metadata refusal to FILE_NOT_FOUND.
  'FILE_BOUND_TO_PRODUCT',
  'PRODUCT_IMAGE_ACTIVE_CONTENT',
  'PRODUCT_IMAGE_INVALID',
  'PRODUCT_IMAGE_NOT_FOUND',
  // Transcription settings/dictation are app doors; queued audio/video
  // records these diagnostics on its file. REST model listing inspects the
  // resolver as metadata and never throws its routing refusals on the wire.
  'NO_TRANSCRIPTION_MODEL',
  'TRANSCRIPTION_MODEL_UNAVAILABLE',
  'TRANSCRIPTION_MODEL_POLICY_INVALID',
  'TRANSCRIPTION_MODEL_POLICY_UNAVAILABLE',
  'TRANSCRIPTION_MODEL_RESOLUTION_FAILED',
  // Knowledge entries: the chat/MCP listing lane's own cursor check —
  // REST lists sign their cursors and refuse a foreign one as
  // `INVALID_CURSOR` at the door.
  'KNOWLEDGE_ENTRY_CURSOR_INVALID',
  // Governance retention (the app's retention doors); the purge a REST
  // delete runs never reads the retention config.
  'RETENTION_CONFIG_MISSING',
  // Inputs the door's own schemas refuse before the domain sees them.
  'INVALID_ARGUMENTS',
  'INVALID_SCAN_INTERVAL',
  'PRODUCT_STATUS_INVALID',
  // Task fields no REST body carries: attachments, dependencies,
  // subtasks, reviewers, schedules, repeat rules, assignees (the intake
  // takes an `automationSlug`, never `assigneeType`/`assigneeId`; a
  // reassignment and its live-run guard are the board's), comment edits
  // and deletes (REST posts and lists), and the label catalog's own verbs
  // (the intake creates a missing label for an editor and refuses it to
  // anyone else with `TASK_LABEL_UNKNOWN`, which the registry lists; the
  // catalog's rename and delete refusals never fire), and the chat a task
  // was handed over from (`sourceThreadId`, the app's hand-over only).
  'AGENT_NOT_ALLOWED_IN_PROJECT',
  'ASSIGNEE_NO_PROJECT_ACCESS',
  'TASK_ASSIGNEE_INVALID',
  'TASK_ATTACHMENTS_INVALID',
  'TASK_ATTACHMENT_NOT_OWNED',
  'TASK_COMMENT_FORBIDDEN',
  'TASK_COMMENT_NOT_FOUND',
  'TASK_DEPENDENCY_CYCLE',
  'TASK_DEPENDENCY_PROJECT_MISMATCH',
  'TASK_DEPENDENCY_SELF',
  'TASK_DEPTH_EXCEEDED',
  'TASK_HAS_LIVE_RUN',
  'TASK_LABEL_IN_USE',
  'TASK_LABEL_TAKEN',
  'TASK_PARENT_ARCHIVED',
  'TASK_PARENT_PROJECT_MISMATCH',
  'TASK_REPEAT_INVALID',
  'TASK_REVIEWER_INVALID',
  'TASK_REVIEWER_NO_EDIT_ACCESS',
  // Explicit reviewer routing has app doors only. REST neither saves a
  // project default nor changes the captured reviewer or reviewer fields.
  'PROJECT_REVIEWER_INVALID',
  'PROJECT_REVIEWER_PERMISSION_MISSING',
  'PROJECT_REVIEWER_STALE',
  'TASK_REVIEWER_BUSY',
  'TASK_REVIEWER_HANDOFF_REQUIRED',
  'TASK_REVIEWER_HUMAN_REQUIRED',
  'TASK_REVIEWER_NOT_INDEPENDENT',
  'TASK_REVIEWER_PERMISSION_MISSING',
  'TASK_REVIEWER_STALE',
  'TASK_REVIEW_SOURCE_REQUIRED',
  'TASK_REVIEW_SOURCE_CHANGED',
  // The trusted agent verdict status seam is reached only by task_review
  // through a native project-agent token, never the human REST review door.
  'TASK_REVIEW_BLOCKED',
  'TASK_REVIEW_BUSY',
  'TASK_REVIEW_STALE',
  'TASK_REVIEW_FILE_UNAVAILABLE',
  // Native review envelopes are admitted by task_review and inherited by
  // native retries. REST start/review bodies carry no reviewBatchId or
  // reviewBatch, so their ordinary task kicks never check that authority.
  'TASK_REVIEW_FORBIDDEN',
  // A label a held dispatch gate governs a task by stays on it against an
  // agent's or an automation's intake (TASK-R88); the REST intake is a
  // person's and is never refused it.
  'TASK_LABEL_GATE_HELD',
  // Guarded repair admission is native-only; REST exposes no repair start.
  'TASK_REPAIR_STALE',
  'TASK_SCHEDULE_INVALID',
  'TASK_SOURCE_THREAD_NOT_FOUND',
  // The organization's standard agent is set up only through the app's
  // hand-over door (`POST /api/app/projects/{id}/standard-agent`); REST
  // takes no agent assignee, so it never asks for one.
  'STANDARD_AGENT_NOT_NEEDED',
  // Tasks: the door's schemas trim and cap the title, description, labels
  // and comment body at the domain's own constants and canonicalize the
  // external reference (`externalKeySchema`) before the intake runs, so
  // the domain's own checks cannot fire from REST; the intake's
  // `projectId` invariants are the caller's, always satisfied by the
  // project URL. `TASK_FORBIDDEN` is the task-level access check behind
  // `loadRestProject`, which applies the same matrix first.
  'TASK_COMMENT_INVALID',
  'TASK_DESCRIPTION_INVALID',
  'TASK_FORBIDDEN',
  'TASK_LABELS_INVALID',
  'TASK_TITLE_INVALID',
  // The managed task-instructions lane, which stores a description exactly
  // as sent and so refuses a mention token naming nobody mentionable, is
  // the configuration door's (`POST /api/app/tasks/{taskId}/configuration/
  // instructions`); every REST door stores such a token as plain text.
  'TASK_MENTION_INVALID',
  // Projects: the door validates the name (`nonBlank`) and description at the
  // domain's own caps before the create or the PATCH reaches the cores, and
  // the agent name and instructions the same way (`projectAgentInputSchema`),
  // and its commit identity (`projectAgentGitIdentitySchema`); instructions
  // and sharing are the app's settings dialogs — no REST body carries them.
  // The external key is validated at the door too (`externalKeySchema`), but
  // a key of the platform's own (PROJ-R31) passes it and is refused by the
  // domain, so that code is registered.
  'PROJECT_AGENT_GIT_IDENTITY_INVALID',
  'PROJECT_AGENT_INSTRUCTIONS_TOO_LONG',
  'PROJECT_AGENT_NAME_INVALID',
  'PROJECT_DESCRIPTION_INVALID',
  'PROJECT_INSTRUCTIONS_TOO_LONG',
  'PROJECT_NAME_INVALID',
  'PROJECT_SHARING_INVALID',
  // Products: the door's `productCreateSchema` / `productPatchSchema` cap
  // every field at the domain's own constants (`field_limits.ts`), so the
  // domain's catch-all never fires from REST.
  'PRODUCT_FIELDS_INVALID',
  // Project folders: the REST get-or-create pre-checks the parent (org and
  // project) and answers the opaque `FOLDER_NOT_FOUND`; the scope, team and
  // parent-access refusals are the hub folder tree's, which no REST body
  // reaches (a project folder carries no team). The synced-tree refusal is
  // the app's: a project's synced folder is renamed and deleted only through
  // the app's doors, REST has no rename, and its delete does not ask for the
  // rule (`deleteFolderCascade`'s `refuseSyncedProjectTree`).
  'FOLDER_ACCESS_DENIED',
  'FOLDER_PARENT_NOT_ACCESSIBLE',
  'FOLDER_PARENT_NOT_FOUND',
  'FOLDER_SCOPE_CONFLICT',
  'FOLDER_SYNC_MANAGED',
  // Two hops from the handlers (`IMPORT_DEPTH`): modules a REST-reached
  // service imports for lanes only the app doors call. Listed so the
  // guard's over-approximation stays honest — a code that becomes
  // reachable through a REST route moves into the registry.
  // Knowledge entries: the door trims and caps the body first
  // (`nonBlank`), so the domain's own presence and length checks cannot
  // fire from REST — they answered `KNOWLEDGE_ENTRY_TOPIC_REQUIRED` for a
  // whitespace-only topic until the door caught up.
  'KNOWLEDGE_ENTRY_CONTENT_REQUIRED',
  'KNOWLEDGE_ENTRY_CONTENT_TOO_LONG',
  'KNOWLEDGE_ENTRY_TOPIC_REQUIRED',
  'KNOWLEDGE_ENTRY_TOPIC_TOO_LONG',
  // Provider and connector credentials — Settings surfaces only.
  'AUTH_METHOD_NOT_SUPPORTED',
  'CONNECTOR_UNKNOWN',
  'CREDENTIAL_ACCOUNT_ID_INVALID',
  'CREDENTIAL_APP_REFUSED',
  'CREDENTIAL_BROKER_CONFIG_INVALID',
  'CREDENTIAL_CONFIG_INVALID',
  'CREDENTIAL_CONFIG_REQUIRED',
  'CREDENTIAL_CREATE_FAILED',
  'CREDENTIAL_DEFAULT_CONFLICT',
  'CREDENTIAL_DISABLED',
  'CREDENTIAL_DISABLED_DEFAULT',
  'CREDENTIAL_ENDPOINT_INVALID',
  'CREDENTIAL_ENDPOINT_REQUIRED',
  'CREDENTIAL_ENV_NAME_INVALID',
  'CREDENTIAL_KEY_ROTATED',
  'CREDENTIAL_NAME_INVALID',
  'CREDENTIAL_NAME_TAKEN',
  'CREDENTIAL_NEEDS_REAUTH',
  'CREDENTIAL_NONE_CONFIGURED',
  'CREDENTIAL_NOT_FOUND',
  'CREDENTIAL_PATCH_EMPTY',
  'CREDENTIAL_REFRESH_FAILED',
  'CREDENTIAL_SECRET_INVALID',
  'CREDENTIAL_SECRET_NOT_ACCEPTED',
  'CREDENTIAL_SECRET_REQUIRED',
  'CREDENTIAL_SHAPE_INVALID',
  'SYNC_CONFIG_NOT_FOUND',
  // Membership, ownership and passkeys — the organization settings doors.
  'CROSS_ORG_TARGET',
  'DUPLICATE_MEMBER',
  'MEMBER_ADD_FAILED',
  'MEMBER_ALREADY_OWNER',
  'MEMBER_CREATOR_ROLE_IMMUTABLE',
  'MEMBER_LAST_ADMIN',
  'MEMBER_NOT_FOUND',
  'MEMBER_OWNER_REMOVAL_FORBIDDEN',
  'MEMBER_OWNER_ROLE_ASSIGN_FORBIDDEN',
  'MEMBER_OWNER_ROLE_IMMUTABLE',
  'MEMBER_SELF_REMOVAL_FORBIDDEN',
  'OWNERSHIP_TRANSFER_FORBIDDEN',
  'PASSKEY_NOT_FOUND',
  'TARGET_NOT_FOUND',
  // Approvals, reviews and competence grants — interactive governance.
  'APPROVAL_TOO_SOON',
  // The competence register's writers serve the app's governance door
  // (`/api/app/governance/competences`); the REST door reaches the register
  // only through `holdsCapability` — the notification export's capability
  // check — which throws none of them.
  'COMPETENCE_ALREADY_GRANTED',
  'COMPETENCE_ALREADY_REVOKED',
  'COMPETENCE_CAPABILITY_UNKNOWN',
  'COMPETENCE_EVIDENCE_TOO_LONG',
  'COMPETENCE_EXPIRY_IN_PAST',
  'COMPETENCE_FORBIDDEN',
  'COMPETENCE_INVALID',
  'COMPETENCE_NOT_FOUND',
  'COMPETENCE_USER_NOT_MEMBER',
  'COMPETENCE_USER_REQUIRED',
  'REASON_REQUIRED',
  'REQUESTER_NO_LONGER_ADMIN',
  'REQUEST_NOT_FOUND',
  'REQUEST_NOT_PENDING',
  'SELF_APPROVAL_BLOCKED',
  // Legal holds and matters, retention floors, configuration versions.
  'CONFIG_VERSION_CONFLICT',
  // Native configuration preimages and strict settings reads are app-only.
  'CONFIG_UNREADABLE',
  'GOVERNANCE_POLICY_INVALID',
  'GOVERNANCE_POLICY_UNAVAILABLE',
  'HOLD_NOT_FOUND',
  'LEGAL_HOLD_ALREADY_ACTIVE',
  'LEGAL_HOLD_ALREADY_RELEASED',
  'LEGAL_HOLD_RELEASE_ALREADY_PENDING',
  'MATTER_NOT_FOUND',
  'RETENTION_BELOW_FLOOR',
  // Spend gates the chat and automation lanes raise on the app doors. On
  // the REST send a reached cap is `BUDGET_EXCEEDED`, and the budget gate's
  // own cap codes only name the cap in its `data.limitCode`.
  'COST_LIMIT',
  'COST_WARNING',
  'TOKEN_LIMIT',
  // Chat threads: sharing a thread with its project is the app's own toggle
  // (no REST body carries `isShared`), and the write-scope check fires in
  // the detached REST turn job, where the accepted send is dropped without
  // an error row (the docs say so) — neither ever reaches the wire.
  'THREAD_NOT_IN_PROJECT',
  'THREAD_SCOPE_CHANGED',
  // Conversations: a native reply is queued by the app's Inbox composer
  // (`replyToConversation` → `queueApiReply`); REST only claims, fails,
  // acknowledges, lists and retries what the app queued.
  'REPLY_INVALID',
  'REPLY_LIMITS',
  // Skills: the REST body's visibility enum never carries `private`, and
  // the file layer minting one is the only path to this code; the zip
  // upload lane (`STORAGE_*`) is the app's, REST takes the body as text.
  'SKILL_PRIVATE_RETIRED',
  'STORAGE_NOT_FOUND',
  'STORAGE_NOT_OWNED',
  // Uploads: the REST bind proves ownership through its own
  // `rest_upload_intents` consume (`registerUpload` with the external
  // gate), sizes the blob from the store's HEAD and binds a fresh row, so
  // the app's intent, size and scope refusals cannot fire from it.
  'UPLOAD_BLOB_INVALID',
  'UPLOAD_NOT_OWNED',
  'UPLOAD_SCOPE_CONFLICT',
  // Message limits and text-to-speech — app-only lanes.
  'MESSAGE_CHAR_LIMIT',
  'TTS_CHUNK_LIMIT',
  'TTS_EMPTY_TEXT',
  'TTS_TEXT_TOO_LONG',
  // The REST bind consumes a single-use intent `FOR UPDATE` and binds the
  // very `s3Ref` the organization minted, so a second row for one blob
  // cannot arise there — the app's session bind lane.
  'BLOB_ALREADY_REGISTERED',
  // The store guard's refusal of a reference outside the organization's
  // namespace. It IS reachable from REST — `conversations/sync` and the
  // native reply HEAD every attachment a body names — but `api-sync.ts`
  // reads it as "no such staged blob" and answers the documented 400
  // `ATTACHMENT_NOT_STAGED` (a malformed `storageId` and another
  // organization's alike); the 403 itself never leaves the door
  // (`api-sync.attachments.test.ts`).
  'BLOB_REF_INVALID',
  // Find-or-create by e-mail is the mailbox sync's ingest lane, which
  // reads the address off the message before it asks.
  'CONTACT_EMAIL_REQUIRED',
  // Legal holds, member creation and organization deletion — app lanes;
  // the REST door's own role refusals carry their domain codes.
  'FORBIDDEN',
  // Organization delete (a row that vanished mid-delete) and create (a
  // slug of an organization still being torn down): the REST door names
  // an unknown slug `ORG_SLUG_INVALID` and never creates or deletes one.
  'ORG_NOT_FOUND',
  'ORG_SLUG_RETIRING',
  // The app's organization delete refuses unresolved legacy automation
  // holds; REST mounts no organization-deletion door.
  'ORG_LEGACY_AUTOMATION_HELD',
  // The skill bundle's zip upload lane; the REST save writes SKILL.md
  // through the file layer, whose failure is a 500, never this code.
  'WRITE_FAILED',
  // Better Auth's own door: the sign-up gate closes `/sign-up/email`
  // once the deployment has an account. The REST door mounts no sign-up
  // route — it authenticates a key or a session that already exists — so
  // the before-hook raising this never runs for a `/api/v1` request,
  // though the handlers reach `auth.ts` by import.
  'SIGN_UP_CLOSED',
  // The same door's organization-creation gate: the operator's creator
  // list (TALE_ORGANIZATION_CREATORS) is judged in the before-hook of
  // `/organization/create`, which the REST door never mounts either.
  'ORGANIZATION_CREATION_FORBIDDEN',
  // Personal API-key creation is another Better Auth-only door:
  // `/api/auth/api-key/create` judges the holder's roles and grants;
  // REST authenticates existing keys and mounts no key-creation route.
  'API_KEY_CREATE_FORBIDDEN',
  // And its update and delete: a key bound to an organization (a member's,
  // a team's, a project's or the organization's own) is changed and ended
  // at that organization's door, so `/api/auth/api-key/update` and
  // `/delete` refuse it. REST mounts neither.
  'API_KEY_ORGANIZATION_MANAGED',
  // The app's members door refuses to make an API key's own identity a
  // member; REST adds no member.
  'MEMBER_ADD_FORBIDDEN',
  // The same door's team-name rule (one name per organization, judged in
  // the before-hooks of `/organization/create-team` and `/update-team`);
  // REST has no team write, and SCIM answers its own 409 `uniqueness`.
  'TEAM_NAME_TAKEN',
  // The re-authentication door (`/api/auth/reauthenticate`), where a
  // signed-in person confirms their password before adding a passkey: a
  // wrong password, and an account with no password to confirm. REST
  // authenticates a key and mounts no password confirmation.
  'INVALID_PASSWORD',
  'PASSWORD_NOT_SET',
]);

describe('the REST error-code registry', () => {
  it('carries every code the domain modules behind the handlers can throw', () => {
    const unregistered = domainSourcesReachableFromHandlers()
      .flatMap(({ source }) => domainCodes(source))
      .filter((code) => !isRestErrorCode(code) && !APP_ONLY_CODES.has(code));
    expect([...new Set(unregistered)].sort()).toEqual([]);
  });

  it('is sorted and free of duplicates', () => {
    const sorted = [...REST_ERROR_CODES].sort();
    expect([...REST_ERROR_CODES]).toEqual(sorted);
    expect(new Set(REST_ERROR_CODES).size).toBe(REST_ERROR_CODES.length);
  });

  it('carries every code the door’s handlers answer', () => {
    const unregistered = handlerSources()
      .flatMap(literalCodes)
      .filter((code) => !isRestErrorCode(code));
    expect([...new Set(unregistered)].sort()).toEqual([]);
  });

  it('carries every code the skills family maps onto a status', () => {
    // The bundle-upload refusals are the app's zip lane; REST takes the
    // skill body as text and never reaches them — nor the app-only codes
    // the map answers for the same lane.
    const bundleOnly: ReadonlySet<string> = new Set(SKILL_BUNDLE_REFUSAL_CODES);
    const unregistered = Object.keys(SKILL_ERROR_STATUS).filter(
      (code) =>
        !isRestErrorCode(code) &&
        !bundleOnly.has(code) &&
        !APP_ONLY_CODES.has(code),
    );
    expect(unregistered).toEqual([]);
  });

  it('carries every code the OpenAPI source names', () => {
    const spec = readFileSync(
      join(here, '..', '..', 'scripts', 'openapi', 'spec.ts'),
      'utf8',
    );
    // Backticked SHOUTING identifiers in descriptions are codes — bar the
    // environment variables a description names: the deployment editor
    // allowlist, and the Claude Code / Anthropic SDK variables the model
    // endpoints' section tells a client to set.
    const ENVIRONMENT_VARIABLES = new Set([
      'TALE_DEPLOYMENT_CONFIG_ADMINS',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
    ]);
    const named = new Set(
      [...spec.matchAll(/`([A-Z][A-Z0-9_]{3,})`/g)]
        .map((match) => match[1] ?? '')
        .filter((code) => !ENVIRONMENT_VARIABLES.has(code)),
    );
    const unregistered = [...named].filter((code) => !isRestErrorCode(code));
    expect(unregistered.sort()).toEqual([]);
  });
});
