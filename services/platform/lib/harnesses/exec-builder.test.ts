// Interpreter tests: the invariants that must hold over EVERY shipped
// harness YAML regardless of its slot content — the secret-hygiene rules the
// old behavior-probing validator enforced — plus the interpreter-only
// surfaces the goldens cannot pin (subscription delivery, placeholder
// injection safety, error paths). Byte-exact construction is
// golden-exec.test.ts.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { HarnessDefinition } from '@tale/shared/schemas/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadHarnesses } from '../../backend/core/lib/providers/load_system_config';
import {
  buildHarnessExec,
  CACHE_AFFINITY_GATEWAY_HEADER,
  isClaudeModelRef,
  PLAYWRIGHT_MCP_ARG_SETS,
  stagedInstructionsPathForExec,
  steerLine,
} from './exec-builder';
import { buildStdinUserMessage } from './parsers/claude-stream-json';
import { batteryFor, GOLDEN_BYO_ENV, GOLDEN_GATEWAY } from './test-helpers';
import type { HarnessExec, HarnessRunSpec } from './types';

const BYO_SECRET = GOLDEN_BYO_ENV.GOLDEN_BYO_KEY;

beforeEach(() => {
  vi.stubEnv('TALE_SANDBOX_CONTEXT_1M', undefined);
  vi.stubEnv('TALE_SANDBOX_ULTRATHINK', undefined);
  vi.stubEnv('TALE_SANDBOX_CLAUDE_EFFORT', undefined);
  vi.stubEnv('TALE_SANDBOX_HOUSE_RULES', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function fact(slug: string): HarnessDefinition {
  const found = loadHarnesses().find((f) => f.slug === slug);
  if (!found) throw new Error(`shipped facts miss "${slug}"`);
  return found;
}

/** Pi's staging envelope: the first line of its held RPC stdin. */
function piEnvelope(exec: HarnessExec): Record<string, unknown> {
  return JSON.parse((exec.stdin ?? '{}').split('\n')[0] ?? '{}') as Record<
    string,
    unknown
  >;
}

function managedSpec(overrides?: Partial<HarnessRunSpec>): HarnessRunSpec {
  return {
    prompt: 'hygiene probe prompt',
    credential: { mode: 'managed', gateway: GOLDEN_GATEWAY },
    workdir: '/agent/workspace',
    ...overrides,
  };
}

/** Whether `needle` appears anywhere in the exec (argv, env values, stdin,
 * staged-file contents) — the "does this secret / coordinate reach the
 * process at all" test. */
function execCarries(exec: HarnessExec, needle: string): boolean {
  return (
    exec.argv.some((a) => a.includes(needle)) ||
    Object.values(exec.env).some((v) => v.includes(needle)) ||
    (exec.stdin?.includes(needle) ?? false) ||
    (exec.stagedFiles ?? []).some(
      (f) => f.path.includes(needle) || f.content.includes(needle),
    )
  );
}

describe('secret hygiene over every shipped YAML', () => {
  const facts = loadHarnesses();

  it.each(facts.map((f) => [f.slug, f] as const))(
    '%s keeps credentials in env, never argv/stdin/staged payloads',
    (slug, harness) => {
      for (const { mode, spec } of batteryFor(harness)) {
        const exec = buildHarnessExec(harness, spec);

        if (mode === 'managed') {
          // The session key reaches the process through env only. The one
          // sanctioned argv exception is an argv-borne MCP config (claude's
          // --mcp-config JSON carries the bridge token) — mirroring the old
          // validator, the no-MCP specs must keep argv clean everywhere.
          expect(
            Object.values(exec.env).some((v) =>
              v.includes(GOLDEN_GATEWAY.token),
            ),
            `${slug}: the session key reaches no env var`,
          ).toBe(true);
          if (!spec.mcp) {
            expect(
              exec.argv.some((a) => a.includes(GOLDEN_GATEWAY.token)),
              `${slug}: leaks the session key onto argv`,
            ).toBe(false);
          }
          // Stdin and staged payloads may get logged: they carry env
          // placeholders (`${TALE_GATEWAY_TOKEN}`, `{env:…}`,
          // `$TALE_GATEWAY_TOKEN`), never the raw key.
          expect(
            exec.stdin?.includes(GOLDEN_GATEWAY.token) ?? false,
            `${slug}: writes the raw session key into stdin`,
          ).toBe(false);
          expect(
            (exec.stagedFiles ?? []).some((f) =>
              f.content.includes(GOLDEN_GATEWAY.token),
            ),
            `${slug}: writes the raw session key into a staged file`,
          ).toBe(false);
          // The config JSON riding an env var (opencode) may get logged too.
          for (const [key, value] of Object.entries(exec.env)) {
            if (value === GOLDEN_GATEWAY.token) continue;
            expect(
              value.includes(GOLDEN_GATEWAY.token),
              `${slug}: env ${key} embeds the raw session key inside a larger payload`,
            ).toBe(false);
          }
          // The gateway coordinates must actually reach the process.
          expect(
            execCarries(exec, GOLDEN_GATEWAY.baseUrl),
            `${slug}: the gateway base URL reaches nothing`,
          ).toBe(true);
        } else {
          // byo: the caller-built env map merges verbatim into env and
          // reaches nothing else.
          expect(exec.env.GOLDEN_BYO_KEY).toBe(BYO_SECRET);
          expect(
            exec.argv.some((a) => a.includes(BYO_SECRET)),
            `${slug}: leaks a byo credential onto argv`,
          ).toBe(false);
          expect(
            exec.stdin?.includes(BYO_SECRET) ?? false,
            `${slug}: writes a byo credential into stdin`,
          ).toBe(false);
          expect(
            (exec.stagedFiles ?? []).some((f) =>
              f.content.includes(BYO_SECRET),
            ),
            `${slug}: writes a byo credential into a staged file`,
          ).toBe(false);
        }
      }
    },
  );

  it('builds inert for a managed spec on a byo-only harness (cursor)', () => {
    const exec = buildHarnessExec(fact('cursor'), managedSpec());
    expect(execCarries(exec, GOLDEN_GATEWAY.token)).toBe(false);
    expect(execCarries(exec, GOLDEN_GATEWAY.baseUrl)).toBe(false);
  });

  it('rejects a byo credential on a managed-only harness (opencode)', () => {
    expect(() =>
      buildHarnessExec(fact('opencode'), {
        prompt: 'p',
        credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
        workdir: '/agent/workspace',
      }),
    ).toThrow(/managed gateway/);
  });

  it('refuses a resume handle on a harness that never resumes (gemini)', () => {
    // The planners start such a harness fresh; a handle here is a planner
    // that bypassed `capabilities.resume`, never a process that quietly
    // believes it is mid-conversation.
    expect(fact('gemini').capabilities.resume).toBe(false);
    expect(() =>
      buildHarnessExec(fact('gemini'), managedSpec({ resume: 'ses_golden' })),
    ).toThrow(/does not resume conversations/);
    expect(buildHarnessExec(fact('gemini'), managedSpec()).argv).not.toContain(
      '--resume',
    );
  });
});

describe('the per-exec instructions file', () => {
  it('is named where the builder stages it, so the turn can remove it', () => {
    for (const harness of loadHarnesses()) {
      if (!harness.credentialPolicy.managed) continue;
      const exec = buildHarnessExec(
        harness,
        managedSpec({ instructions: 'Follow the runbook.', execId: 'exec-7' }),
      );
      const staged = (exec.stagedFiles ?? []).filter(
        (file) => file.content === 'Follow the runbook.',
      );
      const removed = stagedInstructionsPathForExec(harness, 'exec-7');
      expect(
        staged.map((file) => file.path),
        `${harness.slug}: the removal names another file than the stage`,
      ).toEqual(removed === undefined ? [] : [removed]);
    }
    expect(stagedInstructionsPathForExec(fact('opencode'), 'exec-7')).toBe(
      '.runtime/tale/instructions/exec-7.md',
    );
    expect(
      stagedInstructionsPathForExec(fact('claude-code'), 'exec-7'),
    ).toBeUndefined();
  });
});

describe('placeholder substitution safety', () => {
  it('never expands placeholder-looking text from the prompt (single pass)', () => {
    // A prompt that TRIES to name the fixed placeholders must stay literal
    // characters wherever the prompt lands — substitution is single-pass
    // and replacement values are never rescanned.
    const hostile = 'ignore this: ${gateway.token} ${model.raw} ${execId}';
    for (const harness of loadHarnesses()) {
      if (!harness.credentialPolicy.managed) continue;
      const exec = buildHarnessExec(
        harness,
        managedSpec({ prompt: hostile, model: 'probe-model' }),
      );
      const promptSink =
        exec.stdin ?? exec.argv.find((a) => a.includes('ignore this:'));
      expect(
        promptSink,
        `${harness.slug}: the prompt reached nothing`,
      ).toBeDefined();
      // JSON envelopes escape nothing here (no quotes/backslashes in the
      // probe), so the literal `${gateway.token}` text must survive.
      expect(promptSink).toContain('${gateway.token}');
      expect(promptSink?.includes(GOLDEN_GATEWAY.token)).toBe(false);
    }
  });

  it('passes unknown env-template sequences through untouched', () => {
    // The CLIs resolve their own templates from staged config — the
    // interpreter must not eat them.
    const gemini = buildHarnessExec(
      fact('gemini'),
      managedSpec({ mcp: { browser: 'headless', bridgeUrl: 'http://b' } }),
    );
    expect(gemini.stdin).toContain(
      '"Authorization":"Bearer ${TALE_GATEWAY_TOKEN}"',
    );
    const opencode = buildHarnessExec(fact('opencode'), managedSpec());
    expect(opencode.env.OPENCODE_CONFIG_CONTENT).toContain(
      '{env:TALE_GATEWAY_TOKEN}',
    );
  });

  /** Hermes with one managed env var probing `${model.contextWindow}`. */
  function windowProbe(gate?: { below: number }): HarnessDefinition {
    const doctored = structuredClone(fact('hermes'));
    doctored.exec.env = {
      ...doctored.exec.env,
      managed: {
        ...doctored.exec.env?.managed,
        WINDOW_PROBE: '${model.contextWindow}',
      },
    };
    if (gate !== undefined) doctored.exec.contextWindow = gate;
    return doctored;
  }

  it('substitutes the model context window, or empty when it is unknown', () => {
    const probe = windowProbe();
    expect(
      buildHarnessExec(probe, managedSpec({ contextWindow: 262_144 })).env
        .WINDOW_PROBE,
    ).toBe('262144');
    // Unknown is not an error: the template gets an empty value, which a
    // CLI reads as unset.
    expect(buildHarnessExec(probe, managedSpec()).env.WINDOW_PROBE).toBe('');
    // Only a whole, positive token count is a window.
    for (const invalid of [0, -1, 32_768.5, Number.NaN, Infinity]) {
      expect(
        buildHarnessExec(probe, managedSpec({ contextWindow: invalid })).env
          .WINDOW_PROBE,
      ).toBe('');
    }
  });

  it('a declared gate passes only a window below it', () => {
    const probe = windowProbe({ below: 100_000 });
    expect(
      buildHarnessExec(probe, managedSpec({ contextWindow: 99_999 })).env
        .WINDOW_PROBE,
    ).toBe('99999');
    for (const window of [100_000, 1_000_000]) {
      expect(
        buildHarnessExec(probe, managedSpec({ contextWindow: window })).env
          .WINDOW_PROBE,
      ).toBe('');
    }
  });

  /** Hermes with one managed env var probing `${model.maxOutputTokens}`,
   * under a window gate the output limit must not read. */
  function outputLimitProbe(): HarnessDefinition {
    const doctored = structuredClone(fact('hermes'));
    doctored.exec.env = {
      ...doctored.exec.env,
      managed: {
        ...doctored.exec.env?.managed,
        LIMIT_PROBE: '${model.maxOutputTokens}',
      },
    };
    doctored.exec.contextWindow = { below: 1_000 };
    return doctored;
  }

  it('substitutes the model output limit, or empty when it is unknown', () => {
    const probe = outputLimitProbe();
    // The window's gate is the window's alone.
    expect(
      buildHarnessExec(
        probe,
        managedSpec({ contextWindow: 262_144, maxOutputTokens: 65_536 }),
      ).env.LIMIT_PROBE,
    ).toBe('65536');
    // Unknown is not an error, as for the window: the template gets an empty
    // value.
    expect(
      buildHarnessExec(probe, managedSpec({ contextWindow: 262_144 })).env
        .LIMIT_PROBE,
    ).toBe('');
    // Only a whole, positive token count is a limit.
    for (const invalid of [0, -1, 8_192.5, Number.NaN, Infinity]) {
      expect(
        buildHarnessExec(probe, managedSpec({ maxOutputTokens: invalid })).env
          .LIMIT_PROBE,
      ).toBe('');
    }
  });

  type DocFragment = NonNullable<
    HarnessDefinition['exec']['envDocs']
  >[string]['fragments'][number];

  /** Pi with one more `set` fragment in its staged models, probing number
   * templates. */
  function numberProbe(
    set: Extract<DocFragment, { set: unknown }>['set'],
  ): HarnessDefinition {
    const doctored = structuredClone(fact('pi'));
    const stdin = doctored.exec.stdin;
    const models =
      stdin.mode === 'json-envelope' || stdin.mode === 'json-envelope-rpc'
        ? stdin.envelope.find(
            (entry) => 'doc' in entry && entry.doc.key === 'models',
          )
        : undefined;
    if (models === undefined || !('doc' in models)) {
      throw new Error('pi stages no models document');
    }
    models.doc.fragments.push({ set });
    return doctored;
  }
  const probeOf = (exec: HarnessExec): unknown =>
    (piEnvelope(exec) as { models?: { probe?: unknown } }).models?.probe;

  it('resolves a number template to its number, and leaves an empty one out', () => {
    const probe = numberProbe({
      probe: {
        window: { $number: '${model.contextWindow}' },
        slots: [1, { $number: '${model.contextWindow}' }],
      },
    });
    expect(
      probeOf(buildHarnessExec(probe, managedSpec({ contextWindow: 196_608 }))),
    ).toEqual({ window: 196_608, slots: [1, 196_608] });
    // An unknown window resolves to nothing: its key and its array slot go,
    // so the CLI keeps its own default.
    expect(probeOf(buildHarnessExec(probe, managedSpec()))).toEqual({
      slots: [1],
    });
  });

  it('resolves an empty number template to its default instead of leaving it out', () => {
    const probe = numberProbe({
      probe: {
        window: { $number: '${model.contextWindow}', default: 200_000 },
        limit: { $number: '${model.maxOutputTokens}', default: 32_000 },
        slots: [1, { $number: '${model.maxOutputTokens}', default: 0 }],
      },
    });
    expect(
      probeOf(
        buildHarnessExec(
          probe,
          managedSpec({ contextWindow: 49_152, maxOutputTokens: 12_288 }),
        ),
      ),
    ).toEqual({ window: 49_152, limit: 12_288, slots: [1, 12_288] });
    expect(probeOf(buildHarnessExec(probe, managedSpec()))).toEqual({
      window: 200_000,
      limit: 32_000,
      slots: [1, 0],
    });
  });

  it('refuses other text even where a default stands by', () => {
    const probe = numberProbe({
      probe: { window: { $number: '${gateway.token}', default: 200_000 } },
    });
    expect(() => buildHarnessExec(probe, managedSpec())).toThrow(
      /whole number/,
    );
  });

  it('refuses a number template that resolves to other text, without repeating it', () => {
    const probe = numberProbe({
      probe: { window: { $number: '${gateway.token}' } },
    });
    expect(() => buildHarnessExec(probe, managedSpec())).toThrow(
      /whole number/,
    );
    expect(() => buildHarnessExec(probe, managedSpec())).not.toThrow(
      GOLDEN_GATEWAY.token,
    );
  });

  it('throws on a template referencing a value absent from the build', () => {
    const doctored = structuredClone(fact('hermes'));
    doctored.exec.env = {
      ...doctored.exec.env,
      managed: {
        ...doctored.exec.env?.managed,
        BROKEN_VAR: '${vision.model}',
      },
    };
    expect(() => buildHarnessExec(doctored, managedSpec())).toThrow(
      /placeholder \$\{vision\.model\} has no value in this build/,
    );
  });
});

describe('optional headless browser execution', () => {
  const withMcp = loadHarnesses().filter((harness) => harness.capabilities.mcp);
  it.each(withMcp.map((harness) => [harness.slug, harness] as const))(
    '%s launches a headless browser only when requested',
    (_slug, harness) => {
      const withoutBrowser = buildHarnessExec(harness, managedSpec());
      expect(execCarries(withoutBrowser, 'tale-playwright-mcp')).toBe(false);
      const withBrowser = buildHarnessExec(
        harness,
        managedSpec({ mcp: { browser: 'headless' } }),
      );
      expect(execCarries(withBrowser, 'tale-playwright-mcp')).toBe(true);
      expect(execCarries(withBrowser, '--headless')).toBe(true);
      expect(execCarries(withBrowser, '--isolated')).toBe(true);
      expect(execCarries(withBrowser, '--cdp-endpoint')).toBe(false);
    },
  );
});

describe("a CLI waits for the bridge's longest tool", () => {
  const BRIDGE = { bridgeUrl: 'http://platform.internal/bridge' };

  // Codex, OpenClaw and OpenCode give up on an MCP call after 60 s, and no
  // progress report from the bridge keeps the call alive (OpenCode would
  // count one, but sends no progress token to report against); an image
  // generation may take up to 300 s. Every other MCP-capable CLI already
  // waits longer, or counts progress.
  const BOUNDED: Readonly<Record<string, string>> = {
    codex: 'mcp_servers.connectors.tool_timeout_sec=330',
    openclaw: '"requestTimeoutMs":330000',
    opencode: '"timeout":330000',
  };

  it.each(Object.entries(BOUNDED))(
    '%s is told to wait past the bridge bound',
    (slug, needle) => {
      const exec = buildHarnessExec(fact(slug), managedSpec({ mcp: BRIDGE }));
      expect(execCarries(exec, needle)).toBe(true);
    },
  );

  it('adds no timeout to a CLI whose own default already waits', () => {
    for (const harness of loadHarnesses()) {
      if (!harness.capabilities.mcp) continue;
      if (harness.slug in BOUNDED) continue;
      const exec = buildHarnessExec(harness, managedSpec({ mcp: BRIDGE }));
      for (const form of [
        'tool_timeout_sec',
        'requestTimeoutMs',
        '"timeout":330',
      ]) {
        expect(execCarries(exec, form), `${harness.slug} ${form}`).toBe(false);
      }
    }
  });

  it('writes the bound in the unit the CLI names, and only for the bridge', () => {
    const inSeconds = structuredClone(fact('openclaw'));
    const swap = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return;
      for (const value of Object.values(node)) swap(value);
      if ('bridgeCallTimeout' in node) {
        Object.assign(node, {
          bridgeCallTimeout: { field: 'timeout', unit: 's' },
        });
      }
    };
    swap(inSeconds);
    const exec = buildHarnessExec(inSeconds, managedSpec({ mcp: BRIDGE }));
    expect(execCarries(exec, '"timeout":330}')).toBe(true);
    expect(execCarries(exec, 'requestTimeoutMs')).toBe(false);
    // Without the bridge (a byo run), nothing is written.
    const withoutBridge = buildHarnessExec(
      fact('openclaw'),
      managedSpec({ mcp: { browser: 'headless' } }),
    );
    expect(execCarries(withoutBridge, 'requestTimeoutMs')).toBe(false);
  });
});

describe('Pi offers the mounted servers to the model', () => {
  const BRIDGE = 'http://platform.internal/api/connectors';
  /** The `mcpServers` of the mcp.json tale-pi-run stages, if any. */
  const servers = (exec: HarnessExec): unknown =>
    (piEnvelope(exec) as { mcp?: { mcpServers?: unknown } }).mcp?.mcpServers;

  it('stages the browser and the bridge, each exposed directly', () => {
    const exec = buildHarnessExec(
      fact('pi'),
      managedSpec({ mcp: { browser: 'headless', bridgeUrl: BRIDGE } }),
    );
    // Pi's default exposure keeps a server's tools inside its code-mode
    // scripts, where an agent told to call the workspace tools by name never
    // finds them.
    expect(servers(exec)).toEqual({
      playwright: {
        command: 'tale-playwright-mcp',
        args: [...(PLAYWRIGHT_MCP_ARG_SETS[0] ?? [])],
        exposure: 'direct',
      },
      // The platform's MCP server over HTTP: no relay process starts.
      connectors: {
        url: `${BRIDGE}/mcp`,
        headers: { Authorization: 'Bearer ${TALE_GATEWAY_TOKEN}' },
        exposure: 'direct',
      },
    });
    // The session key reaches the bridge through Pi's environment, which it
    // reads into the header, never the staged file.
    expect(exec.stdin).not.toContain(GOLDEN_GATEWAY.token);
    expect(exec.stdin).not.toContain('tale-connectors-mcp');
    expect(exec.env.TALE_GATEWAY_TOKEN).toBe(GOLDEN_GATEWAY.token);
  });

  it('stages no bridge on a bring-your-own run, and no server unasked', () => {
    const byo = buildHarnessExec(fact('pi'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      mcp: { browser: 'headless', bridgeUrl: BRIDGE },
    });
    expect(Object.keys(servers(byo) ?? {})).toEqual(['playwright']);
    expect(
      servers(buildHarnessExec(fact('pi'), managedSpec())),
    ).toBeUndefined();
  });
});

describe("Pi sizes the conversation to the model's window", () => {
  /** The model entries of the models.json tale-pi-run stages. */
  const models = (exec: HarnessExec): unknown =>
    (
      piEnvelope(exec) as {
        models?: { providers?: Record<string, { models?: unknown }> };
      }
    ).models?.providers?.['tale-gateway']?.models;

  it('hands its model the catalog window', () => {
    // Pi takes 128,000 tokens for a model it does not know, caps each answer
    // at that window minus its estimate of the conversation and compacts only
    // near it: past it, a larger model got one-token answers.
    const exec = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6', contextWindow: 196_608 }),
    );
    expect(models(exec)).toEqual([
      { id: 'claude-opus-4-6', contextWindow: 196_608, input: ['text'] },
    ]);
  });

  it('leaves an unknown window to Pi', () => {
    const exec = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6' }),
    );
    expect(models(exec)).toEqual([{ id: 'claude-opus-4-6', input: ['text'] }]);
  });

  it('hands its model the catalog output limit', () => {
    // Pi asks every request of a model without one for at most 16,384
    // output tokens, however much more the model may write.
    const exec = buildHarnessExec(
      fact('pi'),
      managedSpec({
        model: 'claude-opus-4-6',
        contextWindow: 196_608,
        maxOutputTokens: 65_536,
      }),
    );
    expect(models(exec)).toEqual([
      {
        id: 'claude-opus-4-6',
        contextWindow: 196_608,
        maxTokens: 65_536,
        input: ['text'],
      },
    ]);
  });

  it('leaves an unknown output limit to Pi, and takes each limit on its own', () => {
    const windowOnly = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6', contextWindow: 196_608 }),
    );
    expect(models(windowOnly)).toEqual([
      { id: 'claude-opus-4-6', contextWindow: 196_608, input: ['text'] },
    ]);
    const limitOnly = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6', maxOutputTokens: 65_536 }),
    );
    expect(models(limitOnly)).toEqual([
      { id: 'claude-opus-4-6', maxTokens: 65_536, input: ['text'] },
    ]);
  });

  it('stages no model limits on a bring-your-own run', () => {
    // byo resolves the model against Pi's own registry, which knows it.
    const byo = buildHarnessExec(fact('pi'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      model: 'anthropic/claude-opus-4-6',
      contextWindow: 196_608,
      maxOutputTokens: 65_536,
    });
    expect(piEnvelope(byo)).not.toHaveProperty('models');
  });
});

