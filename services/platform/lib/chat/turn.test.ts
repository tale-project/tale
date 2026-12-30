import {
  harnessDefinitionSchema,
  modelCatalogEntrySchema,
  type HarnessDefinition,
} from '@tale/shared/schemas/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeChatError } from '../shared/chat-errors';
import {
  buildHarnessTable,
  type CredentialAuth,
} from '../shared/providers/resolve_execution';
import { isRecord } from '../utils/type-utils';
import { SHORTENED_TOOL_RESULT_NOTE } from './context';
import type { GuardrailFilter } from './guardrails';
import {
  MAX_TOOL_CALLS_PER_ROUND,
  TOOL_BATCH_POLL_MS,
  TOOL_CALL_OVER_LIMIT_OUTPUT,
} from './tool-batch';
import type { ChatToolExecutor, ToolCallRequest } from './tools';
import {
  attachArtifact,
  CAP_CUT_CALL_OUTPUT,
  CAP_WITHHELD_CALL_OUTPUT,
  chosenSkillCallId,
  fixedLocaleNotice,
  turnClockNotice,
  LAST_TOOL_ROUND_NOTICE,
  MAX_TOOL_ROUNDS,
  MAX_TURN_CANDIDATES,
  MAX_WORK_TOOL_ROUNDS,
  runTurn,
  ThreadBusyError,
  TOOL_BUDGET_SPENT_NOTICE,
  TOOL_CALL_STOPPED_OUTPUT,
  TURN_STEPS,
  type ModelCall,
  type ModelCallRequest,
  type ModelStreamChunk,
  type RefusedCandidate,
  type TurnDeps,
  type TurnRequest,
  type TurnStore,
  type UsageLedgerEntry,
} from './turn';
import {
  estimateJsonTokens,
  estimateTokens,
  type ChatMessage,
  type MessagePart,
} from './types';

/** The clock every test turn runs at (`deps().now`), as the newest message
 * carries it on the wire. */
const CLOCK = turnClockNotice(new Date('2026-07-22T09:00:00.000Z'));

/**
 * The pipeline's contract is its ORDER and its short-circuits. Every outside
 * dependency is a fake here — no provider, no Convex, no network — so what the
 * tests observe is exactly the sequence of steps and what each one did.
 */

const ORG = 'org_1';

function harness(
  slug: string,
  policy: { managed: boolean; byo: boolean },
): HarnessDefinition {
  return harnessDefinitionSchema.parse({
    slug,
    displayName: slug,
    credentialPolicy: policy,
    credentialEnvKeys: ['TALE_GATEWAY_TOKEN'],
    modelIdDialect: 'vendor-native',
    promptTransport: 'stdin-ndjson',
    capabilities: {
      planMode: false,
      steering: false,
      mcp: false,
      resume: false,
    },
    parser: 'hermes-jsonl',
    exec: {
      bin: 'test-harness',
      argv: [{ args: ['--workdir', '${workdir}'] }],
      stdin: { mode: 'json-envelope', envelope: [{ prompt: {} }] },
      ...(policy.managed && {
        env: { managed: { TALE_GATEWAY_TOKEN: '${gateway.token}' } },
      }),
    },
  });
}

const HARNESSES = buildHarnessTable([
  harness('claude-code', { managed: true, byo: true }),
  harness('opencode', { managed: true, byo: false }),
]);

const MODEL = modelCatalogEntrySchema.parse({
  id: 'claude-fable-5',
  provider: 'anthropic',
  tags: ['chat'],
  supportsTools: true,
  supportsVision: true,
  contextWindow: 200_000,
});

const API_KEY_CREDENTIAL: CredentialAuth = { authMethod: 'api-key' };

interface StoreCalls {
  readonly appended: Array<Record<string, unknown>>;
  /** Every streaming-progress write, in order (the full text so far); a
   *  stall's cancel poll carries `poll`. */
  readonly streamed: Array<{
    messageId: string | undefined;
    text: string;
    poll?: true;
  }>;
  /** Every settled-parts write, in order (the authoritative parts-so-far). */
  readonly partsWrites: Array<readonly Record<string, unknown>[]>;
  /** Every settle write into the placeholder. */
  readonly finalized: Array<Record<string, unknown>>;
  readonly generations: string[];
  /** The placeholder messageId each turn-open carried. */
  readonly generationMessageIds: Array<string | undefined>;
  /** Every store call, in order — the setup-cost contract asserts on this. */
  readonly ops: string[];
}

function fakeStore(
  options: {
    cancelAfterStreamWrites?: number;
    /** Report the Stop on the tool-round boundary flush — a cancel that
     *  landed while the round streamed its calls, before the tools ran. */
    cancelOnToolBoundary?: boolean;
    /** Report the Stop on the post-batch verdict read — a cancel that landed
     *  while the tools were executing. */
    cancelOnToolVerdict?: boolean;
  } = {},
): {
  store: TurnStore;
  calls: StoreCalls;
} {
  const calls: StoreCalls = {
    appended: [],
    streamed: [],
    partsWrites: [],
    finalized: [],
    generations: [],
    generationMessageIds: [],
    ops: [],
  };
  return {
    calls,
    store: {
      beginTurn(setup) {
        calls.ops.push('beginTurn');
        // Record the merged open as the row appends it commits, so ordering
        // assertions read the same ledger as before the merge.
        const appendRow = (row: Record<string, unknown>) => {
          calls.appended.push(row);
          return {
            id: `msg_${calls.appended.length}`,
            sequence: calls.appended.length,
          };
        };
        const userMessage =
          setup.userParts !== undefined
            ? appendRow({
                organizationId: setup.organizationId,
                threadId: setup.threadId,
                role: 'user',
                parts: setup.userParts,
              })
            : undefined;
        const assistantMessage = appendRow({
          organizationId: setup.organizationId,
          threadId: setup.threadId,
          role: 'assistant',
          parts: [],
          ...(setup.truncation !== undefined
            ? { truncation: setup.truncation }
            : {}),
        });
        calls.generations.push('begin');
        calls.generationMessageIds.push(assistantMessage.id);
        return Promise.resolve({
          ...(userMessage !== undefined ? { userMessage } : {}),
          assistantMessage,
        });
      },
      appendMessage(message) {
        calls.ops.push('appendMessage');
        calls.appended.push(message);
        return Promise.resolve({
          id: `msg_${calls.appended.length}`,
          sequence: calls.appended.length,
        });
      },
      streamProgress(update) {
        calls.ops.push('streamProgress');
        calls.streamed.push({
          messageId: update.messageId,
          text: update.text,
          ...(update.poll === true ? { poll: true as const } : {}),
        });
        const cancelAt = options.cancelAfterStreamWrites;
        // The tool-round boundary is the only write that is both flushed and
        // empty; the post-batch verdict is the only empty, unflushed one.
        const isEmpty = update.text === '';
        const atBoundary =
          options.cancelOnToolBoundary === true &&
          isEmpty &&
          update.flush === true;
        const atVerdict =
          options.cancelOnToolVerdict === true && isEmpty && !update.flush;
        return Promise.resolve({
          cancelRequested:
            atBoundary ||
            atVerdict ||
            (cancelAt !== undefined && calls.streamed.length >= cancelAt),
        });
      },
      updateAssistantParts(update) {
        calls.ops.push('updateAssistantParts');
        calls.partsWrites.push(update.parts.map((part) => ({ ...part })));
        return Promise.resolve();
      },
      finalizeAssistantMessage(message) {
        calls.ops.push('finalizeAssistantMessage');
        calls.finalized.push(message);
        return Promise.resolve();
      },
      endGeneration() {
        calls.ops.push('endGeneration');
        calls.generations.push('end');
        return Promise.resolve();
      },
    },
  };
}

function streamingModel(chunks: readonly string[]): ModelCall {
  return async function* stream() {
    for (const text of chunks) yield { text };
  };
}

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    organizationId: ORG,
    userId: 'user_1',
    threadId: 'thread_1',
    userText: 'how do I return a printer?',
    history: [],
    locale: 'en',
    agent: { slug: 'assistant', instructions: 'Help with support questions.' },
    mandatoryInstructions: 'Never promise a delivery date.',
    model: MODEL,
    credential: API_KEY_CREDENTIAL,
    executionMode: 'direct',
    ...overrides,
  };
}

function deps(overrides: Partial<TurnDeps> = {}): {
  deps: TurnDeps;
  store: StoreCalls;
  usage: UsageLedgerEntry[];
  chunks: string[];
} {
  const { store, calls } = fakeStore();
  const usage: UsageLedgerEntry[] = [];
  const chunks: string[] = [];
  return {
    store: calls,
    usage,
    chunks,
    deps: {
      harnesses: HARNESSES,
      model: streamingModel(['Return it ', 'within 30 days.']),
      store,
      usage: {
        record(entry) {
          usage.push(entry);
          return Promise.resolve();
        },
      },
      now: () => new Date('2026-07-22T09:00:00.000Z'),
      onChunk: (text) => chunks.push(text),
      ...overrides,
    },
  };
}

function blockingFilter(name: GuardrailFilter['name']): GuardrailFilter {
  return {
    name,
    run() {
      return { kind: 'blocked', categoryIds: ['policy'], matchCount: 1 };
    },
  };
}

function passFilter(name: GuardrailFilter['name'] = 'pii'): GuardrailFilter {
  return {
    name,
    run() {
      return { kind: 'pass' };
    },
  };
}

describe('runTurn — the at-most-one-turn claim [CHAT-R5]', () => {
  it('propagates a busy refusal from the open and never closes the other turn', async () => {
    const { store, calls } = fakeStore();
    const held: TurnStore = {
      ...store,
      beginTurn() {
        calls.ops.push('beginTurn');
        return Promise.reject(new ThreadBusyError('thread_1'));
      },
    };
    const d = deps({ store: held });

    await expect(runTurn(request(), d.deps)).rejects.toBeInstanceOf(
      ThreadBusyError,
    );

    // The generation row belongs to the turn that won it: the loser runs no
    // endGeneration (which would close the winner's turn), appends no
    // refusal row, and never dispatches the model.
    expect(calls.ops).toEqual(['beginTurn']);
    expect(d.chunks).toEqual([]);
    expect(d.usage).toEqual([]);
  });
});

