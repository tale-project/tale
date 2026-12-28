// @vitest-environment node

/**
 * A default-model rule may not newly pin a model that takes no tools: chat
 * always offers its own. A rule saved before stays saveable, so it never
 * blocks an unrelated edit.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listComposerModels: vi.fn(),
  readGovernancePolicyForOrg: vi.fn(),
}));

vi.mock('../chat/composer.ts', () => ({
  listComposerModels: mocks.listComposerModels,
}));
vi.mock('../../lib/org-config.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/org-config.ts')>()),
  readGovernancePolicyForOrg: mocks.readGovernancePolicyForOrg,
}));

const { checkGovernancePolicy } = await import('./policy-writer.ts');

const rules = (modelId: string) => ({
  enabled: true,
  rules: [
    {
      id: 'rule-1',
      scope: 'default',
      providerName: 'openrouter',
      modelId,
    },
  ],
});

const check = (config: unknown) =>
  checkGovernancePolicy(
    {} as Sql,
    { organizationId: 'org-1', userId: 'user-1', role: 'admin' } as never,
    'default_models',
    { config },
  );

beforeEach(() => {
  mocks.listComposerModels.mockResolvedValue({
    models: [],
    modelsWithoutTools: [{ id: 'microsoft/phi-4', providerSlug: 'openrouter' }],
  });
  mocks.readGovernancePolicyForOrg.mockResolvedValue(null);
});

describe('a default-model rule [CHAT-R53]', () => {
  it('is refused when it newly pins a model that takes no tools', async () => {
    await expect(check(rules('microsoft/phi-4'))).rejects.toMatchObject({
      code: 'CHAT_MODEL_TOOLS_UNSUPPORTED',
      status: 400,
    });
  });

  it('stays saveable when the saved policy already pins it', async () => {
    mocks.readGovernancePolicyForOrg.mockResolvedValue(
      rules('microsoft/phi-4'),
    );
    await expect(check(rules('microsoft/phi-4'))).resolves.toBeDefined();
  });

  it('may pin any other model', async () => {
    await expect(check(rules('openai/gpt-5'))).resolves.toBeDefined();
  });
});
