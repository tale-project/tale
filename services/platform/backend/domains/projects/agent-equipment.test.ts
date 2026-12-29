// @vitest-environment node

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A project agent is equipped from the same listings the dialog offers.
 * The regressions under test: a model the organization cannot call, or a
 * provider that does not exist, was stored with a 201 and failed
 * unattended at the first task start; a tool grant outside the catalog was
 * dropped to nothing in silence; a skill or connector nobody had was stored
 * verbatim.
 */

const composer = vi.hoisted(() => ({
  listComposerModels: vi.fn(),
  listPolicyHiddenChatModels: vi.fn(),
  listProjectCapabilities: vi.fn(),
}));

vi.mock('../chat/composer.ts', () => composer);

const { agentEquipmentRefusal, agentModelRefusal, unknownToolGrants } =
  await import('./agent-equipment.ts');

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- never queried: the listings are mocked
const sql = {} as Sql;
const org = { organizationId: 'org-1', userId: 'user-1' };

beforeEach(() => {
  vi.clearAllMocks();
  composer.listPolicyHiddenChatModels.mockResolvedValue([]);
  composer.listComposerModels.mockResolvedValue({
    models: [
      {
        id: 'glm-5.3',
        label: 'GLM 5.3',
        providerSlug: 'zai',
        providerLabel: 'Z.ai',
        credential: { authMethod: 'api-key' },
        tools: true,
        contextWindow: 128_000,
        tags: ['chat'],
      },
      {
        id: 'claude-sonnet-5',
        label: 'Claude Sonnet 5',
        providerSlug: 'anthropic',
        providerLabel: 'Anthropic',
        credential: {
          authMethod: 'subscription-key',
          constraints: { execution: 'sandbox', harness: 'claude-code' },
        },
        tools: true,
        contextWindow: 200_000,
        tags: ['chat'],
      },
    ],
    modelsWithoutTools: [],
    harnesses: [],
    voice: { ttsAvailable: false, transcriptionAvailable: false },
  });
  composer.listProjectCapabilities.mockResolvedValue({
    skills: [{ slug: 'docx', label: 'docx' }],
    connectors: [{ slug: 'github', label: 'GitHub' }],
  });
});

