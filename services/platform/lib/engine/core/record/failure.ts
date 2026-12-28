/**
 * Why a step failed, as a stable reason a reader can explain in their own
 * language: set where the failure is raised, never read back out of our own
 * English. The run-level `code` (`Run.failureCode`) names the family an
 * integrator branches on; the reason names the cause within it.
 *
 * An expression runs in another process, so the JavaScript engine's message
 * is all that crosses back from it; {@link exprFailureOf} reads that message
 * at the one place it arrives.
 */

import { credentialKind } from '../../../shared/secret-scan';
import { cutText, storableText } from '../../../shared/utils/storable-text';
import {
  FAILURE_PARAM_LENGTH,
  type EvalTrace,
  type FailureParams,
  type StepFailure,
} from './types';

/** The most of the engine's own failure sentence a record keeps (as much
 * as a run's detail does). */
const FAILURE_MESSAGE_LENGTH = 4096;

/** Every reason a step can fail with. A newer server may answer a reason an
 * older reader does not know; readers fall back to the run-level code. */
export const STEP_FAILURE_REASONS = [
  'EXPR_SYNTAX',
  'EXPR_READ_MISSING',
  'EXPR_NAME_UNKNOWN',
  'EXPR_NOT_FUNCTION',
  'EXPR_FAILED',
  'EXPR_TIMEOUT',
  'TEMPLATE_VALUE_MISSING',
  'FOREACH_NOT_LIST',
  'CODE_NO_RESULT',
  'CODE_FAILED',
  'CODE_TIMEOUT',
  'CONNECTOR_CREDENTIAL_MISSING',
  'CONNECTOR_INPUT_REFUSED',
  'CONNECTOR_AUTH',
  'CONNECTOR_NOT_FOUND',
  'CONNECTOR_RATE_LIMITED',
  'CONNECTOR_UNREACHABLE',
  'CONNECTOR_FAILED',
  'HTTP_STATUS',
  'HTTP_TIMEOUT',
  'HTTP_UNREACHABLE',
  'HTTP_BLOCKED_HOST',
  'HTTP_OFF_ORIGIN',
  'HTTP_URL_INVALID',
  'HTTP_HEADER_RESERVED',
  'HTTP_TOO_LARGE',
  'HTTP_NOT_JSON',
  'HTTP_RATE_LIMITED',
  'KNOWLEDGE_NOT_CONFIGURED',
  'KNOWLEDGE_UNAVAILABLE',
  'TASK_PROJECT_NOT_BOUND',
  'TASK_ASSIGNEE_UNKNOWN',
  'NOTIFY_NOT_A_MEMBER',
  'NOTIFY_RUN_LIMIT',
  'FOLDER_PROJECTS_MEMBER_UNKNOWN',
  'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
  'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
  'FOLDER_PROJECTS_BASE_FOLDER_SYNCED',
  'FOLDER_PROJECTS_NOT_ALLOWED',
  'FOLDER_PROJECTS_NO_CONNECTION',
  'FOLDER_PROJECTS_SERVER_AWAY',
  'FOLDER_PROJECTS_LISTING_FAILED',
  'FOLDER_PROJECTS_NO_FOLDER_IDS',
  'FOLDER_PROJECTS_ALL_FAILED',
  'LLM_OUTPUT_INVALID',
  'LLM_PROVIDER',
  'AGENT_FAILED',
  'SUBAUTOMATION_FAILED',
  'SUBAUTOMATION_INPUT_REFUSED',
  'SUBAUTOMATION_NOT_FOUND',
  'SUBAUTOMATION_TOO_DEEP',
  'APPROVAL_REJECTED',
  'EXECUTION_LIMIT',
  'BUDGET_EXCEEDED',
  'EFFECT_IN_DOUBT_FAILED',
  'SIMULATED_FAILURE',
  'UNKNOWN',
] as const;

export type StepFailureReason = (typeof STEP_FAILURE_REASONS)[number];

/** What a reason's sentences are told with: the params it carries (`?`
 * when it may lack one), and those that hold an engine's or a service's
 * own words — shown under technical details, never inside a sentence. */
