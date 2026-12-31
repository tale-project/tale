// Registry gates, config-first. The shipped YAML tree
// (configs/platform/system/harnesses/, found via the loader's repo walk-up)
// is the fixture. Two layers are proven here:
//
//  - `validateHarnessFacts` — the SET pairing: every shipped slug has
//    exactly one fact and every fact names a shipped slug.
//  - `harnessDefinitionSchema` coherence — the per-file refinements that
//    replaced the old behavior-probing validator: declared capabilities /
//    transport / credential policy must match the exec facts. The
//    failure-mode cases doctor a cloned RAW fact and assert the schema
//    names the exact inconsistency.
//
// What the composed glue BUILDS is pinned elsewhere: golden-exec.test.ts
// (byte-for-byte fixtures) and exec-builder.test.ts (hygiene invariants).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  harnessDefinitionSchema,
  type HarnessDefinition,
} from '@tale/shared/schemas/providers';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { loadHarnesses } from '../../backend/core/lib/providers/load_system_config';
import {
  composeHarnessGlue,
  getHarnessGlue,
  validateHarnessFacts,
} from './registry';
import {
  HARNESS_SLUGS,
  HARNESS_VARIANT_BASES,
  installedHarness,
} from './types';

/** Deep-cloned shipped facts, safe to doctor (the loader caches and returns
 * stable references — mutating those would poison sibling tests). */
function clonedFacts(): HarnessDefinition[] {
  return structuredClone([...loadHarnesses()]);
}

/** The clone of one slug's fact, for targeted doctoring. */
function factOf(facts: HarnessDefinition[], slug: string): HarnessDefinition {
  const fact = facts.find((f) => f.slug === slug);
  if (!fact) throw new Error(`shipped facts miss "${slug}"`);
  return fact;
}

/** The resume slot of a fact, for doctoring what it states. */
function resumeSlotOf(fact: HarnessDefinition) {
  const slot = fact.exec.argv.find((s) => 'resume' in s);
  if (!slot) throw new Error(`"${fact.slug}" has no resume slot`);
  return slot.resume;
}

/** Re-validate one doctored fact through the schema and return the joined
 * issue messages ('' when it still validates). */
function schemaProblems(fact: HarnessDefinition): string {
  const result = harnessDefinitionSchema.safeParse(fact);
  return result.success
    ? ''
    : result.error.issues.map((i) => i.message).join('\n');
}

describe('harness glue composition', () => {
  it('composes a glue surface for every shipped fact', () => {
    const facts = loadHarnesses();
    expect(facts.map((f) => f.slug).sort()).toEqual([...HARNESS_SLUGS].sort());
    for (const fact of facts) {
      const glue = composeHarnessGlue(fact);
      expect(glue.slug).toBe(fact.slug);
      expect(typeof glue.buildExec).toBe('function');
      // The parser attributes events to the harness that ran (families are
      // shared — claude-stream-json serves claude-code AND qwen-code).
      const parser = glue.createParser();
      const events = parser.feed(
        `${JSON.stringify({ type: 'not-a-real-event' })}\n`,
      );
      expect(events.at(-1)).toMatchObject({ harness: fact.slug });
    }
  });

  it('memoizes per fact reference and resolves by slug', () => {
    const facts = loadHarnesses();
    const glue = getHarnessGlue('gemini', facts);
    expect(getHarnessGlue('gemini', facts)).toBe(glue);
    expect(composeHarnessGlue(factOf([...facts], 'gemini'))).toBe(glue);
  });

  it('throws for a slug with no loaded fact', () => {
    expect(() => getHarnessGlue('gemini', [])).toThrow(
      /no fact file loaded for slug "gemini"/,
    );
  });
});