describe('runTurn — the happy path', () => {
  it('runs every step, in the contracted order', async () => {
    const d = deps();
    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    expect(outcome.steps).toEqual([...TURN_STEPS]);
  });

  it('streams the answer through and records what it cost', async () => {
    const d = deps();
    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Return it within 30 days.',
    });
    expect(d.chunks.join('')).toBe('Return it within 30 days.');
    expect(d.usage).toEqual([
      {
        organizationId: ORG,
        userId: 'user_1',
        agentSlug: 'assistant',
        model: 'claude-fable-5',
        provider: 'anthropic',
        // The provider counted nothing: the platform's own estimate, said so.
        calls: [
          {
            inputTokens: expect.any(Number),
            outputTokens: expect.any(Number),
          },
        ],
        estimated: true,
      },
    ]);
  });

  it('says on the reply that its file tools could not be set up [CHAT-R28]', async () => {
    const d = deps();
    const outcome = await runTurn(
      request({ workToolsUnavailable: 'policy_unreadable' }),
      d.deps,
    );

    expect(
      outcome.status === 'completed' && outcome.usage.workToolsUnavailable,
    ).toBe('policy_unreadable');
    const plain = deps();
    const normal = await runTurn(request(), plain.deps);
    expect(normal.status === 'completed' && normal.usage).not.toHaveProperty(
      'workToolsUnavailable',
    );
  });

  it('says on the reply which project agent wrote it, and books it under the agent [CHAT-R41]', async () => {
    const d = deps();
    const outcome = await runTurn(
      request({
        agent: { slug: 'agent_7', instructions: 'Review copy.' },
        author: { id: 'agent_7', name: 'Copy reviewer' },
      }),
      d.deps,
    );
    expect(outcome.status === 'completed' && outcome.usage.agent).toEqual({
      id: 'agent_7',
      name: 'Copy reviewer',
    });
    expect(d.usage).toEqual([
      expect.objectContaining({ userId: 'user_1', agentSlug: 'agent_7' }),
    ]);
    const plain = deps();
    const normal = await runTurn(request(), plain.deps);
    expect(normal.status === 'completed' && normal.usage).not.toHaveProperty(
      'agent',
    );
  });

  it('books the usage against the API key that authenticated the turn', async () => {
    const d = deps();
    await runTurn(request({ apiKeyId: 'key_1' }), d.deps);

    expect(d.usage).toEqual([
      expect.objectContaining({ userId: 'user_1', apiKeyId: 'key_1' }),
    ]);
  });

  it('books the usage of a turn in a project’s thread to the project [GOV-R14]', async () => {
    const d = deps();
    await runTurn(request({ projectId: 'project_1' }), d.deps);
    expect(d.usage).toEqual([
      expect.objectContaining({ userId: 'user_1', projectIds: ['project_1'] }),
    ]);
    const outside = deps();
    await runTurn(request(), outside.deps);
    expect(outside.usage).toEqual([
      expect.not.objectContaining({ projectIds: expect.anything() }),
    ]);
  });

  it('hands the open what the turn may spend, for the host to hold against the caps', async () => {
    const { store } = fakeStore();
    const spends: unknown[] = [];
    const d = deps({
      store: {
        ...store,
        beginTurn(setup) {
          spends.push(setup.spend);
          return store.beginTurn(setup);
        },
      },
    });
    await runTurn(
      request({
        apiKeyId: 'key_1',
        budget: { maxTokens: 128_000, reserveOutputTokens: 4_000 },
        model: {
          ...MODEL,
          pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 1500 },
        },
      }),
      d.deps,
    );

    expect(spends).toEqual([
      {
        userId: 'user_1',
        projectIds: [],
        apiKeyId: 'key_1',
        tokens: expect.any(Number),
        costCents: expect.any(Number),
      },
    ]);
    const [spend] = spends as { tokens: number; costCents: number }[];
    // The output reserve rides on top of the assembled prompt, and both are
    // priced at the model's own rates.
    const promptTokens = (spend?.tokens ?? 0) - 4_000;
    expect(promptTokens).toBeGreaterThan(0);
    expect(spend?.costCents).toBeCloseTo(
      (promptTokens * 300 + 4_000 * 1500) / 1_000_000,
      5,
    );
  });

  it('opens the generation row before streaming and always closes it', async () => {
    const d = deps();
    await runTurn(request(), d.deps);

    expect(d.store.generations).toEqual(['begin', 'end']);
    // The streaming-progress writes double as the turn's heartbeat.
    expect(d.store.streamed.length).toBeGreaterThan(0);
  });

  it('opens the turn with ONE store write before the model dispatches', async () => {
    const { store, calls } = fakeStore();
    let opsAtDispatch: readonly string[] | undefined;
    const model: ModelCall = async function* stream() {
      opsAtDispatch = [...calls.ops];
      yield { text: 'ok' };
    };
    const d = deps({ model, store });
    await runTurn(request(), d.deps);

    // The setup wait is per-syscall: each store round-trip before the first
    // model dispatch is an authenticated callback the backend re-validates
    // one by one. The whole open — user message, placeholder, generation row
    // — must stay ONE call; a second pre-dispatch write is a setup-latency
    // regression.
    expect(opsAtDispatch).toEqual(['beginTurn']);
  });

  it('records what the provider reported instead of its own estimate', async () => {
    const reporting: ModelCall = async function* stream() {
      yield { text: 'answer' };
      yield {
        text: '',
        usage: { inputTokens: 111, outputTokens: 22, totalTokens: 133 },
      };
    };
    const d = deps({ model: reporting });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { inputTokens: 111, outputTokens: 22, totalTokens: 133 },
    });
    expect(d.usage[0]?.calls).toEqual([{ inputTokens: 111, outputTokens: 22 }]);
    expect(d.usage[0]).not.toHaveProperty('estimated');
  });

  it('carries reported cache and reasoning counts, and never invents them', async () => {
    const reporting: ModelCall = async function* stream() {
      yield { text: 'answer' };
      yield {
        text: '',
        usage: {
          inputTokens: 111,
          outputTokens: 22,
          totalTokens: 133,
          cachedInputTokens: 100,
          reasoningTokens: 9,
        },
      };
    };
    const d = deps({ model: reporting });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { cachedInputTokens: 100, reasoningTokens: 9 },
    });
    expect(d.store.finalized[0]).toMatchObject({
      usage: expect.objectContaining({
        cachedInputTokens: 100,
        reasoningTokens: 9,
      }),
    });

    // A provider that reports no such counts leaves the fields absent —
    // hidden by the info panel, not rendered as zero.
    const bare = deps();
    const plain = await runTurn(request(), bare.deps);
    if (plain.status !== 'completed') throw new Error('expected completion');
    expect(plain.usage.cachedInputTokens).toBeUndefined();
    expect(plain.usage.reasoningTokens).toBeUndefined();
  });

  it('stamps the cost estimate only when the catalog prices the model', async () => {
    const pricedModel = modelCatalogEntrySchema.parse({
      id: 'claude-fable-5',
      provider: 'anthropic',
      tags: ['chat'],
      supportsTools: true,
      supportsVision: true,
      contextWindow: 200_000,
      pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 1500 },
    });
    const reporting: ModelCall = async function* stream() {
      yield {
        text: 'answer',
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      };
    };
    const d = deps({ model: reporting });

    const outcome = await runTurn(request({ model: pricedModel }), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    // 1000 in at 300¢/M plus 200 out at 1500¢/M — fractional cents kept.
    expect(outcome.usage.costEstimateCents).toBeCloseTo(0.6, 10);
    expect(d.store.finalized[0]).toMatchObject({
      usage: expect.objectContaining({
        costEstimateCents: outcome.usage.costEstimateCents,
      }),
    });

    // The default model publishes no pricing: no cost claim at all.
    const bare = deps();
    const unpriced = await runTurn(request(), bare.deps);
    if (unpriced.status !== 'completed') throw new Error('expected completion');
    expect(unpriced.usage.costEstimateCents).toBeUndefined();
  });

  it('stamps what the provider said it charged where there is no price here', async () => {
    const charging: ModelCall = async function* stream() {
      yield {
        text: 'answer',
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          chargedUsd: 0.0123,
        },
      };
    };
    const d = deps({ model: charging });
    const outcome = await runTurn(request(), d.deps);
    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.usage.costEstimateCents).toBe(1.23);
    expect(d.usage[0]?.calls).toEqual([
      { inputTokens: 1000, outputTokens: 200, chargedUsd: 0.0123 },
    ]);
  });

  it.each([
    ['openrouter', 1.23],
    // 1,000 × 100 + 200 × 200 cents per million.
    ['my-gateway', 0.14],
  ])(
    'stamps the cost of a priced model at %s as the ledger books it',
    async (provider, cents) => {
      const model: ModelCall = async function* stream() {
        yield {
          text: 'answer',
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            totalTokens: 1200,
            chargedUsd: 0.0123,
          },
        };
      };
      const priced = modelCatalogEntrySchema.parse({
        ...MODEL,
        provider,
        pricing: { inputCentsPerMillion: 100, outputCentsPerMillion: 200 },
      });
      const outcome = await runTurn(
        request({ model: priced }),
        deps({ model }).deps,
      );
      if (outcome.status !== 'completed')
        throw new Error('expected completion');
      expect(outcome.usage.costEstimateCents).toBe(cents);
    },
  );

  it('prices each round at its own prompt’s length, never the sum of them', async () => {
    const tiered = modelCatalogEntrySchema.parse({
      ...MODEL,
      pricing: {
        inputCentsPerMillion: 100,
        outputCentsPerMillion: 0,
        tiers: [
          {
            abovePromptTokens: 200_000,
            inputCentsPerMillion: 200,
            outputCentsPerMillion: 0,
          },
        ],
      },
    });
    const rounds = [150_000, 180_000, 250_000];
    let round = 0;
    const model: ModelCall = async function* stream() {
      const inputTokens = rounds[round] ?? 0;
      round += 1;
      yield {
        text: round === rounds.length ? 'Found it.' : '',
        usage: { inputTokens, outputTokens: 0, totalTokens: inputTokens },
        ...(round === rounds.length
          ? {}
          : {
              toolCalls: [
                { id: `call_${round}`, name: 'rag_search', input: {} },
              ],
            }),
      };
    };
    const d = deps({
      model,
      tools: {
        wireTools: [
          {
            name: 'rag_search',
            description: 'Search the knowledge.',
            parameters: { type: 'object' },
          },
        ],
        execute: () => Promise.resolve({ status: 'ok', results: [] }),
      },
    });
    const outcome = await runTurn(request({ model: tiered }), d.deps);
    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(d.usage[0]?.calls.map((call) => call.inputTokens)).toEqual(rounds);
    // Two rounds at 100¢/M and the one above 200,000 tokens at 200¢/M. The
    // sum, 580,000 tokens, never was a prompt.
    expect(outcome.usage).toMatchObject({
      inputTokens: 580_000,
      costEstimateCents: 15 + 18 + 50,
    });
  });

  it('closes the generation row even when the model call throws', async () => {
    const failing: ModelCall = () => {
      throw new Error('provider exploded');
    };
    const d = deps({ model: failing });

    // A stream failure settles as a REFUSED outcome (surfaced to the user as
    // an error reply), never as an unhandled rejection out of the turn.
    await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
      status: 'refused',
      step: 'stream',
      reason: 'provider exploded',
    });
    expect(d.store.generations).toEqual(['begin', 'end']);
  });

  it('persists the user message, then settles the answer into the placeholder', async () => {
    const d = deps();
    await runTurn(request(), d.deps);

    // The assistant row exists BEFORE the stream (empty placeholder)…
    expect(d.store.appended.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(d.store.appended[1]).toMatchObject({ parts: [] });
    // …the generation row names it…
    expect(d.store.generationMessageIds).toEqual(['msg_2']);
    // …and the settle write carries the answer and its attribution.
    expect(d.store.finalized).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        threadId: 'thread_1',
        messageId: 'msg_2',
        text: 'Return it within 30 days.',
        model: 'claude-fable-5',
        providerSlug: 'anthropic',
      }),
    ]);
  });

  it('streams the growing text into the placeholder as chunks clear', async () => {
    // Empty-filter emit plus a flush persist of the accumulated text.
    const first = 'a'.repeat(150);
    const second = 'b'.repeat(150);
    const d = deps({ model: streamingModel([first, second]) });
    await runTurn(request(), d.deps);

    expect(d.store.streamed.map((w) => w.text)).toEqual([
      first,
      first + second,
      first + second,
    ]);
    expect(new Set(d.store.streamed.map((w) => w.messageId))).toEqual(
      new Set(['msg_2']),
    );
  });

  it('persists a short reply on the first chunk, then again after flush', async () => {
    const short = 'x'.repeat(40);
    const d = deps({ model: streamingModel([short]) });
    await runTurn(request(), d.deps);

    expect(d.store.streamed.map((w) => w.text)).toEqual([short, short]);
  });

  it('skips empty persist writes so they cannot eat the next non-empty window', async () => {
    const short = 'x'.repeat(40);
    const d = deps({
      model: async function* stream() {
        yield { text: '' };
        yield { text: short };
      },
    });
    await runTurn(request(), d.deps);

    expect(d.store.streamed.map((w) => w.text)).toEqual([short, short]);
  });

  it('stamps duration and time-to-first-token into the usage it records', async () => {
    // A clock that advances 100 ms per reading, so the stamps are non-zero
    // and ordered: TTFT is read at the first provider text SSE, duration at
    // settle, both anchored at runTurn start.
    let tick = 0;
    const d = deps({
      now: () => new Date(1_700_000_000_000 + 100 * tick++),
    });

    const outcome = await runTurn(request(), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    const { durationMs, timeToFirstTokenMs } = outcome.usage;
    if (durationMs === undefined || timeToFirstTokenMs === undefined) {
      throw new Error('expected both timing stamps');
    }
    expect(durationMs).toBeGreaterThan(0);
    expect(timeToFirstTokenMs).toBeGreaterThan(0);
    expect(timeToFirstTokenMs).toBeLessThanOrEqual(durationMs);
    expect(d.store.finalized[0]).toMatchObject({
      usage: expect.objectContaining({
        durationMs: outcome.usage.durationMs,
        timeToFirstTokenMs: outcome.usage.timeToFirstTokenMs,
      }),
    });
  });

  it('stamps the TTFT breakdown anchors — setup, first reasoning, first token', async () => {
    let tick = 0;
    const d = deps({
      now: () => new Date(1_700_000_000_000 + 100 * tick++),
      model: async function* stream() {
        yield { text: '', reasoning: 'thinking hard' };
        yield { text: 'Return it within 30 days.' };
      },
    });

    const outcome = await runTurn(request(), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    const { setupMs, timeToFirstReasoningMs, timeToFirstTokenMs, durationMs } =
      outcome.usage;
    if (
      setupMs === undefined ||
      timeToFirstReasoningMs === undefined ||
      timeToFirstTokenMs === undefined ||
      durationMs === undefined
    ) {
      throw new Error('expected the full timing breakdown');
    }
    // The anchors are ordered: setup precedes the first reasoning delta,
    // which precedes the first provider text SSE, all inside the duration.
    expect(setupMs).toBeGreaterThan(0);
    expect(setupMs).toBeLessThanOrEqual(timeToFirstReasoningMs);
    expect(timeToFirstReasoningMs).toBeLessThanOrEqual(timeToFirstTokenMs);
    expect(timeToFirstTokenMs).toBeLessThanOrEqual(durationMs);
  });

  it('stamps TTFT on the first provider text SSE even when filters buffer', async () => {
    let tick = 0;
    const d = deps({
      now: () => new Date(1_700_000_000_000 + 100 * tick++),
      outputFilters: [passFilter()],
      model: async function* stream() {
        yield { text: 'short' };
        yield { text: 'x'.repeat(200) };
      },
    });

    const outcome = await runTurn(request(), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    const { setupMs, timeToFirstTokenMs, durationMs } = outcome.usage;
    if (
      setupMs === undefined ||
      timeToFirstTokenMs === undefined ||
      durationMs === undefined
    ) {
      throw new Error('expected timing stamps');
    }
    expect(setupMs).toBeLessThanOrEqual(timeToFirstTokenMs);
    expect(timeToFirstTokenMs).toBeLessThanOrEqual(durationMs);
    expect(timeToFirstTokenMs).toBeLessThan(durationMs);
  });

  it('leaves the reasoning anchor absent when the turn never reasoned', async () => {
    let tick = 0;
    const d = deps({
      now: () => new Date(1_700_000_000_000 + 100 * tick++),
    });

    const outcome = await runTurn(request(), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.usage.timeToFirstReasoningMs).toBeUndefined();
    expect(outcome.usage.setupMs).toBeGreaterThan(0);
  });

  it('resend mode re-runs the prompt without persisting it twice', async () => {
    const d = deps();
    const outcome = await runTurn(
      request({ appendUserMessage: false }),
      d.deps,
    );

    if (outcome.status !== 'completed') throw new Error('expected completion');
    // Only the assistant placeholder was appended — no second user row.
    expect(d.store.appended.map((m) => m.role)).toEqual(['assistant']);
    // The prompt still reached the model as the newest turn.
    expect(outcome.context.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: `how do I return a printer?${CLOCK}` }],
    });
  });

  it('settles a mid-stream failure into the placeholder without erasing partial text', async () => {
    const failing: ModelCall = async function* stream() {
      yield { text: 'partial ' };
      throw new Error('provider exploded');
    };
    const d = deps({ model: failing });

    await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
      status: 'refused',
      step: 'stream',
    });
    // No `text` on the settle write: the row keeps what streamed in. The
    // error lands as the structured envelope carrying a classified code.
    expect(d.store.finalized).toEqual([
      expect.objectContaining({ messageId: 'msg_2' }),
    ]);
    const decoded = decodeChatError(
      d.store.finalized[0]?.error as string | undefined,
    );
    expect(decoded.code).toBeDefined();
    expect(decoded.raw).toBe('provider exploded');
    expect(d.store.finalized[0]).not.toHaveProperty('text');
  });

  it('resolves the sampling once and hands it to the model call', async () => {
    const seen: Array<unknown> = [];
    const capturing: ModelCall = (call) => {
      seen.push(call.sampling);
      return (async function* () {
        yield { text: 'ok' };
      })();
    };
    const d = deps({ model: capturing });

    // No effort on a plain model: today's defaults, unchanged.
    await runTurn(request(), d.deps);
    expect(seen[0]).toEqual({ maxTokens: 4096, temperature: 0.7 });

    // An effort on a reasoning model rides the call as the resolved control.
    const reasoningModel = modelCatalogEntrySchema.parse({
      id: 'claude-fable-5',
      provider: 'anthropic',
      tags: ['chat'],
      supportsTools: true,
      supportsVision: true,
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      reasoning: { knob: 'budget-tokens' },
    });
    await runTurn(
      request({ model: reasoningModel, reasoningEffort: 'medium' }),
      d.deps,
    );
    // The full declared 64k ceiling rides the wire — the answer keeps what
    // the 8192 thinking budget leaves of it, not a 4096-token constant.
    expect(seen[1]).toEqual({
      maxTokens: 64_000,
      reasoning: { kind: 'thinking', budgetTokens: 8192 },
    });
  });

  it('assembles the context from the one contract', async () => {
    const d = deps();
    const outcome = await runTurn(request(), d.deps);

    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.context.blocks.map((block) => block.id)).toEqual([
      'mandatory-instructions',
      'agent-instructions',
      'untrusted-content-rules',
      'cache-breakpoint',
      'runtime-directives',
      'message-history',
    ]);
    // The user's message is the newest entry the model sees, with the
    // turn's clock on it.
    expect(outcome.context.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: `how do I return a printer?${CLOCK}` }],
    });
  });
});

describe('runTurn — input guardrails', () => {
  it('short-circuits: nothing after the refusal runs [CHAT-R8]', async () => {
    const model = vi.fn();
    const d = deps({
      model: model as unknown as ModelCall,
      inputFilters: [blockingFilter('chat_filter')],
    });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('refused');
    expect(outcome.steps).toEqual(['input-guardrails']);
    expect(model).not.toHaveBeenCalled();
    expect(d.usage).toEqual([]);
    expect(d.store.generations).toEqual([]);
  });

  it('records the user message and the refusal on the thread so the UI can explain it [CHAT-R8]', async () => {
    const d = deps({ inputFilters: [blockingFilter('chat_filter')] });
    await runTurn(request(), d.deps);

    // The transcript shows what was refused: the user's row first, then
    // the blocked reply — never a refusal answering a message that is not
    // there.
    expect(d.store.appended).toEqual([
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', text: 'how do I return a printer?' }],
      }),
      expect.objectContaining({
        role: 'assistant',
        blockedReason: expect.stringContaining('chat_filter'),
      }),
    ]);
    expect(d.store.generations).toEqual([]);
  });

  it('persists the text as the chain left it when a later step blocks', async () => {
    const masking: GuardrailFilter = {
      name: 'pii',
      run: (text) => ({
        kind: 'modified',
        text: text.replace('printer', '[ITEM]'),
        categoryIds: ['item'],
        matchCount: 1,
      }),
    };
    const d = deps({
      inputFilters: [masking, blockingFilter('moderation_provider')],
    });
    await runTurn(request(), d.deps);

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'how do I return a [ITEM]?' }],
    });
  });

  it('keeps a refused message from every model, its title’s too, and names the key that sent it [CHAT-R8]', async () => {
    const d = deps({ inputFilters: [blockingFilter('chat_filter')] });
    await runTurn(request({ apiKeyId: 'key-1' }), d.deps);

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      apiKeyId: 'key-1',
      nameWithoutModel: true,
    });
  });

  it('names the key on a message the execution refused, and lets a model name its thread', async () => {
    const d = deps();
    await runTurn(
      request({
        apiKeyId: 'key-1',
        credential: {
          authMethod: 'subscription-key',
          constraints: { execution: 'sandbox', harness: 'claude-code' },
        },
        executionMode: 'direct',
      }),
      d.deps,
    );

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      apiKeyId: 'key-1',
    });
    expect(d.store.appended[0]).not.toHaveProperty('nameWithoutModel');
  });

  it('appends only the refusal on a regenerate — the user row already exists [CHAT-R8]', async () => {
    const d = deps({ inputFilters: [blockingFilter('chat_filter')] });
    await runTurn(request({ appendUserMessage: false }), d.deps);

    expect(d.store.appended.map((m) => m.role)).toEqual(['assistant']);
  });

  it('sends the model the rewritten text when a filter masked something', async () => {
    const seen: ChatMessage[][] = [];
    const capturing: ModelCall = (call) => {
      seen.push([...call.messages]);
      return (async function* () {
        yield { text: 'ok' };
      })();
    };
    const d = deps({
      model: capturing,
      inputFilters: [
        {
          name: 'pii',
          run: (text) => ({
            kind: 'modified',
            text: text.replace('a@b.com', '[EMAIL]'),
            categoryIds: ['email'],
            matchCount: 1,
          }),
        },
      ],
    });

    await runTurn(request({ userText: 'mail me at a@b.com' }), d.deps);

    expect(JSON.stringify(seen[0])).toContain('[EMAIL]');
    expect(JSON.stringify(seen[0])).not.toContain('a@b.com');
  });
});