export interface StepFailureMeta {
  params: readonly string[];
  optional?: readonly string[];
  technical?: readonly string[];
}

const NONE: StepFailureMeta = { params: [] };
const FIELD = ['field'] as const;

/** The params each reason carries, as its raising sites set them; the run
 * view's catalog is held to it (`automation-run-failure-keys.test.ts`). */
export const STEP_FAILURE_META: Readonly<
  Record<StepFailureReason, StepFailureMeta>
> = {
  EXPR_SYNTAX: { params: [], optional: FIELD, technical: ['detail'] },
  EXPR_READ_MISSING: {
    params: ['expr', 'key', 'base'],
    optional: ['field', 'chain', 'source'],
  },
  EXPR_NAME_UNKNOWN: { params: ['name'], optional: FIELD },
  EXPR_NOT_FUNCTION: { params: ['callee'], optional: FIELD },
  EXPR_FAILED: {
    params: ['expr'],
    optional: ['field', 'errorName'],
    technical: ['detail'],
  },
  EXPR_TIMEOUT: { params: ['limitMs'], optional: FIELD },
  TEMPLATE_VALUE_MISSING: { params: ['expr', 'base'], optional: FIELD },
  FOREACH_NOT_LIST: { params: ['expr', 'kind'] },
  CODE_NO_RESULT: NONE,
  CODE_FAILED: { params: [], optional: ['errorName'], technical: ['detail'] },
  CODE_TIMEOUT: { params: ['limitMs'] },
  CONNECTOR_CREDENTIAL_MISSING: { params: ['connector'] },
  CONNECTOR_INPUT_REFUSED: {
    params: ['connector', 'action'],
    optional: ['keyword', 'property'],
    technical: ['detail'],
  },
  CONNECTOR_AUTH: { params: ['connector', 'action', 'status'] },
  CONNECTOR_NOT_FOUND: { params: ['connector', 'action', 'status'] },
  CONNECTOR_RATE_LIMITED: { params: ['connector', 'action', 'status'] },
  CONNECTOR_UNREACHABLE: { params: ['connector', 'action'] },
  // `errorName` and `errorCode`: the class of what the connector's own code
  // threw ({@link errorClassOf}), when it was an error with a class to name.
  CONNECTOR_FAILED: {
    params: ['connector', 'action'],
    optional: ['status', 'errorName', 'errorCode'],
    technical: ['detail', 'errorName', 'errorCode'],
  },
  // The HTTP connector's own causes. `host` is the address's host only and
  // `target` a URL without its query: a query may carry a value the author
  // keeps to themselves.
  HTTP_STATUS: {
    params: ['status', 'method', 'host'],
    technical: ['detail'],
  },
  HTTP_TIMEOUT: { params: ['method', 'host', 'limitMs'] },
  HTTP_UNREACHABLE: { params: ['host'], technical: ['detail'] },
  // `why`: private, metadata or plaintext.
  HTTP_BLOCKED_HOST: { params: ['host', 'why'] },
  HTTP_OFF_ORIGIN: { params: ['target', 'baseUrl'] },
  // `why`: url, scheme, userinfo, path or base.
  HTTP_URL_INVALID: { params: ['why'] },
  HTTP_HEADER_RESERVED: { params: ['header'] },
  HTTP_TOO_LARGE: { params: ['host'] },
  HTTP_NOT_JSON: { params: ['host'], optional: ['contentType'] },
  HTTP_RATE_LIMITED: { params: ['perMinute', 'atOnce'] },
  KNOWLEDGE_NOT_CONFIGURED: NONE,
  // The provider's or the platform's own words for what failed.
  KNOWLEDGE_UNAVAILABLE: {
    params: [],
    // How the provider failed, in the platform's code: an upstream failure
    // may pass next time, a refused account will not.
    optional: ['providerCode'],
    technical: ['detail', 'providerCode'],
  },
  // The project the step named; an id, so it stays with the technical details.
  TASK_PROJECT_NOT_BOUND: {
    params: [],
    optional: ['projectId'],
    technical: ['projectId'],
  },
  TASK_ASSIGNEE_UNKNOWN: { params: ['assignee'] },
  // The first recipient the step named who is not a member.
  NOTIFY_NOT_A_MEMBER: { params: ['recipient'] },
  NOTIFY_RUN_LIMIT: { params: ['limit'] },
  // The member the step named, who is no active member of the organization.
  FOLDER_PROJECTS_MEMBER_UNKNOWN: { params: ['member'] },
  // The member the step named, by their name (their id when the organization
  // has none for them), whose rights do not reach the projects its syncs would
  // fill. `why`: role or teams.
  FOLDER_PROJECTS_MEMBER_CANNOT_SYNC: { params: ['member', 'why'] },
  // The member whose own connection the step names, by their name (their id
  // when the organization has none for them), when neither they nor an owner
  // or admin set the automation up or started the run. `why`: started or
  // saved; a run recorded before the cause was told carries none.
  FOLDER_PROJECTS_CONNECTION_NOT_THEIRS: {
    params: ['member'],
    optional: ['why'],
  },
  // A sync of the library or of another project holds the base folder or a
  // folder above it; the sync's own door's sentence is the detail.
  FOLDER_PROJECTS_BASE_FOLDER_SYNCED: { params: [], technical: ['detail'] },
  FOLDER_PROJECTS_NOT_ALLOWED: NONE,
  // The platform's own sentence for what is wrong with the connection, the
  // server's answer or the base folder: shown under technical details.
  FOLDER_PROJECTS_NO_CONNECTION: { params: [], technical: ['detail'] },
  FOLDER_PROJECTS_SERVER_AWAY: { params: [], technical: ['detail'] },
  FOLDER_PROJECTS_LISTING_FAILED: { params: [], technical: ['detail'] },
  // `why`: unsupported, missing or duplicate.
  FOLDER_PROJECTS_NO_FOLDER_IDS: { params: ['why'] },
  // How many folders failed and the first one's sentence.
  FOLDER_PROJECTS_ALL_FAILED: { params: [], technical: ['detail'] },
  LLM_OUTPUT_INVALID: { params: ['model'] },
  LLM_PROVIDER: { params: ['model', 'providerCode'] },
  AGENT_FAILED: { params: ['agentCode'], optional: ['harness', 'attempts'] },
  SUBAUTOMATION_FAILED: { params: ['automation', 'version', 'childPath'] },
  SUBAUTOMATION_INPUT_REFUSED: NONE,
  SUBAUTOMATION_NOT_FOUND: { params: ['automation'] },
  SUBAUTOMATION_TOO_DEEP: { params: ['max'] },
  APPROVAL_REJECTED: NONE,
  EXECUTION_LIMIT: { params: ['limit'] },
  // The refusal's own sentence, which names the limit and when it resets.
  BUDGET_EXCEEDED: { params: [], technical: ['detail'] },
  EFFECT_IN_DOUBT_FAILED: NONE,
  // The message the test gives the failure, in its author's words; absent
  // when the test gave none, or when it looked like a credential.
  SIMULATED_FAILURE: { params: [], optional: ['message'] },
  // The error's own text, from whatever raised it.
  UNKNOWN: { params: [], technical: ['detail'] },
};