describe('agentModelRefusal [PROJ-R9]', () => {
  it('accepts a listed pair, and a listed id without a provider', async () => {
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'glm-5.3',
        modelProvider: 'zai',
      }),
    ).resolves.toBeNull();
    await expect(
      agentModelRefusal(sql, { ...org, harness: 'pi', model: 'glm-5.3' }),
    ).resolves.toBeNull();
  });

  it('names the model and the policy when model access hides the pick', async () => {
    composer.listPolicyHiddenChatModels.mockResolvedValue([
      { id: 'kimi-k3', providerSlug: 'moonshot' },
    ]);
    for (const modelProvider of ['moonshot', undefined]) {
      const refusal = await agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'kimi-k3',
        modelProvider,
      });
      expect(refusal?.code).toBe('PROJECT_AGENT_MODEL_ACCESS_DENIED');
      expect(refusal?.data).toEqual({
        model: 'kimi-k3',
        ...(modelProvider === undefined ? {} : { modelProvider }),
        policy: 'model_access',
      });
    }
    expect(composer.listPolicyHiddenChatModels).toHaveBeenCalledWith(sql, org);
  });

  it('keeps the ordinary refusal for a model the hidden set does not serve', async () => {
    composer.listPolicyHiddenChatModels.mockResolvedValue([
      { id: 'kimi-k3', providerSlug: 'moonshot' },
    ]);
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'kimi-k3',
        modelProvider: 'zai',
      }),
    ).resolves.toMatchObject({ code: 'PROJECT_AGENT_MODEL_INVALID' });
  });

  it('refuses a provider the organization has no credential for', async () => {
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'glm-5.3',
        modelProvider: 'not-a-real-provider',
      }),
    ).resolves.toMatchObject({ code: 'PROJECT_AGENT_PROVIDER_UNKNOWN' });
  });

  it('refuses a model the organization cannot call, naming the listing', async () => {
    const refusal = await agentModelRefusal(sql, {
      ...org,
      harness: 'pi',
      model: 'gpt-4-turbo-does-not-exist',
    });
    expect(refusal).toMatchObject({ code: 'PROJECT_AGENT_MODEL_INVALID' });
    expect(refusal?.message).toContain('GET /api/v1/models');
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'glm-5.3',
        modelProvider: 'anthropic',
      }),
    ).resolves.toMatchObject({ code: 'PROJECT_AGENT_MODEL_INVALID' });
  });

  it('refuses a model that takes no tools by that reason, with or without its provider', async () => {
    composer.listComposerModels.mockResolvedValue({
      models: [],
      modelsWithoutTools: [
        {
          id: 'microsoft/phi-4',
          label: 'Phi 4',
          providerSlug: 'openrouter',
          providerLabel: 'OpenRouter',
          credential: { authMethod: 'api-key' },
          tools: false,
          toolsStated: true,
          contextWindow: 16_384,
          tags: ['chat'],
        },
      ],
      harnesses: [],
      voice: { ttsAvailable: false, transcriptionAvailable: false },
    });
    for (const pin of [{}, { modelProvider: 'openrouter' }]) {
      const refusal = await agentModelRefusal(sql, {
        ...org,
        harness: 'pi',
        model: 'microsoft/phi-4',
        ...pin,
      });
      expect(refusal).toMatchObject({ code: 'CHAT_MODEL_TOOLS_UNSUPPORTED' });
      expect(refusal?.message).toContain('microsoft/phi-4');
    }
  });

  it('holds a subscription-served model to the harness its credential is bound to', async () => {
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'claude-code',
        model: 'claude-sonnet-5',
      }),
    ).resolves.toBeNull();
    const refusal = await agentModelRefusal(sql, {
      ...org,
      harness: 'pi',
      model: 'claude-sonnet-5',
    });
    expect(refusal).toMatchObject({ code: 'PROJECT_AGENT_MODEL_INVALID' });
    expect(refusal?.message).toContain('claude-code');
  });

  it('holds a Responses-only model to a harness that speaks the Responses API', async () => {
    composer.listComposerModels.mockResolvedValue({
      models: [
        {
          id: 'gpt-6.1-sol',
          label: 'GPT 6.1 Sol',
          providerSlug: 'openai',
          providerLabel: 'OpenAI',
          credential: { authMethod: 'api-key' },
          tools: true,
          toolCallingApi: 'responses',
          contextWindow: 1_050_000,
          tags: ['chat'],
        },
      ],
      harnesses: [
        {
          harness: 'claude-code',
          label: 'Claude Code',
          toolCallingWire: 'anthropic',
          anthropicModels: true,
        },
        {
          harness: 'codex',
          label: 'Codex',
          toolCallingWire: 'openai-responses',
          anthropicModels: true,
        },
        {
          harness: 'opencode',
          label: 'OpenCode',
          toolCallingWire: 'openai-chat',
          anthropicModels: true,
        },
      ],
      voice: { ttsAvailable: false, transcriptionAvailable: false },
    });
    await expect(
      agentModelRefusal(sql, {
        ...org,
        harness: 'codex',
        model: 'gpt-6.1-sol',
        modelProvider: 'openai',
      }),
    ).resolves.toBeNull();
    const refusal = await agentModelRefusal(sql, {
      ...org,
      harness: 'opencode',
      model: 'gpt-6.1-sol',
      modelProvider: 'openai',
    });
    expect(refusal).toEqual({
      code: 'PROJECT_AGENT_MODEL_INVALID',
      message:
        'Model "gpt-6.1-sol" takes tools only through the Responses API, which the opencode harness does not speak. Run it on codex, or pick another model. GET /api/v1/models lists the models and providers this organization can call.',
    });
  });

  it('holds a model served through Anthropic’s API off Qwen Code [#5353]', async () => {
    composer.listComposerModels.mockResolvedValue({
      models: [
        {
          id: 'anthropic/claude-haiku-5-5',
          label: 'Claude Haiku 5.5',
          providerSlug: 'gateway',
          providerLabel: 'Gateway',
          credential: { authMethod: 'api-key' },
          tools: true,
          anthropicApi: true,
          contextWindow: 200_000,
          tags: ['chat'],
        },
      ],
      harnesses: [
        {
          harness: 'opencode',
          label: 'OpenCode',
          toolCallingWire: 'openai-chat',
          anthropicModels: true,
        },
        {
          harness: 'qwen-code',
          label: 'Qwen Code',
          toolCallingWire: 'openai-chat',
          anthropicModels: false,
        },
      ],
      voice: { ttsAvailable: false, transcriptionAvailable: false },
    });
    const pick = {
      ...org,
      model: 'anthropic/claude-haiku-5-5',
      modelProvider: 'gateway',
    };
    await expect(
      agentModelRefusal(sql, { ...pick, harness: 'opencode' }),
    ).resolves.toBeNull();
    await expect(
      agentModelRefusal(sql, { ...pick, harness: 'qwen-code' }),
    ).resolves.toEqual({
      code: 'PROJECT_AGENT_MODEL_INVALID',
      message:
        'Model "anthropic/claude-haiku-5-5" is served through Anthropic\'s API, which the qwen-code harness cannot run: its tools lose their input schema there. Run it on another harness, or pick another model. GET /api/v1/models lists the models and providers this organization can call.',
    });
  });
});

