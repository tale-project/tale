import { describe, expect, it } from 'vitest';

import {
  CHAT_ERROR_CODES,
  CHAT_ERROR_I18N_KEY,
  classifyChatErrorCode,
  decodeChatError,
  describeChatError,
  encodeChatError,
  isAccountRefusal,
  isChatErrorCode,
  isProviderRequestRefusal,
} from './chat-errors';
import { AppError } from './errors/app-error';

describe('isProviderRequestRefusal', () => {
  it.each([
    { status: 429 },
    { statusCode: 400 },
    { code: 'rate_limit_error' },
    { code: 'slow_down' },
    { code: 'invalid_request_error' },
    { error: { code: 'rate_limit_exceeded' } },
    { data: { code: 'insufficient_quota' } },
  ])('recognizes a structured request refusal: %j', (error) => {
    expect(isProviderRequestRefusal(error)).toBe(true);
  });

  it.each([
    null,
    'Rate limit exceeded',
    { message: 'Rate limit exceeded' },
    { message: '{"code":"rate_limit_exceeded"}' },
    { code: 'server_error' },
    { code: 'api_error' },
    { code: 'overloaded_error' },
    { code: 'unknown_refusal' },
    { status: 503, code: 'rate_limit_exceeded' },
    { status: 200, code: 'insufficient_quota' },
  ])('does not waive usage from an ambiguous failure: %j', (error) => {
    expect(isProviderRequestRefusal(error)).toBe(false);
  });
});

describe('isAccountRefusal [CHAT-R36]', () => {
  /** A refusal as the direct wire throws it. */
  function wire(status: number, body: string): Error {
    return Object.assign(
      new Error(`The model provider answered ${status}: ${body}`),
      { status },
    );
  }

  it.each([
    [
      'spent credit',
      wire(
        402,
        '{"error":{"message":"This request requires more credits, or fewer max_tokens."}}',
      ),
    ],
    ['a rate limit', wire(429, '{"error":{"message":"Rate limit exceeded"}}')],
    ['a refused key', wire(401, '{"error":{"message":"Invalid API key"}}')],
    [
      'a key over its limit',
      wire(403, '{"error":{"message":"Key limit exceeded"}}'),
    ],
    [
      'a plan without the model',
      wire(
        429,
        '{"error":{"code":"1311","message":"Your current subscription plan does not yet include access to GLM-5"}}',
      ),
    ],
  ])('holds for %s', (_name, error) => {
    expect(isAccountRefusal(error)).toBe(true);
  });

  it('reads a plan without the model as that, not as a refused key', () => {
    expect(
      classifyChatErrorCode(
        wire(
          403,
          'Your current subscription plan does not yet include access to this model',
        ),
      ),
    ).toBe('model_not_entitled');
  });

  it.each([
    [
      'a moderation flag',
      wire(
        403,
        '{"error":{"message":"Your chosen model requires moderation and your input was flagged for violence"}}',
      ),
    ],
    [
      'a guardrail',
      wire(
        403,
        '{"error":{"message":"Blocked by guardrail: prompt injection"}}',
      ),
    ],
    [
      'a content filter',
      wire(
        400,
        '{"error":{"code":"content_filter","message":"The response was filtered"}}',
      ),
    ],
    [
      'a schema naming a key',
      wire(
        400,
        '{"error":{"message":"Invalid schema for function: unknown key strict"}}',
      ),
    ],
    [
      'a path naming 402',
      wire(400, '{"error":{"message":"messages.402.content: field required"}}'),
    ],
    ['an unknown model', wire(404, '{"error":{"message":"model not found"}}')],
    ['a provider fault', wire(500, '{"error":{"message":"internal error"}}')],
    ['an unreachable host', new Error('fetch failed')],
  ])('does not hold for %s', (_name, error) => {
    expect(isAccountRefusal(error)).toBe(false);
  });
});

