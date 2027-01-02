/**
 * Single source of truth for chat-generation error classification, shared by
 * the backend (which classifies the real provider/SDK error object) and the
 * React chat UI (which renders a localized, actionable message).
 *
 * The backend stamps a structured, machine-readable code onto the failed
 * message via {@link encodeChatError}; the client reads it back authoritatively
 * via {@link decodeChatError} instead of re-deriving the category by regex.
 * Errors that predate the envelope (or come from a non-chat path) decode to
 * `{ raw }`, and the client falls back to {@link classifyChatErrorCode} over
 * the raw string — so the contract degrades gracefully.
 *
 * Pure module: no Node, no React imports — safe in the backend and the
 * browser bundle alike.
 */

import { MODEL_TOOLS_UNSUPPORTED_CODE } from './providers/chat_turn_models';

/**
 * The machine marker the retired external-agent stop path wrote as the
 * message's `blockedReason`. No live path writes it anymore (chat is
 * plain-conversation-only, #2877), but stored rows still carry it — a value,
 * not a sentence, so the UI localizes it via {@link isStoppedReason}.
 */
const CHAT_STOPPED_MARKER = 'TALE_STOPPED';

/** The pre-marker English sentence the external stop path used to write. */
const LEGACY_STOPPED_SENTENCE = 'You stopped this response.';

/** Whether a stored `blockedReason` means "the user stopped this reply". */
export function isStoppedReason(reason: string | undefined): boolean {
  return reason === CHAT_STOPPED_MARKER || reason === LEGACY_STOPPED_SENTENCE;
}

export const CHAT_ERROR_CODES = [
  'missing_api_key',
  'credit_exhausted',
  'model_not_entitled',
  'auth_error',
  'model_not_found',
  // The model takes no tools, and a turn always offers some.
  'model_no_tools',
  'unsupported_parameter',
  'output_cap_too_high',
  'token_limit',
  'rate_limited',
  'content_filter',
  'context_length',
  'tool_failure',
  'provider_unreachable',
  'provider_error',
  'thread_busy',
  // A budget cap that binds the sender is used up (`BUDGET_EXCEEDED`).
  'budget_exceeded',
  'generic',
] as const;

export type ChatErrorCode = (typeof CHAT_ERROR_CODES)[number];

export function isChatErrorCode(value: unknown): value is ChatErrorCode {
  return (
    typeof value === 'string' &&
    (CHAT_ERROR_CODES as readonly string[]).includes(value)
  );
}

/** Code → base chat i18n key (in the `chat` namespace). */
export const CHAT_ERROR_I18N_KEY: Readonly<Record<ChatErrorCode, string>> = {
  missing_api_key: 'errorHintMissingApiKey',
  credit_exhausted: 'errorHintCreditExhausted',
  model_not_entitled: 'errorHintModelNotEntitled',
  auth_error: 'errorHintAuthError',
  model_not_found: 'errorHintModelNotFound',
  model_no_tools: 'errorHintModelNoTools',
  unsupported_parameter: 'errorHintUnsupportedParameter',
  output_cap_too_high: 'errorHintOutputCapTooHigh',
  token_limit: 'errorHintTokenLimit',
  budget_exceeded: 'errorHintBudgetExceeded',
  rate_limited: 'errorHintRateLimited',
  content_filter: 'errorHintContentFilter',
  context_length: 'errorHintContextLength',
  tool_failure: 'errorHintToolFailure',
  provider_unreachable: 'errorHintProviderUnreachable',
  provider_error: 'errorHintProviderError',
  // The pipeline's own at-most-one-turn claim lost to another turn on the
  // thread — a REST-accepted send that found the thread busy when its job
  // ran. Rendered with the generic hint (no locale key of its own): the app
  // door refuses a busy send before any row exists, so only a REST send
  // can ever carry it.
  thread_busy: 'errorGeneratingDescription',
  generic: 'errorGeneratingDescription',
};

/** The hint a reached budget cap reads, by whose cap it is, where the
 * default (`errorHintBudgetExceeded`) would be wrong: a project's cap is the
 * project's, and Settings > Usage, where the default sends the member, never
 * lists it. */