describe('runTurn — execution resolution', () => {
  it('runs a Responses-only tool model directly and hands its tool API to the model call', async () => {
    const seen: ModelCallRequest[] = [];
    const recorder: ModelCall = async function* recorder(call) {
      seen.push(call);
      yield { text: 'ok' };
    };
    const outcome = await runTurn(
      request({
        model: { ...MODEL, toolCallingApi: 'responses' },
        executionMode: 'direct',
      }),
      deps({ model: recorder }).deps,
    );
    expect(outcome).toMatchObject({ status: 'completed' });
    expect(seen[0]?.execution).toEqual({ mode: 'direct' });
    expect(seen[0]?.toolCallingApi).toBe('responses');

    // A model that declares no tool API leaves the field off the call.
    await runTurn(request(), deps({ model: recorder }).deps);
    expect(seen[1]).not.toHaveProperty('toolCallingApi');
  });

  it('refuses before the model call when the credential forbids the mode', async () => {
    const model = vi.fn();
    const d = deps({ model: model as unknown as ModelCall });

    const outcome = await runTurn(
      request({
        credential: {
          authMethod: 'subscription-key',
          constraints: { execution: 'sandbox', harness: 'claude-code' },
        },
        executionMode: 'direct',
      }),
      d.deps,
    );

    expect(outcome).toMatchObject({
      status: 'refused',
      step: 'resolve-execution',
    });
    expect(outcome.steps).toEqual(['input-guardrails', 'resolve-execution']);
    expect(model).not.toHaveBeenCalled();
  });

  it('forces the harness a subscription credential is bound to', async () => {
    const d = deps();
    const outcome = await runTurn(
      request({
        credential: {
          authMethod: 'subscription-key',
          constraints: { execution: 'sandbox', harness: 'claude-code' },
        },
        executionMode: 'sandbox',
        harness: 'claude-code',
      }),
      d.deps,
    );

    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.execution).toMatchObject({ mode: 'sandbox' });
  });

  it('refuses a sandbox harness the credential is not bound to', async () => {
    const d = deps();
    const outcome = await runTurn(
      request({
        credential: {
          authMethod: 'subscription-key',
          constraints: { execution: 'sandbox', harness: 'claude-code' },
        },
        executionMode: 'sandbox',
        harness: 'opencode',
      }),
      d.deps,
    );

    expect(outcome).toMatchObject({
      status: 'refused',
      step: 'resolve-execution',
    });
  });
});

describe('runTurn — output guardrails', () => {
  it('filters mid-stream: the client never sees the unfiltered text', async () => {
    const d = deps({
      model: streamingModel(['reach me at a@b.com right away']),
      outputFilters: [
        {
          name: 'pii',
          run: (text) => ({
            kind: 'modified',
            text: text.replace('a@b.com', '[EMAIL]'),
            categoryIds: ['email'],
            matchCount: 1,
          }),
        },
      ],
    });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'reach me at [EMAIL] right away',
    });
    expect(d.chunks.join('')).not.toContain('a@b.com');
  });

  it('stops the stream on a refusal and still records the usage it spent', async () => {
    const d = deps({
      model: streamingModel(['a'.repeat(200), 'more text']),
      outputFilters: [blockingFilter('moderation_provider')],
    });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'refused',
      step: 'output-guardrails',
    });
    expect(outcome.steps).toEqual([
      'input-guardrails',
      'resolve-execution',
      'assemble-context',
      'stream',
      'output-guardrails',
      'usage-ledger',
    ]);
    expect(d.chunks).toEqual([]);
    expect(d.usage).toHaveLength(1);
    // The refusal settles into the placeholder the turn streamed into.
    expect(d.store.finalized.at(-1)).toMatchObject({
      blockedReason: expect.stringContaining('moderation_provider'),
    });
    expect(d.store.generations).toEqual(['begin', 'end']);
  });
});

