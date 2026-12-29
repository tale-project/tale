import type { Sql } from 'postgres';

import {
  MODEL_TOOLS_UNSUPPORTED_CODE,
  modelToolsRefusal,
} from '../../../lib/shared/providers/chat_turn_models.ts';
import {
  type HarnessModelFit,
  harnessModelFit,
  harnessRunsModel,
  supportsToolCallingWire,
} from '../../../lib/shared/providers/resolve_execution.ts';
import type { ComposerModelOption } from '../../core/chat/composer.ts';
import { AGENT_TOOL_CATALOG } from '../../core/sandbox/tool_names.ts';
import {
  type ComposerHarnessRow,
  listComposerModels,
  listPolicyHiddenChatModels,
  listProjectCapabilities,
} from '../chat/composer.ts';

/**
 * What a project agent may be equipped with — checked against the SAME
 * listings the in-app dialog offers, so a machine caller is held to what
 * a person could have picked. Each check answers a refusal (the code and
 * the sentence the door puts on the wire) or null; the service turns it
 * into its `ProjectError`. The refusals used to be silent: a model the
 * organization cannot call or a provider that does not exist was stored
 * with a 201 and failed unattended at the first task start; unknown tool
 * grants were dropped to an empty list; unknown skills and connectors were
 * stored verbatim.
 */

export interface EquipmentRefusal {
  code: string;
  message: string;
  /** Sent to the caller beside the code. */
  data?: Record<string, unknown>;
}

/** The grant names the catalog does not carry, in the order sent. */
export function unknownToolGrants(tools: readonly string[]): string[] {
  const known = new Set<string>(AGENT_TOOL_CATALOG.map((tool) => tool.name));
  return [...new Set(tools.filter((tool) => !known.has(tool)))];
}

/** Every grantable tool name, in catalog order — the vocabulary a refusal
 * and the OpenAPI document both name. */
export const AGENT_TOOL_GRANT_NAMES: readonly string[] = AGENT_TOOL_CATALOG.map(
  (tool) => tool.name,
);

/**
 * Whether `harness` runs one entry of the composer's servable listing: a
 * subscription-served entry only in the harness its credential is bound
 * to, and any entry only where the harness's wire carries its tools
 * (`harnessRunsModel`). The rule `agentModelRefusal` holds a pair to.
 */
export function harnessRunsOption(
  option: ComposerModelOption,
  harness: string,
  harnesses: readonly ComposerHarnessRow[],
): boolean {
  const credential = option.credential;
  if (
    credential.authMethod !== 'api-key' &&
    credential.authMethod !== 'env' &&
    credential.constraints.harness !== harness
  ) {
    return false;
  }
  const harnessRow = harnesses.find((entry) => entry.harness === harness);
  return harnessRunsModel(
    option,
    harnessRow === undefined
      ? harnessModelFit(undefined)
      : {
          wire: harnessRow.toolCallingWire,
          anthropicModels: harnessRow.anthropicModels,
        },
  );
}

/**
 * Whether (`model`, `modelProvider`) is a pair this organization can call,
 * from the composer's servable listing (governance model access applied for
 * the configuring user). A subscription-served entry runs only in the
 * harness its credential is bound to, so it counts only for that harness;
 * an entry whose tools work only on the Responses API counts only for a
 * harness that speaks it, and an entry served through Anthropic's API only
 * for a harness that runs one (`harnessRunsModel`). A model whose listing says
 * it takes no tools is refused by that reason: an agent always offers its own.
 * A pair the organization serves but the configuring user's model access hides
 * is refused as that, naming the model and the policy, not as one that does not
 * exist.
 */