const BUDGET_SCOPE_I18N_KEY: Readonly<Record<string, string>> = {
  project: 'errorHintProjectBudgetExceeded',
};

/** The `chat` i18n key that explains a reached budget cap, given the scope
 * the refusal named (`data.scope`), when it named one. */
export function budgetExceededI18nKey(budgetScope: string | undefined): string {
  return (
    (budgetScope !== undefined
      ? BUDGET_SCOPE_I18N_KEY[budgetScope]
      : undefined) ?? CHAT_ERROR_I18N_KEY.budget_exceeded
  );
}

/**
 * Richer "named" i18n variant used when the failing provider/model is known.
 * Falls back to {@link CHAT_ERROR_I18N_KEY} when no name is available. Only the
 * codes where a name materially helps the user have one.
 */
export const CHAT_ERROR_I18N_KEY_NAMED: Readonly<
  Partial<Record<ChatErrorCode, string>>
> = {
  credit_exhausted: 'errorHintCreditExhaustedNamed',
  model_not_entitled: 'errorHintModelNotEntitledNamed',
  auth_error: 'errorHintAuthErrorNamed',
  provider_unreachable: 'errorHintProviderUnreachableNamed',
  model_not_found: 'errorHintModelNotFoundNamed',
  rate_limited: 'errorHintRateLimitedNamed',
};

interface ErrorFacts {
  status?: number;
  code?: string;
  structuredCode?: string;
  message: string;
}

function extractErrorFacts(error: unknown): ErrorFacts {
  if (typeof error === 'string') return { message: error.toLowerCase() };
  if (error === null || typeof error !== 'object') return { message: '' };

  const err = error as Record<string, unknown>;
  const status =
    typeof err.status === 'number'
      ? err.status
      : typeof err.statusCode === 'number'
        ? err.statusCode
        : undefined;
  // A platform refusal (`AppError`) carries its code and sentence in `data`;
  // its `message` is the serialized payload, useless to the regexes below.
  const data =
    err.data !== null && typeof err.data === 'object'
      ? (err.data as Record<string, unknown>)
      : undefined;
  const message =
    typeof data?.message === 'string'
      ? data.message
      : typeof err.message === 'string'
        ? err.message
        : '';
  // A provider's own code rides in the `{error: {code, message}}` body. The
  // direct wire wraps that body into the sentence it throws ("The model
  // provider answered 429: {…}") with only the status attached, and an SDK
  // error nests it under `error` — so the code is read from the top level,
  // a platform refusal's `data`, a nested `error`, and last from the wrapped
  // JSON text, before any wording is consulted.
  const nested =
    err.error !== null && typeof err.error === 'object'
      ? (err.error as Record<string, unknown>)
      : undefined;
  const embedded = /"code"\s*:\s*"?([A-Za-z0-9_.-]+)"?/.exec(message);
  const structuredCode =
    typeof err.code === 'string'
      ? err.code
      : typeof data?.code === 'string'
        ? data.code
        : typeof nested?.code === 'string'
          ? nested.code
          : typeof nested?.code === 'number'
            ? String(nested.code)
            : undefined;
  return {
    status,
    code: structuredCode ?? embedded?.[1],
    structuredCode,
    message: message.toLowerCase(),
  };
}