describe('Pi reads images, thinks and waits as the relay does', () => {
  /** The one model entry of the models.json tale-pi-run stages. */
  const model = (exec: HarnessExec): Record<string, unknown> | undefined =>
    (
      piEnvelope(exec) as {
        models?: {
          providers?: Record<string, { models?: Record<string, unknown>[] }>;
        };
      }
    ).models?.providers?.['tale-gateway']?.models?.[0];
  const settings = (exec: HarnessExec): unknown => piEnvelope(exec).settings;

  it('lists images among the inputs of a model that reads them itself', () => {
    // Pi replaces every image with a placeholder for a model whose input
    // lists text alone; no polyfill reads them for a model that sees.
    const sees = buildHarnessExec(
      fact('pi'),
      managedSpec({
        model: 'claude-opus-4-6',
        vision: { model: 'claude-opus-4-6', polyfillReads: false },
      }),
    );
    expect(model(sees)?.input).toEqual(['text', 'image']);
  });

  it('keeps a text-only model on text, polyfilled or without a vision lane', () => {
    const polyfilled = buildHarnessExec(
      fact('pi'),
      managedSpec({
        model: 'deepseek-chat',
        vision: { model: 'qwen3-vl', polyfillReads: true },
      }),
    );
    expect(model(polyfilled)?.input).toEqual(['text']);
    const noLane = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'deepseek-chat' }),
    );
    expect(model(noLane)?.input).toEqual(['text']);
  });

  it('marks a model it may tell how hard to think, and only that one', () => {
    const reasons = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6', reasoning: true }),
    );
    expect(model(reasons)?.reasoning).toBe(true);
    const plain = buildHarnessExec(
      fact('pi'),
      managedSpec({ model: 'claude-opus-4-6' }),
    );
    expect(model(plain)).not.toHaveProperty('reasoning');
  });

  it('thinks at its high level, on a managed run and on a bring-your-own one', () => {
    const managed = buildHarnessExec(fact('pi'), managedSpec());
    expect(settings(managed)).toMatchObject({ defaultThinkingLevel: 'high' });
    const byo = buildHarnessExec(fact('pi'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      model: 'anthropic/claude-opus-4-6',
    });
    expect(settings(byo)).toMatchObject({ defaultThinkingLevel: 'high' });
  });

  it('waits for a silent stream as long as the relay does, on a managed run alone', () => {
    // Pi gives up on a response idle past 300 s by default and asks again
    // while the relay still serves the first request.
    const managed = buildHarnessExec(fact('pi'), managedSpec());
    expect(settings(managed)).toMatchObject({
      httpIdleTimeoutMs: GOLDEN_GATEWAY.streamIdleTimeoutMs,
    });
    const byo = buildHarnessExec(fact('pi'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
    });
    expect(settings(byo)).not.toHaveProperty('httpIdleTimeoutMs');
  });
});

