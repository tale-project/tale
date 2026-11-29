// @vitest-environment node

/**
 * The facts behind a chat's hand-over note. Whether the organization's
 * standard agent could take the person's task walks every model they may
 * use, so it is kept a short while per organization and person, and not
 * waited for when the note has no use for it.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const facts = vi.hoisted(() => ({
  projects: [] as {
    name: string;
    projectAgentCount: number;
    canEdit: boolean;
  }[],
}));

vi.mock('../../auth/membership.ts', () => ({
  findOrganizationMember: vi.fn(async () => ({ role: 'member' })),
}));
vi.mock('../projects/service.ts', () => ({
  getProjectAuthContext: vi.fn(async () => ({})),
  listProjects: vi.fn(async () => facts.projects),
}));
vi.mock('../tasks/run-start.ts', () => ({
  mentionAutomationEnabled: vi.fn(async () => true),
}));
vi.mock('../projects/standard-agent.ts', () => ({
  readStandardAgentAvailability: vi.fn(),
}));

const { forgetStandardAgentFacts, readTaskHandoverFacts } =
  await import('./handover.ts');
const { readStandardAgentAvailability } =
  await import('../projects/standard-agent.ts');

const sql = (() => Promise.resolve([])) as unknown as Sql;
const MIA = { organizationId: 'org_1', userId: 'user_mia' };

const available = () =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the note reads `available` alone
  ({ enabled: true, available: true }) as Awaited<
    ReturnType<typeof readStandardAgentAvailability>
  >;

beforeEach(() => {
  forgetStandardAgentFacts();
  vi.mocked(readStandardAgentAvailability).mockReset();
  vi.mocked(readStandardAgentAvailability).mockResolvedValue(available());
  facts.projects = [{ name: 'Launch', projectAgentCount: 0, canEdit: true }];
});

describe('readTaskHandoverFacts', () => {
  it('reads the standard agent once for a person’s turns in a row, and says it is available', async () => {
    const first = await readTaskHandoverFacts(sql, MIA);
    const second = await readTaskHandoverFacts(sql, MIA);
    expect(first.standardAgent).toBe(true);
    expect(second.standardAgent).toBe(true);
    expect(readStandardAgentAvailability).toHaveBeenCalledTimes(1);
  });

  it('keeps the fact per organization and person, never across them', async () => {
    await readTaskHandoverFacts(sql, MIA);
    await readTaskHandoverFacts(sql, { ...MIA, userId: 'user_noah' });
    await readTaskHandoverFacts(sql, { ...MIA, organizationId: 'org_2' });
    expect(readStandardAgentAvailability).toHaveBeenCalledTimes(3);
  });

  it('keeps no failed read: the next turn asks again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(readStandardAgentAvailability).mockRejectedValueOnce(
      new Error('catalog away'),
    );
    expect((await readTaskHandoverFacts(sql, MIA)).standardAgent).toBe(false);
    expect((await readTaskHandoverFacts(sql, MIA)).standardAgent).toBe(true);
    expect(readStandardAgentAvailability).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('does not wait for the fact when every project has an agent of its own', async () => {
    facts.projects = [{ name: 'Launch', projectAgentCount: 2, canEdit: true }];
    vi.mocked(readStandardAgentAvailability).mockReturnValue(
      new Promise(() => undefined),
    );
    const note = await readTaskHandoverFacts(sql, MIA);
    expect(note.projects).toEqual([
      { name: 'Launch', agentCount: 2, canEdit: true },
    ]);
    expect(note.standardAgent).toBe(false);
  });
});
