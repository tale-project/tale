/**
 * Every stable refusal code the REST door answers in its `{error, code}`
 * envelope — the door's own refusals and the domain codes its routes let
 * through — in one list, so the OpenAPI `Error.code` enum, the docs table
 * and the handlers cannot drift apart. `error-codes.test.ts` holds the
 * handlers and the OpenAPI source to it; `domainErrorResponse` warns once
 * per process about a code a deeper layer answers that is not listed here.
 *
 * Additive: a new code is a minor change. Clients treat a value they do
 * not know as a generic refusal of the HTTP status they got.
 */
export const REST_ERROR_CODES = [
  'ACTOR_AMBIGUOUS',
  'ACTOR_DISABLED',
  'ACTOR_FORBIDDEN',
  'ACTOR_NOT_FOUND',
  'ACTOR_REBOUND',
  'ACTOR_UNVERIFIED',
  // A member's own key that an Owner or Admin blocked in this organization
  // (APIKEY-R11); `data.organizations` lists where it still works.
  'API_KEY_BLOCKED',
  // A person's own key where its holder may not hold one (APIKEY-R14);
  // `data.organizations` lists where it still works.
  'API_KEY_NOT_ADMITTED',
  'API_KEY_SCOPE_FORBIDDEN',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_NOT_OWNED',
  'ATTACHMENT_NOT_STAGED',
  'ATTACHMENT_SIZE_MISMATCH',
  'AUTHOR_UNVERIFIED',
  'AUTOMATION_DELIVERY_SCOPE_MISMATCH',
  'AUTOMATION_DEPLOYMENT_STALE',
  'AUTOMATION_DEPLOY_REJECTED',
  'AUTOMATION_HAS_ACTIVE_RUNS',
  'AUTOMATION_INPUT_INVALID',
  'AUTOMATION_INVALID',
  'AUTOMATION_NOT_DEPLOYED',
  'AUTOMATION_NOT_FOUND',
  'AUTOMATION_NOT_INSTALLED',
  'AUTOMATION_PROJECT_FORBIDDEN',
  'AUTOMATION_PROJECT_SCOPE_REQUIRED',
  'AUTOMATION_TESTS_FAILING',
  'AUTOMATION_TRIGGER_INVALID',
  'AUTOMATION_VERSION_NOT_DEPLOYED',
  'AUTOMATION_VERSION_STALE',
  'AUTOMATION_VERSION_UNKNOWN',
  'BLOB_NOT_FOUND',
  // Answered at the edge (services/proxy/Caddyfile `handle_errors`), never
  // by a handler: an HTTP/1.1 chunked body whose framing is malformed.
  'BODY_CHUNK_MALFORMED',
  // Answered at the edge (services/proxy/Caddyfile `handle_errors`), never
  // by a handler: an HTTP/2 body that ended before its declared length.
  'BODY_LENGTH_MISMATCH',
  'BODY_TOO_LARGE',
  'BROWSER_SESSION_NOT_FOUND',
  'BUDGET_EXCEEDED',
  'CHAT_MODEL_AMBIGUOUS',
  'CHAT_MODEL_NOT_ON_PROVIDER',
  // A model whose listing says it takes no tools, named for a message, an
  // agent, an automation's agent step or a policy: each always offers some.
  'CHAT_MODEL_TOOLS_UNSUPPORTED',
  'CHAT_MODEL_UNKNOWN',
  'CHAT_PROVIDER_UNKNOWN',
  'CHAT_THREAD_ARCHIVED',
  'CHAT_THREAD_NOT_DIRECT',
  'CHAT_TURN_IN_PROGRESS',
  'CHAT_TURN_NOT_RUNNING',
  'CONTACT_AMBIGUOUS',
  'CONTACT_DUPLICATE_EMAIL',
  'CONTACT_DUPLICATE_EXTERNAL_ID',
  'CONTACT_IDENTITY_REQUIRED',
  'CONTACT_NOT_FOUND',
  'CONTACT_STALE',
  'CONVERSATION_CLOSED',
  'CONVERSATION_CONTACT_CONFLICT',
  'CONVERSATION_CONTACT_TRASHED',
  'CONVERSATION_NOT_FOUND',
  'CONVERSATION_SNAPSHOT_CONFLICT',
  'CONVERSATION_SOURCE_NOT_FOUND',
  // Answered by the error handlers (`databaseUnavailableResponse` in
  // error-reporting.ts), never by a route: a 503 while the database
  // restarts or cannot be reached.
  'DATABASE_UNAVAILABLE',
  'DELIVERY_NOT_FOUND',
  'DELIVERY_RECEIPT_CONFLICT',
  'DELIVERY_RETRY_UNAVAILABLE',
  'DELIVERY_UNACKNOWLEDGED',
  'DISPATCH_GATE_UNKNOWN',
  'DISPATCH_GATE_VALUE_UNJUDGED',
  'DOCUMENT_HAS_KNOWLEDGE_ENTRY',
  'DOCUMENT_NOT_FOUND',
  'DOCUMENT_RECORD_FROZEN',
  'DOCUMENT_RECORD_PROTECTED',
  'DOCUMENT_RECORD_REPLACEMENT_REQUIRED',
  'DOCUMENT_STALE',
  'DUPLICATE_PRODUCT_EXTERNAL_ID',
  'DUPLICATE_PRODUCT_NAME',
  'EMBEDDING_CREDENTIAL_REJECTED',
  'EMBEDDING_CREDIT_EXHAUSTED',
  'EMBEDDING_NOT_CONFIGURED',
  'EMBEDDING_UPSTREAM_ERROR',
  'EMPTY_ANSWER',
  'FILE_NOT_FOUND',
  'FILE_SIZE_INVALID',
  'FILE_TOO_LARGE',
  'FOLDER_DEPTH_EXCEEDED',
  'FOLDER_NAME_INVALID',
  'FOLDER_NAME_TAKEN',
  'FOLDER_NOT_ACCESSIBLE',
  'FOLDER_NOT_FOUND',
  'FORBIDDEN_DEPLOYMENT_EDITOR',
  'FORBIDDEN_INSTANCE_ADMIN',
  'HTTP_ERROR',
  'HUMAN_ASK_EXPIRED',
  'HUMAN_ASK_NOT_FOUND',
  'HUMAN_ASK_NOT_PENDING',
  'IDEMPOTENCY_KEY_REUSED',
  'INSUFFICIENT_SCOPE',
  'INTEGRATION_NOT_OWNED',
  'INTERNAL_ERROR',
  'INVALID_BODY',
  'INVALID_CURSOR',
  'INVALID_HEADER',
  'INVALID_LIMIT',
  'INVALID_QUERY',
  'INVALID_SESSION',
  'INVALID_SKILL',
  'INVALID_SKILL_SLUG',
  'INVALID_URL',
  // Answered by the same handlers when a knowledge database — the
  // deployment's default or an organization's own — cannot be reached.
  'KNOWLEDGE_DATABASE_UNAVAILABLE',
  'KNOWLEDGE_ENTRY_DUPLICATE',
  'KNOWLEDGE_ENTRY_FORBIDDEN',
  'KNOWLEDGE_ENTRY_NOT_FOUND',
  'KNOWLEDGE_ENTRY_STORE_TIMEOUT',
  'KNOWLEDGE_ENTRY_SUPERSEDED',
  'LEGAL_HOLD_ACTIVE',
  'MENTION_DIRECTORY_UNAVAILABLE',
  'MESSAGE_NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  // The model endpoints for API keys (`/api/v1/openai`, `/api/v1/anthropic`,
  // rest/v1-model-api.ts), answered in each wire's own error shape: the
  // organization has not turned them on; the key holder's role and grants do
  // not admit them; a guardrail blocked the request, cannot be honoured on
  // the lane (a tokenizing PII policy), or failed under a fail-closed
  // policy; model access refuses the model, or nothing lists it; the model
  // does not read images or take tools; the gateway cannot serve it; the
  // vendor refused or the relay broke; the request names a tool the vendor
  // would run.
  'MODEL_API_CONCURRENCY_EXCEEDED',
  'MODEL_API_DISABLED',
  'MODEL_API_FORBIDDEN',
  'MODEL_API_GUARDRAIL_BLOCKED',
  'MODEL_API_GUARDRAIL_UNAVAILABLE',
  'MODEL_API_GUARDRAIL_UNSUPPORTED',
  'MODEL_API_MODEL_FORBIDDEN',
  'MODEL_API_MODEL_UNKNOWN',
  'MODEL_API_TEXT_TOO_LARGE',
  'MODEL_API_TOOLS_UNSUPPORTED',
  'MODEL_API_UNAVAILABLE',
  'MODEL_API_UPSTREAM_ERROR',
  'MODEL_API_VENDOR_TOOL_UNSUPPORTED',
  'MODEL_API_VISION_UNSUPPORTED',
  'NODE_RUN_NOT_FOUND',
  'NOT_FOUND',
  'OBJECT_STORE_UNAVAILABLE',
  'OBJECT_STORE_UNCONFIGURED',
  'ORG_FORBIDDEN',
  'ORG_MISMATCH',
  'ORG_SLUG_INVALID',
  'ORG_SLUG_REQUIRED',
  // The MCP door, only where the operator enforces its Origin rule
  // (`TALE_MCP_ORIGIN_ENFORCE`): a browser origin it does not accept.
  'ORIGIN_FORBIDDEN',
  // The key was made with a password an admin set that is still pending.
  'PASSWORD_CHANGE_REQUIRED',
  // RFC 9110 §13.1.1: an `If-Match` the current representation does not
  // strongly match (the document PATCH); `data.etag` names the current tag.
  'PRECONDITION_FAILED',
  'PRODUCT_NOT_FOUND',
  'PRODUCT_STALE',
  'PROJECT_AGENT_CONNECTOR_UNKNOWN',
  'PROJECT_AGENT_CREDENTIALS_FORBIDDEN',
  'PROJECT_AGENT_CREDENTIAL_UNKNOWN',
  'PROJECT_AGENT_HARNESS_INVALID',
  'PROJECT_AGENT_LIMIT',
  'PROJECT_AGENT_MANAGED',
  'PROJECT_AGENT_MODEL_ACCESS_DENIED',
  'PROJECT_AGENT_MODEL_INVALID',
  'PROJECT_AGENT_NAME_TAKEN',
  'PROJECT_AGENT_NOT_FOUND',
  'PROJECT_AGENT_PROVIDER_UNKNOWN',
  'PROJECT_AGENT_SECRETS_FORBIDDEN',
  'PROJECT_AGENT_SECRET_UNKNOWN',
  'PROJECT_AGENT_SKILL_UNKNOWN',
  'PROJECT_AGENT_STALE',
  'PROJECT_AGENT_TOOL_UNKNOWN',
  'PROJECT_ARCHIVED',
  'PROJECT_DUPLICATE_EXTERNAL_ID',
  // An `externalItemId` that begins with `webdav-folder:`, the key the
  // platform keeps for the projects Projects from folders makes (PROJ-R31).
  // The door's own validation answers a blank or over-long one first.
  'PROJECT_EXTERNAL_ITEM_ID_INVALID',
  'PROJECT_FORBIDDEN',
  'PROJECT_HAS_BOUND_AUTOMATIONS',
  'PROJECT_HAS_PROTECTED_RECORDS',
  'PROJECT_KEY_INVALID',
  'PROJECT_KEY_TAKEN',
  'PROJECT_LEGAL_HOLD',
  'PROJECT_NOT_FOUND',
  // A project audience that is too long, or repeats or blanks a team.
  'PROJECT_SHARING_INVALID',
  'PURGE_INCOMPLETE',
  'RATE_LIMITED',
  'RBAC_FORBIDDEN',
  'REPLAY_GRAPH_CHANGED',
  'REPLAY_INPUT_UNAVAILABLE',
  'REPLAY_MODE_MISMATCH',
  'REPLAY_NODE_UNKNOWN',
  'REPLAY_PROGRESS_UNREADABLE',
  'REPLAY_RUN_NOT_FINISHED',
  'REQUEST_TIMEOUT',
  'REVIEW_COMPETENCE_REQUIRED',
  'REVIEW_INDEPENDENT_REVIEWER_REQUIRED',
  'ROLE_FORBIDDEN',
  'RUN_ACTIVE',
  'RUN_COMPARE_MISMATCH',
  'RUN_NOT_FOUND',
  'RUN_QUARANTINED',
  'RUN_QUARANTINE_CHANGED',
  'SETUP_FOLDER_MISSING',
  'SKILL_EXISTS',
  'SKILL_FILE_NOT_FOUND',
  'SKILL_FORBIDDEN',
  'SKILL_MALFORMED',
  'SKILL_NOT_FOUND',
  // The organization's `skill_sharing` policy reserves an organization-wide
  // skill, and the key holder may not publish one.
  'SKILL_PUBLISH_FORBIDDEN',
  'SKILL_STALE',
  'SKILL_TEAM_UNKNOWN',
  'STANDARD_AGENT_OFF',
  'STANDARD_AGENT_UNAVAILABLE',
  'TASK_AGENT_REVIEW_REQUIRED',
  'TASK_ARCHIVED',
  'TASK_AUTOMATION_DISABLED',
  'TASK_AUTOMATION_UNAVAILABLE',
  'TASK_EXTERNAL_REF_INVALID',
  'TASK_EXTERNAL_STATUS_STALE',
  'TASK_HAS_LIVE_RUN',
  'TASK_HAS_OPEN_SUBTASKS',
  // The task intake of a key holder who is not the project's editor names a
  // label the project's catalog does not have.
  'TASK_LABEL_UNKNOWN',
  'TASK_NOT_FOUND',
  'TASK_NOT_IN_REVIEW',
  'TASK_REVIEW_POLICY_UNAVAILABLE',
  'TASK_STATUS_CONFLICT',
  'TEAM_ACCESS_DENIED',
  // A hub document inside a team folder takes the folder's audience; a
  // request naming a team outside it is refused.
  'TEAM_INHERITED_FROM_FOLDER',
  // An audience names a team that is not one of this organization's.
  'TEAM_NOT_IN_ORG',
  'THREAD_NOT_FOUND',
  'UNAUTHORIZED',
  'UNSUPPORTED_FILE_TYPE',
  'UPLOAD_FILE_MISMATCH',
  'UPLOAD_INTENT_INVALID',
  'UPLOAD_POLICY_REJECTED',
  // Answered at the edge (services/proxy/Caddyfile `handle_errors`), never
  // by a handler: a 502/503/504 on a machine door while the platform
  // restarts or cannot be reached.
  'UPSTREAM_UNAVAILABLE',
  'URI_TOO_LONG',
  'WEBSITE_DOMAIN_IMMUTABLE',
  'WEBSITE_DOMAIN_INVALID',
  'WEBSITE_DOMAIN_NOT_CRAWLABLE',
  'WEBSITE_DUPLICATE_DOMAIN',
  'WEBSITE_INVALID_LIST_URL',
  'WEBSITE_NOT_FOUND',
] as const;

export type RestErrorCode = (typeof REST_ERROR_CODES)[number];

const REGISTERED: ReadonlySet<string> = new Set(REST_ERROR_CODES);

export function isRestErrorCode(code: string): code is RestErrorCode {
  return REGISTERED.has(code);
}
