// @vitest-environment node

/**
 * An `agent` step always offers the model tools, so a version that names a
 * model without them is refused when it is saved. What must not be refused:
 * a pin the saved version already holds, a model only the run knows, and one
 * whose catalog cannot be read just now.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelToolsRefusedError } from '../../../lib/shared/providers/chat_turn_models.ts';
import { refusedAgentModel } from './agent-models.ts';
import { resolveAgentServingForOrganization } from './llm-serving.ts';

vi.mock('./llm-serving.ts', () => ({
  resolveAgentServingForOrganization: vi.fn(),
}));

const sql = {} as Sql;
const PHI = 'microsoft/phi-4';

const agent = (over: Record<string, unknown> = {}) => ({
  id: 'write',
  type: 'agent',
  model: PHI,
  ...over,
});
const doc = (...nodes: unknown[]) => ({ nodes });
const check = (document: unknown, saved?: unknown) =>
  refusedAgentModel(sql, 'org-1', document, () => Promise.resolve(saved));

beforeEach(() => {
  vi.mocked(resolveAgentServingForOrganization)
    .mockReset()
    .mockRejectedValue(new ModelToolsRefusedError(PHI));
});

describe('refusedAgentModel', () => {
  it('names the step and the model that takes no tools', async () => {
    await expect(check(doc(agent()))).resolves.toEqual({
      nodeId: 'write',
      model: PHI,
    });
  });

  it('asks about the provider and harness the step names', async () => {
    await check(doc(agent({ modelProvider: 'openrouter', harness: 'pi' })));
    expect(resolveAgentServingForOrganization).toHaveBeenCalledWith(
      sql,
      'org-1',
      { model: PHI, modelProvider: 'openrouter', harness: 'pi' },
    );
  });

  it('keeps a pin the saved version holds, but not on another provider', async () => {
    const saved = doc(agent({ id: 'older' }));
    await expect(check(doc(agent()), saved)).resolves.toBeNull();
    await expect(
      check(doc(agent({ modelProvider: 'openrouter' })), saved),
    ).resolves.toMatchObject({ model: PHI });
  });

  it('leaves llm steps and templated models alone', async () => {
    await expect(
      check(doc(agent({ type: 'llm' }), agent({ model: '{{ input.model }}' }))),
    ).resolves.toBeNull();
    expect(resolveAgentServingForOrganization).not.toHaveBeenCalled();
  });

  it('refuses nothing when the model cannot be judged', async () => {
    vi.mocked(resolveAgentServingForOrganization).mockRejectedValue(
      new Error('catalog unreachable'),
    );
    await expect(check(doc(agent()))).resolves.toBeNull();
  });
});
