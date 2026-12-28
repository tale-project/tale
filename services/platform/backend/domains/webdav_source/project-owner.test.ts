// @vitest-environment node

/**
 * The question a run of a project's sync asks before it opens its member's
 * connection: may this member still sync into this project? It is the rule
 * the door that registers the sync asks (`createWebdavProjectSyncConfig`, whose
 * own tests hold the refusals as a door words them); here is how a run says
 * it, in the sentence the project's Files tab shows.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { enMessages } from '../../../tests/utils/messages';
import { findOrganizationMember } from '../../auth/membership.ts';
import {
  getProjectAuthContext,
  loadProjectOrThrow,
  ProjectError,
  type ProjectAuthContext,
  type ProjectRow,
} from '../projects/service.ts';
import {
  projectSyncOwnerRefusal,
  SYNC_MEMBER_GONE,
  SYNC_MEMBER_PROJECT,
  SYNC_MEMBER_ROLE,
  SYNC_PROJECT_GONE,
} from './project-owner.ts';

vi.mock('../../auth/membership.ts', () => ({
  findOrganizationMember: vi.fn(),
}));
// The project reads are the projects domain's own; its gate
// (`assertWritable`) runs for real on the rows given here.
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(),
  loadProjectOrThrow: vi.fn(),
}));

const SQL = (() => Promise.resolve([])) as unknown as Sql;
const ASK = { organizationId: 'org-1', userId: 'mia', projectId: 'proj-1' };

const project = (overrides: Partial<ProjectRow> = {}): ProjectRow =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the gate reads
  ({
    id: 'proj-1',
    organizationId: 'org-1',
    name: 'Alpha',
    teamIds: [],
    teamId: null,
    sharedWithTeamIds: [],
    archivedAt: null,
    ...overrides,
  }) as ProjectRow;

/** Mia's seat in the organization: this role, in these teams. */
function seatOf(role: string, teamIds: string[] = []) {
  vi.mocked(findOrganizationMember).mockResolvedValue({
    id: 'm-1',
    organizationId: 'org-1',
    userId: 'mia',
    role,
  });
  const auth: ProjectAuthContext = {
    organizationId: 'org-1',
    userId: 'mia',
    role,
    teamIds,
  };
  vi.mocked(getProjectAuthContext).mockResolvedValue(auth);
}

beforeEach(() => {
  vi.clearAllMocks();
  seatOf('editor');
  vi.mocked(loadProjectOrThrow).mockResolvedValue(project());
});

describe('the member of a project’s sync, asked at each run [ODRIVE-R20]', () => {
  it('lets a member who may change the project go on', async () => {
    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBeNull();
    seatOf('admin');
    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBeNull();
  });

  it('says a member who left the organization is gone, whatever else is true of the project', async () => {
    vi.mocked(findOrganizationMember).mockResolvedValue(null);

    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBe(SYNC_MEMBER_GONE);
    // Not read as a fault, and the project is not looked at for it.
    expect(loadProjectOrThrow).not.toHaveBeenCalled();
  });

  it('says a member whose seat is disabled is gone too', async () => {
    seatOf('disabled');

    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBe(SYNC_MEMBER_GONE);
  });

  it('says a member whose role no longer adds files to the knowledge base has changed role', async () => {
    seatOf('member');

    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBe(SYNC_MEMBER_ROLE);
  });

  it('says a member out of the teams the project is restricted to can no longer change it', async () => {
    seatOf('editor', ['team-b']);
    vi.mocked(loadProjectOrThrow).mockResolvedValue(
      project({ teamIds: ['team-a'] }),
    );

    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBe(SYNC_MEMBER_PROJECT);
  });

  it('never calls a fault a refusal: a failed read throws', async () => {
    vi.mocked(findOrganizationMember).mockRejectedValue(
      new Error('connection terminated'),
    );
    await expect(projectSyncOwnerRefusal(SQL, ASK)).rejects.toThrow(
      'connection terminated',
    );

    seatOf('editor');
    vi.mocked(loadProjectOrThrow).mockRejectedValue(
      new Error('connection terminated'),
    );
    await expect(projectSyncOwnerRefusal(SQL, ASK)).rejects.toThrow(
      'connection terminated',
    );
  });

  it('says a project that was deleted is gone: a run that is going stops at once, not at the time limit', async () => {
    // Deleting a project removes its sync with it, so no run starts for one;
    // the run that was going when it was deleted asks at its heartbeat and
    // must learn it, instead of reading the NAS for hours and failing every
    // file.
    vi.mocked(loadProjectOrThrow).mockRejectedValue(
      new ProjectError('PROJECT_NOT_FOUND', 'Project not found', 404),
    );

    expect(await projectSyncOwnerRefusal(SQL, ASK)).toBe(SYNC_PROJECT_GONE);
  });

  it('holds each of its sentences to what the page tells a person to do', () => {
    // Nothing is removed, in all three; the one that cannot heal by itself
    // names the way out.
    for (const sentence of [
      SYNC_MEMBER_GONE,
      SYNC_MEMBER_ROLE,
      SYNC_MEMBER_PROJECT,
      SYNC_PROJECT_GONE,
    ]) {
      expect(sentence).toContain('Nothing was removed.');
      expect(sentence).toMatch(/does not run/);
    }
    expect(SYNC_MEMBER_GONE).toContain('deletes the project');

    // The way out is a delete, and the delete dialog keeps the project's
    // files by default: they move to the library, where every member can read
    // them, whatever teams the project was open to. So the sentence names the
    // dialog's own box that takes the files along, by the label the dialog
    // shows, and says what leaving it unticked does.
    const filesBox = enMessages.projects.settings.deleteCascadeCheckbox;
    expect(SYNC_MEMBER_GONE).toContain(`“${filesBox}”`);
    expect(SYNC_MEMBER_GONE).toMatch(
      /unticked, its files move to the library, where every member can read them/,
    );
    // The box also deletes what people added to the project by hand: an admin
    // who reads only this sentence must know to move such files out first.
    expect(SYNC_MEMBER_GONE).toMatch(
      /also deletes the files people added by hand, so anything to keep must move out first/,
    );
    // The first member's syncs hold their folders until their projects are
    // gone, so the delete comes before the next member is named.
    expect(SYNC_MEMBER_GONE.indexOf('deletes the project')).toBeLessThan(
      SYNC_MEMBER_GONE.indexOf('names another member'),
    );
  });
});