/** A connector's causes a later occurrence may well not meet: the service
 * did not answer, answered too slowly, or was busy. */
const TRANSIENT_CONNECTOR_REASONS: ReadonlySet<string> = new Set([
  'CONNECTOR_UNREACHABLE',
  'CONNECTOR_RATE_LIMITED',
  'HTTP_TIMEOUT',
  'HTTP_UNREACHABLE',
  'HTTP_RATE_LIMITED',
  // A NAS that is off for the night is no reason to pause an hourly schedule.
  'FOLDER_PROJECTS_SERVER_AWAY',
]);

/** A status that says the service is busy or failing on its own side. */
function busyStatus(params: FailureParams | undefined): boolean {
  const status = params?.status;
  return typeof status === 'number' && (status === 429 || status >= 500);
}

/**
 * The run-level family of a reason, for a run that has no runtime of its
 * own to name it (the in-process executor), and for a connector door that
 * caught a refusal (the durable runtime's). A connector the next
 * occurrence may well find answering again is `connector_unavailable`,
 * never `connector_error`, which counts toward pausing a schedule.
 */
export function reasonFamily(reason: string, params?: FailureParams): string {
  if (
    TRANSIENT_CONNECTOR_REASONS.has(reason) ||
    ((reason === 'HTTP_STATUS' || reason === 'CONNECTOR_FAILED') &&
      busyStatus(params)) ||
    // The embedding provider failing on its side, not refusing the account.
    (reason === 'KNOWLEDGE_UNAVAILABLE' &&
      params?.providerCode === 'EMBEDDING_UPSTREAM_ERROR')
  ) {
    return 'connector_unavailable';
  }
  if (
    reason.startsWith('CONNECTOR_') ||
    reason.startsWith('HTTP_') ||
    reason.startsWith('KNOWLEDGE_') ||
    reason.startsWith('TASK_') ||
    reason.startsWith('NOTIFY_') ||
    reason.startsWith('FOLDER_PROJECTS_')
  ) {
    return 'connector_error';
  }
  switch (reason) {
    // A limit with no room left may have room at the next occurrence, so
    // it is never a connector's permanent refusal.
    case 'BUDGET_EXCEEDED':
      return 'budget_exceeded';
    case 'LLM_OUTPUT_INVALID':
      return 'llm_output_invalid';
    case 'EXECUTION_LIMIT':
      return 'execution_limit';
    case 'APPROVAL_REJECTED':
      return 'approval_rejected';
    case 'EFFECT_IN_DOUBT_FAILED':
      return 'effect_in_doubt';
    default:
      return 'node_error';
  }
}