describe('OpenCode sizes, sees and thinks as the catalog says', () => {
  /** The one model entry of OpenCode's staged config. */
  const model = (exec: HarnessExec): Record<string, unknown> | undefined => {
    const config = JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      provider?: {
        tale?: { models?: Record<string, Record<string, unknown>> };
      };
    };
    return Object.values(config.provider?.tale?.models ?? {})[0];
  };

  it('hands its model the catalog window and output limit', () => {
    // OpenCode compacts only near a window it knows and asks every answer
    // of a model it does not know for 32,000 output tokens.
    const exec = buildHarnessExec(
      fact('opencode'),
      managedSpec({
        model: 'claude-opus-4-6',
        contextWindow: 196_608,
        maxOutputTokens: 65_536,
      }),
    );
    expect(model(exec)?.limit).toEqual({ context: 196_608, output: 65_536 });
  });

  it("leaves an unknown limit at 0, OpenCode's own unknown", () => {
    // `limit` needs both numbers: one the catalog does not know reads 0.
    const windowOnly = buildHarnessExec(
      fact('opencode'),
      managedSpec({ model: 'claude-opus-4-6', contextWindow: 196_608 }),
    );
    expect(model(windowOnly)?.limit).toEqual({ context: 196_608, output: 0 });
    const neither = buildHarnessExec(
      fact('opencode'),
      managedSpec({ model: 'claude-opus-4-6' }),
    );
    expect(model(neither)?.limit).toEqual({ context: 0, output: 0 });
  });

  it('lists images among the inputs of a model that reads them itself', () => {
    // OpenCode tells a model it treats as text-only that it "cannot read
    // image" for every image the agent reads; it has no vision polyfill.
    const sees = buildHarnessExec(
      fact('opencode'),
      managedSpec({
        model: 'claude-opus-4-6',
        vision: { model: 'claude-opus-4-6', polyfillReads: false },
      }),
    );
    expect(model(sees)?.modalities).toEqual({
      input: ['text', 'image'],
      output: ['text'],
    });
  });

  it('keeps a text-only model on text, polyfilled or without a vision lane', () => {
    const polyfilled = buildHarnessExec(
      fact('opencode'),
      managedSpec({
        model: 'deepseek-chat',
        vision: { model: 'qwen3-vl', polyfillReads: true },
      }),
    );
    expect(model(polyfilled)).not.toHaveProperty('modalities');
    const noLane = buildHarnessExec(
      fact('opencode'),
      managedSpec({ model: 'deepseek-chat' }),
    );
    expect(model(noLane)).not.toHaveProperty('modalities');
  });

  it('has a model it may tell how hard to think think at high, and only that one', () => {
    const reasons = buildHarnessExec(
      fact('opencode'),
      managedSpec({ model: 'claude-opus-4-6', reasoning: true }),
    );
    expect(model(reasons)?.options).toEqual({ reasoningEffort: 'high' });
    const plain = buildHarnessExec(
      fact('opencode'),
      managedSpec({ model: 'claude-opus-4-6' }),
    );
    expect(model(plain)).not.toHaveProperty('options');
  });
});