/** Documented request refusals that a provider can report after opening SSE. */
const PROVIDER_REQUEST_REFUSALS = new Set([
  'invalid_request_error',
  'authentication_error',
  'billing_error',
  'permission_error',
  'not_found_error',
  'conflict_error',
  'request_too_large',
  'rate_limit_error',
  'rate_limit_exceeded',
  'slow_down',
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/**
 * Whether a provider turned a request away, for accounting before any answer
 * or positive usage. A real status takes precedence; otherwise only a known
 * structured refusal counts. Human wording and JSON embedded in a sentence
 * can help classify a message, but cannot waive consumed usage.
 */
export function isProviderRequestRefusal(error: unknown): boolean {
  const { status, structuredCode } = extractErrorFacts(error);
  if (status !== undefined) return status >= 400 && status < 500;
  return (
    structuredCode !== undefined &&
    PROVIDER_REQUEST_REFUSALS.has(structuredCode)
  );
}

/** A refusal of what the request says — a content filter or policy, a
 * moderation flag, a guardrail — whatever status it arrives with: OpenRouter
 * answers a moderation or guardrail block as a 403, a refused key's status. */
const CONTENT_REFUSAL =
  /content.?filter|content.?policy|moderation|guardrail|flagged|prompt.?injection/i;

/** What a provider says when this account cannot be served right now
 * (payment, rate, key, plan), nothing against the request itself. */
const ACCOUNT_REFUSALS: ReadonlySet<ChatErrorCode> = new Set([
  'credit_exhausted',
  'rate_limited',
  'auth_error',
  'model_not_entitled',
]);

/** The statuses such a refusal arrives with. A 400 is about the request,
 * whatever its text happens to mention (a schema's `key`, a `messages.402`
 * path). */
const ACCOUNT_REFUSAL_STATUSES: ReadonlySet<number> = new Set([
  401, 402, 403, 429,
]);

/**
 * Whether a provider turned a request away for the account rather than for
 * the request: no credit, a rate limit, a refused key, a plan without the
 * model. Another provider's model may answer such a request. One refused for
 * its shape would be refused anywhere, and one refused for its content is
 * never shopped around.
 */
export function isAccountRefusal(error: unknown): boolean {
  if (!isProviderRequestRefusal(error)) return false;
  const { status, message } = extractErrorFacts(error);
  if (status !== undefined && !ACCOUNT_REFUSAL_STATUSES.has(status)) {
    return false;
  }
  if (CONTENT_REFUSAL.test(message)) return false;
  return ACCOUNT_REFUSALS.has(classifyChatErrorCode(error));
}

/**
 * The human sentence of a failure for the stored envelope: a platform
 * refusal's `data.message`, else the Error's own message, else `fallback`.
 */
export function describeChatError(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object') {
    const data = (error as { data?: unknown }).data;
    if (data !== null && typeof data === 'object') {
      const message = (data as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) return message;
    }
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : fallback;
}

/** oMLX's codes for a prompt it has no memory for at the moment, whether it
 * refuses before it has answered (`400`) or afterwards, in the body. */
const NO_ROOM_NOW: ReadonlySet<string> = new Set([
  'prefill_memory_exceeded',
  'prefill_memory_aborted',
]);

/**
 * Classify a provider/SDK error (object OR raw string) into a {@link ChatErrorCode}.
 *
 * Order is significant — the most specific patterns win. This is the merged,
 * canonical version of the previously-duplicated backend status logic and the
 * client regex matcher.
 */
export function classifyChatErrorCode(error: unknown): ChatErrorCode {
  const { status, code, message } = extractErrorFacts(error);

  // The pipeline's own busy claim (`ThreadBusyError`): another turn holds
  // the thread — a stable code, never the generic bucket.
  if (code === 'THREAD_BUSY') return 'thread_busy';

  // The platform's budget admission (`ChatBudgetExceededError`): a cap that
  // binds the sender is used up — its own code, never read as the
  // provider's rate limit or spent credits.
  if (code === 'BUDGET_EXCEEDED') return 'budget_exceeded';

  // The platform's own credential refusals, by code: no usable key at all
  // is a setup error; a key that exists but cannot serve is an auth error.
  if (
    code === 'CREDENTIAL_NONE_CONFIGURED' ||
    code === 'CREDENTIAL_ENV_UNSET'
  ) {
    return 'missing_api_key';
  }
  if (
    code === 'CREDENTIAL_DISABLED' ||
    code === 'CREDENTIAL_KEY_ROTATED' ||
    code === 'CHAT_CREDENTIAL_UNSUPPORTED'
  ) {
    return 'auth_error';
  }
  // The organization lists no such model, or the chosen provider stopped
  // serving it before the turn ran (the REST door's strict choice).
  if (code === 'CHAT_MODEL_UNKNOWN' || code === 'CHAT_PROVIDER_UNAVAILABLE') {
    return 'model_not_found';
  }
  if (code === MODEL_TOOLS_UNSUPPORTED_CODE) return 'model_no_tools';

  // A self-hosted server without memory for this prompt beside what it is
  // serving. Nothing is wrong with the request, which passes once there is
  // room again, so the code decides before the wording can read it as a
  // prompt that is too long.
  if (code !== undefined && NO_ROOM_NOW.has(code)) return 'provider_error';

  // Org has no usable provider / no API key at all — actionable setup error.
  if (
    /noprovideravailableerror|missingapikeyerror|no api key is configured for this organization/i.test(
      message,
    )
  ) {
    return 'missing_api_key';
  }

  // The account's plan excludes THIS model while others still serve — Z.ai
  // answers it as HTTP 429 (code 1311, "Your current subscription plan does
  // not yet include access to …"), so this must precede the status-429
  // rate-limit branch: no wait lifts it, and the remedy is another model or
  // a plan change, not a retry.
  if (
    code === '1311' ||
    /subscription plan does not (yet )?include|not included in your (plan|package|subscription)|plan does not (yet )?include access/i.test(
      message,
    )
  ) {
    return 'model_not_entitled';
  }

  // Out of funds — account-level, every model on the provider fails the same.
  // Z.ai's spent balance is also an HTTP 429 (code 1113), hence the message
  // patterns and the code alongside the 402 every other provider answers.
  if (
    status === 402 ||
    code === '1113' ||
    /more credits|can only afford|credit.*insufficient|insufficient.*credit|never purchased credits|credit.*(limit|reached)|insufficient balance|no resource package|please recharge|\b402\b/i.test(
      message,
    )
  ) {
    return 'credit_exhausted';
  }

  // Invalid / expired / unauthorized key — bad for the whole provider.
  if (
    status === 401 ||
    status === 403 ||
    /\b401\b|\b403\b|invalid.*key|expired.*key|api.?key.*invalid|unauthorized|forbidden|authentication.*fail|user not found|missing.*authentication/i.test(
      message,
    )
  ) {
    return 'auth_error';
  }

  // The model is there but takes no tools. OpenRouter answers it as a 404
  // ("No endpoints found that support tool use"), so this precedes the
  // not-found branch: the model was neither renamed nor removed.
  if (/no endpoints found that support tool use/i.test(message)) {
    return 'model_no_tools';
  }

  if (
    status === 404 ||
    /model.*not found|model.*not available|invalid model|\b404\b/i.test(message)
  ) {
    return 'model_not_found';
  }

  // Operator-config parameter mismatch — must precede token_limit, whose broad
  // `max_tokens` match would otherwise mislabel it. "not supported for" covers
  // OpenAI's combination rejections ("Function tools with reasoning_effort are
  // not supported for gpt-5.5 in /v1/chat/completions").
  if (
    /unsupported parameter|is not supported with this model|not supported for\b|unsupported_parameter|unknown parameter|unrecognized request argument/i.test(
      message,
    )
  ) {
    return 'unsupported_parameter';
  }

  // Configured output cap exceeds the model's real ceiling — must precede
  // token_limit for the same reason.
  if (
    /max_tokens.*too large|too large.*max_tokens|supports at most.*completion tokens|reduce.*max_tokens/i.test(
      message,
    )
  ) {
    return 'output_cap_too_high';
  }

  // OpenRouter (and similar) reject when max_tokens alone fills the whole
  // context window: "…1048576 in the output". That is an output-cap misconfig,
  // not a conversation that grew too long — classify before the broad
  // context_length matcher below.
  if (
    /in the output\b/i.test(message) &&
    /context.?length|context.?window|maximum context/i.test(message)
  ) {
    return 'output_cap_too_high';
  }

  // A rate limit — must precede token_limit, whose broad `token.*limit`
  // match otherwise reads OpenAI's most common refusal ("Rate limit reached
  // for … on tokens per min (TPM): Limit 30000 …") as an output cap the
  // reader should shorten their request for. One 429 is not about waiting:
  // a single request larger than the per-minute allowance ("Request too
  // large … must be reduced") is the size problem token_limit names.
  if (
    !/request too large|must be reduced/i.test(message) &&
    (status === 429 || /rate.?limit|too many requests|\b429\b/i.test(message))
  ) {
    return 'rate_limited';
  }

  if (/fewer max_tokens|token.*limit|max_tokens/i.test(message)) {
    return 'token_limit';
  }

  if (/context.?length|context.?window|maximum context/i.test(message)) {
    return 'context_length';
  }

  if (CONTENT_REFUSAL.test(message)) {
    return 'content_filter';
  }

  // Host unreachable — DNS / refused connection. Distinct from a transient
  // provider 5xx/reset below: the endpoint itself can't be reached, so every
  // model on the provider is dead. ECONNRESET/ETIMEDOUT are NOT here (transient).
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /econnrefused|enotfound|getaddrinfo|fetch failed|dns/i.test(message)
  ) {
    return 'provider_unreachable';
  }

  if (/tool.*error|tool.*fail|unable to complete/i.test(message)) {
    return 'tool_failure';
  }

  // Transient provider trouble — server errors, overload, timeouts, resets.
  if (
    (status !== undefined && status >= 500) ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    /\b5\d{2}\b|server error|overloaded|capacity|service.?unavailable|internal.?error|timeout|timed out|econnreset|etimedout/i.test(
      message,
    )
  ) {
    return 'provider_error';
  }

  return 'generic';
}

/** Structured fields carried alongside a failed chat turn's error string. */
interface ChatErrorInfo {
  code?: ChatErrorCode;
  provider?: string;
  model?: string;
  /** How many models were attempted before giving up. */
  triedCount?: number;
  /** The verbatim provider/SDK error, for the "Technical details" disclosure. */
  raw?: string;
  /** Whose cap a `budget_exceeded` failure names (the refusal's
   * `data.scope`): a project's cap is the project's, not the sender's. */
  budgetScope?: string;
}

const ENVELOPE_PREFIX = 'TALE_ERR1 ';

/**
 * Encode structured error facts into a single string suitable for the message
 * `error` field: a machine-only header line, then the raw provider message.
 * The header is URL-encoded JSON so field values can't collide with the
 * delimiter or contain newlines.
 */
export function encodeChatError(info: ChatErrorInfo): string {
  const header = encodeURIComponent(
    JSON.stringify({
      code: info.code,
      provider: info.provider,
      model: info.model,
      tried: info.triedCount,
      scope: info.budgetScope,
    }),
  );
  return `${ENVELOPE_PREFIX}${header}\n${info.raw ?? ''}`;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/**
 * Decode a message `error` string. Returns the structured fields when the
 * envelope header is present; otherwise `{ raw: <original> }` so legacy /
 * non-chat errors still surface their raw text for client-side fallback.
 */
export function decodeChatError(error: string | undefined): ChatErrorInfo {
  if (!error) return {};
  const newlineIdx = error.indexOf('\n');
  const firstLine = newlineIdx >= 0 ? error.slice(0, newlineIdx) : error;
  if (!firstLine.startsWith(ENVELOPE_PREFIX)) {
    return { raw: error };
  }
  const rawTail = newlineIdx >= 0 ? error.slice(newlineIdx + 1) : '';
  try {
    const parsed: unknown = JSON.parse(
      decodeURIComponent(firstLine.slice(ENVELOPE_PREFIX.length)),
    );
    if (parsed === null || typeof parsed !== 'object') {
      return { raw: error };
    }
    const fields = parsed as Record<string, unknown>;
    return {
      code: isChatErrorCode(fields.code) ? fields.code : undefined,
      provider: asString(fields.provider),
      model: asString(fields.model),
      triedCount: asPositiveInt(fields.tried),
      raw: rawTail.length > 0 ? rawTail : undefined,
      budgetScope: asString(fields.scope),
    };
  } catch {
    // Malformed header — treat the whole thing as raw text.
    return { raw: error };
  }
}
