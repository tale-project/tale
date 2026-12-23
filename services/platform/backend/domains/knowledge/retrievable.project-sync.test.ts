// @vitest-environment node

/**
 * What a project's sync writes is findable only the way a project's files
 * are. The rows here are the rows the sync's own insert writes (its
 * parameters, read back from the statement), judged by the retrieval decision
 * for the people the access matrix lets in: a search addressed to project B
 * never finds project A's file, the library search never does, and someone who
 * cannot read project A does not get it from any search.
 */

import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { checkProjectAccess } from '../../core/projects/access.ts';
import {
  createSyncImportDeps,
  type SyncProviderAdapter,
} from '../onedrive/service.ts';
import { decideRetrievable, type DocCandidate } from './retrievable.ts';

vi.mock('../../jobs/enqueue.ts', () => ({ addJobInTx: vi.fn() }));

/** The webdav source's adapter as far as the deps read it. */
const ADAPTER = {
  displayName: 'WebDAV',
  sourceProvider: 'webdav_remote',
  configTable: 'app.webdav_sync_configs',
  projectScoped: true,
} as unknown as SyncProviderAdapter;

/** What the sync's insert wrote for a file filed into a project: its
 * parameters, in column order (… team, team tags, project, …). */
async function syncedInto(projectId: string): Promise<DocCandidate> {
  let params: unknown[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (strings.join('').includes('INSERT INTO app.documents')) {
      params = values;
      return Promise.resolve([{ id: 'doc-1' }]);
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(tag, { json: (value: unknown) => value });
  await createSyncImportDeps(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql as unknown as Sql,
    ADAPTER,
    'org-1',
    { projectId },
  ).createDocument({
    organizationId: 'org-1',
    title: 'Offer.pdf',
    fileId: 'blob-1',
    sourceProvider: 'webdav_remote',
    externalItemId: `webdav:https://nas.example#/Projects/${projectId}/Offer.pdf`,
    createdBy: 'owner-1',
  });
  const [teamId, teamTags, project] = [params[8], params[9], params[10]];
  return {
    lifecycleStatus: null,
    projectId: typeof project === 'string' ? project : null,
    teamId: typeof teamId === 'string' ? teamId : null,
    teamTags: Array.isArray(teamTags) ? teamTags.map(String) : null,
    folderPath: null,
  };
}

/** The projects of a search's scope: those the person can read, as the
 * access matrix says. */
function readableBy(
  person: { role: string; teamIds: string[] },
  projects: Record<string, { teamIds: string[] }>,
): string[] {
  return Object.entries(projects)
    .filter(
      ([, project]) =>
        checkProjectAccess(project, person.teamIds, person.role).canRead,
    )
    .map(([id]) => id);
}

describe('what a project’s sync wrote, searched for', () => {
  const PROJECTS = {
    alpha: { teamIds: ['team-a'] },
    beta: { teamIds: [] },
  };

  it('is the project’s alone: stamped with it, with no team to reach it by [KNOW-R3]', async () => {
    const alpha = await syncedInto('alpha');

    expect(alpha).toMatchObject({ projectId: 'alpha', teamTags: [] });
    expect(alpha.teamId).toBeNull();
  });

  it('is never found by a search of another project, nor by the library’s [KNOW-R3]', async () => {
    const alpha = await syncedInto('alpha');

    // A search addressed to project B covers B's files only.
    expect(decideRetrievable([alpha], [], { projectIds: ['beta'] })).toBe(
      false,
    );
    // The library search leaves project files out — an administrator's too.
    expect(
      decideRetrievable([alpha], [], { teamIds: [], includeHub: true }),
    ).toBe(false);
    expect(
      decideRetrievable([alpha], [], {
        teamIds: [],
        includeHub: true,
        isAdmin: true,
      }),
    ).toBe(false);
    // Its own project's search finds it.
    expect(decideRetrievable([alpha], [], { projectIds: ['alpha'] })).toBe(
      true,
    );
  });

  it('is found only by people who can read the project [KNOW-R3]', async () => {
    const alpha = await syncedInto('alpha');
    const found = (person: { role: string; teamIds: string[] }): boolean =>
      decideRetrievable([alpha], [], {
        projectIds: readableBy(person, PROJECTS),
        teamIds: person.teamIds,
      });

    // Noah is in Alpha's team, Mia is an editor of another team, Zoe is a
    // plain member of none, Ada is an administrator in no team.
    expect(found({ role: 'editor', teamIds: ['team-a'] })).toBe(true);
    expect(found({ role: 'editor', teamIds: ['team-b'] })).toBe(false);
    expect(found({ role: 'member', teamIds: [] })).toBe(false);
    expect(found({ role: 'admin', teamIds: [] })).toBe(true);
  });

  it('does not reach a search that was not granted the project, whatever the role [KNOW-R3]', async () => {
    const alpha = await syncedInto('alpha');

    expect(decideRetrievable([alpha], [], { projectIds: [] })).toBe(false);
    expect(
      decideRetrievable([alpha], [], {
        projectIds: [],
        isAdmin: true,
        teamIds: [],
      }),
    ).toBe(false);
    expect(decideRetrievable([alpha], [], undefined)).toBe(true);
  });
});
