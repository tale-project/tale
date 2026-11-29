import { describe, expect, it, vi } from 'vitest';

import type { NodeDef } from '@/lib/engine/core/types';
import { render, screen } from '@/tests/utils/render';

import { AgentNodeFields } from './agent-node-fields';

const { rosterState } = vi.hoisted(() => ({
  rosterState: {
    modelsHiddenBy: undefined as 'eu' | undefined,
    // Rows a test adds after the two below.
    moreModels: [] as unknown[],
    // Runtimes a test adds after Claude Code.
    moreHarnesses: [] as unknown[],
  },
}));

// The picker's roster: the SAME model id served twice — the subscription copy
// carries the bare vendor id, the OpenRouter copy the vendor-prefixed one.
// This is exactly the constellation where a pinless pick used to LOOK like
// the subscription entry while the run's walk picked the other provider.
vi.mock('@/app/features/projects/hooks/queries', () => ({
  useProjectHarnesses: () => ({
    data: {
      harnesses: [
        { harness: 'claude-code', label: 'Claude Code' },
        ...rosterState.moreHarnesses,
      ],
      models: [
        {
          id: 'anthropic/claude-fable-5',
          label: 'anthropic/claude-fable-5',
          providerSlug: 'openrouter',
          providerLabel: 'OpenRouter',
          credential: { authMethod: 'api-key' },
        },
        {
          id: 'claude-fable-5',
          label: 'claude-fable-5',
          providerSlug: 'anthropic',
          providerLabel: 'Anthropic',
          credential: {
            authMethod: 'subscription-broker',
            constraints: { harness: 'claude-code' },
          },
        },
        ...rosterState.moreModels,
      ],
      modelsHiddenBy: rosterState.modelsHiddenBy,
    },
  }),
  useAgentSecrets: () => ({ data: [] }),
}));

vi.mock('../hooks/queries', () => ({
  useAutomationCapabilities: () => ({
    data: { skills: [], connectors: [] },
  }),
}));

// The secrets manager talks to Convex actions on mount; the model pin story
// never touches it.
vi.mock('@/app/features/projects/components/agent-secrets-field', () => ({
  AgentSecretsField: () => null,
}));

// The runtime's own answer for a pinless pick — what the walk would use NOW.
const { previewState } = vi.hoisted(() => ({
  previewState: { data: undefined as unknown },
}));
vi.mock('@/app/features/projects/hooks/use-unpinned-serving-preview', () => ({
  useUnpinnedServingPreview: () => ({ data: previewState.data }),
}));

function renderFields(node: NodeDef, onChange = vi.fn()) {
  const view = render(
    <AgentNodeFields
      organizationId="org-1"
      node={node}
      readOnly={false}
      onChange={onChange}
    />,
  );
  return { ...view, onChange };
}

const PINLESS: NodeDef = {
  id: 'agent',
  type: 'agent',
  model: 'claude-fable-5',
};