describe('classifyChatErrorCode', () => {
  it('classifies funds errors by status and by message', () => {
    expect(classifyChatErrorCode({ status: 402 })).toBe('credit_exhausted');
    expect(
      classifyChatErrorCode({ message: 'This request requires more credits' }),
    ).toBe('credit_exhausted');
    expect(
      classifyChatErrorCode({ message: 'You can only afford 10 tokens' }),
    ).toBe('credit_exhausted');
  });

  it("classifies Z.ai's account refusals, which arrive as HTTP 429, before rate limits", () => {
    // The generation layer wraps the provider body into the message; the
    // classifier must read the refusal out of that text, not just a code.
    const wrapped =
      'The model provider answered 429: {"error":{"code":"1311","message":"Your current subscription plan does not yet include access to GLM-5V-Turbo"}}';
    expect(classifyChatErrorCode({ status: 429, message: wrapped })).toBe(
      'model_not_entitled',
    );
    expect(classifyChatErrorCode({ status: 429, code: '1311' })).toBe(
      'model_not_entitled',
    );
    expect(
      classifyChatErrorCode({
        message: 'This model is not included in your plan.',
      }),
    ).toBe('model_not_entitled');
    expect(
      classifyChatErrorCode({
        status: 429,
        message:
          '429 Insufficient balance or no resource package. Please recharge.',
      }),
    ).toBe('credit_exhausted');
    expect(classifyChatErrorCode({ status: 429, code: '1113' })).toBe(
      'credit_exhausted',
    );
    // A real rate limit still reads as one.
    expect(
      classifyChatErrorCode({ status: 429, message: 'Too many requests' }),
    ).toBe('rate_limited');
  });

  it('reads the provider code out of the real wire shapes, not only a flat field', () => {
    // The direct wire wraps the provider body into its sentence with the
    // status attached — the code is inside the JSON text, the wording may
    // be anything (a localized message, a rewrite).
    expect(
      classifyChatErrorCode({
        status: 429,
        message:
          'The model provider answered 429: {"error":{"code":"1311","message":"当前套餐不包含该模型"}}',
      }),
    ).toBe('model_not_entitled');
    expect(
      classifyChatErrorCode({
        status: 429,
        message:
          'The model provider answered 429: {"error":{"code":"1113","message":"余额不足"}}',
      }),
    ).toBe('credit_exhausted');
    // An SDK error nests the provider body under `error`.
    expect(
      classifyChatErrorCode({
        status: 429,
        error: { code: '1311', message: 'refused' },
      }),
    ).toBe('model_not_entitled');
    expect(classifyChatErrorCode({ status: 429, error: { code: 1113 } })).toBe(
      'credit_exhausted',
    );
  });

  it('classifies the platform’s own model refusals as model_not_found', () => {
    expect(
      classifyChatErrorCode({
        data: {
          code: 'CHAT_PROVIDER_UNAVAILABLE',
          message:
            'Provider "a" no longer serves model "m" in this organization.',
        },
      }),
    ).toBe('model_not_found');
    expect(
      classifyChatErrorCode({
        data: {
          code: 'CHAT_MODEL_UNKNOWN',
          message: 'No model "m" is available in this organization.',
        },
      }),
    ).toBe('model_not_found');
  });

  it('classifies auth errors by 401/403 and message', () => {
    expect(classifyChatErrorCode({ status: 401 })).toBe('auth_error');
    expect(classifyChatErrorCode({ status: 403 })).toBe('auth_error');
    expect(classifyChatErrorCode({ message: 'invalid api key' })).toBe(
      'auth_error',
    );
  });

  it('classifies model-not-found by 404 and message', () => {
    expect(classifyChatErrorCode({ status: 404 })).toBe('model_not_found');
    expect(
      classifyChatErrorCode({ message: 'The model gpt-x was not found' }),
    ).toBe('model_not_found');
  });

  it('classifies a refusal of the tools as model_no_tools, ahead of its 404', () => {
    expect(
      classifyChatErrorCode({
        status: 404,
        message:
          'The model provider answered 404: {"error":{"message":"No endpoints found that support tool use. Try disabling \\"rag_search\\".","code":404}}',
      }),
    ).toBe('model_no_tools');
    expect(
      classifyChatErrorCode({
        data: {
          code: 'CHAT_MODEL_TOOLS_UNSUPPORTED',
          message: 'Model "m" takes no tools.',
        },
      }),
    ).toBe('model_no_tools');
  });

  it('distinguishes unreachable host from transient provider error', () => {
    expect(classifyChatErrorCode({ code: 'ECONNREFUSED' })).toBe(
      'provider_unreachable',
    );
    expect(classifyChatErrorCode({ code: 'ENOTFOUND' })).toBe(
      'provider_unreachable',
    );
    expect(classifyChatErrorCode({ message: 'fetch failed' })).toBe(
      'provider_unreachable',
    );
    // resets/timeouts/5xx stay transient
    expect(classifyChatErrorCode({ code: 'ECONNRESET' })).toBe(
      'provider_error',
    );
    expect(classifyChatErrorCode({ status: 503 })).toBe('provider_error');
    expect(classifyChatErrorCode({ message: 'Request timed out' })).toBe(
      'provider_error',
    );
  });

  it('reads a self-hosted server without room for a prompt as the provider’s trouble, not as a prompt that is too long', () => {
    const body =
      '{"error": {"message": "Prefill context too large for available memory (pre-chunk guard at 3072 tokens)", "code": "prefill_memory_exceeded", "estimated_bytes": 21474836480, "limit_bytes": 17179869184}, "type": "error"}';
    // Refused before the answer began, and on the stream it had opened.
    expect(
      classifyChatErrorCode(
        Object.assign(new Error(`The model provider answered 400: ${body}`), {
          status: 400,
        }),
      ),
    ).toBe('provider_error');
    expect(classifyChatErrorCode({ code: 'prefill_memory_aborted' })).toBe(
      'provider_error',
    );
  });

  it('classifies rate limits, content filter, context length', () => {
    expect(classifyChatErrorCode({ status: 429 })).toBe('rate_limited');
    expect(classifyChatErrorCode({ message: 'content policy violation' })).toBe(
      'content_filter',
    );
    expect(
      classifyChatErrorCode({ message: 'maximum context length exceeded' }),
    ).toBe('context_length');
  });

  it('reads a guardrail block or a flagged input as a content filter', () => {
    expect(
      classifyChatErrorCode({
        status: 400,
        message: 'Blocked by guardrail: prompt injection detected',
      }),
    ).toBe('content_filter');
    expect(
      classifyChatErrorCode({
        status: 400,
        message: 'Your input was flagged for violence',
      }),
    ).toBe('content_filter');
  });

  it('reads a tokens-per-minute rate limit as a rate limit, not an output cap', () => {
    // OpenAI's most common refusal names "tokens" and "Limit" in one
    // sentence; the broad token_limit match used to claim it, and the reader
    // was told to shorten a request that only had to wait.
    const tpm =
      'Rate limit reached for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 30000, Used 28000, Requested 3000. Please try again in 2s.';
    expect(
      classifyChatErrorCode({
        status: 429,
        message: `The model provider answered 429: {"error":{"message":"${tpm}","type":"tokens","code":"rate_limit_exceeded"}}`,
      }),
    ).toBe('rate_limited');
    // The same refusal reported inside an opened stream.
    expect(
      classifyChatErrorCode({
        status: 429,
        code: '429',
        message: `The model provider ended the reply with an error: ${tpm} (429)`,
      }),
    ).toBe('rate_limited');
    // A real output cap still reads as one.
    expect(
      classifyChatErrorCode({
        message: 'This model has a token limit of 4096 output tokens.',
      }),
    ).toBe('token_limit');
    // So does one request larger than the whole per-minute allowance: a 429
    // no wait lifts, whose remedy is a smaller request.
    expect(
      classifyChatErrorCode({
        status: 429,
        message:
          'The model provider answered 429: {"error":{"message":"Request too large for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 30000, Requested 36000. The input or output tokens must be reduced in order to run successfully.","type":"tokens","code":"rate_limit_exceeded"}}',
      }),
    ).toBe('token_limit');
  });

  it('classifies OpenRouter output-budget-in-context errors as output_cap_too_high', () => {
    expect(
      classifyChatErrorCode({
        message:
          "This endpoint's maximum context length is 1048576 tokens. However, you requested about 1064907 tokens (3270 of text input, 13061 of tool input, 1048576 in the output).",
      }),
    ).toBe('output_cap_too_high');
  });

  it('prefers operator-config parameter mismatch over token_limit', () => {
    expect(
      classifyChatErrorCode({
        message:
          "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens'",
      }),
    ).toBe('unsupported_parameter');
    expect(
      classifyChatErrorCode({
        message: 'max_tokens is too large: 32768; supports at most 16384',
      }),
    ).toBe('output_cap_too_high');
  });

  it('classifies OpenAI combination rejections as unsupported_parameter', () => {
    // Observed 2026-08-14 on gpt-5.5: tools + any reasoning effort above
    // "none" are refused together on /v1/chat/completions.
    expect(
      classifyChatErrorCode({
        status: 400,
        message:
          "Function tools with reasoning_effort are not supported for gpt-5.5 in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
      }),
    ).toBe('unsupported_parameter');
  });

  it('accepts a raw string and falls back to generic', () => {
    expect(classifyChatErrorCode('429 too many requests')).toBe('rate_limited');
    expect(classifyChatErrorCode('something weird happened')).toBe('generic');
    expect(classifyChatErrorCode(null)).toBe('generic');
  });

  it('reads a platform refusal by its data code and sentence', () => {
    const appError = (code: string, message: string) =>
      Object.assign(new Error(JSON.stringify({ code, message })), {
        data: { code, message },
      });
    expect(
      classifyChatErrorCode(
        appError('CREDENTIAL_DISABLED', 'Credential "Chat key" is disabled'),
      ),
    ).toBe('auth_error');
    expect(
      classifyChatErrorCode(
        appError('CREDENTIAL_KEY_ROTATED', 'encrypted under a previous key'),
      ),
    ).toBe('auth_error');
    expect(
      classifyChatErrorCode(
        appError('CREDENTIAL_NONE_CONFIGURED', 'No default credential'),
      ),
    ).toBe('missing_api_key');
    expect(
      classifyChatErrorCode(
        appError('CREDENTIAL_ENV_UNSET', 'The env var is empty or unset'),
      ),
    ).toBe('missing_api_key');
    // An unknown code still classifies on the sentence, not the JSON blob.
    expect(
      classifyChatErrorCode(
        appError('SOMETHING_ELSE', 'Rate limit reached on the provider'),
      ),
    ).toBe('rate_limited');
  });

  it('treats missing-provider / missing-key as missing_api_key', () => {
    expect(
      classifyChatErrorCode({
        message: 'Uncaught NoProviderAvailableError: no providers',
      }),
    ).toBe('missing_api_key');
    expect(
      classifyChatErrorCode({ message: 'MissingApiKeyError: no key' }),
    ).toBe('missing_api_key');
  });
});