describe('agentEquipmentRefusal', () => {
  it('skips the listing when nothing is named', async () => {
    await expect(
      agentEquipmentRefusal(sql, {
        ...org,
        projectId: 'p-1',
        skills: [],
        connectors: [],
      }),
    ).resolves.toBeNull();
    expect(composer.listProjectCapabilities).not.toHaveBeenCalled();
  });

  it('accepts what the project can see and refuses the rest by name [PROJ-R9]', async () => {
    await expect(
      agentEquipmentRefusal(sql, {
        ...org,
        projectId: 'p-1',
        skills: ['docx'],
        connectors: ['github'],
      }),
    ).resolves.toBeNull();
    const skill = await agentEquipmentRefusal(sql, {
      ...org,
      projectId: 'p-1',
      skills: ['docx', 'not-a-real-skill-xyz'],
      connectors: [],
    });
    expect(skill).toMatchObject({ code: 'PROJECT_AGENT_SKILL_UNKNOWN' });
    expect(skill?.message).toContain('not-a-real-skill-xyz');
    const connector = await agentEquipmentRefusal(sql, {
      ...org,
      projectId: 'p-1',
      skills: [],
      connectors: ['not-a-real-connector-xyz'],
    });
    expect(connector).toMatchObject({
      code: 'PROJECT_AGENT_CONNECTOR_UNKNOWN',
    });
    expect(connector?.message).toContain('github');
  });

  it('reads the listing without the creator names the picker shows', async () => {
    await agentEquipmentRefusal(sql, {
      ...org,
      projectId: 'p-1',
      skills: ['docx'],
      connectors: [],
    });
    expect(composer.listProjectCapabilities).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({ projectId: 'p-1' }),
      { attribution: false },
    );
  });
});

describe('unknownToolGrants', () => {
  it('names every grant outside the catalog, once, and nothing inside it', () => {
    expect(
      unknownToolGrants(['task_find', 'bash', 'web_search', 'bash']),
    ).toEqual(['bash', 'web_search']);
    expect(unknownToolGrants(['task_find', 'document_create'])).toEqual([]);
  });
});