describe('runTurn — the tool loop', () => {
  function fakeExecutor(output: unknown = { status: 'ok', results: [] }): {
    executor: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    return {
      executed,
      executor: {
        wireTools: [
          {
            name: 'rag_search',
            description: 'Search the knowledge.',
            parameters: { type: 'object' },
          },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve(output);
        },
      },
    };
  }

  /** Round 1 answers with a tool call, round 2 with the final text. */
  function oneToolRoundModel(): {
    model: ModelCall;
    requests: ModelCallRequest[];
  } {
    const requests: ModelCallRequest[] = [];
    return {
      requests,
      model: async function* stream(modelRequest) {
        requests.push(modelRequest);
        if (requests.length === 1) {
          yield { text: 'Let me check. ' };
          yield {
            text: '',
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              totalTokens: 110,
              cachedInputTokens: 60,
            },
            toolCalls: [
              { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
            ],
          };
          return;
        }
        yield { text: 'Found it: 30 days.' };
        yield {
          text: '',
          usage: {
            inputTokens: 150,
            outputTokens: 8,
            totalTokens: 158,
            cachedInputTokens: 40,
          },
        };
      },
    };
  }

  it('raises the turn’s hold before each further round, by the round’s worst case [GOV-R5]', async () => {
    const { model } = oneToolRoundModel();
    const { executor } = fakeExecutor({ status: 'ok', hits: 3 });
    const d = deps({ model, tools: executor });
    const holds: Array<{ tokens: number; costCents: number }> = [];
    d.deps.store.holdNextRound = (round) => {
      holds.push({ tokens: round.tokens, costCents: round.costCents });
      return Promise.resolve();
    };

    await runTurn(request(), d.deps);

    // One tool round, so one further round: held once, on a transcript
    // that now carries the round's call and result.
    expect(holds).toHaveLength(1);
    expect(holds[0]?.tokens).toBeGreaterThan(0);
  });

  it('keeps answering when raising the hold fails', async () => {
    const { model } = oneToolRoundModel();
    const { executor } = fakeExecutor();
    const d = deps({ model, tools: executor });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    d.deps.store.holdNextRound = () =>
      Promise.reject(new Error('connection reset'));

    await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
      status: 'completed',
      text: 'Found it: 30 days.',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('for its next round failed'),
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('sends an earlier page whole, and shortens it once the reply’s own results need the room (#5356)', async () => {
    const page = {
      url: 'https://docs.tale.dev/platform/projects/project-agents',
      content: 'a'.repeat(60_000),
    };
    const history: ChatMessage[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'How do I add an agent?' }],
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            callId: 'earlier',
            capabilityId: 'web_fetch',
            input: { url: page.url },
          },
          {
            type: 'tool-result',
            callId: 'earlier',
            capabilityId: 'web_fetch',
            output: page,
            structured: true,
          },
          { type: 'text', text: 'Open the project and add one under Agents.' },
        ],
      },
    ];
    const { model, requests } = oneToolRoundModel();
    // This round reads as much again: the window holds the earlier page or
    // this result whole, not both.
    const found = { status: 'ok', content: 'b'.repeat(60_000) };
    const { executor } = fakeExecutor(found);
    const d = deps({ model, tools: executor });

    await runTurn(
      request({
        history,
        budget: { maxTokens: 30_000, reserveOutputTokens: 1_000 },
      }),
      d.deps,
    );

    const result = (round: ModelCallRequest | undefined, callId: string) =>
      round?.messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === 'tool-result' && part.callId === callId);
    expect(requests).toHaveLength(2);
    expect(result(requests[0], 'earlier')).toMatchObject({ output: page });
    expect(result(requests[1], 'earlier')).toMatchObject({
      output: { note: SHORTENED_TOOL_RESULT_NOTE },
    });
    expect(result(requests[1], 'call_1')).toMatchObject({ output: found });
    // Shortening was enough: no message was dropped to make room.
    expect(requests[1]?.messages.slice(0, 2)).toEqual([
      history[0],
      expect.objectContaining({ role: 'assistant' }),
    ]);
  });

  it('executes the calls, settles parts in order, and answers', async () => {
    const { model, requests } = oneToolRoundModel();
    const { executor, executed } = fakeExecutor({ status: 'ok', hits: 3 });
    const d = deps({ model, tools: executor });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Found it: 30 days.',
    });
    expect(executed).toEqual([
      { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
    ]);
    // The tool-round tail reset still writes empty text with flush — it
    // must not be skipped as an empty persistProgress.
    expect(d.store.streamed.some((write) => write.text === '')).toBe(true);
    // Round 1 settled its text and call BEFORE the tool ran; the result
    // followed; the finalize carried the whole ordered record.
    expect(d.store.partsWrites[0]).toEqual([
      { type: 'text', text: 'Let me check. ' },
      {
        type: 'tool-call',
        callId: 'call_1',
        capabilityId: 'rag_search',
        input: { query: 'returns' },
      },
    ]);
    expect(d.store.partsWrites[1]?.at(-1)).toMatchObject({
      type: 'tool-result',
      callId: 'call_1',
      output: { status: 'ok', hits: 3 },
      structured: true,
    });
    const finalParts = d.store.finalized[0]?.parts as MessagePart[];
    expect(finalParts.map((part) => part.type)).toEqual([
      'text',
      'tool-call',
      'tool-result',
      'text',
    ]);
    // Both rounds were billed; the ledger carries the sum — cache reads
    // included — and a turn that stayed inside the round budget carries no
    // step-limit mark.
    expect(outcome.status === 'completed' && outcome.usage).toMatchObject({
      inputTokens: 250,
      outputTokens: 18,
      totalTokens: 268,
      cachedInputTokens: 100,
    });
    expect(
      outcome.status === 'completed' && outcome.usage.stepLimitHit,
    ).toBeUndefined();
    // Round 2 replayed the settled parts as the turn's own transcript tail.
    const roundTwoTail = requests[1]?.messages.at(-1);
    expect(roundTwoTail?.role).toBe('assistant');
    expect(roundTwoTail?.parts.map((part) => part.type)).toEqual([
      'text',
      'tool-call',
      'tool-result',
    ]);
  });

  it('offers no tools when the lane equips none', async () => {
    const { model, requests } = oneToolRoundModel();
    const d = deps({ model });

    await runTurn(request(), d.deps);

    expect(requests[0]?.tools).toBeUndefined();
  });

  it('withholds the tools once the round budget is spent', async () => {
    const requests: ModelCallRequest[] = [];
    const alwaysCalling: ModelCall = async function* stream(req) {
      requests.push(req);
      if (
        req.tools !== undefined &&
        req.tools.length > 0 &&
        req.toolsWithheld !== true
      ) {
        yield {
          text: '',
          toolCalls: [
            {
              id: `call_${requests.length}`,
              name: 'rag_search',
              input: { query: 'again' },
            },
          ],
        };
        return;
      }
      yield { text: 'Final answer without tools.' };
    };
    const { executor, executed } = fakeExecutor();
    const d = deps({ model: alwaysCalling, tools: executor });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Final answer without tools.',
    });
    expect(executed).toHaveLength(MAX_TOOL_ROUNDS);
    expect(requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    // The forced round lists the tools for a wire that refuses a transcript
    // of tool calls without their definitions, and forbids calling them.
    expect(requests.at(-1)?.toolsWithheld).toBe(true);
    expect(requests.at(-1)?.tools?.length).toBeGreaterThan(0);
    expect(
      requests.slice(0, -1).every((req) => req.toolsWithheld === undefined),
    ).toBe(true);
    // The budget is steered, not silent. The last offered round tells the
    // model to spend its remaining calls in parallel; the forced round
    // tells it the budget is gone — a model that cannot call tools any more
    // and is not told why narrates its next lookup instead of answering.
    const lastOffered = requests[MAX_TOOL_ROUNDS - 1];
    expect(lastOffered?.tools).toBeDefined();
    expect(lastOffered?.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: LAST_TOOL_ROUND_NOTICE }],
    });
    expect(requests.at(-1)?.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: TOOL_BUDGET_SPENT_NOTICE }],
    });
    // Earlier rounds carry no notice at all, and neither notice is ever
    // persisted — the notices ride the wire only.
    const textsOf = (parts: readonly MessagePart[]): string[] =>
      parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));
    for (const req of requests.slice(0, MAX_TOOL_ROUNDS - 1)) {
      const texts = req.messages.flatMap((m) => textsOf(m.parts));
      expect(texts).not.toContain(LAST_TOOL_ROUND_NOTICE);
      expect(texts).not.toContain(TOOL_BUDGET_SPENT_NOTICE);
    }
    const storedTexts = textsOf(
      (d.store.finalized[0]?.parts ?? []) as MessagePart[],
    );
    expect(storedTexts).not.toContain(LAST_TOOL_ROUND_NOTICE);
    expect(storedTexts).not.toContain(TOOL_BUDGET_SPENT_NOTICE);
    // The spent budget is stamped on the usage (`stepLimitHit` is the UI's
    // contract for the "stopped at the cap" notice), on the outcome and the
    // settled message both.
    expect(outcome.status === 'completed' && outcome.usage.stepLimitHit).toBe(
      true,
    );
    expect(d.store.finalized[0]).toMatchObject({
      usage: expect.objectContaining({ stepLimitHit: true }),
    });
  });

  it('runs no call a model makes after the budget is spent', async () => {
    const ignoring: ModelCall = async function* stream(req) {
      yield {
        text: req.toolsWithheld === true ? 'Here is what I found.' : '',
        toolCalls: [
          { id: 'call_x', name: 'rag_search', input: { query: 'more' } },
        ],
      };
    };
    const { executor, executed } = fakeExecutor();
    const d = deps({ model: ignoring, tools: executor });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const outcome = await runTurn(request(), d.deps);

    expect(executed).toHaveLength(MAX_TOOL_ROUNDS);
    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Here is what I found.',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('after the tool budget was spent were not run'),
    );
    warn.mockRestore();
  });

  // The two Stop paths #2962 named. Both break AFTER the round settles its
  // text, so the finalize would append `streamed` a second time without the
  // `roundSettled` guard. The pre-tool text has to be NON-EMPTY: a model that
  // says nothing before calling passes straight through the bug, which is why
  // it went unnoticed.
  const introducingModel = (intro: string): ModelCall =>
    async function* stream() {
      yield { text: intro };
      yield {
        text: '',
        toolCalls: [
          { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
        ],
      };
    };

  const searchExecutor = (): ChatToolExecutor => ({
    wireTools: [
      {
        name: 'rag_search',
        description: 'Search.',
        parameters: { type: 'object' },
      },
    ],
    execute: () => Promise.resolve({ status: 'ok' }),
  });

  it('settles pre-tool text once when Stop lands before the tools run', async () => {
    const intro = 'Let me look that up. ';
    const { store, calls } = fakeStore({ cancelOnToolBoundary: true });
    const executed: ToolCallRequest[] = [];
    const executor = searchExecutor();
    const d = deps({
      model: introducingModel(intro),
      tools: {
        ...executor,
        execute: (call) => {
          executed.push(call);
          return Promise.resolve({ status: 'ok' });
        },
      },
      store,
    });

    await runTurn(request(), d.deps);

    // The Stop landed at the boundary, so the tools never started...
    expect(executed).toEqual([]);
    // ...and the intro is recorded exactly once.
    const parts = calls.finalized[0]?.parts as MessagePart[];
    expect(parts.filter((part) => part.type === 'text')).toEqual([
      { type: 'text', text: intro },
    ]);
    // ...and the call the model made is still ANSWERED on the record — an
    // unanswered call would fail every later turn on the thread at the
    // provider.
    expect(parts.filter((part) => part.type !== 'text')).toEqual([
      {
        type: 'tool-call',
        callId: 'call_1',
        capabilityId: 'rag_search',
        input: { query: 'returns' },
      },
      {
        type: 'tool-result',
        callId: 'call_1',
        capabilityId: 'rag_search',
        output: TOOL_CALL_STOPPED_OUTPUT,
        structured: true,
      },
    ]);
  });

  it('never settles a round of tool calls for a Stop the final flush already reported', async () => {
    // The cancel lands on the round's last progress write — after the
    // model's text but before the tool calls settle. The round must report
    // it, so the loop ends without running the tools.
    const { store, calls } = fakeStore({ cancelAfterStreamWrites: 1 });
    const executed: ToolCallRequest[] = [];
    const executor = searchExecutor();
    const d = deps({
      model: introducingModel('Looking. '),
      tools: {
        ...executor,
        execute: (call) => {
          executed.push(call);
          return Promise.resolve({ status: 'ok' });
        },
      },
      store,
    });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    expect(executed).toEqual([]);
    const parts = calls.finalized[0]?.parts as MessagePart[];
    expect(parts.some((part) => part.type === 'tool-call')).toBe(false);
  });

  it('settles pre-tool text once when Stop lands while the tools run', async () => {
    const intro = 'Searching now. ';
    const { store, calls } = fakeStore({ cancelOnToolVerdict: true });
    const d = deps({
      model: introducingModel(intro),
      tools: searchExecutor(),
      store,
    });

    await runTurn(request(), d.deps);

    const parts = calls.finalized[0]?.parts as MessagePart[];
    expect(parts.filter((part) => part.type === 'text')).toEqual([
      { type: 'text', text: intro },
    ]);
    // The batch that finished keeps its record — the Stop ends the loop, it
    // does not erase the round.
    expect(parts.some((part) => part.type === 'tool-result')).toBe(true);
  });

  describe('a round of tools that runs long [CHAT-R25]', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A tool that answers after ten minutes — or the moment it is told to stop. */
    function longExecutor(): {
      executor: ChatToolExecutor;
      signals: AbortSignal[];
    } {
      const signals: AbortSignal[] = [];
      return {
        signals,
        executor: {
          wireTools: [
            {
              name: 'rag_search',
              description: 'Search the knowledge.',
              parameters: { type: 'object' },
            },
          ],
          execute(_call, options) {
            if (options?.signal !== undefined) signals.push(options.signal);
            return new Promise((resolve) => {
              const timer = setTimeout(
                () => resolve({ status: 'ok' }),
                10 * 60_000,
              );
              options?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve({ status: 'cancelled', message: 'Stopped by Stop.' });
                },
                { once: true },
              );
            });
          },
        },
      };
    }

    it('writes the reply’s heartbeat while its tools run, and ends them when Stop is heard', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { model } = oneToolRoundModel();
      const { executor, signals } = longExecutor();
      const d = deps({ model, tools: executor });
      const inner = d.deps.store.streamProgress.bind(d.deps.store);
      let polls = 0;
      d.deps.store.streamProgress = async (update) => {
        const verdict = await inner(update);
        if (update.poll !== true || update.text !== '') return verdict;
        polls += 1;
        // The person presses Stop on the third write.
        return { cancelRequested: polls >= 3 };
      };

      const running = runTurn(request(), d.deps);
      await vi.advanceTimersByTimeAsync(TOOL_BATCH_POLL_MS * 3 + 100);
      const outcome = await running;

      // Nothing wrote to the row for thirty seconds but the batch itself:
      // without these writes the watchdog reads the reply as dead.
      expect(polls).toBe(3);
      expect(
        d.store.streamed.filter((write) => write.poll === true),
      ).toHaveLength(3);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      // The turn settles stopped, with the call still paired to its result.
      expect(outcome).toMatchObject({ status: 'completed', cancelled: true });
      const parts = d.store.finalized[0]?.parts as MessagePart[];
      expect(parts.filter((part) => part.type === 'tool-result')).toEqual([
        expect.objectContaining({
          callId: 'call_1',
          output: { status: 'cancelled', message: 'Stopped by Stop.' },
        }),
      ]);
    });

    it('runs at most a round’s worth of calls and answers the rest as not run', async () => {
      const requests: ModelCallRequest[] = [];
      const model: ModelCall = async function* stream(req) {
        requests.push(req);
        if (requests.length === 1) {
          yield {
            text: '',
            toolCalls: Array.from(
              { length: MAX_TOOL_CALLS_PER_ROUND + 2 },
              (_, index) => ({
                id: `call_${index}`,
                name: 'rag_search',
                input: { query: `q${index}` },
              }),
            ),
          };
          return;
        }
        yield { text: 'Done.' };
      };
      const { executor, executed } = fakeExecutor();
      const d = deps({ model, tools: executor });

      await runTurn(request(), d.deps);

      expect(executed).toHaveLength(MAX_TOOL_CALLS_PER_ROUND);
      const settled = d.store.finalized[0]?.parts as MessagePart[];
      const results = settled.filter((part) => part.type === 'tool-result');
      // Every call the model made is answered, or the next round is a 400.
      expect(results).toHaveLength(MAX_TOOL_CALLS_PER_ROUND + 2);
      expect(
        results.filter(
          (part) =>
            part.type === 'tool-result' &&
            part.output === TOOL_CALL_OVER_LIMIT_OUTPUT,
        ),
      ).toHaveLength(2);
    });
  });

  it('deduplicates identical same-round calls, settling a result for every callId', async () => {
    const requests: ModelCallRequest[] = [];
    const model: ModelCall = async function* stream(req) {
      requests.push(req);
      if (requests.length === 1) {
        yield {
          text: '',
          toolCalls: [
            {
              id: 'call_a',
              name: 'rag_search',
              input: { query: 'returns', limit: 8 },
            },
            // Same arguments, different key order — still the same call.
            {
              id: 'call_b',
              name: 'rag_search',
              input: { limit: 8, query: 'returns' },
            },
            { id: 'call_c', name: 'rag_search', input: { query: 'shipping' } },
          ],
        };
        return;
      }
      yield { text: 'Done.' };
    };
    const executed: ToolCallRequest[] = [];
    const executor: ChatToolExecutor = {
      wireTools: [
        {
          name: 'rag_search',
          description: 'Search.',
          parameters: { type: 'object' },
        },
      ],
      execute(call) {
        executed.push(call);
        return Promise.resolve({ status: 'ok', echo: call.input });
      },
    };
    const d = deps({ model, tools: executor });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    // Two distinct argument sets → two executions; three settled results.
    expect(executed).toHaveLength(2);
    const finalParts = d.store.finalized[0]?.parts as MessagePart[];
    const results = finalParts.filter(
      (part) => part.type === 'tool-result',
    ) as Array<{ callId: string; output: unknown }>;
    expect(results.map((part) => part.callId)).toEqual([
      'call_a',
      'call_b',
      'call_c',
    ]);
    // The duplicates share the one execution's output; the distinct call
    // keeps its own.
    expect(results[0]?.output).toBe(results[1]?.output);
    expect(results[2]?.output).not.toBe(results[0]?.output);
  });

  it('runs distinct same-round calls concurrently, results in call order', async () => {
    const requests: ModelCallRequest[] = [];
    const model: ModelCall = async function* stream(req) {
      requests.push(req);
      if (requests.length === 1) {
        yield {
          text: '',
          toolCalls: [
            { id: 'call_1', name: 'rag_search', input: { query: 'a' } },
            { id: 'call_2', name: 'rag_fetch', input: { ref: 'b' } },
          ],
        };
        return;
      }
      yield { text: 'Done.' };
    };
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const executor: ChatToolExecutor = {
      wireTools: [
        {
          name: 'rag_search',
          description: 'Search.',
          parameters: { type: 'object' },
        },
        {
          name: 'rag_fetch',
          description: 'Fetch.',
          parameters: { type: 'object' },
        },
      ],
      async execute(call) {
        started += 1;
        if (started === 2) release();
        // Each call waits for the OTHER to have started: sequential
        // execution would never release this gate and time the test out.
        await bothStarted;
        return { status: 'ok', tool: call.name };
      },
    };
    const d = deps({ model, tools: executor });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    const finalParts = d.store.finalized[0]?.parts as MessagePart[];
    const results = finalParts.filter(
      (part) => part.type === 'tool-result',
    ) as Array<{ capabilityId: string }>;
    expect(results.map((part) => part.capabilityId)).toEqual([
      'rag_search',
      'rag_fetch',
    ]);
  }, 10_000);

  it('stops when the store reports a cancel and keeps what streamed [CHAT-R9]', async () => {
    const { store, calls } = fakeStore({ cancelAfterStreamWrites: 1 });
    const short = 'x'.repeat(40);
    const endless: ModelCall = async function* stream() {
      yield { text: short };
      yield { text: 'Second chunk. ' };
      yield { text: 'Third chunk. ' };
    };
    const d = deps({ model: endless, store });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({ status: 'completed', cancelled: true });
    // The settle carried the short reply that had already cleared — as a
    // stop, never as a complete reply.
    expect(calls.finalized[0]).toMatchObject({ cancelled: true });
    const finalParts = calls.finalized[0]?.parts as MessagePart[];
    const text = finalParts.find((part) => part.type === 'text');
    expect(text).toEqual({ type: 'text', text: short });
    expect(calls.generations).toEqual(['begin', 'end']);
  });

  /**
   * A reply the output cap cut short settled `complete` with nothing marking
   * it, and a cancelled turn's usage was the platform's guess minus the
   * assistant's whole tool preamble — ~63% under what the same prompt had
   * just billed. The stamp now carries why the model stopped and whether
   * the counts are an estimate; the estimate charges the tools.
   */
  it('stamps the reason the model stopped — stop, or length when the cap cut the reply', async () => {
    for (const reason of ['stop', 'length'] as const) {
      const reporting: ModelCall = async function* stream() {
        yield { text: '1\n2\n' };
        yield {
          text: '',
          usage: { inputTokens: 100, outputTokens: 64, totalTokens: 164 },
          finishReason: reason,
        };
      };
      const d = deps({ model: reporting });
      const outcome = await runTurn(request(), d.deps);
      expect(outcome).toMatchObject({
        status: 'completed',
        usage: { finishReason: reason },
      });
      expect(outcome).not.toMatchObject({ usage: { estimated: true } });
      expect(d.store.finalized[0]).not.toHaveProperty('cancelled');
      expect(d.store.finalized[0]).toMatchObject({
        usage: expect.objectContaining({ finishReason: reason }),
      });
    }
  });

  it('stamps cancelled, and estimates what the abort lost — the offered tools charged', async () => {
    const { store, calls } = fakeStore({ cancelAfterStreamWrites: 1 });
    const endless: ModelCall = async function* stream() {
      yield { text: 'x'.repeat(400) };
      yield { text: 'Second chunk. ' };
      yield { text: 'Third chunk. ' };
    };
    const wireTools = [
      {
        name: 'rag_search',
        description: 'Search the workspace knowledge for passages.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to look for' },
            limit: { type: 'integer' },
          },
          required: ['query'],
        },
      },
    ];
    const executor: ChatToolExecutor = {
      wireTools,
      execute: () => Promise.resolve({ status: 'ok', results: [] }),
    };
    const d = deps({ model: endless, store, tools: executor });
    const outcome = await runTurn(request(), d.deps);
    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.cancelled).toBe(true);
    expect(outcome.usage.finishReason).toBe('cancelled');
    expect(outcome.usage.estimated).toBe(true);
    // The same turn, tools withheld: the difference is the tools' schema
    // at the JSON rate — the share the old estimate silently dropped.
    const bare = fakeStore({ cancelAfterStreamWrites: 1 });
    const plain = deps({ model: endless, store: bare.store, tools: undefined });
    const withoutTools = await runTurn(request(), plain.deps);
    if (withoutTools.status !== 'completed')
      throw new Error('expected completion');
    expect(outcome.usage.inputTokens - withoutTools.usage.inputTokens).toBe(
      estimateJsonTokens(wireTools),
    );
    // The ledger books the same figures the message carries.
    expect(d.usage[0]).toMatchObject({
      calls: [
        {
          inputTokens: outcome.usage.inputTokens,
          outputTokens: outcome.usage.outputTokens,
        },
      ],
      estimated: true,
    });
    expect(calls.finalized[0]).toMatchObject({
      cancelled: true,
      usage: expect.objectContaining({
        finishReason: 'cancelled',
        estimated: true,
      }),
    });
  });

  it('keeps a cancelled round’s reported input (an Anthropic message_start) and estimates only the output', async () => {
    const { store } = fakeStore({ cancelAfterStreamWrites: 1 });
    const anthropicLike: ModelCall = async function* stream() {
      yield {
        text: '',
        usage: {
          inputTokens: 2711,
          outputTokens: 0,
          totalTokens: 2711,
          cachedInputTokens: 512,
        },
      };
      yield { text: 'y'.repeat(400) };
      yield { text: 'more' };
    };
    const d = deps({ model: anthropicLike, store });
    const outcome = await runTurn(request(), d.deps);
    if (outcome.status !== 'completed') throw new Error('expected completion');
    expect(outcome.usage).toMatchObject({
      inputTokens: 2711,
      cachedInputTokens: 512,
      finishReason: 'cancelled',
      estimated: true,
    });
    expect(outcome.usage.outputTokens).toBeGreaterThan(0);
  });

  it('marks a round the provider never counted as estimated, and one it counted as not', async () => {
    const guessed = await runTurn(request(), deps().deps);
    if (guessed.status !== 'completed') throw new Error('expected completion');
    expect(guessed.usage.estimated).toBe(true);
    expect(guessed.usage.finishReason).toBeUndefined();

    const reporting: ModelCall = async function* stream() {
      yield {
        text: 'counted',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      };
    };
    const counted = await runTurn(request(), deps({ model: reporting }).deps);
    if (counted.status !== 'completed') throw new Error('expected completion');
    expect(counted.usage.estimated).toBeUndefined();
  });

  it('settles a reply nobody stopped as complete, with no cancelled flag', async () => {
    const { store, calls } = fakeStore();
    const d = deps({ store });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome.status).toBe('completed');
    expect(outcome).not.toHaveProperty('cancelled');
    expect(calls.finalized[0]).not.toHaveProperty('cancelled');
  });

  it('persists a short partial so a throw can still rescue streamText', async () => {
    const short = 'x'.repeat(40);
    const failing: ModelCall = async function* stream() {
      yield { text: short };
      throw new Error('provider died mid-answer');
    };
    const d = deps({ model: failing });

    await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
      status: 'refused',
      step: 'stream',
    });
    expect(d.store.streamed.map((w) => w.text)).toContain(short);
  });

  it('answers a Stop within one poll interval while the provider is between bytes', async () => {
    // The very first poll write reports the cancel — the model never
    // produces a byte and never honors the abort, and the turn must still
    // settle instead of waiting for a chunk that will never come.
    const { store, calls } = fakeStore({ cancelAfterStreamWrites: 1 });
    const stalled: ModelCall = async function* stream() {
      await new Promise(() => undefined);
      yield { text: 'never' };
    };
    const d = deps({ model: stalled, store });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    expect(calls.generations).toEqual(['begin', 'end']);
    // Nothing streamed; the settle is the empty stop, not a hang.
    expect(calls.finalized).toHaveLength(1);
  }, 10_000);

  it('marks the stall tick after streamed text as a poll, so the store holds it only to the shortest gap', async () => {
    // The chunk's own write, then the stall's tick: the store answers the
    // tick with the cancel. Without `poll` it would wait the gap a long
    // reply's text earns.
    const { store, calls } = fakeStore({ cancelAfterStreamWrites: 2 });
    const stalled: ModelCall = async function* stream() {
      yield { text: 'partial' };
      await new Promise(() => undefined);
    };
    const d = deps({ model: stalled, store });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome.status).toBe('completed');
    expect(calls.streamed.map((write) => write.poll ?? false)).toEqual([
      false,
      true,
    ]);
    expect(calls.streamed[1]?.text).toBe('partial');
  }, 10_000);
});

