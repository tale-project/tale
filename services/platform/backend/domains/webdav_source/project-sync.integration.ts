/**
 * Real HTTP + Postgres proof of a PROJECT's WebDAV sync; mounted by
 * backend/integration-check.ts.
 *
 * The remote is a second organization's OWN WebDAV server on this very
 * backend (`/dav/<slug>/documents`, app-password Basic auth), reached through
 * the real hardened client, as `checkWebdavSourceSync` does. The syncing
 * organization gets two projects and a member who cannot read one of them, and
 * this lane drives what the unit tests can only describe: the door that
 * registers a project's sync (idempotent on the project, refused for a server
 * folder the library holds), a run that files into the project's own tree,
 * what the library and another project and an outsider can then see, an
 * archived project that pauses and resumes, the sync that goes with a deleted
 * project (the foreign key), and a run that cannot make a sync of its own.
 */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';
import { z } from 'zod';

import {
  normalizeBaseUrl,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import {
  signUpOrgOwner,
  signUpUser,
  type RecordCheck,
} from '../../integration-lane-helpers.ts';
import { assertProjectFolderNotSyncManaged } from '../folders/service.ts';
import {
  createWebdavProjectSyncConfig,
  listWebdavProjectSyncConfigs,
} from './project-sync.ts';
import { runWebdavSyncConfigJob } from './service.ts';

/** Every document list answers `{ documents: [...] }`; an item names its
 * document as `name` (the item view) or `title` (a raw row). */
const documentsAnswer = z.looseObject({
  documents: z.array(
    z.looseObject({
      name: z.string().optional(),
      title: z.string().optional(),
      projectId: z.string().nullable().optional(),
    }),
  ),
});

export async function checkWebdavProjectSync(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const now = Date.now();

  // The remote: another organization, its own owner, its own app password.
  const remote = await signUpOrgOwner(base, `wdproj-nas-${suffix}`);
  const minted = z.object({ password: z.string() }).safeParse(
    await (
      await fetch(
        `${base}/api/app/webdav/app-passwords?orgId=${remote.orgId}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: remote.cookie,
            origin: base,
          },
          body: JSON.stringify({ label: 'wdproj source' }),
        },
      )
    ).json(),
  );
  const remotePassword = minted.success ? minted.data.password : '';
  const basic = Buffer.from(`wdproj:${remotePassword}`).toString('base64');
  const dav = (
    path: string,
    init: { method?: string; body?: string } = {},
  ): Promise<Response> =>
    fetch(`${base}/dav/${remote.orgSlug}/documents${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Basic ${basic}`,
        ...(init.body !== undefined ? { 'content-type': 'text/plain' } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  const made = [
    (await dav('/Projects', { method: 'MKCOL' })).status,
    (await dav('/Projects/Alpha', { method: 'MKCOL' })).status,
    (await dav('/Projects/Alpha/2026', { method: 'MKCOL' })).status,
    (await dav('/Projects/Beta', { method: 'MKCOL' })).status,
    (await dav('/Projects/Alpha/offer.txt', { method: 'PUT', body: 'alpha' }))
      .status,
    (
      await dav('/Projects/Alpha/2026/plan.txt', {
        method: 'PUT',
        body: 'alpha plan',
      })
    ).status,
    (await dav('/Projects/Beta/budget.txt', { method: 'PUT', body: 'beta' }))
      .status,
  ];
  const remoteBase = `${base}/dav/${remote.orgSlug}/documents`;
  const baseUrl = normalizeBaseUrl(remoteBase);

  // The syncing organization: its owner, a second member in no team, two
  // projects (Alpha for a team the second member is not in, Beta for all).
  const owner = await signUpOrgOwner(base, `wdproj-${suffix}`);
  const outsider = await signUpUser(base, `wdproj-out-${suffix}`);
  const teamId = randomUUID();
  await sql`
    INSERT INTO "team" ("id", "name", "organizationId", "createdAt")
    VALUES (${teamId}, ${`Alpha team ${suffix}`}, ${owner.orgId}, ${new Date()})
  `;
  await sql`
    INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
    VALUES (${randomUUID()}, ${owner.orgId}, ${outsider.userId}, 'editor',
            ${new Date()})
  `;
  const alpha = randomUUID();
  const beta = randomUUID();
  for (const [id, name, teamIds] of [
    [alpha, 'Alpha', [teamId]],
    [beta, 'Beta', []],
  ] as const) {
    await sql`
      INSERT INTO app.projects (
        id, org_id, name, team_ids, created_by, created_at_ms, updated_at_ms
      ) VALUES (
        ${id}, ${owner.orgId}, ${name}, ${[...teamIds]}::text[],
        ${owner.userId}, ${now}, ${now}
      )
    `;
  }

  const priorHosts = process.env.TALE_WEBDAV_SOURCE_HOSTS;
  process.env.TALE_WEBDAV_SOURCE_HOSTS = new URL(base).hostname;
  try {
    const connected = z.object({ success: z.boolean() }).safeParse(
      await (
        await fetch(
          `${base}/api/app/webdav-source/connection?orgId=${owner.orgId}`,
          {
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              cookie: owner.cookie,
              origin: base,
            },
            body: JSON.stringify({
              baseUrl: remoteBase,
              username: 'wdproj',
              password: remotePassword,
            }),
          },
        )
      ).json(),
    );

    const configs = () =>
      sql<
        {
          id: string;
          projectId: string | null;
          itemId: string;
          status: string;
          lastSyncStatus: string | null;
          remoteId: string | null;
          parentPath: string | null;
        }[]
      >`
        SELECT id, project_id AS "projectId", item_id AS "itemId", status,
               last_sync_status AS "lastSyncStatus", remote_id AS "remoteId",
               parent_path AS "parentPath"
        FROM app.webdav_sync_configs WHERE org_id = ${owner.orgId}
        ORDER BY item_id
      `;
    const mirrors = (projectId: string | null) =>
      sql<
        {
          id: string;
          title: string;
          projectId: string | null;
          teamId: string | null;
          teamTags: string[];
          folderId: string | null;
        }[]
      >`
        SELECT id, title, project_id AS "projectId", team_id AS "teamId",
               team_tags AS "teamTags", folder_id AS "folderId"
        FROM app.documents
        WHERE org_id = ${owner.orgId} AND source_provider = 'webdav_remote'
          AND project_id IS NOT DISTINCT FROM ${projectId}
        ORDER BY title
      `;
    /** One run of a sync, to its end: the queued job may be taken by a worker
     * beside this call, and the claim fence lets only one of them read. */
    const run = async (configId: string): Promise<void> => {
      await runWebdavSyncConfigJob(sql, {
        organizationId: owner.orgId,
        configId,
      });
      const deadline = Date.now() + 20_000;
      for (;;) {
        const row = (await configs()).find((c) => c.id === configId);
        if (row === undefined || row.lastSyncStatus !== 'running') break;
        if (Date.now() > deadline) throw new Error('the run did not settle');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The files are not what this lane judges: keep the indexer out.
      await sql`
        UPDATE app.file_metadata SET skip_rag_indexing = true
        WHERE org_id = ${owner.orgId} AND document_id IN (
          SELECT id FROM app.documents
          WHERE org_id = ${owner.orgId} AND source_provider = 'webdav_remote'
        )
      `;
    };
    const get = async (path: string, cookie: string): Promise<Response> =>
      fetch(
        `${base}/api/app${path}${path.includes('?') ? '&' : '?'}orgId=${owner.orgId}`,
        {
          headers: { cookie, origin: base },
        },
      );
    const titlesFrom = async (
      path: string,
      cookie: string,
    ): Promise<string[] | number> => {
      const res = await get(path, cookie);
      if (!res.ok) return res.status;
      const parsed = documentsAnswer.safeParse(await res.json());
      return parsed.success
        ? parsed.data.documents.map((d) => d.name ?? d.title ?? '').sort()
        : -1;
    };

    // 1. Register Alpha's sync: the member's connection is proven, the sync is
    //    the project's, remembers its root, and is found under its parent.
    const created = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: alpha,
      remotePath: '/Projects/Alpha',
      remoteId: '8841',
      parentPath: '/Projects',
    });
    const listed = await listWebdavProjectSyncConfigs(sql, {
      organizationId: owner.orgId,
      parentPath: '/Projects/',
    });
    const alphaRoot = await sql<{ id: string }[]>`
      SELECT id FROM app.folders
      WHERE org_id = ${owner.orgId} AND project_id = ${alpha}
        AND parent_id IS NULL AND name = 'Alpha'
    `;
    record(
      'webdav project sync: registered for the project, remembers its root, found under its parent, root folder made in the project',
      made.join(',') === '201,201,201,201,201,201,201' &&
        connected.success &&
        connected.data.success &&
        created.outcome === 'created' &&
        created.config.projectId === alpha &&
        created.config.remoteId === '8841' &&
        created.config.parentPath === '/Projects' &&
        created.config.itemId === webdavItemId(baseUrl, '/Projects/Alpha') &&
        listed.length === 1 &&
        listed[0]?.configId === created.config.configId &&
        alphaRoot.length === 1,
      `put=${made.join(',')}, connected=${connected.success ? connected.data.success : 'unparsed'}, outcome=${created.outcome}, project=${created.config.projectId === alpha}, remoteId=${created.config.remoteId}, parent=${created.config.parentPath}, listed=${listed.length}, rootFolders=${alphaRoot.length}`,
    );

    // 2. Asking again changes nothing — the same folder, or another one.
    const again = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: alpha,
      remotePath: '/Projects/Alpha',
    });
    const other = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: alpha,
      remotePath: '/Projects/Beta',
    });
    const afterAsking = await configs();
    record(
      'webdav project sync: one sync per project — asked again it answers the one it has, for another folder it says so and changes nothing',
      again.outcome === 'existing' &&
        again.config.configId === created.config.configId &&
        other.outcome === 'other_folder' &&
        other.config.configId === created.config.configId &&
        other.config.itemId === created.config.itemId &&
        afterAsking.length === 1,
      `again=${again.outcome}, other=${other.outcome}, same sync=${other.config.configId === created.config.configId}, rows=${afterAsking.length}/1`,
    );

    // 3. A server folder the library already syncs is refused for a project.
    const libraryId = webdavItemId(baseUrl, '/Projects/Beta');
    await sql`
      INSERT INTO app.webdav_sync_configs (
        org_id, user_id, item_type, item_id, item_name, item_path,
        target_bucket, status, created_at_ms, updated_at_ms
      ) VALUES (
        ${owner.orgId}, ${owner.userId}, 'folder', ${libraryId}, 'Beta',
        'Beta', 'documents', 'inactive', ${now}, ${now}
      )
    `;
    let conflict = '';
    try {
      await createWebdavProjectSyncConfig(sql, {
        organizationId: owner.orgId,
        userId: owner.userId,
        projectId: beta,
        remotePath: '/Projects/Beta',
      });
    } catch (error) {
      conflict = error instanceof Error ? Reflect.get(error, 'code') : '';
    }
    const betaConfigs = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.webdav_sync_configs
      WHERE org_id = ${owner.orgId} AND project_id = ${beta}
    `;
    record(
      'webdav project sync: a server folder the library syncs is refused for a project, and nothing is registered',
      conflict === 'SYNC_CONFIG_CONFLICT' && betaConfigs[0]?.n === 0,
      `refusal=${conflict} (want SYNC_CONFIG_CONFLICT), project syncs=${betaConfigs[0]?.n}/0`,
    );
    await sql`
      DELETE FROM app.webdav_sync_configs
      WHERE org_id = ${owner.orgId} AND item_id = ${libraryId}
    `;

    // 4. A run files into the project's own tree: documents carry the project
    //    and no team, folders are the project's, nothing is in the library.
    await run(created.config.configId);
    const alphaDocs = await mirrors(alpha);
    const libraryDocs = await mirrors(null);
    const projectFolders = await sql<
      { name: string; projectId: string | null }[]
    >`
      SELECT name, project_id AS "projectId" FROM app.folders
      WHERE org_id = ${owner.orgId} AND name IN ('Alpha', '2026')
      ORDER BY name
    `;
    const afterRun = (await configs())[0];
    record(
      'webdav project sync: a run files into the project — project stamped, no team, folders are the project’s, none in the library',
      alphaDocs.map((d) => d.title).join('|') === 'offer.txt|plan.txt' &&
        alphaDocs.every(
          (d) =>
            d.projectId === alpha &&
            d.teamId === null &&
            d.teamTags.length === 0 &&
            d.folderId !== null,
        ) &&
        libraryDocs.length === 0 &&
        projectFolders.map((f) => f.name).join('+') === '2026+Alpha' &&
        projectFolders.every((f) => f.projectId === alpha) &&
        afterRun?.lastSyncStatus === 'success',
      `docs=${alphaDocs.map((d) => d.title).join('+')}, stamped=${alphaDocs.every((d) => d.projectId === alpha)}, library docs=${libraryDocs.length}/0, folders=${projectFolders.map((f) => `${f.name}@${f.projectId === alpha ? 'project' : 'library'}`).join(' ')}, status=${afterRun?.lastSyncStatus}`,
    );

    // 5. Who can see them: the project's reader, not the project next door,
    //    not the library, not a member outside Alpha's team. The document
    //    search by name is "every document the caller may open" — the library's
    //    and the files of every project they may open — so its hit for the
    //    owner is Alpha's file, named as Alpha's, and a member outside Alpha's
    //    team finds nothing.
    const asOwner = await titlesFrom(
      `/documents/by-project/${alpha}`,
      owner.cookie,
    );
    const asOwnerBeta = await titlesFrom(
      `/documents/by-project/${beta}`,
      owner.cookie,
    );
    const asOutsider = await titlesFrom(
      `/documents/by-project/${alpha}`,
      outsider.cookie,
    );
    const searchAs = async (
      cookie: string,
    ): Promise<{ title: string; projectId: string | null }[] | number> => {
      const res = await get('/documents/search-hub?q=offer', cookie);
      if (!res.ok) return res.status;
      const parsed = documentsAnswer.safeParse(await res.json());
      return parsed.success
        ? parsed.data.documents.map((hit) => ({
            title: hit.title ?? hit.name ?? '',
            projectId: hit.projectId ?? null,
          }))
        : -1;
    };
    const ownerSearch = await searchAs(owner.cookie);
    const outsiderSearch = await searchAs(outsider.cookie);
    const hubRoot = await titlesFrom('/documents', owner.cookie);
    const anyId = alphaDocs[0]?.id ?? '';
    const outsiderGet = await get(`/documents/${anyId}`, outsider.cookie);
    const outsiderBody = JSON.stringify(
      await outsiderGet.json().catch(() => ({})),
    );
    record(
      'webdav project sync: its documents are Alpha’s alone — not in Beta’s list or the library’s, named as Alpha’s by the owner’s search, found by nobody outside Alpha’s team',
      Array.isArray(asOwner) &&
        asOwner.join('|') === 'offer.txt|plan.txt' &&
        Array.isArray(asOwnerBeta) &&
        asOwnerBeta.length === 0 &&
        Array.isArray(ownerSearch) &&
        ownerSearch.length === 1 &&
        ownerSearch[0]?.title === 'offer.txt' &&
        ownerSearch[0].projectId === alpha &&
        Array.isArray(outsiderSearch) &&
        outsiderSearch.length === 0 &&
        Array.isArray(hubRoot) &&
        !hubRoot.includes('offer.txt') &&
        (typeof asOutsider === 'number' || asOutsider.length === 0) &&
        !outsiderBody.includes('offer.txt'),
      `alpha=${JSON.stringify(asOwner)}, beta=${JSON.stringify(asOwnerBeta)}, owner search=${JSON.stringify(ownerSearch)}, outsider search=${JSON.stringify(outsiderSearch)}, library root has it=${Array.isArray(hubRoot) && hubRoot.includes('offer.txt')}, outsider list=${JSON.stringify(asOutsider)}, outsider read leaks name=${outsiderBody.includes('offer.txt')}`,
    );

    // 6. An archived project pauses its sync; restoring it resumes it.
    await sql`
      UPDATE app.projects SET archived_at_ms = ${Date.now()} WHERE id = ${alpha}
    `;
    await dav('/Projects/Alpha/late.txt', { method: 'PUT', body: 'late' });
    await run(created.config.configId);
    const paused = (await configs())[0];
    const whilePaused = await mirrors(alpha);
    await sql`
      UPDATE app.projects SET archived_at_ms = NULL WHERE id = ${alpha}
    `;
    await run(created.config.configId);
    const resumed = (await configs())[0];
    const afterResume = await mirrors(alpha);
    record(
      'webdav project sync: an archived project pauses its sync (nothing written, no failure) and a restored one resumes',
      paused?.lastSyncStatus === 'paused' &&
        paused.status === 'active' &&
        whilePaused.length === 2 &&
        resumed?.lastSyncStatus === 'success' &&
        afterResume.map((d) => d.title).join('|') ===
          'late.txt|offer.txt|plan.txt',
      `paused=${paused?.status}/${paused?.lastSyncStatus}, documents while paused=${whilePaused.length}/2, resumed=${resumed?.lastSyncStatus}, documents after=${afterResume.map((d) => d.title).join('+')}`,
    );

    // 7. The document of a file that is already the library's is left alone:
    //    the project's run reports it failed and touches nothing.
    await dav('/Projects/Alpha/shared.txt', { method: 'PUT', body: 'shared' });
    const sharedId = webdavItemId(baseUrl, '/Projects/Alpha/shared.txt');
    await sql`
      INSERT INTO app.documents (
        org_id, title, source_provider, external_item_id, created_by,
        created_at_ms, updated_at_ms
      ) VALUES (
        ${owner.orgId}, 'shared.txt', 'webdav_remote', ${sharedId},
        ${owner.userId}, ${now}, ${now}
      )
    `;
    await run(created.config.configId);
    const theLibrarys = await sql<
      { projectId: string | null; fileRef: string | null }[]
    >`
      SELECT project_id AS "projectId", file_ref AS "fileRef"
      FROM app.documents
      WHERE org_id = ${owner.orgId} AND external_item_id = ${sharedId}
    `;
    const partial = (await configs())[0];
    record(
      'webdav project sync: a file that is already the library’s document is left as it is, and the run says one file failed',
      theLibrarys.length === 1 &&
        theLibrarys[0]?.projectId === null &&
        theLibrarys[0]?.fileRef === null &&
        partial?.lastSyncStatus === 'partial: 1 file(s) failed' &&
        partial.status === 'active',
      `library document: project=${theLibrarys[0]?.projectId}, file=${theLibrarys[0]?.fileRef}, rows=${theLibrarys.length}; status=${partial?.lastSyncStatus}`,
    );

    // 8. A folder at or inside the synced one is the sync's; stopping the sync
    //    releases it. (The service rules: the app's door answers the same.)
    const inside = await sql<{ id: string }[]>`
      SELECT id FROM app.folders
      WHERE org_id = ${owner.orgId} AND project_id = ${alpha} AND name = '2026'
    `;
    let managed = '';
    try {
      await assertProjectFolderNotSyncManaged(sql, owner.orgId, {
        id: inside[0]?.id ?? '',
        projectId: alpha,
      });
    } catch (error) {
      managed = error instanceof Error ? Reflect.get(error, 'code') : '';
    }
    await sql`
      UPDATE app.webdav_sync_configs SET status = 'inactive'
      WHERE id = ${created.config.configId}
    `;
    let released = 'refused';
    try {
      await assertProjectFolderNotSyncManaged(sql, owner.orgId, {
        id: inside[0]?.id ?? '',
        projectId: alpha,
      });
      released = 'allowed';
    } catch {
      released = 'refused';
    }
    await sql`
      UPDATE app.webdav_sync_configs SET status = 'active'
      WHERE id = ${created.config.configId}
    `;
    record(
      'webdav project sync: a folder inside the synced one is the sync’s while it runs, and the person’s once it is stopped',
      managed === 'FOLDER_SYNC_MANAGED' && released === 'allowed',
      `running=${managed} (want FOLDER_SYNC_MANAGED), stopped=${released} (want allowed)`,
    );

    // 9. Deleting the project deletes its sync (the foreign key), not the
    //    server's files; a second project's sync is untouched.
    const betaSync = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: beta,
      remotePath: '/Projects/Beta',
    });
    await sql`DELETE FROM app.projects WHERE id = ${alpha}`;
    const left = await configs();
    const stillOnTheServer = await dav('/Projects/Alpha/offer.txt');
    record(
      'webdav project sync: deleting a project deletes its sync and leaves the server alone',
      betaSync.outcome === 'created' &&
        left.length === 1 &&
        left[0]?.projectId === beta &&
        stillOnTheServer.status === 200,
      `syncs left=${left.length}/1 (project ${left[0]?.projectId === beta ? 'Beta' : 'other'}), server file=${stillOnTheServer.status}/200`,
    );

    // 10. A run whose sync is gone brings none back: a run of a deleted
    //     project's sync stops, and no library sync takes its place.
    const before = await configs();
    let gone = '';
    try {
      await runWebdavSyncConfigJob(sql, {
        organizationId: owner.orgId,
        configId: created.config.configId,
      });
    } catch (error) {
      gone = error instanceof Error ? error.message : String(error);
    }
    const after = await configs();
    record(
      'webdav project sync: the run of a deleted project’s sync makes no sync of its own',
      gone === '' && after.length === before.length,
      `error=${gone || 'none'}, syncs ${before.length} -> ${after.length}`,
    );
  } finally {
    if (priorHosts === undefined) delete process.env.TALE_WEBDAV_SOURCE_HOSTS;
    else process.env.TALE_WEBDAV_SOURCE_HOSTS = priorHosts;
  }
}