export async function agentModelRefusal(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    harness: string;
    model: string;
    modelProvider?: string;
  },
): Promise<EquipmentRefusal | null> {
  const { models, modelsWithoutTools, harnesses } = await listComposerModels(
    sql,
    { organizationId: args.organizationId, userId: args.userId },
  );
  const hint =
    'GET /api/v1/models lists the models and providers this organization can call.';
  const named = (option: ComposerModelOption) =>
    option.id === args.model &&
    (args.modelProvider === undefined ||
      option.providerSlug === args.modelProvider);
  const candidates = models.filter(named);
  // Before the provider check: a provider may serve nothing but such models.
  if (candidates.length === 0 && modelsWithoutTools.some(named)) {
    return {
      code: MODEL_TOOLS_UNSUPPORTED_CODE,
      message: `${modelToolsRefusal(args.model)} ${hint}`,
    };
  }
  if (candidates.length === 0) {
    const hidden = await listPolicyHiddenChatModels(sql, {
      organizationId: args.organizationId,
      userId: args.userId,
    });
    if (hidden.some(named)) {
      return {
        code: 'PROJECT_AGENT_MODEL_ACCESS_DENIED',
        message: `The model access policy (model_access) does not give you access to model "${args.model}". Equipping an agent with a model needs your own access to it.`,
        data: {
          model: args.model,
          ...(args.modelProvider !== undefined
            ? { modelProvider: args.modelProvider }
            : {}),
          policy: 'model_access',
        },
      };
    }
  }
  if (
    args.modelProvider !== undefined &&
    !models.some((option) => option.providerSlug === args.modelProvider)
  ) {
    return {
      code: 'PROJECT_AGENT_PROVIDER_UNKNOWN',
      message: `Unknown provider "${args.modelProvider}". ${hint}`,
    };
  }
  if (candidates.length === 0) {
    return {
      code: 'PROJECT_AGENT_MODEL_INVALID',
      message:
        args.modelProvider === undefined
          ? `Model "${args.model}" is not available to this organization. ${hint}`
          : `Provider "${args.modelProvider}" does not serve model "${args.model}". ${hint}`,
    };
  }
  const harnessFits = candidates.filter((option) => {
    const credential = option.credential;
    return credential.authMethod === 'api-key' ||
      credential.authMethod === 'env'
      ? true
      : credential.constraints.harness === args.harness;
  });
  if (harnessFits.length > 0) {
    if (
      harnessFits.some((option) =>
        harnessRunsOption(option, args.harness, harnesses),
      )
    ) {
      return null;
    }
    const harnessRow = harnesses.find(
      (entry) => entry.harness === args.harness,
    );
    const fit: HarnessModelFit =
      harnessRow === undefined
        ? harnessModelFit(undefined)
        : {
            wire: harnessRow.toolCallingWire,
            anthropicModels: harnessRow.anthropicModels,
          };
    if (
      harnessFits.some((option) => supportsToolCallingWire(option, fit.wire))
    ) {
      return {
        code: 'PROJECT_AGENT_MODEL_INVALID',
        message: `Model "${args.model}" is served through Anthropic's API, which the ${args.harness} harness cannot run: its tools lose their input schema there. Run it on another harness, or pick another model. ${hint}`,
      };
    }
    const capable = harnesses
      .filter((row) => row.toolCallingWire === 'openai-responses')
      .map((row) => row.harness);
    return {
      code: 'PROJECT_AGENT_MODEL_INVALID',
      message: `Model "${args.model}" takes tools only through the Responses API, which the ${args.harness} harness does not speak. Run it on ${capable.length > 0 ? capable.join(', ') : 'a harness that speaks it'}, or pick another model. ${hint}`,
    };
  }
  const bound = [
    ...new Set(
      candidates.flatMap((option) =>
        option.credential.authMethod === 'api-key' ||
        option.credential.authMethod === 'env'
          ? []
          : [option.credential.constraints.harness],
      ),
    ),
  ];
  return {
    code: 'PROJECT_AGENT_MODEL_INVALID',
    message: `Model "${args.model}" is served by a subscription bound to the ${bound.join(', ')} harness, not ${args.harness}. ${hint}`,
  };
}

/**
 * Whether every skill and connector named is one the project's agents can
 * equip — the skills visible to the project and the organization's
 * CONNECTED connectors, exactly the dialog's own listing.
 */
export async function agentEquipmentRefusal(
  sql: Sql,
  args: {
    organizationId: string;
    userId: string;
    projectId: string;
    skills: readonly string[];
    connectors: readonly string[];
  },
): Promise<EquipmentRefusal | null> {
  if (args.skills.length === 0 && args.connectors.length === 0) return null;
  // Only the slugs matter here: skip the creator names the picker shows.
  const capabilities = await listProjectCapabilities(
    sql,
    {
      organizationId: args.organizationId,
      userId: args.userId,
      projectId: args.projectId,
    },
    { attribution: false },
  );
  const skills = new Set(capabilities.skills.map((skill) => skill.slug));
  const unknownSkills = args.skills.filter((slug) => !skills.has(slug));
  if (unknownSkills.length > 0) {
    return {
      code: 'PROJECT_AGENT_SKILL_UNKNOWN',
      message: `Unknown skills: ${unknownSkills.join(', ')}. GET /api/v1/skills lists the skills this project's agents can use.`,
    };
  }
  const connectors = new Set(
    capabilities.connectors.map((connector) => connector.slug),
  );
  const unknownConnectors = args.connectors.filter(
    (slug) => !connectors.has(slug),
  );
  if (unknownConnectors.length > 0) {
    return {
      code: 'PROJECT_AGENT_CONNECTOR_UNKNOWN',
      message: `Unknown or unconnected connectors: ${unknownConnectors.join(', ')}. An agent can use the connectors this organization has connected: ${[...connectors].sort().join(', ') || 'none yet'}.`,
    };
  }
  return null;
}