/**
 * The HTTP status a connector's vendor answered: an integer from 100 to 599,
 * which an error a connector's code throws carries as `status` and the
 * dispatcher's refusal that hands it on as `vendorStatus`. Any other value
 * there (a body's `0` for an answer it never got) names no answer.
 */
export function vendorStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const status =
    ('vendorStatus' in error ? error.vendorStatus : undefined) ??
    ('status' in error ? error.status : undefined);
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : undefined;
}

/**
 * The cause of a connector call that failed: refused credentials, a missing
 * resource or a rate limit by the status the connector answered, a network
 * that never answered, or any other failure, which keeps the class of what
 * the connector's own code threw — `thrown`, the error itself unless a door
 * handed it on wrapped.
 */
export function connectorFailureOf(
  error: unknown,
  connector: string,
  action: string,
  thrown: unknown = error,
): FailureCause {
  const status = vendorStatusOf(error);
  const message = error instanceof Error ? error.message : String(error);
  const params = { connector, action };
  if (status === 401 || status === 403) {
    return { reason: 'CONNECTOR_AUTH', params: { ...params, status } };
  }
  if (status === 404) {
    return { reason: 'CONNECTOR_NOT_FOUND', params: { ...params, status } };
  }
  if (status === 429) {
    return { reason: 'CONNECTOR_RATE_LIMITED', params: { ...params, status } };
  }
  if (status === undefined && UNREACHABLE_RE.test(message)) {
    return { reason: 'CONNECTOR_UNREACHABLE', params };
  }
  return {
    reason: 'CONNECTOR_FAILED',
    params: {
      ...params,
      ...(status !== undefined && { status }),
      ...errorClassOf(thrown),
      detail: message,
    },
  };
}

const UNREACHABLE_RE =
  /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|network (?:error|request failed)|socket hang up/i;

/** An error class's name: `PostgresError`, `TaskError`, `TypeError`. */
const ERROR_NAME_SHAPE = /^[A-Z][A-Za-z0-9]{0,63}$/;
/** The code an error carries: a SQLSTATE (`40001`, `P0001`), a refusal's
 * (`AGENT_START_FORBIDDEN`), a socket's (`ECONNRESET`). */
const ERROR_CODE_SHAPE = /^[0-9A-Z][0-9A-Z_]{1,63}$/;