describe('runTurn — the skills the person chose [CHAT-R29]', () => {
  function skillExecutor(): {
    executor: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    return {
      executed,
      executor: {
        wireTools: [
          { name: 'load_skill', description: 'Load.', parameters: {} },
        ],
        execute(call) {
          executed.push(call);
          const name = isRecord(call.input) ? call.input.name : undefined;
          return Promise.resolve({
            status: 'ok',
            name,
            instructions: `How to make ${String(name)} files.`,
          });
        },
      },
    };
  }

  function recordingModel(): {
    model: ModelCall;
    requests: ModelCallRequest[];
  } {
    const requests: ModelCallRequest[] = [];
    return {
      requests,
      model: async function* stream(req) {
        requests.push(req);
        yield { text: 'Here is the letter.' };
      },
    };
  }

  it('reads each chosen skill before the model answers, as the reply’s first step', async () => {
    const { executor, executed } = skillExecutor();
    const { model, requests } = recordingModel();
    const d = deps({ model, tools: executor });

    const outcome = await runTurn(
      request({ userText: '/docx Write the letter', chosenSkills: ['docx'] }),
      d.deps,
    );

    expect(outcome.status).toBe('completed');
    expect(executed).toEqual([
      {
        id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
        name: 'load_skill',
        input: { name: 'docx' },
      },
    ]);
    // The first round already reads the skill, and the choice is named.
    const first = requests[0];
    expect(first?.messages.at(-1)?.parts.map((part) => part.type)).toEqual([
      'tool-call',
      'tool-result',
    ]);
    expect(first?.system).toContain(
      'The person chose this skill for this reply: docx.',
    );
    // The step is on the reply, before the answer.
    const parts = d.store.finalized.at(-1)?.parts as MessagePart[];
    expect(parts.map((part) => part.type)).toEqual([
      'tool-call',
      'tool-result',
      'text',
    ]);
    // Reading costs no round of the model's: no step limit was hit.
    expect(outcome.status === 'completed' && outcome.usage.stepLimitHit).toBe(
      undefined,
    );
  });

  it('reads a chosen skill again although the conversation shows an earlier read', async () => {
    // The history keeps only a short copy of a tool result, so an earlier
    // read is no read to work from.
    const { executor, executed } = skillExecutor();
    const { model, requests } = recordingModel();
    const d = deps({ model, tools: executor });

    await runTurn(
      request({
        chosenSkills: ['docx', 'xlsx'],
        history: [
          { role: 'user', parts: [{ type: 'text', text: '/docx A letter' }] },
          {
            role: 'assistant',
            parts: [
              {
                type: 'tool-call',
                callId: 'sk0000010',
                capabilityId: 'load_skill',
                input: { name: 'docx' },
              },
              {
                type: 'tool-result',
                callId: 'sk0000010',
                capabilityId: 'load_skill',
                output: { status: 'ok', name: 'docx', instructions: 'x' },
                structured: true,
              },
              { type: 'text', text: 'Done.' },
            ],
          },
        ],
      }),
      d.deps,
    );

    expect(executed.map((call) => call.input)).toEqual([
      { name: 'docx' },
      { name: 'xlsx' },
    ]);
    expect(requests[0]?.system).toContain(
      'The person chose these skills for this reply: docx, xlsx.',
    );
  });

  it('makes room for the chosen skills in the history and holds them in the first round', async () => {
    const instructions = 'Keep to the house style. '.repeat(1_300);
    const executor: ChatToolExecutor = {
      wireTools: [{ name: 'load_skill', description: 'Load.', parameters: {} }],
      execute: () =>
        Promise.resolve({ status: 'ok', name: 'docx', instructions }),
    };
    const history: ChatMessage[] = Array.from({ length: 10 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      parts: [{ type: 'text', text: `Turn ${index}. ${'word '.repeat(800)}` }],
    }));
    const open = async (chosenSkills: string[], maxTokens: number) => {
      const { store } = fakeStore();
      const setups: Parameters<TurnDeps['store']['beginTurn']>[0][] = [];
      const d = deps({
        tools: executor,
        store: {
          ...store,
          beginTurn(setup) {
            setups.push(setup);
            return store.beginTurn(setup);
          },
        },
      });
      await runTurn(
        request({
          chosenSkills,
          history,
          budget: { maxTokens, reserveOutputTokens: 1_000 },
        }),
        d.deps,
      );
      return setups[0];
    };

    // Without the skill the whole history fits; with it, the oldest turns
    // make way.
    expect((await open([], 20_000))?.truncation).toBeUndefined();
    expect(
      (await open(['docx'], 20_000))?.truncation?.droppedMessages,
    ).toBeGreaterThan(0);
    // With room for both, the first round's hold carries the read too.
    const roomy = (await open([], 128_000))?.spend?.tokens ?? 0;
    const roomyWithSkill = (await open(['docx'], 128_000))?.spend?.tokens ?? 0;
    expect(roomyWithSkill - roomy).toBeGreaterThanOrEqual(
      estimateTokens(instructions),
    );
  });

  it('names the conversation from the words after the skills the message chose', async () => {
    const titles = async (userText: string, chosenSkills: string[]) => {
      const { store } = fakeStore();
      const setups: Parameters<TurnDeps['store']['beginTurn']>[0][] = [];
      const d = deps({
        tools: skillExecutor().executor,
        store: {
          ...store,
          beginTurn(setup) {
            setups.push(setup);
            return store.beginTurn(setup);
          },
        },
      });
      await runTurn(request({ userText, chosenSkills }), d.deps);
      return setups[0]?.titleText;
    };

    expect(await titles('/xlsx Make a table', ['xlsx'])).toBe('Make a table');
    // A name that chose nothing is the message's own words.
    expect(await titles('/api returns 500 on login', [])).toBeUndefined();
  });

  it('reads nothing without a skill tool to read with', async () => {
    const { model, requests } = recordingModel();
    const d = deps({ model });

    await runTurn(request({ chosenSkills: ['docx'] }), d.deps);

    expect(requests[0]?.messages.at(-1)?.role).toBe('user');
  });
});

describe('chosenSkillCallId', () => {
  it('spells nine letters and digits, distinct per reply and per skill', () => {
    const first = chosenSkillCallId('018f2c1e-7b3a-7c9d-a1b2-c3d4e5f60718', 0);
    const second = chosenSkillCallId('018f2c1e-7b3a-7c9d-a1b2-c3d4e5f60718', 1);
    const other = chosenSkillCallId('018f2c1e-7b3a-7c9d-a1b2-c3d4e5f6ffff', 0);
    expect(first).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(new Set([first, second, other]).size).toBe(3);
  });
});

describe('runTurn — image attachments', () => {
  const ATTACHMENT = {
    fileId: 'blob1',
    fileName: 'shot.png',
    fileType: 'image/png',
    fileSize: 4096,
  };

  it('persists the attachment part on the user turn and replays it in context', async () => {
    const seen: ModelCallRequest[] = [];
    const recorder: ModelCall = async function* recorder(call) {
      seen.push(call);
      yield { text: 'A screenshot.' };
    };
    const d = deps({ model: recorder });
    await runTurn(request({ attachments: [ATTACHMENT] }), d.deps);

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: 'how do I return a printer?' },
        {
          type: 'attachment',
          name: 'shot.png',
          mediaType: 'image/png',
          fileId: 'blob1',
          sizeBytes: 4096,
        },
      ],
    });
    // Images share one derivation between the store and the model wire;
    // only the wire's text carries the turn's clock.
    const newest = seen[0]?.messages.at(-1);
    expect(newest?.parts).toEqual([
      { type: 'text', text: `how do I return a printer?${CLOCK}` },
      {
        type: 'attachment',
        name: 'shot.png',
        mediaType: 'image/png',
        fileId: 'blob1',
        sizeBytes: 4096,
      },
    ]);
  });

  it('keeps the transcript appendix off the stored bubble and on the model wire', async () => {
    const { buildAudioTranscriptAppendix } = await import('./audio-transcript');
    const appendix = buildAudioTranscriptAppendix([
      {
        fileName: 'clip.m4a',
        status: 'completed',
        transcript: 'We made some modifications.',
        durationSec: 12,
      },
    ]);
    const audio = {
      fileId: 'blob_audio',
      fileName: 'clip.m4a',
      fileType: 'audio/mp4',
      fileSize: 2048,
    };
    const seen: ModelCallRequest[] = [];
    const recorder: ModelCall = async function* recorder(call) {
      seen.push(call);
      yield { text: 'Summary.' };
    };
    const d = deps({ model: recorder });
    await runTurn(
      request({
        userText: 'summarize this',
        attachments: [audio],
        audioTranscriptAppendix: appendix,
      }),
      d.deps,
    );

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: 'summarize this' },
        {
          type: 'attachment',
          name: 'clip.m4a',
          mediaType: 'audio/mp4',
          fileId: 'blob_audio',
        },
      ],
    });
    const newest = seen[0]?.messages.at(-1);
    expect(newest?.parts).toEqual([
      { type: 'text', text: `summarize this${appendix}${CLOCK}` },
      {
        type: 'attachment',
        name: 'clip.m4a',
        mediaType: 'audio/mp4',
        fileId: 'blob_audio',
        sizeBytes: 2048,
      },
    ]);
  });

  it("keeps an image's ref appendix off the stored bubble and on the model wire [CHAT-R31]", async () => {
    const { buildImageAppendix } = await import('./document-appendix');
    const appendix = buildImageAppendix([
      { fileName: 'beach.jpg', fileId: 's3:acme/beach' },
    ]);
    const photo = {
      fileId: 's3:acme/beach',
      fileName: 'beach.jpg',
      fileType: 'image/jpeg',
      fileSize: 4096,
    };
    const seen: ModelCallRequest[] = [];
    const recorder: ModelCall = async function* recorder(call) {
      seen.push(call);
      yield { text: 'Done.' };
    };
    const d = deps({ model: recorder });
    await runTurn(
      request({
        userText: 'make it a watercolor',
        attachments: [photo],
        attachmentAppendix: appendix,
      }),
      d.deps,
    );

    expect(d.store.appended[0]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: 'make it a watercolor' },
        { type: 'attachment', name: 'beach.jpg', fileId: 's3:acme/beach' },
      ],
    });
    const newest = seen[0]?.messages.at(-1);
    expect(newest?.parts[0]).toEqual({
      type: 'text',
      text: `make it a watercolor${appendix}${CLOCK}`,
    });
  });

  it('hands the model call the catalog vision flag, both ways', async () => {
    const seen: ModelCallRequest[] = [];
    const recorder: ModelCall = async function* recorder(call) {
      seen.push(call);
      yield { text: 'ok' };
    };
    await runTurn(request(), deps({ model: recorder }).deps);
    expect(seen[0]?.vision).toBe(true);

    const blindModel = modelCatalogEntrySchema.parse({
      id: 'text-only',
      provider: 'anthropic',
      tags: ['chat'],
      supportsTools: true,
      supportsVision: false,
      contextWindow: 200_000,
    });
    await runTurn(
      request({ model: blindModel }),
      deps({ model: recorder }).deps,
    );
    expect(seen[1]?.vision).toBe(false);
  });
});

/**
 * The person's custom instructions ride the request into the context
 * contract, where they land after the cache breakpoint: the wire's system
 * prompt carries them in the person's part, and the shared part ahead of it
 * is the same bytes with or without them.
 */
describe('runTurn — custom instructions', () => {
  it('puts the person’s instructions on the system prompt’s personal part, and leaves the prefix alone', async () => {
    const seen: ModelCallRequest[] = [];
    const capturing: ModelCall = async function* stream(call) {
      seen.push(call);
      yield { text: 'Sure.' };
    };
    await runTurn(
      request({ customInstructions: 'End every reply with a haiku.' }),
      deps({ model: capturing }).deps,
    );
    await runTurn(request(), deps({ model: capturing }).deps);

    const [withThem, without] = seen;
    expect(withThem?.system).toContain('End every reply with a haiku.');
    expect(without?.system).not.toContain('End every reply with a haiku.');
    // The system prompt in its two parts: the shared one — identical bytes
    // with or without the person's instructions — then the person's.
    const [shared, personal] = withThem?.systemParts ?? [];
    expect(shared).toBe(without?.systemParts?.[0]);
    expect(shared?.length).toBeGreaterThan(0);
    expect(personal).toContain('End every reply with a haiku.');
    expect(withThem?.systemParts?.join('\n\n')).toBe(withThem?.system);
  });
});

/**
 * The REST send's `locale` reached the prompt as the app's own directive,
 * which lets the prompt's language win — the field read as doing nothing on
 * an English prompt. `localeFixed` rides the request into the context
 * contract, where the directive names the reply language; and because a
 * reasoning model on a short prompt still slipped past one sentence at the
 * end of the system prompt, the same instruction rides the newest user
 * message on the wire — never the store. A request without the flag (the
 * app lane) keeps the directive it always had, and no notice.
 */
describe('runTurn — the reply language', () => {
  const typed = 'how do I return a printer?';

  it('names the reply language on the system prompt and the newest message when the caller fixed it, and lets the prompt win otherwise', async () => {
    const seen: ModelCallRequest[] = [];
    const capturing: ModelCall = async function* stream(call) {
      seen.push(call);
      yield { text: 'Klar.' };
    };
    const fixed = deps({ model: capturing });
    await runTurn(request({ locale: 'de', localeFixed: true }), fixed.deps);
    const open = deps({ model: capturing });
    await runTurn(request({ locale: 'de' }), open.deps);

    // The system prompt names the language in words, the tag beside it.
    expect(seen[0]?.system).toContain(
      "Reply language: German (de). Write the whole reply in German, whatever language the user writes in — the caller fixed the reply language; do not switch to the user's language.",
    );
    // The newest user message ends with the notice on the wire …
    const notice = fixedLocaleNotice('de');
    expect(notice).toContain('German (de)');
    const newest = seen[0]?.messages.at(-1);
    expect(newest?.role).toBe('user');
    expect(newest?.parts).toEqual([
      { type: 'text', text: typed + notice + CLOCK },
    ]);
    // … and never in the store: the row keeps what the person typed.
    expect(fixed.store.appended[0]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: typed }],
    });
    expect(JSON.stringify(fixed.store.finalized)).not.toContain(
      'the caller fixed the reply language',
    );

    // The app lane keeps its directive and gets no notice.
    expect(seen[1]?.system).toContain("Respond in the user's language (de).");
    expect(seen[1]?.system).not.toContain(
      'the caller fixed the reply language',
    );
    expect(seen[1]?.messages.at(-1)?.parts).toEqual([
      { type: 'text', text: typed + CLOCK },
    ]);
  });

  it('keeps the notice on the message through every tool round', async () => {
    const requests: ModelCallRequest[] = [];
    const calling: ModelCall = async function* stream(call) {
      requests.push(call);
      if (requests.length === 1) {
        yield {
          text: '',
          toolCalls: [
            { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
          ],
        };
        return;
      }
      yield { text: 'Dreißig Tage.' };
    };
    const executor: ChatToolExecutor = {
      wireTools: [
        {
          name: 'rag_search',
          description: 'Search the knowledge.',
          parameters: { type: 'object' },
        },
      ],
      execute: () => Promise.resolve({ status: 'ok', results: [] }),
    };
    await runTurn(
      request({ locale: 'de', localeFixed: true }),
      deps({ model: calling, tools: executor }).deps,
    );

    expect(requests).toHaveLength(2);
    const notice = fixedLocaleNotice('de');
    for (const req of requests) {
      const userTexts = req.messages
        .filter((message) => message.role === 'user')
        .flatMap((message) =>
          message.parts.flatMap((part) =>
            part.type === 'text' ? [part.text] : [],
          ),
        );
      expect(userTexts).toContain(typed + notice + CLOCK);
    }
  });
});

/**
 * A provider's prompt cache serves a request up to its first changed byte.
 * The turn's clock is the one part of the prompt that changes on every
 * turn, so it rides the newest message, never the system prompt: a person's
 * next turn sends the same system prompt and the same history ahead of its
 * newest message, and every tool round of a turn carries the turn's one
 * clock.
 */
describe('runTurn — what a provider can serve from its cache', () => {
  it('keeps the clock off the system prompt and the history, and on the newest message', async () => {
    const seen: ModelCallRequest[] = [];
    const capturing: ModelCall = async function* stream(call) {
      seen.push(call);
      yield { text: 'Thirty days.' };
    };
    let clock = new Date('2026-07-22T09:00:00.000Z');
    const firstDeps = deps({ model: capturing });
    await runTurn(request(), { ...firstDeps.deps, now: () => clock });
    clock = new Date('2026-07-22T09:07:30.000Z');
    const history: ChatMessage[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'how do I return a printer?' }],
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'Thirty days.' }] },
    ];
    const nextDeps = deps({ model: capturing });
    await runTurn(request({ userText: 'and a scanner?', history }), {
      ...nextDeps.deps,
      now: () => clock,
    });

    const [first, next] = seen;
    // The same system prompt, byte for byte, seven minutes later.
    expect(next?.system).toBe(first?.system);
    expect(first?.system).not.toContain('Current time');
    // The earlier message goes out as it was typed; the newest one carries
    // its turn's clock.
    expect(next?.messages.at(-2)).toEqual(history[1]);
    expect(next?.messages.at(-3)).toEqual(history[0]);
    expect(next?.messages.at(-1)?.parts).toEqual([
      {
        type: 'text',
        text: `and a scanner?${turnClockNotice(clock)}`,
      },
    ]);
  });
});

/**
 * `maxOutputTokens` documented a per-TURN cap, and the pipeline resolved it
 * once and handed the same ceiling to every model round — a tool-calling
 * turn could spend it several times over (134 tokens on a cap of 120 in the
 * evaluation), and a round the cap cut mid-call still ran the truncated
 * call and let the next round settle `stop`. The cap is now a budget the
 * rounds share: a later round gets what the earlier ones left, a round that
 * would start with nothing left is not run, a cut round marks the whole turn
 * `length` however the final round ended, and the calls of a cut round are
 * not executed — their arguments are what the cap truncated.
 */