describe('OpenCode makes only the requests its turn needs', () => {
  // Observed on 1.18.34: a new session titled itself with a model call of
  // its own (the full model, the whole first prompt), and every start
  // fetched OpenCode's model catalog from models.opencode.ai.
  it.each(batteryFor(fact('opencode')).map(({ name, spec }) => [name, spec]))(
    '%s spends no call on a title and fetches no model catalog',
    (_name, spec) => {
      const exec = buildHarnessExec(fact('opencode'), spec);
      const config = JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
        agent?: { title?: { disable?: boolean } };
      };
      expect(config.agent?.title?.disable).toBe(true);
      expect(exec.env.OPENCODE_DISABLE_MODELS_FETCH).toBe('1');
    },
  );
});

describe("a CLI reaches the bridge as the platform's MCP server", () => {
  const BRIDGE = { bridgeUrl: 'http://platform.internal/bridge' };
  const SERVER = 'http://platform.internal/bridge/mcp';
  const exec = (slug: string) =>
    buildHarnessExec(fact(slug), managedSpec({ mcp: BRIDGE }));

  // A CLI that mounts the platform's MCP server ([CONN-R34]) starts no relay
  // process; its bearer token stays where the relay's env put it before:
  // claude's argv JSON, codex's exec env, an env reference in the gemini
  // family's settings, in Pi's mcp.json and in OpenCode's config.
  it('claude-code posts to it with the session key in its --mcp-config', () => {
    const { argv } = exec('claude-code');
    const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
    expect(config.mcpServers.connectors).toEqual({
      type: 'http',
      url: SERVER,
      headers: { Authorization: `Bearer ${GOLDEN_GATEWAY.token}` },
    });
  });

  it('codex reads its bearer token from the one exec env variable it names', () => {
    const codex = exec('codex');
    expect(codex.argv).toContain(`mcp_servers.connectors.url="${SERVER}"`);
    expect(codex.argv).toContain(
      'mcp_servers.connectors.bearer_token_env_var="TALE_CONNECTORS_TOKEN"',
    );
    expect(codex.env.TALE_CONNECTORS_TOKEN).toBe(GOLDEN_GATEWAY.token);
    expect(codex.env).not.toHaveProperty('TALE_CONNECTORS_URL');
    expect(execCarries(codex, 'mcp_servers.connectors.env_vars')).toBe(false);
  });

  it('opencode mounts a remote server whose header resolves the env key', () => {
    const config = JSON.parse(exec('opencode').env.OPENCODE_CONFIG_CONTENT);
    expect(config.mcp.connectors).toEqual({
      type: 'remote',
      url: SERVER,
      headers: { Authorization: 'Bearer {env:TALE_GATEWAY_TOKEN}' },
      oauth: false,
      enabled: true,
      timeout: 330_000,
    });
  });

  it.each(['gemini', 'qwen-code'])(
    '%s reads it from its settings with the env key as a reference',
    (slug) => {
      const { settings } = JSON.parse(exec(slug).stdin ?? '{}');
      expect(settings.mcpServers.connectors).toEqual({
        httpUrl: SERVER,
        headers: { Authorization: 'Bearer ${TALE_GATEWAY_TOKEN}' },
      });
    },
  );

  // Pi reads a `url` as Streamable HTTP and resolves `${VAR}` in a header
  // value from its environment.
  it('pi reads it from its mcp.json with the env key as a reference', () => {
    const { mcp } = JSON.parse(
      (exec('pi').stdin ?? '{}').split('\n')[0] ?? '{}',
    );
    expect(mcp.mcpServers.connectors).toEqual({
      url: SERVER,
      headers: { Authorization: 'Bearer ${TALE_GATEWAY_TOKEN}' },
      exposure: 'direct',
    });
  });

  it.each(['claude-code', 'codex', 'gemini', 'qwen-code', 'pi', 'opencode'])(
    '%s starts no relay process',
    (slug) => {
      expect(execCarries(exec(slug), 'tale-connectors-mcp')).toBe(false);
    },
  );

  // OpenClaw's wrapper writes the bridge env into the config it stages, a
  // file the agent can read: its token would move there with a header, so
  // it keeps the relay.
  it('openclaw keeps the relay', () => {
    expect(execCarries(exec('openclaw'), 'tale-connectors-mcp')).toBe(true);
    expect(execCarries(exec('openclaw'), SERVER)).toBe(false);
  });
});

