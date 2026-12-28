import type { Sql } from 'postgres';

import { DEFAULT_HARNESS } from '../../../lib/shared/harness-offer.ts';
import { ModelToolsRefusedError } from '../../../lib/shared/providers/chat_turn_models.ts';
import { isRecord } from '../../../lib/utils/type-utils.ts';
import { withinBudget } from './within-budget.ts';

/** How long a save waits for provider catalogs before it goes on unanswered. */
const AGENT_MODEL_BUDGET_MS = 5_000;

interface AgentStep {
  nodeId: string;
  model: string;
  modelProvider?: string;
  harness: string;
}

/** The document's agent steps that name their model outright; one computed
 * by a template is known only to the run. */
function agentSteps(document: unknown): AgentStep[] {
  if (!isRecord(document) || !Array.isArray(document.nodes)) return [];
  return document.nodes.flatMap((node: unknown): AgentStep[] => {
    if (!isRecord(node) || node.type !== 'agent') return [];
    const { id, model, modelProvider, harness } = node;
    if (typeof model !== 'string' || model === '' || model.includes('{{')) {
      return [];
    }
    return [
      {
        nodeId: typeof id === 'string' ? id : '',
        model,
        ...(typeof modelProvider === 'string' && { modelProvider }),
        harness: typeof harness === 'string' ? harness : DEFAULT_HARNESS,
      },
    ];
  });
}

const pinOf = (step: AgentStep): string =>
  JSON.stringify([step.model, step.modelProvider ?? null]);

/**
 * The first agent step that names a model whose listing says it takes no
 * tools, or null. The run's own resolver answers, so a save and a run agree.
 * Anything else that keeps a model from serving (no provider, an unreachable
 * or slow catalog) is no refusal here: the validator warns about it.
 */
export async function refusedAgentModel(
  sql: Sql,
  organizationId: string,
  document: unknown,
  /** The latest saved document, read only when a step would be refused. */
  readSaved: () => Promise<unknown>,
): Promise<{ nodeId: string; model: string } | null> {
  const steps = agentSteps(document);
  if (steps.length === 0) return null;
  // Loaded on first use: the serving walk reads the chat domain, which reads
  // the automation store, so a static import here would close a cycle back
  // into the store that imports this module.
  const { resolveAgentServingForOrganization } =
    await import('./llm-serving.ts');
  const refused = await withinBudget(
    AGENT_MODEL_BUDGET_MS,
    async () => {
      const answers = await Promise.all(
        steps.map((step) =>
          resolveAgentServingForOrganization(sql, organizationId, {
            model: step.model,
            harness: step.harness,
            ...(step.modelProvider !== undefined && {
              modelProvider: step.modelProvider,
            }),
          }).then(
            () => false,
            (error: unknown) => error instanceof ModelToolsRefusedError,
          ),
        ),
      );
      return steps.filter((_, index) => answers[index]);
    },
    'agent model tool support',
  );
  if (refused === undefined || refused.length === 0) return null;
  const saved = new Set(agentSteps(await readSaved()).map(pinOf));
  const added = refused.find((step) => !saved.has(pinOf(step)));
  return added === undefined
    ? null
    : { nodeId: added.nodeId, model: added.model };
}