/** The class of a thrown error: its name and the code it carries. */
interface ErrorClass {
  errorName?: string;
  errorCode?: string;
}

/**
 * The class of `error`, each part kept only in its shape and never the
 * error's words, which may quote the service or the data. It tells apart
 * the causes one reason holds: a SQLSTATE says whether the database refused
 * a write or the transaction lost to another one, a refusal's code which
 * rule refused. A value that is not an object, and a part out of its
 * shape, name nothing.
 */
export function errorClassOf(error: unknown): ErrorClass {
  if (typeof error !== 'object' || error === null) return {};
  const name = 'name' in error ? error.name : undefined;
  const code = 'code' in error ? error.code : undefined;
  return {
    ...(typeof name === 'string' &&
      ERROR_NAME_SHAPE.test(name) && { errorName: name }),
    ...(typeof code === 'string' &&
      ERROR_CODE_SHAPE.test(code) && { errorCode: code }),
  };
}

/** What a failure site knows about its cause: everything a {@link StepFailure}
 * holds but the run-level code and the English, which the run's own catch
 * supplies. */
export interface FailureCause {
  reason: StepFailureReason;
  params: FailureParams;
  at?: FailureAt;
  trace?: EvalTrace;
}

export type FailureAt = NonNullable<StepFailure['at']>;

/** Whether `value` carries a {@link FailureCause} (an `ExprError`, or a host
 * failure that learned its cause). */
export function failureCauseOf(value: unknown): FailureCause | undefined {
  if (typeof value !== 'object' || value === null || !('failure' in value)) {
    return undefined;
  }
  const failure = value.failure;
  if (
    typeof failure === 'object' &&
    failure !== null &&
    'reason' in failure &&
    typeof failure.reason === 'string' &&
    'params' in failure &&
    typeof failure.params === 'object' &&
    failure.params !== null
  ) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above; only engine code sets `failure`
    return failure as FailureCause;
  }
  return undefined;
}

/**
 * The record of a step's failure: the cause its site gave, else `UNKNOWN`
 * with the error's text as a technical detail. Parameters have secrets
 * withheld and are cut to {@link FAILURE_PARAM_LENGTH} characters; the place
 * defaults to the step itself.
 */
export function classifyStepFailure(
  error: unknown,
  ctx: { code: string; message: string; hint?: string; pointer?: string },
): StepFailure {
  const cause = failureCauseOf(error) ?? {
    reason: 'UNKNOWN' as const,
    params: { detail: ctx.message },
  };
  const at =
    cause.at ??
    (ctx.pointer === undefined ? undefined : { pointer: ctx.pointer });
  return {
    code: ctx.code,
    reason: cause.reason,
    params: cleanParams(cause.params),
    // The engine's sentence, shown under the technical details: as much as
    // a run's detail keeps, and storable whatever text it quotes.
    message: storableText(cutText(ctx.message, FAILURE_MESSAGE_LENGTH)),
    ...(ctx.hint !== undefined && { hint: ctx.hint }),
    ...(at !== undefined && { at }),
    ...(cause.trace !== undefined && { trace: cause.trace }),
  };
}

function cleanParams(params: FailureParams): FailureParams {
  const out: FailureParams = {};
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === 'string') out[name] = cleanText(value);
    else if (Array.isArray(value)) {
      out[name] = value
        .slice(0, 20)
        .map((item: string) => cleanText(item) ?? '');
    } else out[name] = value;
  }
  return out;
}

function cleanText(text: string): string | null {
  if (credentialKind(text) !== undefined) return null;
  return storableText(cutText(text, FAILURE_PARAM_LENGTH));
}

const READ_MISSING_RE =
  /Cannot read propert(?:y|ies) of (null|undefined) \(reading '((?:[^'\\]|\\.)*)'\)/;
const READ_MISSING_LEGACY_RE =
  /Cannot read property '((?:[^'\\]|\\.)*)' of (null|undefined)/;
const NAME_UNKNOWN_RE = /(?:^|: )([A-Za-z_$][\w$]*) is not defined\b/;
const NOT_FUNCTION_RE =
  /^(?:(?:Type|Reference|Range|Syntax|Eval|URI)?Error: )?(.+?) is not a function\b/;