describe('runTurn — the per-turn output cap', () => {
  function capturingExecutor(): {
    executor: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    return {
      executed,
      executor: {
        wireTools: [
          {
            name: 'rag_search',
            description: 'Search the knowledge.',
            parameters: { type: 'object' },
          },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve({ status: 'ok', results: [] });
        },
      },
    };
  }

  /** Round 1 spends `outputTokens` and ends on a tool call with the given
   *  finish reason; round 2 answers and stops. */
  function twoRoundModel(round1: {
    outputTokens: number;
    finishReason: 'stop' | 'length';
    /** Round 1's call as the wire decoded it; the default parsed whole. */
    call?: { id: string; name: string; input: unknown; rawInput?: string };
  }): { model: ModelCall; requests: ModelCallRequest[] } {
    const requests: ModelCallRequest[] = [];
    return {
      requests,
      model: async function* stream(call) {
        requests.push(call);
        if (requests.length === 1) {
          yield { text: 'Let me check. ' };
          yield {
            text: '',
            usage: {
              inputTokens: 100,
              outputTokens: round1.outputTokens,
              totalTokens: 100 + round1.outputTokens,
            },
            toolCalls: [
              round1.call ?? {
                id: 'call_1',
                name: 'rag_search',
                input: { query: 'returns' },
              },
            ],
            finishReason: round1.finishReason,
          };
          return;
        }
        yield { text: 'Found it: 30 days.' };
        yield {
          text: '',
          usage: { inputTokens: 150, outputTokens: 8, totalTokens: 158 },
          finishReason: 'stop',
        };
      },
    };
  }

  it('hands a later round what the earlier rounds left of the cap', async () => {
    const { model, requests } = twoRoundModel({
      outputTokens: 100,
      finishReason: 'stop',
    });
    const { executor, executed } = capturingExecutor();
    const outcome = await runTurn(
      request({ maxOutputTokens: 120 }),
      deps({ model, tools: executor }).deps,
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]?.sampling.maxTokens).toBe(120);
    expect(requests[1]?.sampling.maxTokens).toBe(20);
    expect(executed).toHaveLength(1);
    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Found it: 30 days.',
      usage: { outputTokens: 108, finishReason: 'stop' },
    });
  });

  it('does not run a round that would start with nothing left, and settles the turn as cut', async () => {
    // Round 1 reports the whole cap spent and a clean stop of its own: the
    // budget alone ends the turn — no second model call, `length` stamped.
    const { model, requests } = twoRoundModel({
      outputTokens: 120,
      finishReason: 'stop',
    });
    const { executor, executed } = capturingExecutor();
    const d = deps({ model, tools: executor });
    const outcome = await runTurn(request({ maxOutputTokens: 120 }), d.deps);

    expect(requests).toHaveLength(1);
    expect(executed).toHaveLength(1);
    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { outputTokens: 120, finishReason: 'length' },
    });
    // The settled record is the round's text, its call and its result — no
    // second text part, since the final round never ran.
    const parts = d.store.finalized[0]?.parts as MessagePart[];
    expect(parts.map((part) => part.type)).toEqual([
      'text',
      'tool-call',
      'tool-result',
    ]);
    expect(d.store.finalized[0]).toMatchObject({
      usage: expect.objectContaining({ finishReason: 'length' }),
    });
    expect(d.store.finalized[0]).not.toHaveProperty('cancelled');
  });

  it('marks the whole turn length when an earlier round was cut, and does not run the cut round’s calls', async () => {
    // No caller cap: the model's own ceiling cut round 1 mid-call. Round 2
    // ends cleanly — the reply is still a cut reply, and the truncated call
    // settled without running.
    const { model, requests } = twoRoundModel({
      outputTokens: 64,
      finishReason: 'length',
    });
    const { executor, executed } = capturingExecutor();
    const d = deps({ model, tools: executor });
    const outcome = await runTurn(request(), d.deps);

    expect(requests).toHaveLength(2);
    expect(executed).toHaveLength(0);
    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Found it: 30 days.',
      usage: { finishReason: 'length' },
    });
    const parts = d.store.finalized[0]?.parts as MessagePart[];
    expect(parts).toEqual([
      { type: 'text', text: 'Let me check. ' },
      {
        type: 'tool-call',
        callId: 'call_1',
        capabilityId: 'rag_search',
        input: { query: 'returns' },
      },
      {
        type: 'tool-result',
        callId: 'call_1',
        capabilityId: 'rag_search',
        // The call's arguments parsed whole — the cap fell AFTER them — so
        // the record says the round ended and the call was withheld, not
        // that the arguments were cut (2026-09-14 evaluation, g6-3).
        output: CAP_WITHHELD_CALL_OUTPUT,
        structured: true,
      },
      { type: 'text', text: 'Found it: 30 days.' },
    ]);
    // The model read the refusal on the wire, paired with its call.
    const fedBack = requests[1]?.messages.at(-1);
    expect(fedBack?.role).toBe('assistant');
    expect(fedBack?.parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        callId: 'call_1',
        output: CAP_WITHHELD_CALL_OUTPUT,
      }),
    );
  });

  it('says the arguments were cut when the cap fell inside them', async () => {
    // The wire kept the raw text because it no longer parsed: the cap
    // truncated the call itself, and the record says so — the sibling of
    // the withheld case above (2026-09-14 evaluation, g6-3).
    const { model } = twoRoundModel({
      outputTokens: 64,
      finishReason: 'length',
      call: {
        id: 'call_1',
        name: 'rag_search',
        input: {},
        rawInput: '{"query": "ret',
      },
    });
    const { executor, executed } = capturingExecutor();
    const d = deps({ model, tools: executor });
    await runTurn(request(), d.deps);

    expect(executed).toHaveLength(0);
    const parts = d.store.finalized[0]?.parts as MessagePart[];
    expect(parts).toContainEqual({
      type: 'tool-result',
      callId: 'call_1',
      capabilityId: 'rag_search',
      output: CAP_CUT_CALL_OUTPUT,
      structured: true,
    });
    expect(parts).not.toContainEqual(
      expect.objectContaining({ output: CAP_WITHHELD_CALL_OUTPUT }),
    );
  });

  it('leaves the sampling alone across rounds when the caller set no cap', async () => {
    const { model, requests } = twoRoundModel({
      outputTokens: 100,
      finishReason: 'stop',
    });
    const { executor } = capturingExecutor();
    const outcome = await runTurn(
      request(),
      deps({ model, tools: executor }).deps,
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]?.sampling).toEqual({
      maxTokens: 4096,
      temperature: 0.7,
    });
    expect(requests[1]?.sampling).toEqual(requests[0]?.sampling);
    expect(outcome).toMatchObject({ usage: { finishReason: 'stop' } });
  });
});

/**
 * A reply that produced no text settles with NO text part — the contract
 * promises exactly that for a cap-emptied reply ("`finishReason: "length"`,
 * no text part"); an empty `{type: "text", text: ""}` used to be written, so
 * the documented detection never fired (2026-09-14 evaluation, g6-2).
 */
describe('a reply with no text settles without a text part', () => {
  it('keeps the reasoning part and writes no text part when the cap emptied the reply', async () => {
    const reasoningOnly: ModelCall = async function* stream() {
      yield { text: '', reasoning: 'The user asks to explain quantum' };
      yield {
        text: '',
        usage: { inputTokens: 2695, outputTokens: 16, totalTokens: 2711 },
        finishReason: 'length',
      };
    };
    const d = deps({ model: reasoningOnly });
    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { finishReason: 'length' },
    });
    const parts = d.store.finalized[0]?.parts as MessagePart[];
    expect(parts.map((part) => part.type)).toEqual(['reasoning']);
    expect(parts.some((part) => part.type === 'text')).toBe(false);
  });

  it('settles an entirely empty reply with no parts at all', async () => {
    const nothing: ModelCall = async function* stream() {
      yield {
        text: '',
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
        finishReason: 'stop',
      };
    };
    const d = deps({ model: nothing });
    await runTurn(request(), d.deps);
    expect(d.store.finalized[0]?.parts).toEqual([]);
  });
});

/**
 * A failure does not undo what a turn consumed. A provider that fails INSIDE
 * a stream it opened (an error event, a stall, a dropped connection) had read
 * the prompt and written part of an answer; the rounds before it finished
 * whole. Both are booked, once, and stamped on the failed reply. A request
 * the provider turned away before its stream opened consumed nothing.
 */
describe('runTurn — a failed turn books what it consumed', () => {
  const OVERLOADED =
    'The model provider ended the reply with an error: Overloaded';

  /** A provider that accepts the request, streams, then fails. */
  function failingAfter(
    chunks: readonly ModelStreamChunk[],
    options: { accept?: boolean } = {},
  ): ModelCall {
    return async function* stream(call) {
      if (options.accept !== false) call.onAccepted?.();
      for (const chunk of chunks) yield chunk;
      throw new Error(OVERLOADED);
    };
  }

  it('books the usage a round reported before the provider failed', async () => {
    // The healthy control first: 100 in, 5 out books 105.
    const healthy = deps({
      model: async function* stream(call) {
        call.onAccepted?.();
        yield { text: 'Return it within ' };
        yield {
          text: '',
          usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
        };
      },
    });
    await runTurn(request(), healthy.deps);
    expect(healthy.usage).toMatchObject([
      { calls: [{ inputTokens: 100, outputTokens: 5 }] },
    ]);

    // The same text and usage, then an error on the stream: still 105.
    const d = deps({
      model: failingAfter([
        { text: 'Return it within ' },
        {
          text: '',
          usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
        },
      ]),
    });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(d.usage).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        userId: 'user_1',
        calls: [{ inputTokens: 100, outputTokens: 5 }],
      }),
    ]);
    // The failed reply carries the same figures, reported, not estimated.
    const settled = d.store.finalized.at(-1);
    expect(decodeChatError(settled?.error as string).raw).toBe(OVERLOADED);
    expect(settled?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 5,
      totalTokens: 105,
    });
  });

  it('estimates the side a failed round never reported', async () => {
    // An Anthropic stream reports its input on `message_start`; output
    // arrives only on the closing delta the failure cut off.
    const d = deps({
      model: failingAfter([
        {
          text: '',
          usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
        },
        { text: 'x'.repeat(40) },
      ]),
    });
    await runTurn(request(), d.deps);
    const output = estimateTokens('x'.repeat(40));
    expect(output).toBeGreaterThan(0);
    expect(d.usage).toMatchObject([
      {
        calls: [{ inputTokens: 100, outputTokens: output }],
        estimated: true,
      },
    ]);
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: output,
      estimated: true,
    });
  });

  it('books the prompt of a round the provider accepted and failed before any word', async () => {
    const d = deps({ model: failingAfter([]) });
    await runTurn(request(), d.deps);
    expect(d.usage).toHaveLength(1);
    const [booked] = d.usage[0]?.calls ?? [];
    expect(booked?.inputTokens).toBeGreaterThan(0);
    expect(booked?.outputTokens).toBe(0);
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      inputTokens: booked?.inputTokens,
      outputTokens: 0,
      estimated: true,
    });
  });

  it('books nothing for a refusal the provider reports on its stream before any answer', async () => {
    // OpenRouter commits its 200 early, while it waits on the upstream; the
    // upstream's 429 then arrives on the stream. It turned the request away
    // exactly like the same status sent as an HTTP answer.
    const refusedOnStream: ModelCall = async function* stream(call) {
      call.onAccepted?.();
      yield* [];
      throw Object.assign(
        new Error(
          'The model provider ended the reply with an error: Rate limit exceeded upstream (429)',
        ),
        { status: 429 },
      );
    };
    const d = deps({ model: refusedOnStream });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(d.usage).toEqual([]);
    expect(d.store.finalized.at(-1)).not.toHaveProperty('usage');
  });

  it('books a stream failure that is no refusal, and a refusal that came after words', async () => {
    // A provider fault on the stream (502) after it accepted the request:
    // the prompt was read.
    const broke = deps({
      model: async function* stream(call) {
        call.onAccepted?.();
        yield* [];
        throw Object.assign(new Error(OVERLOADED), { status: 502 });
      },
    });
    await runTurn(request(), broke.deps);
    expect(broke.usage).toHaveLength(1);
    expect(broke.usage[0]?.calls[0]?.inputTokens).toBeGreaterThan(0);
    // A refusal status after the model had already written: consumed.
    const late = deps({
      model: async function* stream(call) {
        call.onAccepted?.();
        yield { text: 'x'.repeat(40) };
        throw Object.assign(new Error(OVERLOADED), { status: 429 });
      },
    });
    await runTurn(request(), late.deps);
    expect(late.usage).toMatchObject([
      { calls: [{ outputTokens: estimateTokens('x'.repeat(40)) }] },
    ]);
  });

  /** An executor that records every call it is asked to run. */
  function recordingTools(): {
    tools: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    return {
      executed,
      tools: {
        wireTools: [
          {
            name: 'rag_search',
            description: 'Search the knowledge.',
            parameters: { type: 'object' },
          },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve({ status: 'ok', results: [] });
        },
      },
    };
  }

  it('books a refusal that came after the model began a tool call, and runs no call', async () => {
    /** Accepted, then refused on the stream, before or after the model
     * began writing a tool call. */
    const refusedOnStream = (began: boolean): ModelCall =>
      async function* stream(call) {
        call.onAccepted?.();
        if (began) yield { text: '', toolCallStarted: true };
        throw Object.assign(
          new Error(
            'The model provider ended the reply with an error: Rate limit exceeded upstream (429)',
          ),
          { status: 429 },
        );
      };
    const refused = deps({
      tools: recordingTools().tools,
      model: refusedOnStream(false),
    });
    await runTurn(request(), refused.deps);
    expect(refused.usage).toEqual([]);

    const after = recordingTools();
    const d = deps({ tools: after.tools, model: refusedOnStream(true) });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(d.usage).toHaveLength(1);
    const [booked] = d.usage[0]?.calls ?? [];
    expect(booked?.inputTokens).toBeGreaterThan(0);
    expect(booked?.outputTokens).toBe(0);
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      inputTokens: booked?.inputTokens,
      outputTokens: 0,
      estimated: true,
    });
    expect(after.executed).toEqual([]);
  });

  it('runs no call the model only began', async () => {
    const { tools, executed } = recordingTools();
    const d = deps({
      tools,
      model: async function* stream(call) {
        call.onAccepted?.();
        yield { text: '', toolCallStarted: true };
        yield {
          text: '',
          usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
          finishReason: 'tool-calls',
        };
      },
    });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome.status).toBe('completed');
    expect(executed).toEqual([]);
    expect(d.usage).toMatchObject([
      { calls: [{ inputTokens: 100, outputTokens: 5 }] },
    ]);
  });

  it('books nothing for a request refused before its stream opened', async () => {
    // An HTTP status refusal (a 429 before the stream) never accepts.
    const refused: ModelCall = (call) => {
      void call;
      return (async function* stream() {
        yield* [];
        throw Object.assign(
          new Error('The model provider answered 429: slow down'),
          { status: 429 },
        );
      })();
    };
    const d = deps({ model: refused });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(d.usage).toEqual([]);
    expect(d.store.finalized.at(-1)).not.toHaveProperty('usage');
  });

  describe('after a finished tool round', () => {
    const TOOL_ROUND_USAGE = {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    };
    const executor: ChatToolExecutor = {
      wireTools: [
        {
          name: 'rag_search',
          description: 'Search the knowledge.',
          parameters: { type: 'object' },
        },
      ],
      execute: () => Promise.resolve({ status: 'ok', results: [] }),
    };
    /** Round 1 finishes with a tool call; round 2 runs `second`. */
    function toolRoundThen(second: ModelCall): ModelCall {
      let round = 0;
      return (call) => {
        round += 1;
        if (round > 1) return second(call);
        return (async function* stream() {
          call.onAccepted?.();
          yield { text: 'Let me check. ' };
          yield {
            text: '',
            usage: TOOL_ROUND_USAGE,
            toolCalls: [
              { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
            ],
          };
        })();
      };
    }

    it('keeps the finished round and the failed one', async () => {
      const d = deps({
        tools: executor,
        model: toolRoundThen(
          failingAfter([
            { text: 'Found ' },
            {
              text: '',
              usage: { inputTokens: 150, outputTokens: 8, totalTokens: 158 },
            },
          ]),
        ),
      });
      await runTurn(request(), d.deps);
      expect(d.usage).toMatchObject([
        {
          calls: [
            { inputTokens: 100, outputTokens: 10 },
            { inputTokens: 150, outputTokens: 8 },
          ],
        },
      ]);
    });

    it('keeps the finished round when the next request is refused before its stream', async () => {
      const d = deps({
        tools: executor,
        model: toolRoundThen(failingAfter([], { accept: false })),
      });
      await runTurn(request(), d.deps);
      expect(d.usage).toEqual([
        expect.objectContaining({
          calls: [{ inputTokens: 100, outputTokens: 10 }],
        }),
      ]);
      expect(d.store.finalized.at(-1)?.usage).toEqual(TOOL_ROUND_USAGE);
    });
  });

  it('books a turn once when its settle fails after the ledger', async () => {
    const { store, calls } = fakeStore();
    let settles = 0;
    const flaky: TurnStore = {
      ...store,
      finalizeAssistantMessage(message) {
        settles += 1;
        if (settles === 1) return Promise.reject(new Error('settle lost'));
        return store.finalizeAssistantMessage(message);
      },
    };
    const d = deps({ store: flaky });
    const outcome = await runTurn(request(), d.deps);
    // The completion's own booking stands; the failure settle adds none.
    expect(outcome).toMatchObject({ status: 'refused', reason: 'settle lost' });
    expect(d.usage).toHaveLength(1);
    expect(calls.finalized.at(-1)).not.toHaveProperty('usage');
  });
});