describe('AgentNodeFields model pin', () => {
  it('shows the provider a run would ACTUALLY use for a pinless pick', () => {
    previewState.data = {
      ok: true,
      providerSlug: 'openrouter',
      modelId: 'anthropic/claude-fable-5',
      lane: 'gateway',
    };
    renderFields(PINLESS);

    // The trigger sits on the walk's answer (the OpenRouter copy), never on
    // the id-lookalike subscription entry the old fallback preselected.
    expect(screen.getByText('anthropic/claude-fable-5')).toBeVisible();
    expect(
      screen.getByText(/runs currently resolve to OpenRouter/),
    ).toBeVisible();
  });

  it('says it is still resolving before the runtime has answered', () => {
    previewState.data = undefined;
    renderFields(PINLESS);
    expect(
      screen.getByText(/checking which provider runs would use/),
    ).toBeVisible();
  });

  it('surfaces the resolver’s own refusal when nothing serves the model', () => {
    previewState.data = {
      ok: false,
      reason: 'no configured provider serves "claude-fable-5"',
    };
    renderFields(PINLESS);
    expect(
      screen.getByText(/no configured provider serves "claude-fable-5"/),
    ).toBeVisible();
  });

  it('stays quiet once the pick carries its provider', () => {
    previewState.data = undefined;
    renderFields({
      id: 'agent',
      type: 'agent',
      model: 'claude-fable-5',
      modelProvider: 'anthropic',
    });

    expect(screen.getByText('claude-fable-5')).toBeVisible();
    expect(screen.queryByText(/without a pinned provider/)).toBeNull();
  });

  // A step on Default runs a subscription's model where the subscription
  // works — the host does, and "Default" alone would name a runtime the
  // step does not use (tale-project/tale#4942).
  const BOUND_SENTENCE =
    'This step runs on Claude Code: only a subscription serves its model, and that subscription works only there.';

  it('offers a step on Default a Claude subscription’s model, and says it runs on Claude Code', () => {
    previewState.data = undefined;
    renderFields({
      id: 'agent',
      type: 'agent',
      model: 'claude-fable-5',
      modelProvider: 'anthropic',
    });
    expect(screen.getByText('claude-fable-5')).toBeVisible();
    expect(screen.getByText(BOUND_SENTENCE)).toBeVisible();
  });

  it('says where the run’s own resolution takes a pinless pick on Default', () => {
    previewState.data = {
      ok: true,
      providerSlug: 'anthropic',
      modelId: 'claude-fable-5',
      lane: 'subscription',
      harness: 'claude-code',
    };
    renderFields(PINLESS);
    expect(screen.getByText(BOUND_SENTENCE)).toBeVisible();
  });

  it('says nothing more for a model the default runtime runs', () => {
    previewState.data = undefined;
    renderFields({
      id: 'agent',
      type: 'agent',
      model: 'anthropic/claude-fable-5',
      modelProvider: 'openrouter',
    });
    expect(screen.queryByText(BOUND_SENTENCE)).toBeNull();
  });

  it('keeps a subscription’s pick when the step moves to Default, and clears it for a runtime it does not work in', async () => {
    previewState.data = undefined;
    rosterState.moreHarnesses = [{ harness: 'codex', label: 'Codex' }];
    try {
      const { user, onChange } = renderFields({
        id: 'agent',
        type: 'agent',
        harness: 'claude-code',
        model: 'claude-fable-5',
        modelProvider: 'anthropic',
      });

      await user.click(screen.getByRole('combobox', { name: /Agent runtime/ }));
      await user.click(
        await screen.findByRole('option', { name: 'Default (OpenCode)' }),
      );
      // A step on Default runs the subscription's model where the
      // subscription works: the pick stays. Strict: a cleared pick is a call
      // that names the model and its provider as undefined.
      expect(onChange.mock.lastCall?.[0]).toStrictEqual({
        harness: undefined,
      });

      await user.click(screen.getByRole('combobox', { name: /Agent runtime/ }));
      await user.click(await screen.findByRole('option', { name: 'Codex' }));
      // Codex cannot drive a Claude subscription: the pick goes.
      expect(onChange.mock.lastCall?.[0]).toStrictEqual({
        harness: 'codex',
        model: undefined,
        modelProvider: undefined,
      });
    } finally {
      rosterState.moreHarnesses = [];
    }
  });

  it('names a model two providers offer by its provider, and groups the list by provider', async () => {
    previewState.data = undefined;
    rosterState.moreModels = [
      {
        id: 'anthropic/claude-fable-5',
        label: 'anthropic/claude-fable-5',
        providerSlug: 'eu-gateway',
        providerLabel: 'EU Gateway',
        credential: { authMethod: 'api-key' },
      },
    ];
    try {
      const { user, onChange } = renderFields({
        id: 'agent',
        type: 'agent',
        model: 'anthropic/claude-fable-5',
        modelProvider: 'eu-gateway',
      });

      const trigger = screen.getByRole('button', { name: 'Model' });
      expect(trigger).toHaveTextContent(
        'EU Gateway · anthropic/claude-fable-5',
      );
      await user.click(trigger);
      for (const provider of ['OpenRouter', 'Anthropic', 'EU Gateway']) {
        expect(screen.getByText(provider)).toBeVisible();
      }
      expect(
        screen.getByRole('option', {
          name: 'EU Gateway · anthropic/claude-fable-5',
        }),
      ).toHaveAttribute('aria-selected', 'true');
      // A row shows the model's own name under its provider, and reads the
      // provider to assistive technology, which hears no header.
      expect(
        screen.getByRole('option', { name: /^Anthropic · claude-fable-5/ }),
      ).toHaveTextContent(/^claude-fable-5/);

      await user.click(
        screen.getByRole('option', {
          name: 'OpenRouter · anthropic/claude-fable-5',
        }),
      );
      expect(onChange).toHaveBeenCalledWith({
        model: 'anthropic/claude-fable-5',
        modelProvider: 'openrouter',
      });
    } finally {
      rosterState.moreModels = [];
    }
  });

  it('says why models are missing when the EU/EEA rule left some out, and nothing while it is off [GOV-R22]', () => {
    const note =
      /Only models whose endpoint processes prompts in the EU\/EEA are offered/;
    previewState.data = undefined;
    const { unmount } = renderFields(PINLESS);
    expect(screen.queryByText(note)).toBeNull();
    unmount();
    rosterState.modelsHiddenBy = 'eu';
    try {
      renderFields(PINLESS);
      expect(screen.getByText(note)).toBeVisible();
    } finally {
      rosterState.modelsHiddenBy = undefined;
    }
  });
});

describe('AgentNodeFields tool grants', () => {
  it('offers the task tools but not the project agents’ delegation tool', async () => {
    previewState.data = undefined;
    const { user } = render(
      <AgentNodeFields
        organizationId="org-1"
        node={PINLESS}
        readOnly={false}
        onChange={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: /skills/i }));
    expect(
      await screen.findByRole('menuitemcheckbox', {
        name: /Move tasks between columns/,
      }),
    ).toBeInTheDocument();
    // An automation starts agents with its task.start_agent step instead.
    expect(
      screen.queryByRole('menuitemcheckbox', {
        name: /Start other agents on tasks/,
      }),
    ).not.toBeInTheDocument();
  });
});