describe('slug ↔ fact pairing (shipped YAML tree)', () => {
  it('accepts the shipped facts', () => {
    expect(() => validateHarnessFacts(loadHarnesses())).not.toThrow();
  });

  it('rejects a fact set missing a shipped slug', () => {
    const facts = clonedFacts().filter((f) => f.slug !== 'pi');
    expect(() => validateHarnessFacts(facts)).toThrow(
      /shipped harness "pi" has no fact file/,
    );
  });

  it('rejects a fact naming no shipped slug', () => {
    const facts = clonedFacts();
    factOf(facts, 'codex').slug = 'codex-nightly';
    expect(() => validateHarnessFacts(facts)).toThrow(
      /"codex-nightly" names no shipped harness slug/,
    );
  });

  it('rejects duplicate facts for one slug', () => {
    const facts = clonedFacts();
    facts.push(structuredClone(factOf(facts, 'gemini')));
    expect(() => validateHarnessFacts(facts)).toThrow(
      /duplicate harness fact for slug "gemini"/,
    );
  });

  it('reports every inconsistency at once', () => {
    const facts = clonedFacts().filter((f) => f.slug !== 'pi');
    factOf(facts, 'codex').slug = 'codex-nightly';
    let message = '';
    try {
      validateHarnessFacts(facts);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/shipped harness "pi" has no fact file/);
    expect(message).toMatch(/shipped harness "codex" has no fact file/);
    expect(message).toMatch(/"codex-nightly" names no shipped harness slug/);
  });
});