describe('runTurn — where the reply was served', () => {
  /** A model whose rounds report where they were served beside their text;
   * round N answers with `rounds[N]`. */
  function servedModel(rounds: readonly ModelStreamChunk[][]): ModelCall {
    let calls = 0;
    return async function* stream() {
      const chunks = rounds[Math.min(calls, rounds.length - 1)] ?? [];
      calls += 1;
      for (const chunk of chunks) yield chunk;
    };
  }

  it('stamps what the responses said beside the counts', async () => {
    const d = deps({
      model: servedModel([
        [
          { text: '', serving: { region: 'Switzerland North' } },
          {
            text: 'Return it within 30 days.',
            serving: {
              region: 'Switzerland North',
              provider: 'Azure',
              model: 'claude-fable-5-20260115',
            },
          },
        ],
      ]),
    });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome.status).toBe('completed');
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      serving: {
        providers: ['Azure'],
        regions: ['Switzerland North'],
        models: ['claude-fable-5-20260115'],
      },
    });
    // The ledger books counts only; where the reply ran is the message's.
    expect(d.usage[0]).not.toHaveProperty('serving');
  });

  it('leaves out a model id that only repeats the requested one', async () => {
    const d = deps({
      model: servedModel([
        [{ text: 'Hi.', serving: { provider: 'Anthropic', model: MODEL.id } }],
      ]),
    });
    await runTurn(request(), d.deps);
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      serving: { providers: ['Anthropic'] },
    });
    expect(d.store.finalized.at(-1)?.usage).not.toHaveProperty(
      'serving.models',
    );
  });

  it('stamps nothing when no response named anything', async () => {
    const d = deps();
    await runTurn(request(), d.deps);
    expect(d.store.finalized.at(-1)?.usage).not.toHaveProperty('serving');
  });

  it('lists every upstream a tool loop was routed to, in order', async () => {
    const executed: ToolCallRequest[] = [];
    const executor: ChatToolExecutor = {
      wireTools: [
        {
          name: 'rag_search',
          description: 'Search the knowledge.',
          parameters: { type: 'object' },
        },
      ],
      execute(call) {
        executed.push(call);
        return Promise.resolve({ status: 'ok', results: [] });
      },
    };
    const d = deps({
      tools: executor,
      model: servedModel([
        [
          { text: '', serving: { provider: 'Google Vertex' } },
          {
            text: '',
            toolCalls: [
              { id: 'call_1', name: 'rag_search', input: { query: 'returns' } },
            ],
          },
        ],
        [
          { text: '', serving: { provider: 'Anthropic' } },
          { text: 'Found it: 30 days.' },
        ],
      ]),
    });
    await runTurn(request(), d.deps);
    expect(executed).toHaveLength(1);
    expect(d.store.finalized.at(-1)?.usage).toMatchObject({
      serving: { providers: ['Google Vertex', 'Anthropic'] },
    });
  });

  it('keeps where a failed round was served on the failed reply', async () => {
    const d = deps({
      model: async function* stream(call) {
        call.onAccepted?.();
        yield { text: '', serving: { provider: 'Together' } };
        yield { text: 'Return it ' };
        throw new Error('The model provider ended the reply with an error');
      },
    });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome.status).toBe('refused');
    expect(d.store.finalized.at(-1)).toMatchObject({
      usage: { serving: { providers: ['Together'] } },
    });
  });
});

describe('runTurn — the files a tool made', () => {
  const XLSX =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  function workModel(calls: ToolCallRequest[]): ModelCall {
    let round = 0;
    return async function* stream() {
      round += 1;
      if (round === 1) {
        yield { text: 'Building it. ' };
        yield { text: '', toolCalls: calls };
        return;
      }
      yield { text: 'The spreadsheet is attached.' };
    };
  }

  function workExecutor(output: unknown): {
    executor: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    return {
      executed,
      executor: {
        wireTools: [
          {
            name: 'run_code',
            description: 'Run code.',
            parameters: { type: 'object' },
          },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve(output);
        },
      },
    };
  }

  const ARTIFACT = {
    ref: 's3:org/sheet',
    name: 'planets.xlsx',
    mediaType: XLSX,
    sizeBytes: 4935,
  };

  it('tells the tools which files the conversation shows: its history’s and this reply’s [CHAT-R24]', async () => {
    const seen: (ReadonlySet<string> | undefined)[] = [];
    let round = 0;
    const executor: ChatToolExecutor = {
      wireTools: [
        { name: 'run_code', description: 'Run code.', parameters: {} },
      ],
      execute(_call, options) {
        seen.push(options?.shownFiles);
        return Promise.resolve({ status: 'ok', artifacts: [ARTIFACT] });
      },
    };
    const twice: ModelCall = async function* stream() {
      round += 1;
      if (round <= 2) {
        yield {
          text: '',
          toolCalls: [{ id: `call_${round}`, name: 'run_code', input: {} }],
        };
        return;
      }
      yield { text: 'Done.' };
    };
    const d = deps({ model: twice, tools: executor });

    await runTurn(
      request({
        history: [
          { role: 'user', parts: [{ type: 'text', text: 'a chart' }] },
          {
            role: 'assistant',
            parts: [
              {
                type: 'artifact',
                fileId: 's3:org/earlier',
                name: 'chart.png',
                mediaType: 'image/png',
                sizeBytes: 10,
              },
            ],
          },
        ],
      }),
      d.deps,
    );

    expect(seen.map((files) => [...(files ?? [])].sort())).toEqual([
      ['s3:org/earlier'],
      ['s3:org/earlier', 's3:org/sheet'],
    ]);
  });

  it('tells the tools nothing about shown files when the history was trimmed [CHAT-R24]', async () => {
    const seen: (ReadonlySet<string> | undefined)[] = [];
    const executor: ChatToolExecutor = {
      wireTools: [
        { name: 'run_code', description: 'Run code.', parameters: {} },
      ],
      execute(_call, options) {
        seen.push(options?.shownFiles);
        return Promise.resolve({ status: 'ok', artifacts: [ARTIFACT] });
      },
    };
    const d = deps({
      model: workModel([{ id: 'call_1', name: 'run_code', input: {} }]),
      tools: executor,
    });

    await runTurn(request({ historyOmittedCount: 40 }), d.deps);

    expect(seen).toEqual([undefined]);
  });

  it('lifts each produced file onto the reply, after the result that names it', async () => {
    const { executor } = workExecutor({ status: 'ok', artifacts: [ARTIFACT] });
    const d = deps({
      model: workModel([
        { id: 'call_1', name: 'run_code', input: { language: 'python' } },
      ]),
      tools: executor,
    });

    await runTurn(request(), d.deps);

    const parts = d.store.finalized.at(-1)?.parts as MessagePart[];
    const kinds = parts.map((part) => part.type);
    expect(kinds).toEqual([
      'text',
      'tool-call',
      'tool-result',
      'artifact',
      'text',
    ]);
    expect(parts[3]).toEqual({
      type: 'artifact',
      fileId: 's3:org/sheet',
      name: 'planets.xlsx',
      mediaType: XLSX,
      sizeBytes: 4935,
      callId: 'call_1',
    });
    // Settled with the round, before the closing text streamed: the person
    // sees the file while the model is still writing.
    expect(
      d.store.partsWrites.some((write) =>
        write.some((part) => part.type === 'artifact'),
      ),
    ).toBe(true);
  });

  it('attaches the files of a duplicated call once', async () => {
    const { executor, executed } = workExecutor({
      status: 'ok',
      artifacts: [ARTIFACT],
    });
    const d = deps({
      model: workModel([
        { id: 'call_1', name: 'run_code', input: { language: 'python' } },
        { id: 'call_2', name: 'run_code', input: { language: 'python' } },
      ]),
      tools: executor,
    });

    await runTurn(request(), d.deps);

    expect(executed).toHaveLength(1);
    const parts = d.store.finalized.at(-1)?.parts as MessagePart[];
    expect(parts.filter((part) => part.type === 'artifact')).toHaveLength(1);
    expect(parts.filter((part) => part.type === 'tool-result')).toHaveLength(2);
  });

  it('attaches nothing a result does not well-formedly name', async () => {
    const { executor } = workExecutor({
      status: 'ok',
      artifacts: [
        { ref: '', name: 'x', mediaType: 'text/plain', sizeBytes: 1 },
        { ref: 's3:org/y', name: 'y.txt', mediaType: 'text/plain' },
        'not-an-artifact',
      ],
    });
    const d = deps({
      model: workModel([
        { id: 'call_1', name: 'run_code', input: { language: 'python' } },
      ]),
      tools: executor,
    });

    await runTurn(request(), d.deps);

    const parts = d.store.finalized.at(-1)?.parts as MessagePart[];
    expect(parts.some((part) => part.type === 'artifact')).toBe(false);
  });

  it('shows a document revised by a later round once, as it ended up [CHAT-R20]', async () => {
    const outputs = [
      { status: 'ok', artifacts: [ARTIFACT] },
      { status: 'ok', artifacts: [{ ...ARTIFACT, ref: 's3:org/sheet-v2' }] },
    ];
    let round = 0;
    const model: ModelCall = async function* stream() {
      round += 1;
      if (round <= 2) {
        yield {
          text: '',
          toolCalls: [{ id: `call_${round}`, name: 'run_code', input: {} }],
        };
        return;
      }
      yield { text: 'Fixed the header row.' };
    };
    const d = deps({
      model,
      tools: {
        wireTools: [
          { name: 'run_code', description: 'Run code.', parameters: {} },
        ],
        execute: () => Promise.resolve(outputs.shift()),
      },
    });

    await runTurn(request(), d.deps);

    const parts = d.store.finalized.at(-1)?.parts as MessagePart[];
    expect(parts.filter((part) => part.type === 'artifact')).toEqual([
      expect.objectContaining({ fileId: 's3:org/sheet-v2', callId: 'call_2' }),
    ]);
    // In the first version's place: the card does not jump as it updates.
    expect(parts.map((part) => part.type)).toEqual([
      'tool-call',
      'tool-result',
      'artifact',
      'tool-call',
      'tool-result',
      'text',
    ]);
  });

  it('keeps the produced files off the model wire: the result already names them', async () => {
    const { executor } = workExecutor({ status: 'ok', artifacts: [ARTIFACT] });
    const requests: ModelCallRequest[] = [];
    let round = 0;
    const model: ModelCall = async function* stream(modelRequest) {
      requests.push(modelRequest);
      round += 1;
      if (round === 1) {
        yield {
          text: '',
          toolCalls: [{ id: 'call_1', name: 'run_code', input: {} }],
        };
        return;
      }
      yield { text: 'Done.' };
    };
    const d = deps({ model, tools: executor });

    await runTurn(request(), d.deps);

    const second = requests[1]?.messages.at(-1);
    expect(second?.role).toBe('assistant');
    expect(second?.parts.map((part) => part.type)).toContain('artifact');
    // The round transcript ends on the tool result; the explode drops the
    // artifact part (see wire-parts), so no trailing assistant turn reaches
    // a provider.
  });

  it('runs as many tool rounds as the host allows a work loadout', async () => {
    let rounds = 0;
    const model: ModelCall = async function* stream(modelRequest) {
      rounds += 1;
      if (modelRequest.tools === undefined) {
        yield { text: 'Here is what I have.' };
        return;
      }
      yield {
        text: '',
        toolCalls: [{ id: `call_${rounds}`, name: 'run_code', input: {} }],
      };
    };
    const { executor } = workExecutor({ status: 'ok' });
    const d = deps({
      model,
      tools: executor,
      maxToolRounds: MAX_WORK_TOOL_ROUNDS,
    });

    const outcome = await runTurn(request(), d.deps);

    expect(rounds).toBe(MAX_WORK_TOOL_ROUNDS + 1);
    expect(MAX_WORK_TOOL_ROUNDS).toBeGreaterThan(MAX_TOOL_ROUNDS);
    expect(outcome).toMatchObject({
      status: 'completed',
      usage: expect.objectContaining({ stepLimitHit: true }),
    });
  });
});

/**
 * A reply's text and its files settle apart, and only the instructions held
 * them together: a reply could say the file is attached over a call that
 * failed, a call the cap withheld, or a code run that stored nothing
 * (#5168). The turn reads the settled reply against its files and stamps
 * the disagreement.
 */