const TIMEOUT_RE = /timed out after (\d+)\s*ms/;
const SYNTAX_RE =
  /\bSyntaxError\b|^(?:Unexpected (?:token|identifier|end of input|string|number)|Invalid or unexpected token|missing \) after|Unterminated |Invalid regular expression|Invalid left-hand side)/;
const ERROR_NAME_RE = /\b((?:Type|Reference|Range|Syntax|Eval|URI)?Error): /;

/** Where an expression sits: the field's pointer, the unit's range in the
 * field's text, and the field as a reader names it. */
export interface ExprWhere {
  pointer: string;
  range?: [number, number];
}

/**
 * The cause of an expression that threw, read from the JavaScript engine's
 * own message (the evaluation runs in another process, so only the message
 * crosses back): a member read of `null`/`undefined`, an unknown name, a
 * call of something that is not a function, a timeout, a syntax error, or
 * any other throw. `readsOf` names the static reads of the expression, so a
 * missing value can be traced to the chain that read it.
 */
export function exprFailureOf(
  message: string,
  expr: string,
  where: ExprWhere | undefined,
  readsOf?: (
    expr: string,
  ) => ReadonlyArray<{ chain: string; key: string; source?: string }>,
): FailureCause {
  const field = where === undefined ? undefined : fieldOf(where.pointer);
  const base = {
    ...(field !== undefined && { field }),
  };
  const at = where === undefined ? undefined : { ...where };
  const withAt = (cause: Omit<FailureCause, 'at'>): FailureCause =>
    at === undefined ? cause : { ...cause, at };

  const timeout = TIMEOUT_RE.exec(message);
  if (timeout !== null) {
    return withAt({
      reason: 'EXPR_TIMEOUT',
      params: { ...base, limitMs: Number(timeout[1]) },
    });
  }
  const read = READ_MISSING_RE.exec(message);
  const legacy = read === null ? READ_MISSING_LEGACY_RE.exec(message) : null;
  if (read !== null || legacy !== null) {
    const missingBase = read !== null ? read[1] : legacy?.[2];
    const key = (read !== null ? read[2] : legacy?.[1]) ?? '';
    const candidates = (readsOf?.(expr) ?? []).filter((r) => r.key === key);
    const only = candidates.length === 1 ? candidates[0] : undefined;
    return withAt({
      reason: 'EXPR_READ_MISSING',
      params: {
        ...base,
        expr,
        key,
        base: missingBase === 'null' ? 'null' : 'undefined',
        ...(only !== undefined && { chain: only.chain }),
        ...(only?.source !== undefined && { source: only.source }),
      },
    });
  }
  const name = NAME_UNKNOWN_RE.exec(message);
  if (name !== null) {
    return withAt({
      reason: 'EXPR_NAME_UNKNOWN',
      params: { ...base, name: name[1] ?? '' },
    });
  }
  const notFunction = NOT_FUNCTION_RE.exec(message);
  if (notFunction !== null) {
    return withAt({
      reason: 'EXPR_NOT_FUNCTION',
      params: { ...base, callee: cutText(notFunction[1] ?? '', 80) },
    });
  }
  if (SYNTAX_RE.test(message)) {
    return withAt({
      reason: 'EXPR_SYNTAX',
      params: { ...base, detail: message },
    });
  }
  const errorName = ERROR_NAME_RE.exec(message)?.[1];
  return withAt({
    reason: 'EXPR_FAILED',
    params: {
      ...base,
      expr,
      ...(errorName !== undefined && { errorName }),
      detail: message,
    },
  });
}

/** The field a pointer names, as an author reads it: `/nodes/3/input/query`
 * → `input.query`, `/output/total` → `output.total`. */
export function fieldOf(pointer: string): string {
  const tokens = pointer
    .split('/')
    .slice(1)
    .map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'));
  const rest = tokens[0] === 'nodes' ? tokens.slice(2) : tokens;
  return rest.join('.');
}