describe('the pipeline’s own busy claim', () => {
  it('classifies THREAD_BUSY as thread_busy, never the generic bucket', () => {
    const busy = Object.assign(
      new Error('This conversation is already generating a response.'),
      { code: 'THREAD_BUSY' },
    );
    expect(classifyChatErrorCode(busy)).toBe('thread_busy');
    expect(
      decodeChatError(encodeChatError({ code: 'thread_busy', raw: 'busy' }))
        .code,
    ).toBe('thread_busy');
  });
});

describe('the budget admission', () => {
  const sentence =
    'Usage limit reached. Your daily request limit is used up until 2026-09-16T00:00:00.000Z.';

  it('classifies BUDGET_EXCEEDED as budget_exceeded, never a rate limit or spent credits', () => {
    const refusal = new AppError({
      code: 'BUDGET_EXCEEDED',
      message: sentence,
    });
    expect(classifyChatErrorCode(refusal)).toBe('budget_exceeded');
    expect(CHAT_ERROR_I18N_KEY.budget_exceeded).toBe('errorHintBudgetExceeded');
  });

  it('records the refusal’s own sentence, not its serialized payload', () => {
    const refusal = new AppError({
      code: 'BUDGET_EXCEEDED',
      message: sentence,
    });
    expect(describeChatError(refusal, 'The turn could not be started.')).toBe(
      sentence,
    );
  });
});