describe('runTurn — a reply that speaks of a file it does not carry [CHAT-R35]', () => {
  const SVG = {
    ref: 's3:org/hero',
    name: 'hero.svg',
    mediaType: 'image/svg+xml',
    sizeBytes: 812,
  };
  /** What `create_file` answers when it stored nothing. */
  const NOT_STORED = {
    status: 'invalid_args',
    message: '"content" is empty; write the file out.',
  };

  /** A reply that calls `tool` once a round, answering each call with the
   * next of `outputs`, then closes with `closing`. */
  function fileReply(
    tool: string,
    outputs: readonly unknown[],
    closing: string,
  ): {
    model: ModelCall;
    tools: ChatToolExecutor;
    executed: ToolCallRequest[];
  } {
    const executed: ToolCallRequest[] = [];
    let round = 0;
    return {
      executed,
      model: async function* stream() {
        round += 1;
        if (round <= outputs.length) {
          yield {
            text: '',
            toolCalls: [
              { id: `call_${round}`, name: tool, input: { name: 'hero.svg' } },
            ],
          };
          return;
        }
        yield { text: closing };
      },
      tools: {
        wireTools: [
          { name: tool, description: 'Make a file.', parameters: {} },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve(outputs[executed.length - 1]);
        },
      },
    };
  }

  async function settle(overrides: Partial<TurnDeps>) {
    const d = deps(overrides);
    const outcome = await runTurn(
      request({ userText: 'draw me a hero as an SVG' }),
      d.deps,
    );
    return { outcome, stored: d.store.finalized.at(-1) };
  }

  it('says no file was attached when create_file failed and the reply claims one', async () => {
    const { model, tools, executed } = fileReply(
      'create_file',
      [NOT_STORED],
      'Here is your hero. The SVG file is attached.',
    );

    const { outcome, stored } = await settle({ model, tools });

    expect(executed).toHaveLength(1);
    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { fileNotAttached: true },
    });
    expect(stored).toMatchObject({ usage: { fileNotAttached: true } });
  });

  it('says so when a file tool stored nothing, whatever the reply says', async () => {
    const { model, tools } = fileReply(
      'generate_image',
      [{ status: 'error', message: 'The image model did not answer.' }],
      'Voilà ton héros, dans une ruelle sombre.',
    );

    const { stored } = await settle({ model, tools });

    expect(stored).toMatchObject({ usage: { fileNotAttached: true } });
  });

  it('says so when code ran, stored nothing, and the reply claims a file', async () => {
    // The code wrote its file outside the output directory, so nothing was
    // attached; the reply says otherwise.
    const { model, tools } = fileReply(
      'run_code',
      [{ status: 'ok', stdout: 'wrote /tmp/planets.csv' }],
      "I've attached planets.csv.",
    );

    const { stored } = await settle({ model, tools });

    expect(stored).toMatchObject({ usage: { fileNotAttached: true } });
  });

  it('says nothing when only its words speak of a file', async () => {
    // A letter the reply drafts claims an attachment in its writer's voice.
    const drafted = await settle({
      model: streamingModel([
        'Hi Anna,\n\nPlease find attached ',
        'the Q3 report.\n\nBest, Max',
      ]),
    });
    expect(drafted.stored?.usage).not.toHaveProperty('fileNotAttached');

    // The person's own upload, described after a calculation.
    const { model, tools } = fileReply(
      'run_code',
      [{ status: 'ok', stdout: '3' }],
      'The PDF you sent is attached to your message, and it lists three items.',
    );
    const described = await settle({ model, tools });
    expect(described.stored?.usage).not.toHaveProperty('fileNotAttached');
  });

  it('says so when the output cap withheld the create_file call', async () => {
    const executed: ToolCallRequest[] = [];
    let round = 0;
    const model: ModelCall = async function* stream() {
      round += 1;
      if (round === 1) {
        yield {
          text: '',
          usage: { inputTokens: 100, outputTokens: 64, totalTokens: 164 },
          toolCalls: [
            { id: 'call_1', name: 'create_file', input: { name: 'hero.svg' } },
          ],
          finishReason: 'length',
        };
        return;
      }
      yield { text: 'I have attached hero.svg.' };
    };

    const { stored } = await settle({
      model,
      tools: {
        wireTools: [
          { name: 'create_file', description: 'Make a file.', parameters: {} },
        ],
        execute(call) {
          executed.push(call);
          return Promise.resolve({ status: 'ok', artifacts: [SVG] });
        },
      },
    });

    expect(executed).toHaveLength(0);
    expect(stored).toMatchObject({ usage: { fileNotAttached: true } });
  });

  it('says nothing when the reply carries the file it speaks of', async () => {
    const { model, tools } = fileReply(
      'create_file',
      [{ status: 'ok', artifacts: [SVG] }],
      'The SVG file is attached.',
    );

    const { outcome, stored } = await settle({ model, tools });

    expect(outcome.status === 'completed' && outcome.usage).not.toHaveProperty(
      'fileNotAttached',
    );
    expect(stored?.usage).not.toHaveProperty('fileNotAttached');
  });

  it('says nothing when a failed call is tried again and stores the file', async () => {
    const { model, tools, executed } = fileReply(
      'create_file',
      [NOT_STORED, { status: 'ok', artifacts: [SVG] }],
      'Attached it below.',
    );

    const { stored } = await settle({ model, tools });

    expect(executed).toHaveLength(2);
    expect(stored?.usage).not.toHaveProperty('fileNotAttached');
  });

  it('says nothing on a reply that speaks of no file', async () => {
    const plain = await settle({});
    expect(plain.stored?.usage).not.toHaveProperty('fileNotAttached');

    // A calculation stores nothing by design: a code run is no attempt.
    const { model, tools } = fileReply(
      'run_code',
      [{ status: 'ok', stdout: '4.2' }],
      'The mean is 4.2.',
    );
    const computed = await settle({ model, tools });
    expect(computed.stored?.usage).not.toHaveProperty('fileNotAttached');
  });

  it('says nothing on a reply the guardrails blocked: the block shows instead', async () => {
    const { model, tools, executed } = fileReply(
      'create_file',
      [NOT_STORED],
      'The SVG file is attached.',
    );

    const { outcome, stored } = await settle({
      model,
      tools,
      outputFilters: [blockingFilter('moderation_provider')],
    });

    expect(executed).toHaveLength(1);
    expect(outcome.status).toBe('refused');
    expect(stored).toMatchObject({ blockedReason: expect.any(String) });
    expect(stored?.usage).not.toHaveProperty('fileNotAttached');
  });

  it('yields to the notice that its file tools could not be set up [CHAT-R28]', async () => {
    // One missing file, one notice: the reply already says why it could
    // make none, so a file tool it calls anyway — one it was never offered
    // — adds no second line.
    const { model, tools } = fileReply(
      'create_file',
      [{ status: 'not_found', message: 'No tool is named create_file.' }],
      "I've attached the SVG.",
    );
    const d = deps({ model, tools: { ...tools, wireTools: [] } });
    const outcome = await runTurn(
      request({
        userText: 'draw me a hero as an SVG',
        workToolsUnavailable: 'setup_failed',
      }),
      d.deps,
    );

    expect(outcome).toMatchObject({
      status: 'completed',
      usage: { workToolsUnavailable: 'setup_failed' },
    });
    const stored = d.store.finalized.at(-1);
    expect(stored).toMatchObject({
      usage: { workToolsUnavailable: 'setup_failed' },
    });
    expect(stored?.usage).not.toHaveProperty('fileNotAttached');
  });
});

describe('attachArtifact', () => {
  const file = (
    fileId: string,
    name: string,
    mediaType: string,
  ): Extract<MessagePart, { type: 'artifact' }> => ({
    type: 'artifact',
    fileId,
    name,
    mediaType,
    sizeBytes: 10,
  });

  it('puts a revised document in its earlier version’s place', () => {
    const parts: MessagePart[] = [
      file('v1', 'report.md', 'text/markdown'),
      { type: 'text', text: 'Drafted.' },
      file('csv', 'data.csv', 'text/csv'),
    ];
    attachArtifact(parts, file('v2', 'report.md', 'text/markdown'));
    expect(
      parts.map((part) => (part.type === 'artifact' ? part.fileId : part.type)),
    ).toEqual(['v2', 'text', 'csv']);
  });

  it('adds every image, even under a name the reply already shows', () => {
    const parts: MessagePart[] = [file('a', 'sunset.png', 'image/png')];
    attachArtifact(parts, file('b', 'sunset.png', 'image/png'));
    attachArtifact(parts, file('c', 'notes.md', 'text/markdown'));
    expect(
      parts.map((part) => part.type === 'artifact' && part.fileId),
    ).toEqual(['a', 'b', 'c']);
  });
});

describe('runTurn — another provider’s model after a refusal [CHAT-R36]', () => {
  const SPENT =
    'The model provider answered 402: {"error":{"message":"This request requires more credits, or fewer max_tokens."}}';
  const OTHER = modelCatalogEntrySchema.parse({
    id: 'gpt-5.5',
    provider: 'openai',
    tags: ['chat'],
    supportsTools: true,
    supportsVision: true,
    contextWindow: 100_000,
  });
  const THIRD = { ...OTHER, id: 'gemini-3.6-flash', provider: 'google' };
  const FOURTH = { ...OTHER, id: 'grok-4.5', provider: 'xai' };
  const BUDGET = { maxTokens: 100_000, reserveOutputTokens: 4_000 };

  /** A provider that turns the request away before accepting it, as the
   * wire does on a non-OK status. */
  function refusing(status: number, message = SPENT): ModelCall {
    return async function* stream() {
      yield* [];
      throw Object.assign(new Error(message), { status });
    };
  }

  /** A host that offers `candidates` in order, one per refusal, and
   * records what each ask was told. */
  function rerouting(
    ...candidates: ReadonlyArray<{ model: typeof MODEL; call: ModelCall }>
  ): {
    reroute: NonNullable<TurnDeps['reroute']>;
    asked: Array<readonly RefusedCandidate[]>;
  } {
    const asked: Array<readonly RefusedCandidate[]> = [];
    return {
      asked,
      reroute: (refused) => {
        asked.push(refused);
        const next = candidates[refused.length - 1];
        return Promise.resolve(
          next === undefined
            ? undefined
            : { model: next.model, budget: BUDGET, call: next.call },
        );
      },
    };
  }

  it('answers on the next model when the first provider refuses for credit before accepting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const port = rerouting({
      model: OTHER,
      call: async function* stream(call) {
        call.onAccepted?.();
        yield { text: 'Within 30 days.' };
        yield {
          text: '',
          usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
        };
      },
    });
    const d = deps({ model: refusing(402), reroute: port.reroute });
    const holds: number[] = [];
    d.deps.store.holdNextRound = (round) => {
      holds.push(round.tokens);
      return Promise.resolve();
    };

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({
      status: 'completed',
      text: 'Within 30 days.',
    });
    expect(port.asked).toEqual([
      [
        {
          providerSlug: 'anthropic',
          modelId: 'claude-fable-5',
          reason: expect.stringContaining('402'),
        },
      ],
    ]);
    // The reply says which model answered, and only that one is booked.
    const settled = d.store.finalized.at(-1);
    expect(settled).toMatchObject({ model: 'gpt-5.5', providerSlug: 'openai' });
    expect(settled).not.toHaveProperty('error');
    expect(d.usage).toEqual([
      expect.objectContaining({
        model: 'gpt-5.5',
        provider: 'openai',
        calls: [{ inputTokens: 100, outputTokens: 5 }],
      }),
    ]);
    // The hold rose to the replacement's worst case before it ran, by what
    // that exceeds the refused model's: its output reserve, the prompt
    // being the same.
    expect(holds).toEqual([BUDGET.reserveOutputTokens]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'anthropic/claude-fable-5 refused the turn before accepting it (credit_exhausted); trying openai/gpt-5.5',
      ),
    );
  });

  it('holds the costliest candidate’s worst case, never the sum of both', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const port = rerouting({ model: OTHER, call: streamingModel(['Yes.']) });
    const d = deps({ model: refusing(402), reroute: port.reroute });
    const holds: Array<{ tokens: number; costCents: number }> = [];
    d.deps.store.holdNextRound = (round) => {
      holds.push({ tokens: round.tokens, costCents: round.costCents });
      return Promise.resolve();
    };

    await expect(
      runTurn(request({ budget: BUDGET }), d.deps),
    ).resolves.toMatchObject({ status: 'completed', text: 'Yes.' });

    // The opening already held a worst case as large as the replacement's.
    expect(holds).toEqual([]);
  });

  it('also moves on from a rate limit, a refused key and a plan that lacks the model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusals = [
      {
        status: 429,
        message: 'The model provider answered 429: slow down',
        code: 'rate_limited',
      },
      {
        status: 401,
        message: 'The model provider answered 401: invalid key',
        code: 'auth_error',
      },
      {
        status: 429,
        message:
          'The model provider answered 429: {"error":{"code":"1311","message":"Your current subscription plan does not yet include access to GLM-5"}}',
        code: 'model_not_entitled',
      },
    ];
    for (const { status, message, code } of refusals) {
      warn.mockClear();
      const port = rerouting({ model: OTHER, call: streamingModel(['Yes.']) });
      const d = deps({
        model: refusing(status, message),
        reroute: port.reroute,
      });
      await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
        status: 'completed',
        text: 'Yes.',
      });
      expect(port.asked).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`(${code}); trying openai/gpt-5.5`),
      );
    }
  });

  it('never tries another model once the provider accepted the round', async () => {
    const port = rerouting({ model: OTHER, call: streamingModel(['never']) });
    const d = deps({
      model: async function* stream(call) {
        call.onAccepted?.();
        yield* [];
        throw Object.assign(new Error(SPENT), { status: 402 });
      },
      reroute: port.reroute,
    });
    const outcome = await runTurn(request(), d.deps);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(port.asked).toEqual([]);
    expect(d.store.finalized.at(-1)).toMatchObject({
      model: 'claude-fable-5',
      providerSlug: 'anthropic',
    });
  });

  it('ends the turn on a refusal of the request itself or a provider fault', async () => {
    for (const status of [400, 404, 500]) {
      const port = rerouting({ model: OTHER, call: streamingModel(['never']) });
      const d = deps({
        model: refusing(status, `The model provider answered ${status}: no`),
        reroute: port.reroute,
      });
      await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
        status: 'refused',
        step: 'stream',
      });
      expect(port.asked).toEqual([]);
    }
  });

  it('never offers another provider a message refused for its content or its shape', async () => {
    const refusals = [
      // OpenRouter answers a moderation or guardrail block as a 403, the
      // status a refused key has.
      {
        status: 403,
        message:
          'The model provider answered 403: {"error":{"code":403,"message":"Your chosen model requires moderation and your input was flagged for harassment"}}',
      },
      {
        status: 403,
        message:
          'The model provider answered 403: {"error":{"code":403,"message":"Blocked by guardrail: prompt injection detected"}}',
      },
      // A 400 is about the request, whatever key or number its text names.
      {
        status: 400,
        message:
          'The model provider answered 400: Invalid schema for function: unknown key "strict"',
      },
      {
        status: 400,
        message:
          'The model provider answered 400: messages.402.content: field required',
      },
    ];
    for (const { status, message } of refusals) {
      const port = rerouting({ model: OTHER, call: streamingModel(['never']) });
      const d = deps({
        model: refusing(status, message),
        reroute: port.reroute,
      });
      await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
        status: 'refused',
        step: 'stream',
      });
      expect(port.asked).toEqual([]);
    }
  });

  it('tries no other model for a round after the first', async () => {
    let rounds = 0;
    const port = rerouting({ model: OTHER, call: streamingModel(['never']) });
    const d = deps({
      model: async function* stream() {
        rounds += 1;
        if (rounds === 1) {
          yield {
            text: '',
            toolCalls: [{ id: 'call_1', name: 'rag_search', input: {} }],
          };
          return;
        }
        throw Object.assign(new Error(SPENT), { status: 402 });
      },
      tools: {
        wireTools: [
          {
            name: 'rag_search',
            description: 'Search the knowledge.',
            parameters: { type: 'object' },
          },
        ],
        execute: () => Promise.resolve({ status: 'ok', results: [] }),
      },
      reroute: port.reroute,
    });
    const outcome = await runTurn(request(), d.deps);
    expect(rounds).toBe(2);
    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    expect(port.asked).toEqual([]);
  });

  it('explains the refusal, naming every model tried, when the replacements refuse too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const port = rerouting({
      model: OTHER,
      call: refusing(429, 'The model provider answered 429: slow down'),
    });
    const d = deps({ model: refusing(402), reroute: port.reroute });

    const outcome = await runTurn(request(), d.deps);

    expect(outcome).toMatchObject({ status: 'refused', step: 'stream' });
    // Asked again after the replacement refused: it had nothing left.
    expect(port.asked).toHaveLength(2);
    const settled = d.store.finalized.at(-1);
    expect(settled).toMatchObject({ model: 'gpt-5.5', providerSlug: 'openai' });
    const error = decodeChatError(settled?.error as string);
    expect(error).toMatchObject({
      code: 'rate_limited',
      provider: 'openai',
      model: 'gpt-5.5',
      triedCount: 2,
    });
    expect(error.raw?.split('\n')).toEqual([
      expect.stringMatching(/^anthropic\/claude-fable-5: .*402/),
      expect.stringMatching(/^openai\/gpt-5\.5: .*429/),
    ]);
    expect(d.usage).toEqual([]);
  });

  it(`runs at most ${MAX_TURN_CANDIDATES} models in one turn`, async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ran: string[] = [];
    const refusingAs =
      (name: string): ModelCall =>
      (call) => {
        ran.push(name);
        return refusing(402)(call);
      };
    const port = rerouting(
      { model: OTHER, call: refusingAs('openai') },
      { model: THIRD, call: refusingAs('google') },
      { model: FOURTH, call: refusingAs('xai') },
    );
    const d = deps({ model: refusingAs('anthropic'), reroute: port.reroute });

    await runTurn(request(), d.deps);

    expect(ran).toEqual(['anthropic', 'openai', 'google']);
    expect(port.asked).toHaveLength(MAX_TURN_CANDIDATES - 1);
    const error = decodeChatError(d.store.finalized.at(-1)?.error as string);
    expect(error).toMatchObject({
      code: 'credit_exhausted',
      provider: 'google',
      triedCount: MAX_TURN_CANDIDATES,
    });
  });

  it('keeps the first refusal when the host cannot name another model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = deps({
      model: refusing(402),
      reroute: () => Promise.reject(new Error('catalog unavailable')),
    });
    await runTurn(request(), d.deps);
    const error = decodeChatError(d.store.finalized.at(-1)?.error as string);
    expect(error).toMatchObject({
      code: 'credit_exhausted',
      provider: 'anthropic',
      raw: SPENT,
    });
    expect(error.triedCount).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'no model could replace anthropic/claude-fable-5',
      ),
      expect.any(Error),
    );
  });

  it('ends the turn on its first refusal when the host offers no replacement port', async () => {
    const d = deps({ model: refusing(402) });
    await expect(runTurn(request(), d.deps)).resolves.toMatchObject({
      status: 'refused',
      step: 'stream',
    });
    const error = decodeChatError(d.store.finalized.at(-1)?.error as string);
    expect(error).toMatchObject({
      code: 'credit_exhausted',
      provider: 'anthropic',
      model: 'claude-fable-5',
      raw: SPENT,
    });
    expect(error.triedCount).toBeUndefined();
  });
});
