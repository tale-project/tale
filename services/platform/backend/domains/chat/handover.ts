import { LRUCache } from 'lru-cache';
import type { Sql } from 'postgres';

import { settled, unwrap } from '../../../lib/utils/settled.ts';
import { findOrganizationMember } from '../../auth/membership.ts';
import { getProjectAuthContext, listProjects } from '../projects/service.ts';
import { readStandardAgentAvailability } from '../projects/standard-agent.ts';
import { mentionAutomationEnabled } from '../tasks/run-start.ts';

/**
 * What the chat's hand-over note (`lib/chat/handover.ts`) is built from, for
 * one person: the active projects they can open, each with its agent count
 * and whether they may add agents to it, whether the organization lets
 * agents start at all (a broken policy reads as off, as for a mention), and
 * whether its standard agent would take work in a project without agents
 * for this person.
 */
export interface TaskHandoverFacts {
  projects: { name: string; agentCount: number; canEdit: boolean }[];
  automationEnabled: boolean;
  standardAgent: boolean;
}

/** How long the note keeps a person's standard-agent fact. */
const STANDARD_AGENT_FACT_TTL_MS = 30_000;
/** People whose fact is kept at once, across organizations. */
const STANDARD_AGENT_FACTS_MAX = 10_000;

/**
 * Whether the organization's standard agent could take this person's task,
 * kept for {@link STANDARD_AGENT_FACT_TTL_MS} per organization and person.
 * Answering it walks every chat model the person may use (each provider's
 * catalog and the governance over it): on every turn that was the slowest
 * read before a reply could start, for one sentence of advice in its prompt.
 * The door that assigns the standard agent to a task reads it fresh. A turn
 * that finds it being read joins that read, and a failed read is not kept.
 */
const standardAgentFacts = new LRUCache<string, Promise<boolean>>({
  max: STANDARD_AGENT_FACTS_MAX,
  ttl: STANDARD_AGENT_FACT_TTL_MS,
});

function standardAgentFact(
  sql: Sql,
  args: { organizationId: string; userId: string },
): Promise<boolean> {
  const key = `${args.organizationId}\u0000${args.userId}`;
  const kept = standardAgentFacts.get(key);
  if (kept !== undefined) return kept;
  // One fact of several: a failed read says no standard agent rather than
  // costing the person the whole note.
  const fact = readStandardAgentAvailability(sql, args).then(
    (availability) => availability.available,
    (error: unknown) => {
      standardAgentFacts.delete(key);
      console.warn(
        `[chat] standard agent availability unread for the hand-over note (organization ${args.organizationId}):`,
        error instanceof Error ? error.message : error,
      );
      return false;
    },
  );
  standardAgentFacts.set(key, fact);
  return fact;
}

/** Forget every kept standard-agent fact (tests). */
export function forgetStandardAgentFacts(): void {
  standardAgentFacts.clear();
}

export async function readTaskHandoverFacts(
  sql: Sql,
  args: { organizationId: string; userId: string },
): Promise<TaskHandoverFacts> {
  // The organization's facts do not wait for the member's chain: every chat
  // turn reads this note before its reply can start, so the read is the
  // longest of those chains, not the sum of their queries.
  const automationEnabled = settled(
    mentionAutomationEnabled(sql, args.organizationId),
  );
  const standardAgent = standardAgentFact(sql, args);
  const member = await findOrganizationMember(
    sql,
    args.organizationId,
    args.userId,
  );
  if (member === null || member.role === 'disabled') {
    return { projects: [], automationEnabled: false, standardAgent: false };
  }
  const auth = await getProjectAuthContext(sql, {
    organizationId: args.organizationId,
    userId: args.userId,
    role: member.role,
  });
  const projects = await listProjects(sql, auth);
  return {
    projects: projects.map((project) => ({
      name: project.name,
      agentCount: project.projectAgentCount,
      canEdit: project.canEdit,
    })),
    automationEnabled: unwrap(await automationEnabled),
    // Only a project without an agent of its own hands its task to the
    // standard agent, and the note says nothing of it otherwise: the fact
    // is not waited for when no such project is open to the person.
    standardAgent: projects.some((project) => project.projectAgentCount === 0)
      ? await standardAgent
      : false,
  };
}