describe('schema coherence (the retired behavior-probing validator)', () => {
  it('accepts every shipped fact unchanged', () => {
    for (const fact of clonedFacts()) {
      expect(schemaProblems(fact)).toBe('');
    }
  });

  it('rejects a steering declaration without the held-stdin channel', () => {
    const facts = clonedFacts();
    const hermes = factOf(facts, 'hermes');
    hermes.capabilities.steering = true;
    expect(schemaProblems(hermes)).toMatch(
      /capabilities\.steering must match the ndjson-user-message stdin mode/,
    );
  });

  it('rejects hiding an implemented steering channel', () => {
    const facts = clonedFacts();
    const claude = factOf(facts, 'claude-code');
    claude.capabilities.steering = false;
    expect(schemaProblems(claude)).toMatch(
      /capabilities\.steering must match the ndjson-user-message stdin mode/,
    );
  });

  it('rejects a plan-mode declaration without a posture slot', () => {
    const facts = clonedFacts();
    const codex = factOf(facts, 'codex');
    codex.capabilities.planMode = true;
    expect(schemaProblems(codex)).toMatch(
      /capabilities\.planMode must match the presence of an argv posture slot/,
    );
  });

  it('rejects a resume declaration without a resume slot', () => {
    const facts = clonedFacts();
    const gemini = factOf(facts, 'gemini');
    expect(gemini.capabilities.resume).toBe(false);
    gemini.capabilities.resume = true;
    expect(schemaProblems(gemini)).toMatch(
      /capabilities\.resume must match the presence of an argv resume slot/,
    );
  });

  it('rejects hiding an implemented resume slot', () => {
    const facts = clonedFacts();
    const codex = factOf(facts, 'codex');
    codex.capabilities.resume = false;
    expect(schemaProblems(codex)).toMatch(
      /capabilities\.resume must match the presence of an argv resume slot/,
    );
  });

  it('states which instructions every resumed conversation reads', () => {
    // A fact of each pinned CLI, never inferred from how its instructions
    // travel: the task host restates `recorded` ones at the head of every
    // resumed turn. Cursor is handed none; Gemini never resumes.
    const stated = Object.fromEntries(
      loadHarnesses().flatMap((fact) => {
        const slot = fact.exec.argv.find((s) => 'resume' in s);
        return slot ? [[fact.slug, slot.resume.instructions ?? 'none']] : [];
      }),
    );
    expect(stated).toEqual({
      'claude-code': 'recorded',
      'claude-code-compact': 'recorded',
      codex: 'recorded',
      cursor: 'none',
      hermes: 'current',
      openclaw: 'current',
      opencode: 'current',
      pi: 'current',
      'qwen-code': 'current',
    });
  });

  it('rejects a resume slot that leaves its instructions unstated', () => {
    const facts = clonedFacts();
    const claude = factOf(facts, 'claude-code');
    delete resumeSlotOf(claude).instructions;
    expect(schemaProblems(claude)).toMatch(
      /a resume slot must state its instructions \(recorded or current\)/,
    );
  });

  it('rejects stating the instructions of a harness that is handed none', () => {
    const facts = clonedFacts();
    const cursor = factOf(facts, 'cursor');
    resumeSlotOf(cursor).instructions = 'recorded';
    expect(schemaProblems(cursor)).toMatch(
      /a resume slot states its instructions only when the harness delivers instructions/,
    );
  });

  it('rejects an MCP declaration without a mounting channel (silent mount drop)', () => {
    const facts = clonedFacts();
    const cursor = factOf(facts, 'cursor');
    cursor.capabilities.mcp = true;
    expect(schemaProblems(cursor)).toMatch(
      /capabilities\.mcp must match the presence of an MCP mounting channel/,
    );
  });

  it('rejects hiding an implemented MCP mount', () => {
    const facts = clonedFacts();
    const gemini = factOf(facts, 'gemini');
    gemini.capabilities.mcp = false;
    expect(schemaProblems(gemini)).toMatch(
      /capabilities\.mcp must match the presence of an MCP mounting channel/,
    );
  });

  it('rejects a transport fact contradicting the stdin mode', () => {
    const facts = clonedFacts();
    const codex = factOf(facts, 'codex');
    codex.promptTransport = 'argv';
    expect(schemaProblems(codex)).toMatch(
      /promptTransport argv requires stdin mode none and an argv prompt slot/,
    );
  });

  it('rejects managed exec sections behind a managed:false policy', () => {
    const facts = clonedFacts();
    const hermes = factOf(facts, 'hermes');
    hermes.credentialPolicy.managed = false;
    expect(schemaProblems(hermes)).toMatch(
      /managed-only exec sections require credentialPolicy\.managed true/,
    );
  });

  it('rejects a second instructions delivery channel', () => {
    const facts = clonedFacts();
    const gemini = factOf(facts, 'gemini');
    // The envelope already delivers instructions; adding an argv flag
    // delivery makes two.
    gemini.exec.argv.push({ instructions: { flag: '--append' } });
    expect(schemaProblems(gemini)).toMatch(
      /instructions may use at most one delivery channel/,
    );
  });

  it('rejects a conversation file that does not say whose it is', () => {
    const facts = clonedFacts();
    const opencode = factOf(facts, 'opencode');
    const store = opencode.exec.conversationStore;
    if (store === undefined) throw new Error('OpenCode declares no store');
    for (const file of [
      'conversations.db',
      '../${conversation}.db',
      // Without a prefix a family called "opencode" would get the shared one.
      '${conversation}.db',
    ]) {
      opencode.exec.conversationStore = { ...store, file };
      expect(schemaProblems(opencode)).toMatch(/must read <prefix>/);
    }
  });

  it('rejects staged instructions without their doc reference', () => {
    const facts = clonedFacts();
    const cursor = factOf(facts, 'cursor');
    cursor.exec.stagedInstructions = { pathTemplate: 'x/${execId}.md' };
    expect(schemaProblems(cursor)).toMatch(
      /stagedInstructions and an instructionsRef doc fragment require each other/,
    );
  });
});

describe('the harness a machine must have installed', () => {
  it('maps every declared variant to its base, and nothing else', () => {
    const root = join(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../configs/platform/system/harnesses',
    );
    const declared: Record<string, string> = {};
    for (const dir of readdirSync(root)) {
      const file = join(root, dir, 'harness.yml');
      if (!existsSync(file)) continue;
      const fact: unknown = parseYaml(readFileSync(file, 'utf8'));
      const variants =
        fact !== null && typeof fact === 'object'
          ? Reflect.get(fact, 'variants')
          : undefined;
      for (const variant of Array.isArray(variants) ? variants : []) {
        const slug: unknown = Reflect.get(variant, 'slug');
        if (typeof slug === 'string') declared[slug] = dir;
      }
    }
    expect(HARNESS_VARIANT_BASES).toEqual(declared);
    expect(installedHarness('claude-code-compact')).toBe('claude-code');
    expect(installedHarness('codex')).toBe('codex');
  });
});
