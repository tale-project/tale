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
 * what the library and another project and an outsider can then see, what a
 * person put in the project through a prune and a run, an archived project that
 * pauses and resumes, the folders the sync fills and how the project says it is
 * doing, a folder named with a letter that Postgres and JavaScript fold
 * differently, a member who may no longer add files, whose sync stops until
 * they may again, the sync that goes with a deleted project (the foreign key),
 * and a run that cannot make a sync of its own. The synced content sits at the
 * project's root: no folder is named for the server's.
 */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';
import { z } from 'zod';

import {
  folderKey,
  folderScope,
  normalizeBaseUrl,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { webdavPropertiesProvider } from '../../core/webdav_source/folder_identity.ts';
import {
  signUpOrgOwner,
  signUpUser,
  type RecordCheck,
} from '../../integration-lane-helpers.ts';
import { alignQueuePolicies } from '../../jobs/boss.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { getOrCreateProjectFolderPath } from '../folders/paths.ts';
import { assertProjectFolderNotSyncManaged } from '../folders/service.ts';
import {
  createWebdavProjectSyncConfig,
  findOverlappingWebdavSync,
  listWebdavProjectSyncConfigs,
} from './project-sync.ts';
import { resolveWebdavSession, runWebdavSyncConfigJob } from './service.ts';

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

    // What the server says of the folders under `/Projects`, as the connector
    // reads it: the id of each, and the key a project's sync is known by.
    const resolvedSession = await resolveWebdavSession(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
    });
    const projectsListing = resolvedSession.success
      ? await webdavPropertiesProvider.listSubfolders(
          resolvedSession.session,
          '/Projects',
        )
      : null;
    const folderId = (name: string): string =>
      projectsListing?.folders.find((folder) => folder.name === name)
        ?.remoteId ?? '';
    const alphaKey =
      projectsListing === null || folderId('Alpha') === ''
        ? ''
        : folderKey(
            folderScope({
              memberId: owner.userId,
              parentRemoteId: projectsListing.parentRemoteId,
              normalizedBase: baseUrl,
            }),
            folderId('Alpha'),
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
    //    the project's, is known by its folder's key, remembers its root, and is
    //    found under its parent.
    const created = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: alpha,
      remotePath: '/Projects/Alpha',
      remoteId: folderId('Alpha'),
      parentPath: '/Projects',
    });
    const listed = await listWebdavProjectSyncConfigs(sql, {
      organizationId: owner.orgId,
      parentPath: '/Projects/',
    });
    // The project IS its server folder: no folder is made for it, and the
    // sync has no library path.
    const folderCount = await sql<{ n: number; paths: number }[]>`
      SELECT (SELECT count(*)::int FROM app.folders
              WHERE org_id = ${owner.orgId}
                AND (project_id = ${alpha} OR name = 'Alpha')) AS n,
             (SELECT count(*)::int FROM app.webdav_sync_configs
              WHERE org_id = ${owner.orgId} AND item_path IS NOT NULL) AS paths
    `;
    record(
      'webdav project sync: registered for the project, known by its folder’s key, remembers its root, found under its parent, with no folder made and no library path',
      made.join(',') === '201,201,201,201,201,201,201' &&
        connected.success &&
        connected.data.success &&
        created.outcome === 'created' &&
        created.config.projectId === alpha &&
        alphaKey !== '' &&
        created.config.remoteId === folderId('Alpha') &&
        created.config.parentPath === '/Projects' &&
        created.config.itemId === alphaKey &&
        !created.config.itemId.includes(new URL(base).host) &&
        listed.length === 1 &&
        listed[0]?.configId === created.config.configId &&
        created.config.itemPath === null &&
        folderCount[0]?.n === 0 &&
        folderCount[0].paths === 0,
      `put=${made.join(',')}, connected=${connected.success ? connected.data.success : 'unparsed'}, outcome=${created.outcome}, project=${created.config.projectId === alpha}, remoteId=${created.config.remoteId} (want ${folderId('Alpha')}), key=${created.config.itemId === alphaKey}, parent=${created.config.parentPath}, listed=${listed.length}, folders=${folderCount[0]?.n}/0, library paths=${folderCount[0]?.paths}/0`,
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

    // 3b. A sync known by its folder's key is read as one: its files are named
    //     by the key and never meet a library document, so a library sync that
    //     was stopped releases the folder and one that runs or fails holds it;
    //     the member's own library sync made for another address of the server
    //     holds it too, being the one that would mirror the whole tree the
    //     moment that address is connected again, and another member's does not.
    //     Asked as the door asks, with no sync made.
    const oldAddressId = webdavItemId(
      'https://old-nas.example/dav',
      '/Projects',
    );
    const holdsBeta = async (
      itemId: string,
      status: string,
      userId: string,
    ): Promise<{ keyed: boolean; unkeyed: boolean }> => {
      await sql`
        INSERT INTO app.webdav_sync_configs (
          org_id, user_id, item_type, item_id, item_name, item_path,
          target_bucket, status, created_at_ms, updated_at_ms
        ) VALUES (
          ${owner.orgId}, ${userId}, 'folder', ${itemId}, 'Beta', 'Beta',
          'documents', ${status}, ${now}, ${now}
        )
      `;
      try {
        const ask = {
          organizationId: owner.orgId,
          baseUrl,
          remotePath: '/Projects/Beta',
        };
        return {
          keyed:
            (await findOverlappingWebdavSync(sql, {
              ...ask,
              keyedFor: owner.userId,
            })) !== null,
          unkeyed: (await findOverlappingWebdavSync(sql, ask)) !== null,
        };
      } finally {
        await sql`
          DELETE FROM app.webdav_sync_configs
          WHERE org_id = ${owner.orgId} AND item_id = ${itemId}
        `;
      }
    };
    const stoppedHere = await holdsBeta(libraryId, 'inactive', owner.userId);
    const runningHere = await holdsBeta(libraryId, 'active', owner.userId);
    const failingHere = await holdsBeta(libraryId, 'error', owner.userId);
    const oldAddress = await holdsBeta(oldAddressId, 'active', owner.userId);
    const oldAddressStopped = await holdsBeta(
      oldAddressId,
      'inactive',
      owner.userId,
    );
    const oldAddressOfAnother = await holdsBeta(
      oldAddressId,
      'active',
      outsider.userId,
    );
    record(
      'webdav project sync: for a sync known by its folder’s key a stopped library sync releases the folder, one that runs or fails holds it, and so does the member’s own library sync made for another address, which another member’s does not',
      !stoppedHere.keyed &&
        stoppedHere.unkeyed &&
        runningHere.keyed &&
        failingHere.keyed &&
        oldAddress.keyed &&
        !oldAddress.unkeyed &&
        !oldAddressStopped.keyed &&
        !oldAddressOfAnother.keyed,
      `stopped: held=${stoppedHere.keyed} (want false; a sync with no key still held=${stoppedHere.unkeyed}), running=${runningHere.keyed}, failing=${failingHere.keyed}, the member's for another address=${oldAddress.keyed} (a read for no key=${oldAddress.unkeyed}, want false), the same stopped=${oldAddressStopped.keyed} (want false), another member's=${oldAddressOfAnother.keyed} (want false)`,
    );

    // 4. A run files the server folder AT THE PROJECT'S ROOT: documents carry
    //    the project and no team; a top-level file has no folder; a subfolder
    //    is a folder at the top level; no folder is named for the server's;
    //    nothing is in the library.
    await run(created.config.configId);
    const alphaDocs = await mirrors(alpha);
    const libraryDocs = await mirrors(null);
    const folders = await sql<
      {
        id: string;
        name: string;
        parentId: string | null;
        projectId: string | null;
      }[]
    >`
      SELECT id, name, parent_id AS "parentId", project_id AS "projectId"
      FROM app.folders
      WHERE org_id = ${owner.orgId}
        AND (project_id = ${alpha} OR name IN ('Alpha', '2026'))
      ORDER BY name
    `;
    const afterRun = (await configs())[0];
    const offer = alphaDocs.find((d) => d.title === 'offer.txt');
    const plan = alphaDocs.find((d) => d.title === 'plan.txt');
    record(
      'webdav project sync: a run files at the project’s root — project stamped, no team, top-level file in no folder, subfolder at the top level, no folder named for the server’s, none in the library',
      alphaDocs.map((d) => d.title).join('|') === 'offer.txt|plan.txt' &&
        alphaDocs.every(
          (d) =>
            d.projectId === alpha &&
            d.teamId === null &&
            d.teamTags.length === 0,
        ) &&
        offer?.folderId === null &&
        folders.map((f) => f.name).join('+') === '2026' &&
        folders.every((f) => f.projectId === alpha && f.parentId === null) &&
        plan?.folderId === folders[0]?.id &&
        libraryDocs.length === 0 &&
        afterRun?.lastSyncStatus === 'success',
      `docs=${alphaDocs.map((d) => `${d.title}@${d.folderId === null ? 'root' : 'folder'}`).join(' ')}, stamped=${alphaDocs.every((d) => d.projectId === alpha)}, library docs=${libraryDocs.length}/0, folders=${folders.map((f) => `${f.name}@${f.projectId === alpha ? 'project' : 'library'}/${f.parentId === null ? 'top' : 'nested'}`).join(' ')} (want 2026 at the project's top), status=${afterRun?.lastSyncStatus}`,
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

    // 5b. What a person put in the project is theirs: a file at its root and a
    //     folder of their own survive a prune (the server file leaves, its
    //     emptied subfolder is reaped up to the top) and a run, and are never
    //     written. The server file then returns and the run files it again.
    const manualAt = now - 60_000;
    const manual = await sql<{ id: string }[]>`
      INSERT INTO app.documents (
        org_id, title, source_provider, project_id, folder_id, created_by,
        created_at_ms, updated_at_ms
      ) VALUES (
        ${owner.orgId}, 'Notes.txt', 'upload', ${alpha}, NULL, ${owner.userId},
        ${manualAt}, ${manualAt}
      ) RETURNING id
    `;
    const manualFolder = await sql<{ id: string }[]>`
      INSERT INTO app.folders (
        org_id, name, parent_id, project_id, created_by, created_at_ms
      ) VALUES (
        ${owner.orgId}, 'Notes', NULL, ${alpha}, ${owner.userId}, ${manualAt}
      ) RETURNING id
    `;
    const planGone = await dav('/Projects/Alpha/2026/plan.txt', {
      method: 'DELETE',
    });
    await run(created.config.configId);
    const afterPrune = await mirrors(alpha);
    const topFolders = await sql<{ id: string; name: string }[]>`
      SELECT id, name FROM app.folders
      WHERE org_id = ${owner.orgId} AND project_id = ${alpha}
      ORDER BY name
    `;
    const manualAfter = await sql<
      { projectId: string | null; folderId: string | null; updatedAt: number }[]
    >`
      SELECT project_id AS "projectId", folder_id AS "folderId",
             updated_at_ms::float8 AS "updatedAt"
      FROM app.documents WHERE id = ${manual[0]?.id ?? ''}
    `;
    const planBack = await dav('/Projects/Alpha/2026/plan.txt', {
      method: 'PUT',
      body: 'alpha plan',
    });
    await run(created.config.configId);
    const afterRefile = await mirrors(alpha);
    const manualAgain = await sql<{ updatedAt: number }[]>`
      SELECT updated_at_ms::float8 AS "updatedAt" FROM app.documents
      WHERE id = ${manual[0]?.id ?? ''}
    `;
    record(
      'webdav project sync: a prune removes only what the sync made — the emptied subfolder goes, a person’s file and folder at the root stay unwritten through the prune and the next run',
      planGone.status < 300 &&
        planBack.status < 300 &&
        afterPrune.map((d) => d.title).join('|') === 'offer.txt' &&
        // `2026` was reaped; the person's `Notes` folder was not.
        topFolders.map((f) => f.name).join('+') === 'Notes' &&
        topFolders[0]?.id === manualFolder[0]?.id &&
        manualAfter[0]?.projectId === alpha &&
        manualAfter[0].folderId === null &&
        manualAfter[0].updatedAt === manualAt &&
        manualAgain[0]?.updatedAt === manualAt &&
        afterRefile.map((d) => d.title).join('|') === 'offer.txt|plan.txt',
      `after the prune: mirrors=${afterPrune.map((d) => d.title).join('+')} (want offer.txt), project folders=${topFolders.map((f) => f.name).join('+')} (want Notes), person's file=${manualAfter[0]?.projectId === alpha ? 'in the project' : 'gone'}/${manualAfter[0]?.folderId === null ? 'at the root' : 'moved'}, written=${manualAfter[0]?.updatedAt !== manualAt || manualAgain[0]?.updatedAt !== manualAt}; after the file returned: mirrors=${afterRefile.map((d) => d.title).join('+')}`,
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

    // 7. A file the library already mirrors under its path is another document
    //    than the project's, whose ids are built on its folder's key: the
    //    project's run files its own copy, and the library's document is left
    //    exactly as it is.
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
    const theProjects = (await mirrors(alpha)).filter(
      (d) => d.title === 'shared.txt',
    );
    const filed = (await configs())[0];
    record(
      'webdav project sync: a file the library already mirrors under its path is left as it is, and the project files its own document of it',
      theLibrarys.length === 1 &&
        theLibrarys[0]?.projectId === null &&
        theLibrarys[0]?.fileRef === null &&
        theProjects.length === 1 &&
        theProjects[0]?.projectId === alpha &&
        filed?.lastSyncStatus === 'success' &&
        filed.status === 'active',
      `library document: project=${theLibrarys[0]?.projectId}, file=${theLibrarys[0]?.fileRef}, rows=${theLibrarys.length}; the project's own: ${theProjects.length}/1; status=${filed?.lastSyncStatus}`,
    );

    // 8. The folders the sync fills are the sync's while it runs and the
    //    person's once it is stopped; a person's own folder never is. The
    //    folder list marks them and the project says how its sync is doing,
    //    over the real routes, and a member outside Alpha's team is refused.
    const filled = await sql<{ id: string; name: string }[]>`
      SELECT id, name FROM app.folders
      WHERE org_id = ${owner.orgId} AND project_id = ${alpha}
      ORDER BY name
    `;
    const folderIn = (name: string) =>
      filled.find((f) => f.name === name)?.id ?? '';
    const refusalOf = async (id: string): Promise<string> => {
      try {
        await assertProjectFolderNotSyncManaged(sql, owner.orgId, {
          id,
          projectId: alpha,
        });
        return 'allowed';
      } catch (error) {
        return error instanceof Error
          ? String(Reflect.get(error, 'code'))
          : 'error';
      }
    };
    const running = {
      filled: await refusalOf(folderIn('2026')),
      own: await refusalOf(folderIn('Notes')),
    };
    const listAnswer = z.looseObject({
      folders: z.array(
        z.looseObject({
          name: z.string(),
          inSyncedTree: z.boolean().optional(),
          sync: z.unknown().optional(),
        }),
      ),
    });
    const listRes = await get(`/folders?projectId=${alpha}`, owner.cookie);
    const listing = listAnswer.safeParse(await listRes.json());
    const marks = listing.success
      ? listing.data.folders.map(
          (f) =>
            `${f.name}:${f.inSyncedTree === true ? 'sync' : 'own'}${f.sync === undefined ? '' : '+health'}`,
        )
      : [];
    const syncAnswer = z.looseObject({
      sync: z
        .looseObject({
          configId: z.string(),
          status: z.string(),
          provider: z.string(),
        })
        .nullable(),
    });
    const syncRes = await get(
      `/folders/project-sync?projectId=${alpha}`,
      owner.cookie,
    );
    const told = syncAnswer.safeParse(await syncRes.json());
    const outsiderSyncRes = await get(
      `/folders/project-sync?projectId=${alpha}`,
      outsider.cookie,
    );
    const betaSyncRes = await get(
      `/folders/project-sync?projectId=${beta}`,
      owner.cookie,
    );
    const betaTold = syncAnswer.safeParse(await betaSyncRes.json());
    await sql`
      UPDATE app.webdav_sync_configs SET status = 'inactive'
      WHERE id = ${created.config.configId}
    `;
    const stopped = await refusalOf(folderIn('2026'));
    await sql`
      UPDATE app.webdav_sync_configs SET status = 'active'
      WHERE id = ${created.config.configId}
    `;
    record(
      'webdav project sync: the folders the sync fills are its while it runs and the person’s once it stops, the list marks them, and the project says how its sync is doing to a reader only',
      running.filled === 'FOLDER_SYNC_MANAGED' &&
        running.own === 'allowed' &&
        stopped === 'allowed' &&
        marks.join(' ') === '2026:sync Notes:own' &&
        told.success &&
        told.data.sync?.configId === created.config.configId &&
        told.data.sync.status === 'healthy' &&
        told.data.sync.provider === 'webdav_remote' &&
        outsiderSyncRes.status === 403 &&
        betaTold.success &&
        betaTold.data.sync === null,
      `running: filled=${running.filled} (want FOLDER_SYNC_MANAGED), own=${running.own} (want allowed); stopped=${stopped} (want allowed); list=${marks.join(' ')} (want 2026:sync Notes:own); project-sync=${told.success ? JSON.stringify(told.data.sync?.status) : 'unparsed'}, outsider=${outsiderSyncRes.status}/403, beta=${betaTold.success ? JSON.stringify(betaTold.data.sync) : 'unparsed'}/null`,
    );

    // 9. A folder a server names with a letter whose lower case Postgres and
    //    JavaScript write differently is found again, as any folder is: the
    //    lookup folds in SQL, as the sibling index does, so the second file of
    //    such a folder, and every run after the first, reach the folder the
    //    first one made instead of meeting the index and failing for good.
    const walked = async (name: string): Promise<string> => {
      try {
        return (
          (await getOrCreateProjectFolderPath(sql, {
            organizationId: owner.orgId,
            projectId: alpha,
            pathSegments: [name],
          })) ?? 'none'
        );
      } catch (error) {
        return `threw: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
    const folds: string[] = [];
    for (const name of ['\u00c4rzte', '\u0130stanbul', '\u0391\u03a3']) {
      const first = await walked(name);
      const second = await walked(name);
      const third = await walked(name);
      const counted = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM app.folders
        WHERE org_id = ${owner.orgId} AND project_id = ${alpha}
          AND name = ${name}
      `;
      const one =
        !first.startsWith('threw') &&
        first === second &&
        second === third &&
        counted[0]?.n === 1;
      folds.push(
        `${name}: ${one ? 'one folder' : `${first} / ${second} / ${third}, ${counted[0]?.n} made`}`,
      );
    }
    record(
      'webdav project sync: a folder named \u0130stanbul or \u0391\u03a3 is found again, as one named \u00c4rzte is',
      folds.every((fold) => fold.endsWith(': one folder')),
      `calls 1 to 3 give one folder: ${folds.join('; ')}`,
    );

    // 10. A member who may no longer add files stops the sync of their
    //     project: the run fails before the server is asked, with the sentence
    //     that says so, and removes nothing; with the role back, the next run
    //     goes on by itself.
    const syncState = async () =>
      (
        await sql<
          {
            status: string;
            lastSyncStatus: string | null;
            errorMessage: string | null;
          }[]
        >`
          SELECT status, last_sync_status AS "lastSyncStatus",
                 error_message AS "errorMessage"
          FROM app.webdav_sync_configs WHERE id = ${created.config.configId}
        `
      )[0];
    const roleBefore = (
      await sql<{ role: string }[]>`
        SELECT "role" FROM "member"
        WHERE "organizationId" = ${owner.orgId} AND "userId" = ${owner.userId}
      `
    )[0]?.role;
    const mirroredBefore = (await mirrors(alpha)).length;
    let whileDemoted: Awaited<ReturnType<typeof syncState>>;
    try {
      await sql`
        UPDATE "member" SET "role" = 'member'
        WHERE "organizationId" = ${owner.orgId} AND "userId" = ${owner.userId}
      `;
      await run(created.config.configId);
      whileDemoted = await syncState();
    } finally {
      await sql`
        UPDATE "member" SET "role" = ${roleBefore ?? 'owner'}
        WHERE "organizationId" = ${owner.orgId} AND "userId" = ${owner.userId}
      `;
    }
    const mirroredWhileDemoted = (await mirrors(alpha)).length;
    await run(created.config.configId);
    const afterRoleBack = await syncState();
    record(
      'webdav project sync: a member who may no longer add files stops their project’s sync without removing a file, and the sync goes on once the role is back',
      mirroredBefore > 0 &&
        whileDemoted?.status === 'error' &&
        whileDemoted.errorMessage?.includes('no longer adds files') === true &&
        mirroredWhileDemoted === mirroredBefore &&
        afterRoleBack?.status === 'active' &&
        afterRoleBack.lastSyncStatus === 'success' &&
        afterRoleBack.errorMessage === null,
      `while demoted: status=${whileDemoted?.status} (want error), message=${whileDemoted?.errorMessage?.slice(0, 60) ?? 'none'}; mirrors ${mirroredBefore} -> ${mirroredWhileDemoted}; role back: status=${afterRoleBack?.status}/active, last=${afterRoleBack?.lastSyncStatus}/success, message=${afterRoleBack?.errorMessage ?? 'none'}`,
    );

    // 11. Deleting the project deletes its sync (the foreign key), not the
    //     server's files; a second project's sync is untouched.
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

    // 12. A run whose sync is gone brings none back: a run of a deleted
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

    // 13. The scan offers every sync a job every quarter of an hour, and a
    //     sync may wait for hours behind its organization's slots: the queue
    //     keeps ONE queued job per sync however many scans come by. Offered
    //     here by hand under a key of its own and parked a day ahead, so the
    //     harness's worker never takes it and no real sync is touched.
    //
    //     First the upgrade case: the row an earlier build made (policy
    //     standard, a half-hour expiry, no heartbeat) is put back as that
    //     build left it, and the boot's alignment is run on it. createQueue
    //     never changes a row that exists, so only the alignment can have set
    //     what the checks below read.
    await sql`
      UPDATE pgboss.queue
      SET policy = 'standard', expire_seconds = 1800, heartbeat_seconds = NULL
      WHERE name = 'webdav.sync_config'
    `;
    await alignQueuePolicies(sql);
    const aligned = await sql<
      {
        policy: string;
        expireSeconds: number;
        heartbeatSeconds: number | null;
      }[]
    >`
      SELECT policy, expire_seconds AS "expireSeconds",
             heartbeat_seconds AS "heartbeatSeconds"
      FROM pgboss.queue WHERE name = 'webdav.sync_config'
    `;
    record(
      'webdav sync queue: the row an earlier build made (standard, half an hour, no heartbeat) is aligned at boot: short, six hours, a minute',
      aligned[0]?.policy === 'short' &&
        aligned[0].expireSeconds === 21_600 &&
        aligned[0].heartbeatSeconds === 60,
      `policy=${aligned[0]?.policy} (want short), expiry=${aligned[0]?.expireSeconds}s (want 21600), heartbeat=${aligned[0]?.heartbeatSeconds}s (want 60)`,
    );

    const queuedKey = `webdav-sync-itest-${randomUUID()}`;
    const offerJob = () =>
      addJobInTx(
        sql,
        'webdav.sync_config',
        { organizationId: owner.orgId, configId: `itest-${randomUUID()}` },
        {
          singletonKey: queuedKey,
          startAfter: new Date(Date.now() + 86_400_000),
        },
      );
    const offered = [await offerJob(), await offerJob(), await offerJob()];
    const queued = await sql<{ n: number; policy: string | null }[]>`
      SELECT count(*)::int AS n, max(policy) AS policy FROM pgboss.job
      WHERE name = 'webdav.sync_config' AND state = 'created'
        AND singleton_key = ${queuedKey}
    `;
    await sql`
      DELETE FROM pgboss.job
      WHERE name = 'webdav.sync_config' AND singleton_key = ${queuedKey}
    `;
    record(
      'webdav sync queue: three scans offer one sync three jobs and the queue holds one, so a backlog cannot stack',
      offered[0] !== null &&
        offered[1] === null &&
        offered[2] === null &&
        queued[0]?.n === 1 &&
        queued[0].policy === 'short',
      `offers answered ${offered.map((id) => (id === null ? 'dropped' : 'queued')).join('/')} (want queued/dropped/dropped), queued jobs for the key=${queued[0]?.n}/1, policy=${queued[0]?.policy}`,
    );

    // 13b. A run that is going must not keep the next one out: a sync that
    //      runs for hours still gets its next job queued behind it, and a
    //      third offer is dropped. One active, one queued.
    const runningKey = `webdav-sync-itest-${randomUUID()}`;
    const offerUnder = () =>
      addJobInTx(
        sql,
        'webdav.sync_config',
        { organizationId: owner.orgId, configId: `itest-${randomUUID()}` },
        {
          singletonKey: runningKey,
          startAfter: new Date(Date.now() + 86_400_000),
        },
      );
    const first = await offerUnder();
    await sql`
      UPDATE pgboss.job SET state = 'active', started_on = now()
      WHERE name = 'webdav.sync_config' AND id = ${first}
    `;
    const behind = await offerUnder();
    const third = await offerUnder();
    const byState = await sql<{ state: string; n: number }[]>`
      SELECT state::text AS state, count(*)::int AS n FROM pgboss.job
      WHERE name = 'webdav.sync_config' AND singleton_key = ${runningKey}
      GROUP BY state
    `;
    await sql`
      DELETE FROM pgboss.job
      WHERE name = 'webdav.sync_config' AND singleton_key = ${runningKey}
    `;
    const count = (state: string) =>
      byState.find((row) => row.state === state)?.n ?? 0;
    record(
      'webdav sync queue: a run that is going does not keep the next job out: one active, one queued, and a third offer is dropped',
      first !== null &&
        behind !== null &&
        third === null &&
        count('active') === 1 &&
        count('created') === 1,
      `offers answered ${[first, behind, third].map((id) => (id === null ? 'dropped' : 'queued')).join('/')} (want queued/queued/dropped), active=${count('active')}/1 queued=${count('created')}/1`,
    );
  } finally {
    if (priorHosts === undefined) delete process.env.TALE_WEBDAV_SOURCE_HOSTS;
    else process.env.TALE_WEBDAV_SOURCE_HOSTS = priorHosts;
  }
}

/**
 * Real HTTP + Postgres proof that a PROJECT's sync follows its folder by the id
 * the server gave it; mounted by backend/integration-check.ts.
 *
 * The remote is again a second organization's OWN WebDAV server on this
 * backend, which serves `oc:fileid` for every folder and keeps it through a
 * rename and a move. Two projects get one folder each through the door that
 * registers a project's sync (the key the sync is known by is built on the
 * ids), and the server's folders are then renamed under them, swapped, moved
 * out of their parent, deleted and made again under the same name, and their
 * parent renamed. What is judged is what the unit tests can only describe: the
 * documents stay the same rows with the same ids and the same bytes, nothing
 * is made twice or removed on a lookup that failed, what cannot be found by
 * its id fails the run with the sentence that says so, a folder made again
 * under a lost name gets a sync of its own, and the check that keeps the
 * library and a second project out of a folder reads the path a keyed sync last
 * saw its folder at.
 */
export async function checkWebdavFollowFolderId(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const now = Date.now();

  // The remote: another organization, its own owner, its own app password.
  const remote = await signUpOrgOwner(base, `wdfollow-nas-${suffix}`);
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
          body: JSON.stringify({ label: 'wdfollow source' }),
        },
      )
    ).json(),
  );
  const remotePassword = minted.success ? minted.data.password : '';
  const basic = Buffer.from(`wdfollow:${remotePassword}`).toString('base64');
  const remoteBase = `${base}/dav/${remote.orgSlug}/documents`;
  const baseUrl = normalizeBaseUrl(remoteBase);
  const dav = (
    path: string,
    init: { method?: string; body?: string; destination?: string } = {},
  ): Promise<Response> =>
    fetch(`${remoteBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Basic ${basic}`,
        ...(init.body !== undefined ? { 'content-type': 'text/plain' } : {}),
        ...(init.destination !== undefined
          ? { destination: `${remoteBase}${init.destination}` }
          : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  /** A path written as a request writes it: each name encoded. */
  const encoded = (path: string): string =>
    path
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
  /** Rename or move a folder of the remote; the folder keeps its id. */
  const move = async (from: string, to: string): Promise<number> =>
    (
      await dav(encoded(from), {
        method: 'MOVE',
        destination: encoded(to),
      })
    ).status;
  const made = [
    (await dav('/Clients', { method: 'MKCOL' })).status,
    (await dav('/Clients/Alpha', { method: 'MKCOL' })).status,
    (await dav('/Clients/Alpha/2026', { method: 'MKCOL' })).status,
    (await dav('/Clients/Beta', { method: 'MKCOL' })).status,
    (await dav('/Archive', { method: 'MKCOL' })).status,
    (await dav('/Clients/Alpha/offer.txt', { method: 'PUT', body: 'alpha' }))
      .status,
    (
      await dav('/Clients/Alpha/2026/plan.txt', {
        method: 'PUT',
        body: 'alpha plan',
      })
    ).status,
    (await dav('/Clients/Beta/budget.txt', { method: 'PUT', body: 'beta' }))
      .status,
  ];

  // The syncing organization: its owner and three projects, the third for a
  // folder that is made again under the name of one that was lost.
  const owner = await signUpOrgOwner(base, `wdfollow-${suffix}`);
  const alpha = randomUUID();
  const beta = randomUUID();
  const gamma = randomUUID();
  for (const [id, name] of [
    [alpha, 'Alpha'],
    [beta, 'Beta'],
    [gamma, 'Gamma'],
  ] as const) {
    await sql`
      INSERT INTO app.projects (
        id, org_id, name, team_ids, created_by, created_at_ms, updated_at_ms
      ) VALUES (
        ${id}, ${owner.orgId}, ${name}, ${[]}::text[], ${owner.userId},
        ${now}, ${now}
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
              username: 'wdfollow',
              password: remotePassword,
            }),
          },
        )
      ).json(),
    );
    const resolvedSession = await resolveWebdavSession(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
    });
    if (!resolvedSession.success) {
      throw new Error(`the member's connection: ${resolvedSession.error}`);
    }
    const { session } = resolvedSession;

    /** What the server says now of the folders directly under a folder. */
    const listing = (parent: string) =>
      webdavPropertiesProvider.listSubfolders(session, parent);
    const first = await listing('/Clients');
    const idOf = (name: string): string =>
      first.folders.find((folder) => folder.name === name)?.remoteId ?? '';
    const keyFor = (name: string): string =>
      folderKey(
        folderScope({
          memberId: owner.userId,
          parentRemoteId: first.parentRemoteId,
          normalizedBase: baseUrl,
        }),
        idOf(name),
      );

    const config = async (id: string) => {
      const rows = await sql<
        {
          itemId: string;
          itemName: string;
          parentPath: string | null;
          status: string;
          lastSyncStatus: string | null;
          errorMessage: string | null;
          errorSince: number | null;
        }[]
      >`
        SELECT item_id AS "itemId", item_name AS "itemName",
               parent_path AS "parentPath", status,
               last_sync_status AS "lastSyncStatus",
               error_message AS "errorMessage",
               error_since_ms::float8 AS "errorSince"
        FROM app.webdav_sync_configs WHERE id = ${id}
      `;
      return rows[0];
    };
    const mirrors = (projectId: string) =>
      sql<
        {
          id: string;
          title: string;
          externalItemId: string | null;
          fileRef: string | null;
          historyFiles: string[];
        }[]
      >`
        SELECT id, title, external_item_id AS "externalItemId",
               file_ref AS "fileRef", history_files AS "historyFiles"
        FROM app.documents
        WHERE org_id = ${owner.orgId} AND source_provider = 'webdav_remote'
          AND project_id = ${projectId}
        ORDER BY title
      `;
    /** Every document of the organization that is not a project's. */
    const inTheLibrary = async (): Promise<number> =>
      (
        await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM app.documents
          WHERE org_id = ${owner.orgId} AND source_provider = 'webdav_remote'
            AND project_id IS NULL
        `
      )[0]?.n ?? -1;
    /** One run of a sync, to its end: the queued job may be taken by a worker
     * beside this call, and the claim fence lets only one of them read. */
    const run = async (configId: string): Promise<void> => {
      await runWebdavSyncConfigJob(sql, {
        organizationId: owner.orgId,
        configId,
      });
      const deadline = Date.now() + 20_000;
      for (;;) {
        const row = await config(configId);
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
    const snapshot = async (projectId: string) =>
      (await mirrors(projectId)).map(
        (d) => `${d.title}=${d.id}@${d.fileRef ?? 'none'}`,
      );

    // 1. Register both folders as the connector does, by the id the server
    //    gave each, and let the first runs file them: every file is known by
    //    its folder's key and its path below the folder, and none by an address.
    const alphaSync = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: alpha,
      remotePath: '/Clients/Alpha',
      remoteId: idOf('Alpha'),
      parentPath: '/Clients',
    });
    const betaSync = await createWebdavProjectSyncConfig(sql, {
      organizationId: owner.orgId,
      userId: owner.userId,
      projectId: beta,
      remotePath: '/Clients/Beta',
      remoteId: idOf('Beta'),
      parentPath: '/Clients',
    });
    await run(alphaSync.config.configId);
    await run(betaSync.config.configId);
    const alphaFirst = await mirrors(alpha);
    const betaFirst = await mirrors(beta);
    const alphaKey = keyFor('Alpha');
    const betaKey = keyFor('Beta');
    record(
      'webdav follow the id: each folder is registered under its key and its first run files its own project, with ids built on the key and no address',
      made.join(',') === '201,201,201,201,201,201,201,201' &&
        connected.success &&
        connected.data.success &&
        first.idSupport === 'provided' &&
        idOf('Alpha') !== '' &&
        idOf('Alpha') !== idOf('Beta') &&
        alphaSync.outcome === 'created' &&
        betaSync.outcome === 'created' &&
        alphaSync.config.itemId === alphaKey &&
        betaSync.config.itemId === betaKey &&
        alphaFirst.map((d) => d.title).join('|') === 'offer.txt|plan.txt' &&
        alphaFirst.every((d) => d.externalItemId?.startsWith(`${alphaKey}/`)) &&
        alphaFirst.every((d) => !d.externalItemId?.includes(base)) &&
        betaFirst.map((d) => d.title).join('|') === 'budget.txt' &&
        betaFirst.every((d) => d.externalItemId === `${betaKey}/budget.txt`) &&
        (await inTheLibrary()) === 0,
      `put=${made.join(',')}, ids=${first.idSupport}/${idOf('Alpha') !== idOf('Beta') ? 'distinct' : 'repeated'}, outcomes=${alphaSync.outcome}+${betaSync.outcome}, keys=${alphaSync.config.itemId === alphaKey}+${betaSync.config.itemId === betaKey}, alpha=${alphaFirst.map((d) => d.externalItemId).join(' ')}, beta=${betaFirst.map((d) => d.externalItemId).join(' ')}, library documents=${await inTheLibrary()}/0`,
    );

    // 1b. The folder a keyed sync holds is read from the row it keeps in place
    //     of a path, its parent and its name, and the library and another
    //     project are kept out of the folder, the folders above it and
    //     everything below it by that: the one reading of the overlap check
    //     that no unit test can hold to the database. A folder that has
    //     another id than the sync's own, at the path the sync last saw its
    //     folder at, is no overlap; a sibling, and a name that only starts like
    //     the folder's, are none either.
    const holder = async (
      path: string,
      remoteId?: string,
    ): Promise<string | null> =>
      (
        await findOverlappingWebdavSync(sql, {
          organizationId: owner.orgId,
          baseUrl,
          remotePath: path,
          projectsOnly: true,
          ...(remoteId === undefined ? {} : { remoteId }),
        })
      )?.configId ?? null;
    const heldBy = {
      alphaItself: await holder('/Clients/Alpha'),
      alphaBelow: await holder('/Clients/Alpha/2026'),
      alphaFile: await holder('/Clients/Alpha/offer.txt'),
      betaBelow: await holder('/Clients/Beta/2026'),
      above: await holder('/Clients'),
      wholeServer: await holder('/'),
      sameId: await holder('/Clients/Alpha', idOf('Alpha')),
      aboveWithAnotherId: await holder('/Clients', idOf('Beta')),
    };
    const free = {
      sibling: await holder('/Clients/Gamma'),
      startsLike: await holder('/Clients/Alpha2'),
      elsewhere: await holder('/Archive'),
      anotherId: await holder('/Clients/Alpha', idOf('Beta')),
    };
    record(
      'webdav follow the id: a folder a project’s sync is known by the key of is held by the path it was last seen at — the folder, what is above it and what is below it — and a sibling, a name that only starts like it and a folder of another id at that path are not',
      heldBy.alphaItself === alphaSync.config.configId &&
        heldBy.alphaBelow === alphaSync.config.configId &&
        heldBy.alphaFile === alphaSync.config.configId &&
        heldBy.betaBelow === betaSync.config.configId &&
        heldBy.above !== null &&
        heldBy.wholeServer !== null &&
        heldBy.sameId === alphaSync.config.configId &&
        heldBy.aboveWithAnotherId !== null &&
        free.sibling === null &&
        free.startsLike === null &&
        free.elsewhere === null &&
        free.anotherId === null,
      `held: ${Object.entries(heldBy)
        .map(([how, id]) => `${how}=${id === null ? 'no' : 'yes'}`)
        .join(' ')}; free: ${Object.entries(free)
        .map(([how, id]) => `${how}=${id === null ? 'free' : 'held'}`)
        .join(' ')}`,
    );

    // 2. Rename Alpha on the server and run again: the sync finds its folder by
    //    its id under the new name. The documents are the same rows, with the
    //    same ids, the same blobs and no history of a second download; nothing
    //    is made twice and nothing removed; the sync says what its folder is
    //    called now; a file added to the renamed folder arrives.
    const alphaBefore = await snapshot(alpha);
    const betaBefore = await snapshot(beta);
    const renamed = await move('/Clients/Alpha', '/Clients/Alpha 2027');
    await run(alphaSync.config.configId);
    const afterRename = await config(alphaSync.config.configId);
    const alphaRenamed = await snapshot(alpha);
    const added = await dav(encoded('/Clients/Alpha 2027/new.txt'), {
      method: 'PUT',
      body: 'new in the renamed folder',
    });
    await run(alphaSync.config.configId);
    const alphaGrown = await mirrors(alpha);
    record(
      'webdav follow the id: a folder renamed on the server is found by its id, its documents are the same rows with the same ids and bytes, and a file added under the new name arrives',
      renamed === 201 &&
        alphaRenamed.join(',') === alphaBefore.join(',') &&
        alphaSync.config.itemId === afterRename?.itemId &&
        afterRename?.itemName === 'Alpha 2027' &&
        afterRename.status === 'active' &&
        afterRename.lastSyncStatus === 'success' &&
        afterRename.errorMessage === null &&
        added.status < 300 &&
        alphaGrown.map((d) => d.title).join('|') ===
          'new.txt|offer.txt|plan.txt' &&
        alphaGrown
          .filter((d) => d.title !== 'new.txt')
          .every((d) => d.historyFiles.length === 0) &&
        (await snapshot(beta)).join(',') === betaBefore.join(','),
      `rename=${renamed}, documents before=${alphaBefore.length}, after=${alphaRenamed.length}, same rows and blobs=${alphaRenamed.join(',') === alphaBefore.join(',')}, name=${afterRename?.itemName}, status=${afterRename?.status}/${afterRename?.lastSyncStatus}, after a file was added: ${alphaGrown.map((d) => d.title).join('+')}, beta untouched=${(await snapshot(beta)).join(',') === betaBefore.join(',')}`,
    );

    // 3. Swap the two folders' names on the server: each project's sync finds
    //    its own folder by its own id, so no document changes hands.
    const swapped = [
      await move('/Clients/Beta', '/Clients/Swap'),
      await move('/Clients/Alpha 2027', '/Clients/Beta'),
      await move('/Clients/Swap', '/Clients/Alpha 2027'),
    ];
    const alphaTitles = alphaGrown.map((d) => d.title).join('|');
    const alphaBeforeSwap = await snapshot(alpha);
    const betaBeforeSwap = await snapshot(beta);
    await run(alphaSync.config.configId);
    await run(betaSync.config.configId);
    const alphaAfterSwap = await config(alphaSync.config.configId);
    const betaAfterSwap = await config(betaSync.config.configId);
    record(
      'webdav follow the id: two folders that swapped names are each found by their own id, and no document changes projects',
      swapped.every((status) => status < 300) &&
        (await snapshot(alpha)).join(',') === alphaBeforeSwap.join(',') &&
        (await snapshot(beta)).join(',') === betaBeforeSwap.join(',') &&
        (await mirrors(alpha)).map((d) => d.title).join('|') === alphaTitles &&
        alphaAfterSwap?.itemName === 'Beta' &&
        betaAfterSwap?.itemName === 'Alpha 2027' &&
        alphaAfterSwap.lastSyncStatus === 'success' &&
        betaAfterSwap.lastSyncStatus === 'success' &&
        (await inTheLibrary()) === 0,
      `swap=${swapped.join(',')}, alpha's sync now names ${alphaAfterSwap?.itemName} (${alphaAfterSwap?.lastSyncStatus}), beta's ${betaAfterSwap?.itemName} (${betaAfterSwap?.lastSyncStatus}), alpha documents=${(await mirrors(alpha)).map((d) => d.title).join('+')}, beta documents=${(await mirrors(beta)).map((d) => d.title).join('+')}, library documents=${await inTheLibrary()}/0`,
    );

    // 4. A folder moved out of its parent is not followed: its run fails with
    //    the sentence that says no folder of the parent has the id, and removes
    //    nothing. Moved back under another name, the next run finds it again,
    //    and the failure ends.
    const outOf = await move('/Clients/Beta', '/Archive/Alpha away');
    const beforeAway = await snapshot(alpha);
    await run(alphaSync.config.configId);
    const away = await config(alphaSync.config.configId);
    const afterAway = await snapshot(alpha);
    const back = await move('/Archive/Alpha away', '/Clients/Alpha back');
    await run(alphaSync.config.configId);
    const home = await config(alphaSync.config.configId);
    record(
      'webdav follow the id: a folder moved out of its parent fails its sync with the sentence that says so and removes nothing, and the sync goes on when the folder is back',
      outOf === 201 &&
        away?.status === 'error' &&
        (away.errorMessage ?? '').includes(
          'No folder inside "/Clients" has the id',
        ) &&
        afterAway.join(',') === beforeAway.join(',') &&
        back === 201 &&
        home?.status === 'active' &&
        home.lastSyncStatus === 'success' &&
        home.errorSince === null &&
        home.itemName === 'Alpha back' &&
        (await snapshot(alpha)).join(',') === beforeAway.join(','),
      `moved out=${outOf}, while away: ${away?.status}/${away?.errorMessage?.slice(0, 80)}, documents kept=${afterAway.join(',') === beforeAway.join(',')}; moved back=${back}, after: ${home?.status}/${home?.lastSyncStatus}, failure open=${home?.errorSince !== null}, name=${home?.itemName}`,
    );

    // 5. A folder deleted and another made under its name is not the folder:
    //    the sync does not take it for its own, brings nothing of it into the
    //    project, and removes nothing.
    const gone = await dav(encoded('/Clients/Alpha back'), {
      method: 'DELETE',
    });
    const impostor = [
      (await dav(encoded('/Clients/Alpha back'), { method: 'MKCOL' })).status,
      (
        await dav(encoded('/Clients/Alpha back/impostor.txt'), {
          method: 'PUT',
          body: 'not alpha',
        })
      ).status,
    ];
    const beforeImpostor = await snapshot(alpha);
    await run(alphaSync.config.configId);
    const taken = await config(alphaSync.config.configId);
    const afterImpostor = await mirrors(alpha);
    record(
      'webdav follow the id: a folder deleted and made again under its name is not taken for the folder, nothing of it is brought in, and nothing is removed',
      gone.status < 300 &&
        impostor.every((status) => status === 201) &&
        taken?.status === 'error' &&
        (taken.errorMessage ?? '').includes(
          'No folder inside "/Clients" has the id',
        ) &&
        afterImpostor.every((d) => d.title !== 'impostor.txt') &&
        (await snapshot(alpha)).join(',') === beforeImpostor.join(','),
      `deleted=${gone.status}, made again=${impostor.join(',')}, sync=${taken?.status}, impostor filed=${afterImpostor.some((d) => d.title === 'impostor.txt')}, documents kept=${(await snapshot(alpha)).join(',') === beforeImpostor.join(',')}`,
    );

    // 5b. The folder made again is another folder, with an id of its own: the
    //     connector asks for a sync for it under the very name the old sync
    //     last saw its folder at, and gets one, which fills a project of its
    //     own with the new folder's files, while the old sync keeps failing
    //     and keeps its documents.
    const remade = (await listing('/Clients')).folders.find(
      (folder) => folder.name === 'Alpha back',
    );
    const gammaSync =
      remade === undefined
        ? null
        : await createWebdavProjectSyncConfig(sql, {
            organizationId: owner.orgId,
            userId: owner.userId,
            projectId: gamma,
            remotePath: remade.path,
            remoteId: remade.remoteId ?? '',
            parentPath: '/Clients',
          });
    if (gammaSync !== null) await run(gammaSync.config.configId);
    const gammaDocs = await mirrors(gamma);
    const gammaRow =
      gammaSync === null ? undefined : await config(gammaSync.config.configId);
    const stillLost = await config(alphaSync.config.configId);
    record(
      'webdav follow the id: a folder made again under the name a lost sync last saw gets a sync and a project of its own that fills with its files, while the old sync keeps failing and keeps its documents',
      remade !== undefined &&
        remade.remoteId !== null &&
        remade.remoteId !== idOf('Alpha') &&
        gammaSync?.outcome === 'created' &&
        gammaSync.config.itemId !== alphaSync.config.itemId &&
        gammaSync.config.itemName === 'Alpha back' &&
        gammaDocs.map((d) => d.title).join('|') === 'impostor.txt' &&
        gammaRow?.status === 'active' &&
        gammaRow.lastSyncStatus === 'success' &&
        stillLost?.status === 'error' &&
        (await snapshot(alpha)).join(',') === beforeImpostor.join(',') &&
        (await inTheLibrary()) === 0,
      `made again=${remade?.remoteId ?? 'not listed'} (the old folder had ${idOf('Alpha')}), outcome=${gammaSync?.outcome}, new project holds ${gammaDocs.map((d) => d.title).join('+') || 'nothing'} (${gammaRow?.status}/${gammaRow?.lastSyncStatus}), old sync ${stillLost?.status}, old documents kept=${(await snapshot(alpha)).join(',') === beforeImpostor.join(',')}, library documents=${await inTheLibrary()}/0`,
    );

    // 6. The parent renamed too: the sync cannot look in a folder that is not
    //    there and says so, naming the base folder; once the connector asks for
    //    the folder under the renamed parent, the door answers the sync it has,
    //    writes down where the folder sits, and the next run goes on with the
    //    same documents.
    const parentRenamed = await move('/Clients', '/Customers');
    const beforeParent = await snapshot(beta);
    await run(betaSync.config.configId);
    const orphaned = await config(betaSync.config.configId);
    const under = await listing('/Customers');
    const betaFolder = under.folders.find((f) => f.remoteId === idOf('Beta'));
    const asked =
      betaFolder === undefined
        ? null
        : await createWebdavProjectSyncConfig(sql, {
            organizationId: owner.orgId,
            userId: owner.userId,
            projectId: beta,
            remotePath: betaFolder.path,
            remoteId: idOf('Beta'),
            parentPath: '/Customers',
          });
    await run(betaSync.config.configId);
    const followed = await config(betaSync.config.configId);
    record(
      'webdav follow the id: a renamed parent fails the sync with a sentence that names the base folder, and the sync goes on with the same documents once the parent is named again',
      parentRenamed === 201 &&
        orphaned?.status === 'error' &&
        (orphaned.errorMessage ?? '').includes('"/Clients"') &&
        (orphaned.errorMessage ?? '').includes(
          'base folder of the automation',
        ) &&
        betaFolder !== undefined &&
        under.parentRemoteId === first.parentRemoteId &&
        asked?.outcome === 'existing' &&
        asked.config.itemId === betaKey &&
        asked.config.parentPath === '/Customers' &&
        followed?.status === 'active' &&
        followed.lastSyncStatus === 'success' &&
        followed.parentPath === '/Customers' &&
        (await snapshot(beta)).join(',') === beforeParent.join(','),
      `parent renamed=${parentRenamed}, while orphaned: ${orphaned?.status}/${orphaned?.errorMessage?.slice(0, 90)}, same parent id=${under.parentRemoteId === first.parentRemoteId}, door answered ${asked?.outcome}, parent now ${followed?.parentPath}, after: ${followed?.status}/${followed?.lastSyncStatus}, documents kept=${(await snapshot(beta)).join(',') === beforeParent.join(',')}`,
    );
  } finally {
    if (priorHosts === undefined) delete process.env.TALE_WEBDAV_SOURCE_HOSTS;
    else process.env.TALE_WEBDAV_SOURCE_HOSTS = priorHosts;
  }
}