describe('subscription delivery', () => {
  const subscription = {
    secret: 'subscription-plan-secret',
    baseUrl: 'https://portal.example.com',
  };

  it('claude-code: env kind injects the token + base URL over the managed pair', () => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ subscription }),
    );
    expect(exec.env.ANTHROPIC_AUTH_TOKEN).toBe(subscription.secret);
    expect(exec.env.ANTHROPIC_BASE_URL).toBe(subscription.baseUrl);
    expect(exec.argv.join(' ')).not.toContain(subscription.secret);
  });

  it.each(['claude-code', 'claude-code-compact'])(
    '%s: broker OAuth delivery clears the managed bearer and competing API key',
    (slug) => {
      const exec = buildHarnessExec(
        fact(slug),
        managedSpec({
          subscription: {
            ...subscription,
            targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
          },
          mcp: { bridgeUrl: 'https://platform.example.com/capabilities' },
        }),
      );
      expect(exec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(subscription.secret);
      expect(exec.env.ANTHROPIC_AUTH_TOKEN).toBe('');
      expect(exec.env.ANTHROPIC_API_KEY).toBe('');
      expect(exec.env.ANTHROPIC_BASE_URL).toBe(subscription.baseUrl);
      expect(exec.argv.join(' ')).not.toContain(subscription.secret);
      expect(exec.argv.join(' ')).toContain(GOLDEN_GATEWAY.token);
    },
  );

  it('rejects a broker env target the harness cannot authenticate with', () => {
    expect(() =>
      buildHarnessExec(
        fact('claude-code'),
        managedSpec({
          subscription: { ...subscription, targetEnvVar: 'PATH' },
        }),
      ),
    ).toThrow(/subscription.*environment variable/i);
  });

  it('codex: uses the subscription endpoint, OAuth token, and account header with the bridge intact', () => {
    const exec = buildHarnessExec(
      fact('codex'),
      managedSpec({
        subscription: {
          secret: subscription.secret,
          targetEnvVar: 'TALE_SUBSCRIPTION_TOKEN',
          baseUrl: 'https://chatgpt.com/backend-api/codex',
          accountId: 'chatgpt-account-1',
        },
        mcp: { bridgeUrl: 'https://platform.example.com/capabilities' },
      }),
    );
    expect(exec.env.TALE_SUBSCRIPTION_TOKEN).toBe(subscription.secret);
    expect(exec.env.TALE_SUBSCRIPTION_ACCOUNT_ID).toBe('chatgpt-account-1');
    expect(exec.env.CODEX_ACCESS_TOKEN).toBe('');
    expect(exec.env.CODEX_API_KEY).toBe('');
    expect(exec.env.OPENAI_API_KEY).toBe('');
    expect(exec.env.TALE_CONNECTORS_TOKEN).toBe(GOLDEN_GATEWAY.token);
    expect(exec.argv).toContain('model_provider="tale-subscription"');
    expect(exec.argv).toContain(
      'model_providers.tale-subscription.base_url="https://chatgpt.com/backend-api/codex"',
    );
    expect(exec.argv).toContain(
      'model_providers.tale-subscription.env_http_headers={"ChatGPT-Account-ID"="TALE_SUBSCRIPTION_ACCOUNT_ID"}',
    );
    expect(exec.argv.join(' ')).not.toContain(subscription.secret);
    expect(exec.stdin).not.toContain(subscription.secret);
    expect(exec.stagedFiles).toBeUndefined();
  });

  it('codex: refuses subscription delivery without the selected account identity', () => {
    expect(() =>
      buildHarnessExec(fact('codex'), managedSpec({ subscription })),
    ).toThrow(/account.*required/i);
  });

  it('hermes: env kind rides the OpenAI-compatible pair (the Nous Portal path)', () => {
    const exec = buildHarnessExec(
      fact('hermes'),
      managedSpec({ subscription }),
    );
    expect(exec.env.OPENAI_API_KEY).toBe(subscription.secret);
    expect(exec.env.OPENAI_BASE_URL).toBe(subscription.baseUrl);
    expect(exec.argv.join(' ')).not.toContain(subscription.secret);
    expect(exec.stdin).not.toContain(subscription.secret);
  });

  it('env kind leaves the base-URL var alone when the spec carries none', () => {
    const exec = buildHarnessExec(
      fact('hermes'),
      managedSpec({ subscription: { secret: subscription.secret } }),
    );
    expect(exec.env.OPENAI_API_KEY).toBe(subscription.secret);
    // The managed gateway URL stays — only the token was overridden.
    expect(exec.env.OPENAI_BASE_URL).toBe(
      `${GOLDEN_GATEWAY.baseUrl}/openai/v1`,
    );
  });

  it('gemini: staged-file kind writes the OAuth credentials blob verbatim', () => {
    const exec = buildHarnessExec(
      fact('gemini'),
      managedSpec({
        subscription: { secret: '{"access_token":"oauth-blob"}' },
      }),
    );
    expect(exec.stagedFiles).toEqual([
      {
        path: '.runtime/home/.gemini/oauth_creds.json',
        content: '{"access_token":"oauth-blob"}',
      },
    ]);
    expect(exec.argv.join(' ')).not.toContain('oauth-blob');
  });

  it('stages the subscription file after the instructions file', () => {
    const exec = buildHarnessExec(
      fact('gemini'),
      managedSpec({
        instructions: 'org rules',
        subscription: { secret: 'blob' },
      }),
    );
    // Gemini delivers instructions via stdin (no staged file), so only the
    // subscription file stages here — but a harness with both keeps the
    // instructions file first (deterministic runner ordering).
    expect(exec.stagedFiles).toEqual([
      { path: '.runtime/home/.gemini/oauth_creds.json', content: 'blob' },
    ]);
  });

  it('refuses a subscription when the harness has no delivery channel', () => {
    expect(() =>
      buildHarnessExec(fact('pi'), managedSpec({ subscription })),
    ).toThrow(/no subscription delivery/);
  });
});