describe('isChatErrorCode', () => {
  it('accepts every declared code and rejects others', () => {
    for (const code of CHAT_ERROR_CODES) {
      expect(isChatErrorCode(code)).toBe(true);
    }
    expect(isChatErrorCode('nope')).toBe(false);
    expect(isChatErrorCode(42)).toBe(false);
  });
});

describe('i18n key coverage', () => {
  it('maps every code to a base i18n key', () => {
    for (const code of CHAT_ERROR_CODES) {
      expect(CHAT_ERROR_I18N_KEY[code]).toMatch(/^error/);
    }
  });
});

describe('describeChatError', () => {
  it('prefers the refusal sentence over the serialized payload', () => {
    const error = Object.assign(new Error('{"code":"X","message":"Plain"}'), {
      data: { code: 'X', message: 'Plain words.' },
    });
    expect(describeChatError(error, 'fallback')).toBe('Plain words.');
    expect(describeChatError(new Error('boom'), 'fallback')).toBe('boom');
    expect(describeChatError('not an error', 'fallback')).toBe('fallback');
  });
});

describe('a budget failure names whose cap it is', () => {
  it('round-trips the scope of the cap beside the code [GOV-R14]', () => {
    expect(
      decodeChatError(
        encodeChatError({
          code: 'budget_exceeded',
          raw: 'Usage limit reached.',
          budgetScope: 'project',
        }),
      ),
    ).toMatchObject({ code: 'budget_exceeded', budgetScope: 'project' });
    // A row written before the scope rode along reads without one.
    expect(
      decodeChatError(encodeChatError({ code: 'budget_exceeded' })),
    ).not.toHaveProperty('budgetScope', expect.anything());
  });
});

describe('encodeChatError / decodeChatError', () => {
  it('round-trips structured fields', () => {
    const encoded = encodeChatError({
      code: 'credit_exhausted',
      provider: 'openrouter',
      model: 'anthropic/claude-opus-4.8',
      triedCount: 3,
      raw: 'HTTP 402: requires more credits',
    });
    const decoded = decodeChatError(encoded);
    expect(decoded.code).toBe('credit_exhausted');
    expect(decoded.provider).toBe('openrouter');
    expect(decoded.model).toBe('anthropic/claude-opus-4.8');
    expect(decoded.triedCount).toBe(3);
    expect(decoded.raw).toBe('HTTP 402: requires more credits');
  });

  it('survives raw messages containing newlines and special chars', () => {
    const raw = 'line one\nline two: {"a":1}\nat /node_modules/x.ts:1:2';
    const decoded = decodeChatError(
      encodeChatError({ code: 'provider_error', raw }),
    );
    expect(decoded.code).toBe('provider_error');
    expect(decoded.raw).toBe(raw);
  });

  it('treats legacy (un-enveloped) errors as raw only', () => {
    const decoded = decodeChatError('plain provider error string');
    expect(decoded.code).toBeUndefined();
    expect(decoded.raw).toBe('plain provider error string');
  });

  it('returns empty object for undefined', () => {
    expect(decodeChatError(undefined)).toEqual({});
  });

  it('ignores an unknown code in the envelope', () => {
    const encoded = `TALE_ERR1 ${encodeURIComponent(
      JSON.stringify({ code: 'bogus', provider: 'x' }),
    )}\nraw`;
    const decoded = decodeChatError(encoded);
    expect(decoded.code).toBeUndefined();
    expect(decoded.provider).toBe('x');
    expect(decoded.raw).toBe('raw');
  });
});