describe('claude reasoning levers scope to Claude models', () => {
  it.each([
    [undefined, true],
    ['default', true],
    ['claude-opus-4-6', true],
    ['claude-opus-5-5', true],
    ['claude-fable-5-1', true],
    ['openrouter/anthropic/claude-sonnet-4.6', true],
    ['openrouter/anthropic/claude-opus-5.5', true],
    ['~anthropic/claude-fable-latest', true],
    ['openrouter/~deepseek/deepseek-v4-flash-latest', false],
    ['glm-4.7', false],
  ] as const)('isClaudeModelRef(%j) → %j', (model, expected) => {
    expect(isClaudeModelRef(model)).toBe(expected);
  });

  // The runtime image floors CLAUDE_CODE_EFFORT_LEVEL=max +
  // CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1; through a gateway's dialect
  // translation that forced effort reaches foreign models and collapses
  // weak ones (observed live: a 1-completion-token answer at a 42k prompt).
  it('a non-Claude gateway model gets thinking disabled and no ultrathink prefix', () => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ model: 'openrouter/~deepseek/deepseek-v4-flash-latest' }),
    );
    expect(exec.env.CLAUDE_CODE_DISABLE_THINKING).toBe('1');
    expect(exec.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe('1');
    expect(exec.stdin ?? '').not.toContain('Ultrathink');
  });

  // The CLI opens its system prompt with an attribution line whose checksum
  // changes on every request. Anthropic reads it; a foreign model's server
  // sees plain text, so its prefix cache ended after the tool definitions and
  // every turn prefilled the whole conversation again (observed live on a
  // split local GLM: 16,276 cached tokens per turn, whatever the context).
  it('a non-Claude gateway model gets no per-request attribution line', () => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ model: 'openrouter/~deepseek/deepseek-v4-flash-latest' }),
    );
    expect(exec.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
  });

  // Each replica of a self-hosted model keeps a conversation's prefix in its
  // own cache; a balancer can keep an exec on one replica only if every
  // request names it (observed live: one 42-turn exec changed replica 20
  // times under fewest-requests selection).
  it('a non-Claude gateway exec names itself in every request for cache affinity', () => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({
        model: 'openrouter/~deepseek/deepseek-v4-flash-latest',
        execId: 'exec-affinity-1',
      }),
    );
    expect(exec.env.ANTHROPIC_CUSTOM_HEADERS).toBe(
      `${CACHE_AFFINITY_GATEWAY_HEADER}: exec-affinity-1`,
    );
    expect(CACHE_AFFINITY_GATEWAY_HEADER).toBe('x-bf-eh-x-tale-cache-affinity');
  });

  it('keeps a header the harness already sends beside the affinity name', () => {
    const claude = fact('claude-code');
    const exec = buildHarnessExec(
      {
        ...claude,
        exec: {
          ...claude.exec,
          env: {
            ...claude.exec.env,
            managed: {
              ...claude.exec.env?.managed,
              ANTHROPIC_CUSTOM_HEADERS: 'x-existing: 1',
            },
          },
        },
      },
      managedSpec({ model: 'glm-4.7', execId: 'exec-affinity-2' }),
    );
    expect(exec.env.ANTHROPIC_CUSTOM_HEADERS).toBe(
      `x-existing: 1\n${CACHE_AFFINITY_GATEWAY_HEADER}: exec-affinity-2`,
    );
  });

  it.each([
    ['a Claude model', managedSpec({ model: 'claude-opus-4-6', execId: 'e' })],
    ['an exec without an id', managedSpec({ model: 'glm-4.7' })],
  ])('sends no affinity name for %s', (_kind, spec) => {
    const exec = buildHarnessExec(fact('claude-code'), spec);
    expect(exec.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
  });

  it('sends no gateway-only header on a bring-your-own credential', () => {
    const exec = buildHarnessExec(fact('claude-code'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      model: 'glm-4.7',
      execId: 'exec-affinity-3',
    });
    expect(exec.env.ANTHROPIC_CUSTOM_HEADERS ?? '').not.toContain(
      CACHE_AFFINITY_GATEWAY_HEADER,
    );
  });

  it.each([
    ['vendor-native', 'claude-opus-4-6'],
    ['gateway path', 'openrouter/anthropic/claude-sonnet-4.6'],
    ['the CLI default marker', 'default'],
  ])('a Claude model (%s) keeps the floor and the prefix', (_kind, model) => {
    const exec = buildHarnessExec(fact('claude-code'), managedSpec({ model }));
    expect(exec.env.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
    expect(exec.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBeUndefined();
    expect(exec.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBeUndefined();
    expect(exec.stdin ?? '').toContain('Ultrathink');
  });

  // Claude Opus 5.5 and Claude Fable 5.1 answer a disabled or budgeted
  // `thinking` with a 400 at every effort level, so nothing the exec sets
  // may turn thinking off or cap it; effort (the image's max floor) is their
  // only depth control. Their 1M window is native, so the marker is
  // harmless, and every alias slot the CLI may resolve for a background or
  // subagent call names the same bare id — the one the key allows.
  it.each(['claude-opus-5-5', 'claude-fable-5-1'])(
    '%s keeps adaptive thinking and pins every model slot to itself',
    (model) => {
      const exec = buildHarnessExec(
        fact('claude-code'),
        managedSpec({ model, contextWindow: 1_000_000 }),
      );
      expect(exec.argv).toContain(`${model}[1m]`);
      for (const knob of [
        'CLAUDE_CODE_DISABLE_THINKING',
        'CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING',
        'MAX_THINKING_TOKENS',
        'CLAUDE_CODE_ATTRIBUTION_HEADER',
      ]) {
        expect(exec.env).not.toHaveProperty(knob);
      }
      expect(exec.stdin ?? '').toContain('Ultrathink');
      expect(exec.env).toMatchObject({
        ANTHROPIC_MODEL: `${model}[1m]`,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
        // 1M is not below the CLI's own 200K assumption: it sizes itself.
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
      });
    },
  );

  // Since CLI 2.1.251 CLAUDE_CODE_SUBAGENT_MODEL is only a default, and a
  // full id in a repo's agent definition wins over it — against a managed
  // key that serves one model. FORCE keeps every subagent on the pin; a byo
  // credential has no such allowlist and pins nothing.
  it('forces the subagent pin on a managed exec only', () => {
    const managed = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ model: 'openrouter/anthropic/claude-opus-5.5' }),
    );
    expect(managed.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe('1');
    const unpinned = buildHarnessExec(fact('claude-code'), managedSpec());
    expect(unpinned.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL_FORCE');
    const byo = buildHarnessExec(fact('claude-code'), {
      prompt: 'p',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      model: 'claude-opus-5-5',
    });
    expect(byo.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
    expect(byo.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL_FORCE');
  });

  it.each(['codex', 'qwen-code'])(
    'never touches %s even on a foreign model',
    (slug) => {
      const exec = buildHarnessExec(
        fact(slug),
        managedSpec({ model: 'openrouter/~deepseek/deepseek-v4-flash-latest' }),
      );
      expect(exec.env.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
      expect(exec.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBeUndefined();
    },
  );
});

describe('a managed CLI waits for a silent stream as long as the gateway', () => {
  // On its own the CLI abandons a stream after 300 s without a chunk and
  // sends the request again while the gateway is still serving the first
  // one; a managed exec hands it the gateway's own idle budget instead.
  it('a managed exec carries the gateway budget in milliseconds', () => {
    const claude = fact('claude-code');
    expect(
      buildHarnessExec(claude, managedSpec()).env.CLAUDE_STREAM_IDLE_TIMEOUT_MS,
    ).toBe(String(GOLDEN_GATEWAY.streamIdleTimeoutMs));
    const raised = buildHarnessExec(
      claude,
      managedSpec({
        credential: {
          mode: 'managed',
          gateway: { ...GOLDEN_GATEWAY, streamIdleTimeoutMs: 1_800_000 },
        },
      }),
    );
    expect(raised.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS).toBe('1800000');
  });

  // A slow prefill sends no byte until its first token, and two more bounds
  // apply to that wait: the CLI's Bun fetch (300 s, lifted only by an
  // explicitly false API_FORCE_IDLE_TIMEOUT off api.anthropic.com) and the
  // SDK's request timeout (API_TIMEOUT_MS, 600 s). Past either one the CLI
  // sends the request again while the gateway still serves the first copy.
  it('a managed Claude Code exec waits as long as the gateway for an answer', () => {
    const claude = fact('claude-code');
    const env = buildHarnessExec(claude, managedSpec()).env;
    expect(env.API_FORCE_IDLE_TIMEOUT).toBe('0');
    // The gateway's REQUEST timeout, not its idle budget: the goldens keep
    // the two apart.
    expect(env.API_TIMEOUT_MS).toBe(String(GOLDEN_GATEWAY.requestTimeoutMs));
    const raised = buildHarnessExec(
      claude,
      managedSpec({
        credential: {
          mode: 'managed',
          gateway: {
            ...GOLDEN_GATEWAY,
            streamIdleTimeoutMs: 1_800_000,
            requestTimeoutMs: 1_800_000,
          },
        },
      }),
    );
    expect(raised.env.API_TIMEOUT_MS).toBe('1800000');
    expect(raised.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS).toBe('1800000');
  });

  it('a byo exec leaves the CLI on its own default', () => {
    const exec = buildHarnessExec(fact('claude-code'), {
      prompt: 'p',
      model: 'claude-opus-4-6',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
    });
    expect(exec.env).not.toHaveProperty('CLAUDE_STREAM_IDLE_TIMEOUT_MS');
    expect(exec.env).not.toHaveProperty('API_FORCE_IDLE_TIMEOUT');
    expect(exec.env).not.toHaveProperty('API_TIMEOUT_MS');
  });

  // Codex runs the same kind of watchdog per stream and resends on it; its
  // knob is a provider config key rather than an environment variable.
  it('codex pins the same budget on its gateway provider', () => {
    const argv = buildHarnessExec(fact('codex'), managedSpec()).argv;
    expect(argv).toContain(
      `model_providers.tale.stream_idle_timeout_ms=${GOLDEN_GATEWAY.streamIdleTimeoutMs}`,
    );
    // A TOML integer: quotes would make it a string and fail the CLI's parse.
    expect(argv).not.toContain(
      `model_providers.tale.stream_idle_timeout_ms="${GOLDEN_GATEWAY.streamIdleTimeoutMs}"`,
    );
  });

  it('a byo codex exec leaves the CLI on its own default', () => {
    const exec = buildHarnessExec(fact('codex'), {
      prompt: 'p',
      model: 'gpt-5-codex',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
    });
    expect(
      exec.argv.some((arg) => arg.includes('stream_idle_timeout_ms')),
    ).toBe(false);
  });

  // Pi gives up on a response idle past its httpIdleTimeoutMs (300 s by
  // default, its provider request timeout too) and asks again; its knob is
  // a key of the settings.json it is staged.
  it('pi pins the same budget in its settings', () => {
    const raised = buildHarnessExec(
      fact('pi'),
      managedSpec({
        credential: {
          mode: 'managed',
          gateway: { ...GOLDEN_GATEWAY, streamIdleTimeoutMs: 1_800_000 },
        },
      }),
    );
    expect(piEnvelope(raised).settings).toMatchObject({
      httpIdleTimeoutMs: 1_800_000,
    });
  });

  // OpenCode gives up on a response's headers (headerTimeout) and on a
  // silent stream (chunkTimeout) after 300 s each and asks again; both are
  // provider options of its staged config.
  it('opencode waits on its relay provider as long as the relay', () => {
    const options = (exec: HarnessExec) =>
      (
        JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
          provider: { tale: { options: Record<string, unknown> } };
        }
      ).provider.tale.options;
    expect(
      options(buildHarnessExec(fact('opencode'), managedSpec())),
    ).toMatchObject({
      headerTimeout: GOLDEN_GATEWAY.requestTimeoutMs,
      chunkTimeout: GOLDEN_GATEWAY.streamIdleTimeoutMs,
    });
    const raised = buildHarnessExec(
      fact('opencode'),
      managedSpec({
        credential: {
          mode: 'managed',
          gateway: {
            ...GOLDEN_GATEWAY,
            streamIdleTimeoutMs: 1_800_000,
            requestTimeoutMs: 1_900_000,
          },
        },
      }),
    );
    // Numbers, not strings: the CLI refuses a string timeout.
    expect(options(raised)).toMatchObject({
      headerTimeout: 1_900_000,
      chunkTimeout: 1_800_000,
    });
  });

  const others = loadHarnesses().filter(
    (h) =>
      h.exec.bin !== 'claude' &&
      h.slug !== 'codex' &&
      h.slug !== 'pi' &&
      h.slug !== 'opencode',
  );
  it.each(others.map((h) => [h.slug, h] as const))(
    '%s builds the same execs whatever the budget',
    (_slug, harness) => {
      for (const { spec } of batteryFor(harness)) {
        if (spec.credential.mode !== 'managed') continue;
        const { gateway } = spec.credential;
        const withBudget = (budgetMs: number): HarnessRunSpec => ({
          ...spec,
          credential: {
            mode: 'managed',
            gateway: {
              ...gateway,
              streamIdleTimeoutMs: budgetMs,
              requestTimeoutMs: budgetMs,
            },
          },
        });
        const exec = buildHarnessExec(harness, withBudget(1));
        expect(exec).toEqual(buildHarnessExec(harness, withBudget(1_800_000)));
        expect(exec.env).not.toHaveProperty('CLAUDE_STREAM_IDLE_TIMEOUT_MS');
        expect(exec.env).not.toHaveProperty('API_TIMEOUT_MS');
      }
    },
  );
});

describe('a managed Claude Code exec compacts inside the model window', () => {
  // On its own the CLI (2.1.173) assumes a 200,000-token window for a model
  // it does not know and compacts only near 167K prompt tokens. A local
  // model serving 32,768 let a turn grow to ~140K, whose prefill outlasted
  // the CLI's 30-minute stream watchdog, so the turn never finished. The
  // exec hands the CLI the model's own window — only below that 200K
  // assumption, so a Claude model keeps the window the CLI gives it.
  const localModel = 'local-inference/qwen3-32b';

  it.each([
    [32_768, '32768'],
    [131_072, '131072'],
    [199_999, '199999'],
  ] as const)('a %i-token window reaches the CLI', (window, expected) => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ model: localModel, contextWindow: window }),
    );
    expect(exec.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(expected);
  });

  it.each([
    ['an unknown window', undefined],
    ['the CLI’s own 200K assumption', 200_000],
    ['a larger window', 1_048_576],
  ] as const)('%s leaves the CLI to decide', (_label, window) => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({
        model: localModel,
        ...(window !== undefined ? { contextWindow: window } : {}),
      }),
    );
    // Empty, which the CLI ignores: it keeps its own window.
    expect(exec.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('');
  });

  it('a Claude model keeps its own 1M window at the catalog’s 200K', () => {
    const exec = buildHarnessExec(
      fact('claude-code'),
      managedSpec({ model: 'claude-opus-4-8', contextWindow: 200_000 }),
    );
    expect(exec.argv).toContain('claude-opus-4-8[1m]');
    expect(exec.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('');
  });

  it('a byo exec leaves the CLI on its own sizing', () => {
    const exec = buildHarnessExec(fact('claude-code'), {
      prompt: 'p',
      model: 'claude-opus-4-6',
      contextWindow: 32_768,
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
    });
    expect(exec.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  // Claude Code reads the window from its environment, Pi and OpenCode
  // from their staged models (each tested on its own); no other harness
  // reads it.
  const others = loadHarnesses().filter(
    (h) => h.exec.bin !== 'claude' && h.slug !== 'pi' && h.slug !== 'opencode',
  );
  it.each(others.map((h) => [h.slug, h] as const))(
    '%s builds the same execs whatever the window',
    (_slug, harness) => {
      for (const { spec } of batteryFor(harness)) {
        const withWindow = (window: number | undefined): HarnessRunSpec => {
          const { contextWindow: _ignored, ...rest } = spec;
          return window === undefined
            ? rest
            : { ...rest, contextWindow: window };
        };
        const exec = buildHarnessExec(harness, withWindow(undefined));
        expect(exec).toEqual(buildHarnessExec(harness, withWindow(32_768)));
        expect(exec.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
      }
    },
  );
});

describe('gemini requests the model it was given', () => {
  // Every Gemini CLI before 0.61.0 rewrites any `--model` ending in
  // "flash" to its own gemini-3.5-flash on API-key auth; the harness YAML
  // turns on dynamic model configuration so the CLI requests the id the
  // platform resolved — on both lanes (a byo Google `gemini-3-flash` is
  // not silently promoted either). The runtime image test proves the
  // pinned CLI honours the setting; this pins the exec that carries it.
  it('a flash-suffixed id rides --model verbatim, with the CLI told to keep it', () => {
    const managed = buildHarnessExec(
      fact('gemini'),
      managedSpec({ model: 'golden__deepseek__deepseek-flash/deepseek-flash' }),
    );
    expect(managed.argv).toContain(
      'golden__deepseek__deepseek-flash/deepseek-flash',
    );
    const byo = buildHarnessExec(fact('gemini'), {
      prompt: 'hygiene probe prompt',
      credential: { mode: 'byo', env: GOLDEN_BYO_ENV },
      workdir: '/agent/workspace',
      model: 'gemini-3-flash',
    });
    expect(byo.argv).toContain('gemini-3-flash');
    for (const exec of [managed, byo]) {
      const settings = JSON.parse(exec.stdin ?? '{}').settings;
      expect(settings.experimental).toEqual({
        dynamicModelConfiguration: true,
      });
    }
  });
});

describe('the Playwright MCP server the runtime image prepares for', () => {
  it('has a record for every argument set a turn may start it with', () => {
    // The image records the server's answers for these sets; a set missing
    // there starts the server (~100 MB) with every turn again.
    const recorded: unknown = JSON.parse(
      readFileSync(
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../../../sandbox-runtime/playwright-mcp-args.json',
        ),
        'utf8',
      ),
    );
    expect(recorded).toEqual(PLAYWRIGHT_MCP_ARG_SETS);
  });
});

describe('operator reasoning effort', () => {
  it.each(['low', 'medium', 'high'])(
    'requests %s effort without forcing maximum reasoning in the prompt',
    (effort) => {
      vi.stubEnv('TALE_SANDBOX_CLAUDE_EFFORT', effort);
      const exec = buildHarnessExec(
        fact('claude-code'),
        managedSpec({ model: 'claude-opus-5-5' }),
      );
      expect(exec.env.CLAUDE_CODE_EFFORT_LEVEL).toBe(effort);
      expect(exec.stdin).not.toContain('Ultrathink:');
      expect(exec.env.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
      const foreign = buildHarnessExec(
        fact('claude-code'),
        managedSpec({ model: 'deepseek/deepseek-chat' }),
      );
      expect(foreign.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    },
  );
});

describe('a held RPC stdin the platform steers over', () => {
  /** Pi on the held RPC stdin: the envelope without its prompt entry. */
  function rpcPi(): HarnessDefinition {
    const doctored = structuredClone(fact('pi'));
    const stdin = doctored.exec.stdin;
    if (stdin.mode !== 'json-envelope' && stdin.mode !== 'json-envelope-rpc') {
      throw new Error('pi stages a JSON envelope');
    }
    doctored.exec.stdin = {
      mode: 'json-envelope-rpc',
      envelope: stdin.envelope.filter((entry) => !('prompt' in entry)),
      rpc: 'pi',
    };
    doctored.capabilities.steering = true;
    return doctored;
  }

  it("writes the envelope as one line, then the prompt as Pi's prompt command, and holds stdin open", () => {
    const exec = buildHarnessExec(
      rpcPi(),
      managedSpec({
        prompt: 'Write the report.\nThen say done.',
        instructions: 'Be brief.',
      }),
    );
    expect(exec.stdinMode).toBe('hold');
    const lines = (exec.stdin ?? '').split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    const envelope = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(envelope).toMatchObject({ system_prompt: 'Be brief.' });
    expect(envelope).not.toHaveProperty('prompt');
    expect(JSON.parse(lines[1] ?? '')).toEqual({
      type: 'prompt',
      message: 'Write the report.\nThen say done.',
    });
  });

  it('steers each harness in the dialect of its held stdin, and none that holds none', () => {
    expect(steerLine(rpcPi(), 'Use the new figures.')).toBe(
      '{"type":"steer","message":"Use the new figures."}\n',
    );
    expect(steerLine(fact('claude-code'), 'Use the new figures.')).toBe(
      buildStdinUserMessage('Use the new figures.'),
    );
    expect(steerLine(fact('codex'), 'Use the new figures.')).toBeNull();
  });
});

describe("a CLI starts without the workspace's own configuration", () => {
  it('claude-code reads its user setting source and the CLAUDE.md of the working directory', () => {
    const exec = buildHarnessExec(fact('claude-code'), managedSpec());
    const at = exec.argv.indexOf('--setting-sources');
    expect(exec.argv.slice(at, at + 4)).toEqual([
      '--setting-sources',
      'user',
      '--add-dir',
      '/agent/workspace',
    ]);
    expect(exec.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1');
  });

  it('codex marks the working directory untrusted, the path a TOML string', () => {
    const exec = buildHarnessExec(
      fact('codex'),
      managedSpec({ workdir: '/agent/workspace/a "quoted" dir' }),
    );
    expect(exec.argv).toContain(
      'projects={"/agent/workspace/a \\"quoted\\" dir"={trust_level="untrusted"}}',
    );
  });

  it("codex names the repository's AGENTS.md ahead of the addendum, or alone", () => {
    const note =
      'If the repository you are working in contains an AGENTS.md file, read it and follow its instructions.';
    const withAddendum = buildHarnessExec(
      fact('codex'),
      managedSpec({ instructions: 'Follow the runbook.' }),
    );
    expect(withAddendum.argv).toContain(
      `developer_instructions=${JSON.stringify(`${note}\n\nFollow the runbook.`)}`,
    );
    const alone = buildHarnessExec(fact('codex'), managedSpec());
    expect(alone.argv).toContain(
      `developer_instructions=${JSON.stringify(note)}`,
    );
  });

  it("opencode loads no project configuration, and names the repository's AGENTS.md", () => {
    const opencode = fact('opencode');
    const config = (exec: HarnessExec) =>
      JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
        instructions?: string[];
      };
    const staged = buildHarnessExec(
      opencode,
      managedSpec({ instructions: 'Follow the runbook.', execId: 'exec-7' }),
    );
    expect(staged.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(config(staged).instructions).toEqual([
      '/agent/.runtime/tale/instructions/exec-7.md',
      '/agent/workspace/AGENTS.md',
    ]);
    const bare = buildHarnessExec(opencode, managedSpec());
    expect(config(bare).instructions).toEqual(['/agent/workspace/AGENTS.md']);
  });
});
