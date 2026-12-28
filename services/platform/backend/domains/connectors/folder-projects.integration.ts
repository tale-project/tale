/**
 * Real HTTP + Postgres proof of the Projects from folders automation; mounted
 * by backend/integration-check.ts as the lane `checkProjectsFromFolders`.
 *
 * The remote is a SECOND organization's own WebDAV server on this very
 * backend (`/dav/<slug>/documents`, app-password Basic auth), which serves
 * `oc:fileid`, reached through the real hardened client as a NAS would be:
 * `/Clients` holds `Alpha` and `Beta`, a file in each, and an `@eaDir` litter
 * folder a Synology keeps in every share. The syncing organization has an
 * admin, a developer, two editors who connect the NAS, a member outside the
 * team the projects are open to, and the automation is made from the shipped
 * template through the app's own door and run by the schedule's own scan, so
 * what is proved is what a person gets: the automation, the native it calls,
 * the platform's projects and the syncs of each project's folder.
 *
 * What it proves, in order: the first run makes a project for each folder
 * (named after it, keyed by the folder's key, open to the team, made by the
 * platform alone) with one project-scoped sync each, and a second writes
 * nothing; no member can make a project under a folder's key by hand; each
 * folder's documents sit only in its own project; the same NAS connected
 * under another address keeps its projects, where `localhost` reaches this
 * backend; a folder
 * renamed on the server renames its project, and the project's sync follows
 * the folder by the id the server gives it, with the same documents under the
 * same ids and nothing read twice; a folder that is gone is reported,
 * archived only when asked and never deleted, a folder made again under its
 * name gets a project of its own, and an archived project is skipped; an
 * empty or an unreadable base
 * folder archives nothing; a refused password and a disconnected member are
 * said in words and make nothing; a person's own connection is used only by
 * an automation that person, or an admin, set up (at the template, at the
 * trigger's save, and at run time, whatever the order in which versions were
 * saved and put live), and so is what it reads: a developer cannot change the
 * folder or the teams of an admin's pass, and an input changed behind the
 * namer's back lends nothing; a sync that holds the base folder, the library's
 * (until it is stopped, or when it was made for another address of the
 * member's server) or another project's, stops the run before a project is
 * made, and one that holds a folder keeps only that folder's project from
 * being made; another
 * organization reading the same folders with the same member makes projects
 * of its own and never touches these; a refused password renames nothing, and
 * the rename it held back arrives with the password; and a listing the
 * server cuts reaches the pass as cut, over the real client and the real
 * store.
 *
 * It signs up the organizations and people it needs, and plants the shipped
 * template's pack in a builtin catalog of its own (the run's has none), so it
 * runs alone: `ITEST_LANES=checkProjectsFromFolders`. Run it beside the file
 * source's own lanes (`checkWebdavSourceSync`, `checkWebdavProjectSync`) to
 * see them unchanged.
 */
import { randomUUID } from 'node:crypto';
import { join as joinPath, resolve as resolvePath } from 'node:path';

import type { Sql } from 'postgres';
import { z } from 'zod';

import {
  basicAuthorization,
  folderKey,
  folderScope,
  normalizeBaseUrl,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import { webdavPropertiesProvider } from '../../core/webdav_source/folder_identity.ts';
import {
  signUpOrgOwner,
  signUpUser,
  withBuiltinCatalog,
  type RecordCheck,
} from '../../integration-lane-helpers.ts';
import { getRun } from '../automations/store.ts';
import { scanScheduledTriggers } from '../automations/triggers.ts';
import { createProject } from '../projects/service.ts';
import { runWebdavSyncConfigJob } from '../webdav_source/service.ts';
import { pgFolderProjectsStore } from './folder-projects-store.ts';

const HOUR = 60 * 60_000;

/** The answer a pass gives, as far as this lane reads it. */
const passSchema = z.looseObject({
  configured: z.boolean(),
  note: z.string().optional(),
  created: z.number(),
  renamed: z.number(),
  unchanged: z.number(),
  skipped: z.number(),
  failed: z.number(),
  gone: z.number(),
  truncated: z.boolean(),
  folders: z.array(
    z.looseObject({
      name: z.string(),
      projectId: z.string().nullable(),
      action: z.string(),
      error: z.string().optional(),
    }),
  ),
});

type Pass = z.infer<typeof passSchema>;

/** What one scheduled run came to. */
interface Fired {
  /** The run the schedule started; null when the scan started none. */
  runId: string | null;
  status: string;
  /** The pass the step answered, when the run succeeded with one. */
  pass: Pass | null;
  /** The step's failure record as text: the reason it names is in it. */
  failure: string;
}

/** Every document list answers `{ documents: [...] }`. */
const documentsAnswer = z.looseObject({
  documents: z.array(
    z.looseObject({
      name: z.string().optional(),
      title: z.string().optional(),
    }),
  ),
});

interface ProjectRow {
  id: string;
  name: string;
  key: string | null;
  teamIds: string[];
  createdBy: string;
  archivedAt: number | null;
  updatedAt: number;
}

interface ConfigRow {
  id: string;
  projectId: string | null;
  userId: string;
  /** What the sync is known by: its folder's key. */
  itemId: string;
  remoteId: string | null;
  parentPath: string | null;
  lastSyncStatus: string | null;
}

/** How a pass reads in a check's detail. */
function describePass(fired: Fired): string {
  if (fired.pass === null) {
    return `run ${fired.status}${fired.runId === null ? ' (none started)' : ''}`;
  }
  const { pass } = fired;
  return `run ${fired.status}: created ${pass.created}, renamed ${pass.renamed}, unchanged ${pass.unchanged}, skipped ${pass.skipped}, failed ${pass.failed}, gone ${pass.gone}${pass.configured ? '' : ' (not set up)'}`;
}

/** Ids and titles in one order, whatever the locale of the machine reads them in. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await pause(100);
  }
  return predicate();
}

/**
 * The shipped pack the lane makes its automation from, as a catalog holds it:
 * the template is a PACK of the builtin catalog, read from
 * `automations/folder-projects/sync-projects` below it, and the run's own
 * catalog has none (CI starts it empty, and the harness makes an empty one
 * when it is given none). The lane plants the real files in a catalog of its
 * own with `withBuiltinCatalog`, so its request for the template finds the
 * one the repository ships and the run's catalog is never written to.
 */
export function folderProjectsPack(): Record<string, string> {
  const slug = 'folder-projects/sync-projects';
  const shipped = resolvePath(
    process.cwd(),
    '../../configs/platform/custom/automations',
    slug,
  );
  return {
    [`automations/${slug}/automation.yml`]: joinPath(shipped, 'automation.yml'),
    [`automations/${slug}/workflow.yml`]: joinPath(shipped, 'workflow.yml'),
  };
}

export async function checkProjectsFromFolders(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const priorHosts = process.env.TALE_WEBDAV_SOURCE_HOSTS;
  // The backend's own host, and `localhost` beside it, which the step that
  // reaches the same NAS under another address connects to.
  process.env.TALE_WEBDAV_SOURCE_HOSTS = `${new URL(base).hostname},localhost`;
  try {
    await withBuiltinCatalog(folderProjectsPack(), () =>
      prove(sql, base, record, suffix),
    );
  } finally {
    if (priorHosts === undefined) delete process.env.TALE_WEBDAV_SOURCE_HOSTS;
    else process.env.TALE_WEBDAV_SOURCE_HOSTS = priorHosts;
  }
}

async function prove(
  sql: Sql,
  base: string,
  record: RecordCheck,
  suffix: string,
): Promise<void> {
  // ------------------------------------------------------------ the NAS
  // Another organization's own WebDAV server: its owner, one app password.
  const remote = await signUpOrgOwner(base, `fp-nas-${suffix}`);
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
          body: JSON.stringify({ label: 'folder projects source' }),
        },
      )
    ).json(),
  );
  const remotePassword = minted.success ? minted.data.password : '';
  const basic = Buffer.from(`fpnas:${remotePassword}`).toString('base64');
  const remoteBase = `${base}/dav/${remote.orgSlug}/documents`;
  const baseUrl = normalizeBaseUrl(remoteBase);
  const encodePath = (path: string): string =>
    path
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
  const dav = (
    path: string,
    init: { method?: string; body?: string; destination?: string } = {},
  ): Promise<Response> =>
    fetch(`${remoteBase}${encodePath(path)}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Basic ${basic}`,
        ...(init.body === undefined ? {} : { 'content-type': 'text/plain' }),
        ...(init.destination === undefined
          ? {}
          : {
              destination: `${remoteBase}${encodePath(init.destination)}`,
              overwrite: 'F',
            }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  const mkcol = async (path: string): Promise<number> =>
    (await dav(path, { method: 'MKCOL' })).status;
  const put = async (path: string, body: string): Promise<number> =>
    (await dav(path, { method: 'PUT', body })).status;
  const made = [
    await mkcol('/Clients'),
    await mkcol('/Clients/Alpha'),
    await mkcol('/Clients/Beta'),
    await mkcol('/Clients/@eaDir'),
    await put('/Clients/Alpha/offer.txt', 'alpha'),
    await put('/Clients/Beta/budget.txt', 'beta'),
    await put('/Clients/@eaDir/litter.txt', 'litter'),
  ];
  const nas = {
    baseUrl,
    authorization: basicAuthorization('fpnas', remotePassword),
    operatorAllowed: true,
  };
  /** What the NAS serves for `/Clients` now: the ids the keys are built on. */
  const served = () => webdavPropertiesProvider.listSubfolders(nas, '/Clients');
  const listed = await served();
  const idOf = (name: string): string =>
    listed.folders.find((folder) => folder.name === name)?.remoteId ?? '';
  const nasReady =
    made.join(',') === '201,201,201,201,201,201,201' &&
    listed.idSupport === 'provided' &&
    listed.parentRemoteId !== null &&
    listed.folders.map((folder) => folder.name).join('+') === 'Alpha+Beta';
  record(
    'folder projects: the stand-in NAS serves ids for its folders and lists no litter',
    nasReady,
    `put=${made.join(',')}, idSupport=${listed.idSupport}, base folder id=${listed.parentRemoteId === null ? 'none' : 'served'}, folders=${listed.folders.map((folder) => `${folder.name}:${folder.remoteId === null ? 'no id' : 'id'}`).join(' ')} (want Alpha, Beta with ids, no @eaDir)`,
  );
  if (!nasReady) return;

  // -------------------------------------------- the syncing organization
  const owner = await signUpOrgOwner(base, `fp-${suffix}`);
  const lena = await signUpUser(base, `fp-lena-${suffix}`);
  const noah = await signUpUser(base, `fp-noah-${suffix}`);
  const mia = await signUpUser(base, `fp-mia-${suffix}`);
  const ivy = await signUpUser(base, `fp-ivy-${suffix}`);
  const eve = await signUpUser(base, `fp-eve-${suffix}`);
  const addMember = (orgId: string, userId: string, role: string) =>
    sql`
      INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
      VALUES (${randomUUID()}, ${orgId}, ${userId}, ${role}, ${new Date()})
    `;
  await addMember(owner.orgId, lena.userId, 'admin');
  await addMember(owner.orgId, noah.userId, 'developer');
  await addMember(owner.orgId, mia.userId, 'editor');
  await addMember(owner.orgId, ivy.userId, 'editor');
  await addMember(owner.orgId, eve.userId, 'member');
  // The projects are open to one team; Mia and Ivy are in it, Eve is not.
  const teamId = randomUUID();
  await sql`
    INSERT INTO "team" ("id", "name", "organizationId", "createdAt")
    VALUES (${teamId}, ${`Clients ${suffix}`}, ${owner.orgId}, ${new Date()})
  `;
  for (const member of [mia, ivy]) {
    await sql`
      INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
      VALUES (${randomUUID()}, ${teamId}, ${member.userId}, ${new Date()})
    `;
  }

  const api = async (
    cookie: string,
    orgId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(
      `${base}/api/app${path}${path.includes('?') ? '&' : '?'}orgId=${orgId}`,
      {
        method,
        headers: {
          cookie,
          origin: base,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    return {
      status: response.status,
      body: await response.json().catch(() => null),
    };
  };
  const connect = async (
    orgId: string,
    cookie: string,
    address: string = remoteBase,
  ): Promise<boolean> => {
    const answer = z.object({ success: z.boolean() }).safeParse(
      (
        await api(cookie, orgId, 'PUT', '/webdav-source/connection', {
          baseUrl: address,
          username: 'fpnas',
          password: remotePassword,
        })
      ).body,
    );
    return answer.success && answer.data.success;
  };
  const refusalOf = (body: unknown) =>
    z
      .looseObject({
        /** The code the app's doors answer under `error`. */
        error: z.string().optional(),
        message: z.string().optional(),
        data: z
          .looseObject({
            fields: z
              .array(
                z.looseObject({
                  field: z.string(),
                  code: z.string(),
                  message: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      })
      .parse(body ?? {});

  const projectsOf = (orgId: string) =>
    sql<ProjectRow[]>`
      SELECT id, name, external_item_id AS key, team_ids AS "teamIds",
             created_by AS "createdBy",
             archived_at_ms::float8 AS "archivedAt",
             updated_at_ms::float8 AS "updatedAt"
      FROM app.projects
      WHERE org_id = ${orgId} AND external_item_id LIKE 'webdav-folder:%'
      ORDER BY name
    `;
  const configsOf = (orgId: string) =>
    sql<ConfigRow[]>`
      SELECT id, project_id AS "projectId", user_id AS "userId",
             item_id AS "itemId", remote_id AS "remoteId",
             parent_path AS "parentPath",
             last_sync_status AS "lastSyncStatus"
      FROM app.webdav_sync_configs
      WHERE org_id = ${orgId} AND project_id IS NOT NULL
      ORDER BY id
    `;
  const auditCount = async (orgId: string): Promise<number> =>
    Number(
      (
        await sql<{ n: string }[]>`
          SELECT count(*)::text AS n FROM app.audit_logs
          WHERE org_id = ${orgId} AND resource_type = 'project'
        `
      )[0]?.n ?? '0',
    );
  const grantStatus = async (orgId: string, userId: string) =>
    (
      await sql<{ status: string }[]>`
        SELECT status FROM app.user_cloud_authorizations
        WHERE org_id = ${orgId} AND user_id = ${userId} AND provider = 'webdav'
      `
    )[0]?.status ?? 'none';
  const keyOf = (memberId: string, parentId: string | null, id: string) =>
    folderKey(
      folderScope({
        memberId,
        parentRemoteId: parentId,
        normalizedBase: baseUrl,
      }),
      id,
    );

  /** One scheduled run, to its end: the trigger is made due, the schedule's
   * own scan starts the run, and the run is read once it settles. */
  const fire = async (orgId: string, name: string): Promise<Fired> => {
    const last = async () =>
      (
        await sql<{ runId: string | null }[]>`
          SELECT last_run_id AS "runId" FROM app.automation_triggers
          WHERE org_id = ${orgId} AND name = ${name}
        `
      )[0]?.runId ?? null;
    const before = await last();
    // An hourly schedule: its latest occurrence is due, and the ones before
    // it are counted, not run (catch-up `latest`).
    const latest = Math.floor(Date.now() / HOUR) * HOUR;
    await sql`
      UPDATE app.automation_triggers
      SET next_due_at_ms = ${latest - 2 * HOUR},
          last_due_at_ms = ${latest - 3 * HOUR},
          last_fired_at_ms = ${latest - 3 * HOUR}
      WHERE org_id = ${orgId} AND name = ${name}
    `;
    await scanScheduledTriggers(sql);
    const runId = await last();
    if (runId === null || runId === before) {
      return { runId: null, status: 'not started', pass: null, failure: '' };
    }
    await until(async () => {
      const row = await getRun(sql, orgId, runId);
      return (
        row !== null && !['queued', 'running', 'waiting'].includes(row.status)
      );
    }, 90_000);
    const row = await getRun(sql, orgId, runId);
    const pass = passSchema.safeParse(row?.output);
    const failure = (
      await sql<{ record: string }[]>`
        SELECT record::text AS record FROM app.automation_node_runs
        WHERE run_id = ${runId} AND node_id = 'sync'
      `
    )
      .map((entry) => entry.record)
      .join(' ');
    return {
      runId,
      status: row?.status ?? 'missing',
      pass: pass.success ? pass.data : null,
      failure,
    };
  };

  /** One run of a project's sync, to its end; the files are not what the
   * indexer is asked to judge. */
  const runSync = async (orgId: string, configId: string): Promise<void> => {
    await runWebdavSyncConfigJob(sql, { organizationId: orgId, configId });
    await until(
      async () =>
        (await configsOf(orgId)).find((row) => row.id === configId)
          ?.lastSyncStatus !== 'running',
      30_000,
    );
    await sql`
      UPDATE app.file_metadata SET skip_rag_indexing = true
      WHERE org_id = ${orgId} AND document_id IN (
        SELECT id FROM app.documents
        WHERE org_id = ${orgId} AND source_provider = 'webdav_remote'
      )
    `;
  };
  const mirrors = (orgId: string, projectId: string | null) =>
    sql<{ id: string; title: string }[]>`
      SELECT id, title FROM app.documents
      WHERE org_id = ${orgId} AND source_provider = 'webdav_remote'
        AND project_id IS NOT DISTINCT FROM ${projectId}
      ORDER BY title
    `;
  /** What a mirror is, and what reading it again would change: its id, the
   * blob it holds and the older versions of it. A file read again leaves a new
   * blob and a history file behind. */
  const mirrorStates = async (
    orgId: string,
    projectId: string | null,
  ): Promise<{ states: string[]; history: number }> => {
    const rows = await sql<
      { id: string; fileRef: string | null; historyFiles: string[] }[]
    >`
      SELECT id, file_ref AS "fileRef", history_files AS "historyFiles"
      FROM app.documents
      WHERE org_id = ${orgId} AND source_provider = 'webdav_remote'
        AND project_id IS NOT DISTINCT FROM ${projectId}
      ORDER BY title
    `;
    return {
      states: rows.map((row) => `${row.id}@${row.fileRef ?? 'none'}`),
      history: rows.reduce((sum, row) => sum + row.historyFiles.length, 0),
    };
  };
  const titlesFrom = async (
    cookie: string,
    orgId: string,
    path: string,
  ): Promise<string[] | number> => {
    const response = await fetch(
      `${base}/api/app${path}${path.includes('?') ? '&' : '?'}orgId=${orgId}`,
      { headers: { cookie, origin: base } },
    );
    if (!response.ok) return response.status;
    const parsed = documentsAnswer.safeParse(await response.json());
    return parsed.success
      ? parsed.data.documents.map((d) => d.name ?? d.title ?? '').sort(byText)
      : -1;
  };

  // The editor who connects the NAS, and the automation an admin makes for
  // her from the shipped template, started at once.
  const miaConnected = await connect(owner.orgId, mia.cookie);
  const automation = `fp-clients-${suffix}`;
  const answers = {
    member: mia.userId,
    baseFolder: '/Clients',
    teamIds: [teamId],
    onFolderGone: 'leave',
  };
  const instantiate = (cookie: string, name: string, start: boolean) =>
    api(
      cookie,
      owner.orgId,
      'POST',
      '/automation-templates/folder-projects/sync-projects/instantiate',
      {
        name,
        displayName: 'Projects from folders (itest)',
        answers,
        ...(start ? { start: true } : {}),
      },
    );
  /** The fixed input a trigger holds, as the database keeps it. */
  const inputOf = async (name = automation): Promise<Record<string, unknown>> =>
    z.record(z.string(), z.unknown()).parse(
      (
        await sql<{ input: unknown }[]>`
            SELECT run_input AS input FROM app.automation_triggers
            WHERE org_id = ${owner.orgId} AND name = ${name}
          `
      )[0]?.input ?? {},
    );
  /** The trigger's save, through the app's own door: who saves it decides who
   * answers for the member it names and for what it reads. */
  const bindTrigger = (
    cookie: string,
    input: Record<string, unknown>,
    name = automation,
  ) =>
    api(cookie, owner.orgId, 'POST', `/automations/${name}/trigger`, {
      kind: 'schedule',
      repeat: { frequency: 'hourly', interval: 1, minute: 0 },
      timezone: 'UTC',
      enabled: true,
      input,
    });
  const created = await instantiate(lena.cookie, automation, true);
  const createdBody = z
    .looseObject({
      version: z.number().optional(),
      deployed: z.boolean().optional(),
    })
    .parse(created.body ?? {});

  // ------------------------------------------------ 1. the first pass
  const first = await fire(owner.orgId, automation);
  const projects = await projectsOf(owner.orgId);
  const configs = await configsOf(owner.orgId);
  const alpha = projects.find((project) => project.name === 'Alpha');
  const beta = projects.find((project) => project.name === 'Beta');
  const alphaKey = keyOf(mia.userId, listed.parentRemoteId, idOf('Alpha'));
  const betaKey = keyOf(mia.userId, listed.parentRemoteId, idOf('Beta'));
  record(
    'folder projects: the automation made from the template, run by its schedule, makes a project for each folder named after it and no more',
    miaConnected &&
      created.status === 201 &&
      createdBody.deployed === true &&
      first.status === 'success' &&
      first.pass?.configured === true &&
      first.pass.created === 2 &&
      first.pass.failed === 0 &&
      projects.map((project) => project.name).join('+') === 'Alpha+Beta',
    `connected=${miaConnected}, template → ${created.status} (deployed=${String(createdBody.deployed)}), ${describePass(first)}, projects=${projects.map((project) => project.name).join('+')} (want Alpha+Beta, no @eaDir)`,
  );
  record(
    'folder projects: each project carries its folder’s key, is open to the team, is made by the platform alone, and has one sync of its own folder under the member’s connection, known by that same key',
    alpha?.key === alphaKey &&
      beta?.key === betaKey &&
      !(alpha?.key ?? '').includes('Alpha') &&
      !(alpha?.key ?? '').includes(remote.orgSlug) &&
      projects.every(
        (project) =>
          project.teamIds.join() === teamId && project.createdBy === 'system',
      ) &&
      configs.length === 2 &&
      configs.every(
        (config) =>
          config.userId === mia.userId && config.parentPath === '/Clients',
      ) &&
      configs
        .map((config) => config.projectId ?? '')
        .sort(byText)
        .join() ===
        projects
          .map((project) => project.id)
          .sort(byText)
          .join() &&
      configs.every(
        (config) =>
          config.itemId ===
          projects.find((project) => project.id === config.projectId)?.key,
      ) &&
      new Set(configs.map((config) => config.remoteId)).size === 2,
    `keys=${projects.map((project) => (project.key ?? '').replace(/#.*/, '#…')).join(' ')}, as built=${alpha?.key === alphaKey && beta?.key === betaKey}, team=${projects.map((project) => project.teamIds.join()).join(' ')} (want ${teamId}), created by=${projects.map((project) => project.createdBy).join(' ')} (want system), syncs=${configs.length}/2 for ${configs.map((config) => config.userId === mia.userId).join('/')}, parent=${configs.map((config) => config.parentPath).join(' ')}, each sync known by its project's key=${configs.every((config) => config.itemId === projects.find((project) => project.id === config.projectId)?.key)}`,
  );

  // ----------------------------------------- 2. the second pass writes nothing
  const rowsBefore = await projectsOf(owner.orgId);
  const auditBefore = await auditCount(owner.orgId);
  const configsBefore = await configsOf(owner.orgId);
  const second = await fire(owner.orgId, automation);
  const rowsAfter = await projectsOf(owner.orgId);
  const auditAfter = await auditCount(owner.orgId);
  const configsAfter = await configsOf(owner.orgId);
  record(
    'folder projects: a second run writes nothing — no project changed, no audit row, no new sync',
    second.status === 'success' &&
      second.pass?.created === 0 &&
      second.pass.renamed === 0 &&
      second.pass.unchanged === 2 &&
      second.pass.failed === 0 &&
      JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore) &&
      auditAfter === auditBefore &&
      configsAfter.map((config) => config.id).join() ===
        configsBefore.map((config) => config.id).join(),
    `${describePass(second)}, projects unchanged=${JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore)}, audit rows ${auditBefore} → ${auditAfter} (want equal), syncs ${configsBefore.length} → ${configsAfter.length}`,
  );

  // The key a folder's project will carry is the platform's own: an editor
  // who reads the scope of a key, which every reader of a project does, cannot
  // make a project under the key of a folder the NAS does not hold yet, for
  // the pass to find and hand the folder's files to.
  const squatName = `Squat ${suffix}`;
  const squatKey = keyOf(mia.userId, listed.parentRemoteId, 'oc-fileid:98765');
  const squat = await api(mia.cookie, owner.orgId, 'POST', '/projects', {
    name: squatName,
    externalItemId: squatKey,
  });
  const squatted = Number(
    (
      await sql<{ n: string }[]>`
        SELECT count(*)::text AS n FROM app.projects
        WHERE org_id = ${owner.orgId}
          AND (name = ${squatName} OR external_item_id = ${squatKey})
      `
    )[0]?.n ?? '1',
  );
  record(
    'folder projects: a member cannot make a project under the key a folder’s project will carry — only the pass does',
    squat.status === 400 &&
      refusalOf(squat.body).error === 'PROJECT_EXTERNAL_ITEM_ID_INVALID' &&
      squatted === 0,
    `an editor creating a project under a folder key → ${squat.status} (${refusalOf(squat.body).error ?? 'no code'}, want 400 PROJECT_EXTERNAL_ITEM_ID_INVALID), projects made by it=${squatted} (want 0)`,
  );

  // ------------------------------------------------ 3. only their own files
  for (const config of configsAfter) await runSync(owner.orgId, config.id);
  const alphaDocs = await mirrors(owner.orgId, alpha?.id ?? null);
  const betaDocs = await mirrors(owner.orgId, beta?.id ?? null);
  const libraryDocs = await mirrors(owner.orgId, null);
  const alphaList = await titlesFrom(
    owner.cookie,
    owner.orgId,
    `/documents/by-project/${alpha?.id ?? ''}`,
  );
  const betaList = await titlesFrom(
    owner.cookie,
    owner.orgId,
    `/documents/by-project/${beta?.id ?? ''}`,
  );
  const outsiderList = await titlesFrom(
    eve.cookie,
    owner.orgId,
    `/documents/by-project/${alpha?.id ?? ''}`,
  );
  const libraryList = await titlesFrom(owner.cookie, owner.orgId, '/documents');
  record(
    'folder projects: each folder’s documents sit only in its own project — not in the other project, not in the library, not for a member outside the audience',
    alphaDocs.map((doc) => doc.title).join() === 'offer.txt' &&
      betaDocs.map((doc) => doc.title).join() === 'budget.txt' &&
      libraryDocs.length === 0 &&
      Array.isArray(alphaList) &&
      alphaList.join() === 'offer.txt' &&
      Array.isArray(betaList) &&
      betaList.join() === 'budget.txt' &&
      Array.isArray(libraryList) &&
      !libraryList.includes('offer.txt') &&
      !libraryList.includes('budget.txt') &&
      (typeof outsiderList === 'number' || outsiderList.length === 0),
    `alpha=${JSON.stringify(alphaList)}, beta=${JSON.stringify(betaList)}, library rows=${libraryDocs.length} (want 0), library list has them=${Array.isArray(libraryList) && (libraryList.includes('offer.txt') || libraryList.includes('budget.txt'))}, outsider sees=${JSON.stringify(outsiderList)}`,
  );

  // ---------------------- 3b. the same NAS reached under another address
  // The member connects the NAS again by its other name. The base folder has
  // an id of its own, so the keys hold no address: the pass finds the same
  // projects and makes none, and each sync goes on through the new address
  // with the documents it has. Run only where `localhost` reaches this very
  // backend, which a machine that resolves it to another family may not.
  const otherAddress = remoteBase.replace(new URL(base).hostname, 'localhost');
  const otherReachable = await fetch(`${otherAddress}/`, {
    method: 'OPTIONS',
    headers: { authorization: `Basic ${basic}` },
  }).then(
    (response) => response.status < 500,
    () => false,
  );
  if (otherAddress !== remoteBase && otherReachable) {
    const projectsAtFirst = await projectsOf(owner.orgId);
    const documentsAtFirst = await mirrorStates(owner.orgId, alpha?.id ?? null);
    const connectedElsewhere = await connect(
      owner.orgId,
      mia.cookie,
      otherAddress,
    );
    const atOtherAddress = await fire(owner.orgId, automation);
    const alphaSync = (await configsOf(owner.orgId)).find(
      (config) => config.projectId === alpha?.id,
    );
    if (alphaSync !== undefined) await runSync(owner.orgId, alphaSync.id);
    const alphaSyncAfter = (await configsOf(owner.orgId)).find(
      (config) => config.projectId === alpha?.id,
    );
    const projectsAtOther = await projectsOf(owner.orgId);
    const documentsAtOther = await mirrorStates(owner.orgId, alpha?.id ?? null);
    const connectedBack = await connect(owner.orgId, mia.cookie);
    record(
      'folder projects: the same NAS connected under another address keeps its projects — the pass finds them by key and makes none, and each sync goes on with the documents it has',
      connectedElsewhere &&
        atOtherAddress.status === 'success' &&
        atOtherAddress.pass?.created === 0 &&
        atOtherAddress.pass.failed === 0 &&
        JSON.stringify(projectsAtOther) === JSON.stringify(projectsAtFirst) &&
        alphaSyncAfter?.lastSyncStatus === 'success' &&
        documentsAtOther.states.join() === documentsAtFirst.states.join() &&
        connectedBack,
      `connected as ${otherAddress.replace(/\/dav\/.*/, '')}=${connectedElsewhere}, ${describePass(atOtherAddress)}, projects unchanged=${JSON.stringify(projectsAtOther) === JSON.stringify(projectsAtFirst)}, Alpha's sync says ${alphaSyncAfter?.lastSyncStatus ?? 'none'} (want success), its documents the same=${documentsAtOther.states.join() === documentsAtFirst.states.join()}, connected back=${connectedBack}`,
    );
  }

  // ------------------------------------------ 4. a rename on the NAS
  const alphaBefore = await mirrorStates(owner.orgId, alpha?.id ?? null);
  const alphaIdBefore = idOf('Alpha');
  const moved = (
    await dav('/Clients/Alpha', {
      method: 'MOVE',
      destination: '/Clients/Alpha Renamed',
    })
  ).status;
  const renamedListing = await served();
  // The sync runs first, before the pass has written the folder's new name
  // into it: the place it last saw the folder is stale, so the engine finds
  // the folder by the id the server gives it, and the documents stay as they
  // are — the same ids, the same blobs, no older version of a file.
  const alphaConfig = (await configsOf(owner.orgId)).find(
    (config) => config.projectId === alpha?.id,
  );
  if (alphaConfig !== undefined) await runSync(owner.orgId, alphaConfig.id);
  const alphaConfigAfter = (await configsOf(owner.orgId)).find(
    (config) => config.projectId === alpha?.id,
  );
  const alphaAfterSync = await mirrorStates(owner.orgId, alpha?.id ?? null);
  const renamed = await fire(owner.orgId, automation);
  const afterRename = await projectsOf(owner.orgId);
  const alphaAfter = afterRename.find((project) => project.id === alpha?.id);
  record(
    'folder projects: a folder renamed on the NAS renames its project — the same project, its new name, no second one',
    moved < 300 &&
      renamedListing.folders.some(
        (folder) =>
          folder.name === 'Alpha Renamed' && folder.remoteId === alphaIdBefore,
      ) &&
      renamed.status === 'success' &&
      alphaAfter?.name === 'Alpha Renamed' &&
      alphaAfter.key === alpha?.key &&
      afterRename.length === 2 &&
      renamed.pass?.renamed === 1 &&
      renamed.pass.failed === 0,
    `MOVE → ${moved}, the NAS gives the folder the id it had=${renamedListing.folders.some((folder) => folder.remoteId === alphaIdBefore)}, ${describePass(renamed)}, project ${alphaAfter?.name ?? 'missing'} (want Alpha Renamed), same key=${alphaAfter?.key === alpha?.key}, projects=${afterRename.length}/2`,
  );
  record(
    'folder projects: the sync follows a renamed folder by its id before the pass has said so — the same documents under the same ids and blobs, nothing read twice, the run succeeds',
    alphaBefore.states.length > 0 &&
      alphaConfigAfter?.lastSyncStatus === 'success' &&
      alphaAfterSync.states.join() === alphaBefore.states.join() &&
      alphaAfterSync.history === 0 &&
      alphaBefore.history === 0,
    `a sync that finds its renamed root by the folder's id: it says ${alphaConfigAfter?.lastSyncStatus ?? 'none'} (want success), documents ${alphaBefore.states.length} → ${alphaAfterSync.states.length}, each the same id and blob=${alphaAfterSync.states.join() === alphaBefore.states.join()}, older versions of files ${alphaBefore.history} → ${alphaAfterSync.history} (want 0)`,
  );

  // ------------------------------------ 5. a folder that is gone, then none
  const deleted = (await dav('/Clients/Beta', { method: 'DELETE' })).status;
  const auditBeforeGone = await auditCount(owner.orgId);
  const left = await fire(owner.orgId, automation);
  const afterLeave = await projectsOf(owner.orgId);
  const betaLeft = afterLeave.find((project) => project.id === beta?.id);
  const auditAfterLeave = await auditCount(owner.orgId);
  // Through the trigger's own save, by the admin who set the pass up: an input
  // changed any other way is not the one a person vouched for, and lends nothing.
  await bindTrigger(lena.cookie, {
    ...(await inputOf()),
    onFolderGone: 'archive',
  });
  const archived = await fire(owner.orgId, automation);
  const afterArchive = await projectsOf(owner.orgId);
  const betaArchived = afterArchive.find((project) => project.id === beta?.id);
  const again = await fire(owner.orgId, automation);
  record(
    'folder projects: a folder gone from the NAS is reported and left; archiving is asked for, then done, once; no project is ever deleted',
    deleted < 300 &&
      left.status === 'success' &&
      left.pass?.gone === 1 &&
      betaLeft?.archivedAt === null &&
      betaLeft.name === 'Beta' &&
      auditAfterLeave === auditBeforeGone &&
      archived.pass?.gone === 1 &&
      betaArchived?.archivedAt !== null &&
      afterArchive.length === 2 &&
      again.pass?.gone === 0,
    `DELETE → ${deleted}; leave: ${describePass(left)}, project archived=${betaLeft?.archivedAt !== null} (want false), audit rows ${auditBeforeGone} → ${auditAfterLeave} (want equal); archive: ${describePass(archived)}, project archived=${betaArchived?.archivedAt !== null}; again: gone ${again.pass?.gone ?? 'n/a'} (want 0), projects=${afterArchive.length}/2`,
  );

  // An empty base folder reads like a share that is away: nothing is
  // archived on it. A base folder that cannot be read fails the run.
  const alphaGone = (await dav('/Clients/Alpha Renamed', { method: 'DELETE' }))
    .status;
  const empty = await fire(owner.orgId, automation);
  const afterEmpty = await projectsOf(owner.orgId);
  const alphaKept = afterEmpty.find((project) => project.id === alpha?.id);
  const away = (
    await dav('/Clients', {
      method: 'MOVE',
      destination: '/Clients away',
    })
  ).status;
  const unreadable = await fire(owner.orgId, automation);
  const afterUnreadable = await projectsOf(owner.orgId);
  const back = (
    await dav('/Clients away', {
      method: 'MOVE',
      destination: '/Clients',
    })
  ).status;
  record(
    'folder projects: an empty base folder and one that cannot be read archive and remove nothing, whatever the step is told to do with a gone folder',
    alphaGone < 300 &&
      empty.status === 'success' &&
      empty.pass?.gone === 0 &&
      empty.pass.folders.length === 0 &&
      alphaKept?.archivedAt === null &&
      away < 300 &&
      unreadable.status !== 'success' &&
      unreadable.failure.includes('FOLDER_PROJECTS_LISTING_FAILED') &&
      afterUnreadable.length === 2 &&
      afterUnreadable.find((project) => project.id === alpha?.id)
        ?.archivedAt === null &&
      back < 300,
    `empty: ${describePass(empty)}, Alpha archived=${alphaKept?.archivedAt !== null} (want false); unreadable: ${describePass(unreadable)}, names the listing failure=${unreadable.failure.includes('FOLDER_PROJECTS_LISTING_FAILED')}, projects=${afterUnreadable.length}/2, none archived=${afterUnreadable.find((project) => project.id === alpha?.id)?.archivedAt === null}; MOVE away/back → ${away}/${back}`,
  );

  // ------------------------- 6. a password the server refuses, a member
  //                           who disconnected: said in words, nothing made
  const gamma = [
    await mkcol('/Clients/Gamma'),
    await put('/Clients/Gamma/plan.txt', 'gamma'),
  ];
  const projectCount = async (orgId: string) =>
    (await projectsOf(orgId)).length;
  const countBeforeRefusal = await projectCount(owner.orgId);
  await sql`
    UPDATE app.webdav_app_passwords SET revoked_at_ms = ${Date.now()}
    WHERE org_id = ${remote.orgId} AND revoked_at_ms IS NULL
  `;
  const refused = await fire(owner.orgId, automation);
  const grantAfterRefusal = await grantStatus(owner.orgId, mia.userId);
  const countAfterRefusal = await projectCount(owner.orgId);
  await sql`
    UPDATE app.webdav_app_passwords SET revoked_at_ms = NULL
    WHERE org_id = ${remote.orgId}
  `;
  record(
    'folder projects: a password the NAS refuses fails the run in words, asks the member to connect again, and makes and renames nothing',
    gamma.join() === '201,201' &&
      refused.status !== 'success' &&
      refused.failure.includes('FOLDER_PROJECTS_NO_CONNECTION') &&
      grantAfterRefusal === 'needs-reauth' &&
      countAfterRefusal === countBeforeRefusal,
    `${describePass(refused)}, names the connection=${refused.failure.includes('FOLDER_PROJECTS_NO_CONNECTION')}, the member's connection is ${grantAfterRefusal} (want needs-reauth), projects ${countBeforeRefusal} → ${countAfterRefusal} (want equal)`,
  );
  const reconnected = await connect(owner.orgId, mia.cookie);
  await api(mia.cookie, owner.orgId, 'DELETE', '/webdav-source/connection');
  const disconnected = await fire(owner.orgId, automation);
  const failuresAfterWaiting = (
    await sql<{ n: number }[]>`
      SELECT consecutive_failures AS n FROM app.automation_triggers
      WHERE org_id = ${owner.orgId} AND name = ${automation}
    `
  )[0]?.n;
  const countAfterDisconnect = await projectCount(owner.orgId);
  const reconnectedAgain = await connect(owner.orgId, mia.cookie);
  record(
    'folder projects: a member who disconnected leaves the step waiting — it succeeds, says what it waits for, makes nothing and counts no failure',
    reconnected &&
      disconnected.status === 'success' &&
      disconnected.pass?.configured === false &&
      (disconnected.pass.note ?? '').includes('WebDAV server') &&
      disconnected.pass.created === 0 &&
      countAfterDisconnect === countBeforeRefusal &&
      failuresAfterWaiting === 0 &&
      reconnectedAgain,
    `${describePass(disconnected)}, note="${disconnected.pass?.note ?? ''}", projects ${countBeforeRefusal} → ${countAfterDisconnect} (want equal), the schedule's failure streak=${String(failuresAfterWaiting)} (want 0)`,
  );

  // ----------------------- 7. a person's own connection is theirs to lend
  const asNoah = (name: string) => instantiate(noah.cookie, name, false);
  const noahNamesMia = await asNoah(`${automation}-by-noah`);
  const noahRefusal = refusalOf(noahNamesMia.body);
  const savedByRefusal = Number(
    (
      await sql<{ n: string }[]>`
        SELECT count(*)::text AS n FROM app.automations
        WHERE org_id = ${owner.orgId} AND name = ${`${automation}-by-noah`}
      `
    )[0]?.n ?? '0',
  );
  const noahNamesHimself = await api(
    noah.cookie,
    owner.orgId,
    'POST',
    '/automation-templates/folder-projects/sync-projects/instantiate',
    {
      name: `${automation}-own`,
      displayName: 'Projects from folders, his own (itest)',
      answers: { ...answers, member: noah.userId, teamIds: [] },
    },
  );
  record(
    'folder projects: a developer who names another member at the template is refused against that question and saves nothing; naming himself, or an admin naming anyone, is taken',
    created.status === 201 &&
      noahNamesMia.status === 400 &&
      noahRefusal.data?.fields?.some(
        (field) => field.field === 'member' && field.code === 'not_allowed',
      ) === true &&
      savedByRefusal === 0 &&
      noahNamesHimself.status === 201,
    `admin names Mia → ${created.status}, developer names Mia → ${noahNamesMia.status} (${noahRefusal.data?.fields?.map((field) => `${field.field}:${field.code}`).join(',') ?? 'no fields'}), versions saved by the refusal=${savedByRefusal} (want 0), developer names himself → ${noahNamesHimself.status}`,
  );

  const current = await inputOf();
  const noahChangesMember = await bindTrigger(noah.cookie, {
    ...current,
    member: lena.userId,
  });
  const afterRefusedBind = await inputOf();
  // What the member's connection reads is the admin's word too: the developer
  // cannot point it at the root of the server, nor at other teams.
  const noahChangesFolder = await bindTrigger(noah.cookie, {
    ...current,
    baseFolder: '/',
  });
  const afterRefusedFolder = await inputOf();
  const noahChangesTeams = await bindTrigger(noah.cookie, {
    ...current,
    teamIds: [],
  });
  const afterRefusedTeams = await inputOf();
  // A save that leaves the input as it is changes nothing for anyone.
  const noahSavesItAsItIs = await bindTrigger(noah.cookie, current);
  const lenaChangesMember = await bindTrigger(lena.cookie, {
    ...current,
    member: noah.userId,
  });
  const afterAdminBind = await inputOf();
  await bindTrigger(lena.cookie, { ...current, member: mia.userId });
  record(
    'folder projects: the trigger’s save refuses a developer who names another member or changes what the member’s connection reads, takes a save that leaves the input alone, and takes an admin naming anyone',
    noahChangesMember.status === 400 &&
      refusalOf(noahChangesMember.body).error ===
        'AUTOMATION_TRIGGER_INVALID' &&
      afterRefusedBind.member === mia.userId &&
      noahChangesFolder.status === 400 &&
      refusalOf(noahChangesFolder.body).error ===
        'AUTOMATION_TRIGGER_INVALID' &&
      afterRefusedFolder.baseFolder === current.baseFolder &&
      noahChangesTeams.status === 400 &&
      JSON.stringify(afterRefusedTeams.teamIds) ===
        JSON.stringify(current.teamIds) &&
      noahSavesItAsItIs.status === 200 &&
      lenaChangesMember.status === 200 &&
      afterAdminBind.member === noah.userId,
    `developer names the admin → ${noahChangesMember.status} (${refusalOf(noahChangesMember.body).error ?? 'no code'}), the member stays ${afterRefusedBind.member === mia.userId ? 'Mia' : 'changed'}; developer points it at the root → ${noahChangesFolder.status}, the folder stays ${String(afterRefusedFolder.baseFolder)}; developer drops the teams → ${noahChangesTeams.status}; developer saves it as it is → ${noahSavesItAsItIs.status}; admin names the developer → ${lenaChangesMember.status}, now ${afterAdminBind.member === noah.userId ? 'the developer' : 'unchanged'}`,
  );

  // Run time: a developer saves a new version of the admin's automation, and
  // the next run does not open Mia's connection; the admin's next version does.
  const document = z.looseObject({ name: z.string() }).parse(
    (
      await sql<{ document: unknown }[]>`
          SELECT document FROM app.automations
          WHERE org_id = ${owner.orgId} AND name = ${automation}
            AND version = 1
        `
    )[0]?.document,
  );
  const saveVersion = async (cookie: string, note: string) => {
    const saved = z
      .looseObject({ version: z.number().optional() })
      .parse(
        (
          await api(
            cookie,
            owner.orgId,
            'POST',
            `/automations/${automation}/save`,
            { document: { ...document, description: note } },
          )
        ).body ?? {},
      );
    if (saved.version !== undefined) {
      await api(
        cookie,
        owner.orgId,
        'POST',
        `/automations/${automation}/deploy`,
        { version: saved.version },
      );
    }
    return saved.version ?? null;
  };
  const countBeforeNoah = await projectCount(owner.orgId);
  const noahVersion = await saveVersion(
    noah.cookie,
    'Edited by the developer.',
  );
  const byNoah = await fire(owner.orgId, automation);
  const countAfterNoah = await projectCount(owner.orgId);
  const lenaVersion = await saveVersion(
    lena.cookie,
    'Saved again by the admin.',
  );
  const byLena = await fire(owner.orgId, automation);
  const countAfterLena = await projectCount(owner.orgId);
  record(
    'folder projects: a run of a version a developer saved does not open another member’s connection and makes nothing; the admin’s next version does, and makes the folder’s project',
    noahVersion !== null &&
      byNoah.status !== 'success' &&
      byNoah.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS') &&
      countAfterNoah === countBeforeNoah &&
      lenaVersion !== null &&
      byLena.status === 'success' &&
      byLena.pass?.created === 1 &&
      countAfterLena === countBeforeNoah + 1,
    `developer's version ${String(noahVersion)}: ${describePass(byNoah)}, names the rule=${byNoah.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS')}, projects ${countBeforeNoah} → ${countAfterNoah} (want equal); admin's version ${String(lenaVersion)}: ${describePass(byLena)}, projects → ${countAfterLena} (want ${countBeforeNoah + 1})`,
  );

  // The order of a save and a deploy decides nothing. Noah saves a version
  // without the step and puts it live, so that no live version has one and the
  // trigger's save asks nothing, names Ivy in the trigger, and puts Lena's
  // first version live again. Its author vouches for Ivy; the one who named
  // her does not, and the run says so before Ivy's connection is opened.
  const ivyConnected = await connect(owner.orgId, ivy.cookie);
  const orderName = `${automation}-order`;
  const orderMade = await instantiate(lena.cookie, orderName, false);
  const orderFirst = z
    .record(z.string(), z.unknown())
    .catch({})
    .parse(
      (
        await sql<{ document: unknown }[]>`
          SELECT document FROM app.automations
          WHERE org_id = ${owner.orgId} AND name = ${orderName} AND version = 1
        `
      )[0]?.document,
    );
  const saveDocument = async (
    cookie: string,
    name: string,
    candidate: Record<string, unknown>,
  ): Promise<number | null> =>
    z.looseObject({ version: z.number().optional() }).parse(
      (
        await api(cookie, owner.orgId, 'POST', `/automations/${name}/save`, {
          document: candidate,
        })
      ).body ?? {},
    ).version ?? null;
  const putLive = async (
    cookie: string,
    name: string,
    version: number,
  ): Promise<number> =>
    (
      await api(cookie, owner.orgId, 'POST', `/automations/${name}/deploy`, {
        version,
      })
    ).status;
  const withoutTheStep = {
    ...orderFirst,
    description:
      'Saved by the developer, with no step that opens a connection.',
    nodes: [
      {
        id: 'sync',
        type: 'transform',
        input: {},
        code: 'return { configured: false };',
      },
    ],
    tests: [],
  };
  const orderInput = await inputOf(orderName);
  const orderStepless = await saveDocument(
    noah.cookie,
    orderName,
    withoutTheStep,
  );
  const orderStepLive =
    orderStepless === null
      ? 0
      : await putLive(noah.cookie, orderName, orderStepless);
  const noahNamesIvy = await bindTrigger(
    noah.cookie,
    { ...orderInput, member: ivy.userId },
    orderName,
  );
  const orderFirstLive = await putLive(noah.cookie, orderName, 1);
  const countBeforeOrder = await projectCount(owner.orgId);
  const byOrder = await fire(owner.orgId, orderName);
  const countAfterOrder = await projectCount(owner.orgId);
  record(
    'folder projects: a developer who names another member while no live version has the step, then puts the admin’s version live again, does not open that member’s connection',
    ivyConnected &&
      orderMade.status === 201 &&
      orderStepless !== null &&
      orderStepLive < 300 &&
      noahNamesIvy.status === 200 &&
      orderFirstLive < 300 &&
      byOrder.status !== 'success' &&
      byOrder.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS') &&
      countAfterOrder === countBeforeOrder,
    `Ivy connected=${ivyConnected}, admin's automation → ${orderMade.status}; developer's step-less version ${String(orderStepless)} live → ${orderStepLive}, names Ivy → ${noahNamesIvy.status} (taken, no live version has the step), puts version 1 live → ${orderFirstLive}; the run: ${describePass(byOrder)}, names the rule=${byOrder.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS')}, projects ${countBeforeOrder} → ${countAfterOrder} (want equal)`,
  );
  // Whoever names the member answers for them: the admin names Mia again, and
  // the same version runs.
  const lenaNamesMia = await bindTrigger(
    lena.cookie,
    { ...orderInput, member: mia.userId },
    orderName,
  );
  const afterNamedAgain = await fire(owner.orgId, orderName);
  record(
    'folder projects: the admin who names the member again makes the same version lend that member’s connection again',
    lenaNamesMia.status === 200 &&
      afterNamedAgain.status === 'success' &&
      afterNamedAgain.pass?.configured === true &&
      afterNamedAgain.pass.failed === 0 &&
      (await projectCount(owner.orgId)) === countBeforeOrder,
    `admin names Mia → ${lenaNamesMia.status}; ${describePass(afterNamedAgain)}, projects ${countBeforeOrder} → ${await projectCount(owner.orgId)} (want equal: Mia's projects are the ones there already)`,
  );

  // A write that kept no namer, as the previous image's would, changes the
  // stored input alone: the input a run then holds is not the one the admin
  // vouched for, and lends nothing until she saves the input she means.
  await sql`
    UPDATE app.automation_triggers
    SET run_input = jsonb_set(run_input, '{baseFolder}', '"/"')
    WHERE org_id = ${owner.orgId} AND name = ${orderName}
  `;
  const countBeforeStale = await projectCount(owner.orgId);
  const stale = await fire(owner.orgId, orderName);
  const countAfterStale = await projectCount(owner.orgId);
  const lenaRestores = await bindTrigger(
    lena.cookie,
    { ...orderInput, member: mia.userId },
    orderName,
  );
  const afterRestored = await fire(owner.orgId, orderName);
  record(
    'folder projects: an input a write changed without its namer lends nothing, and the admin’s save of the input she means makes the pass run again',
    stale.status !== 'success' &&
      stale.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS') &&
      countAfterStale === countBeforeStale &&
      lenaRestores.status === 200 &&
      afterRestored.status === 'success' &&
      afterRestored.pass?.failed === 0 &&
      (await projectCount(owner.orgId)) === countBeforeStale,
    `the stored folder changed under the namer: ${describePass(stale)}, names the rule=${stale.failure.includes('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS')}, projects ${countBeforeStale} → ${countAfterStale} (want equal); the admin saves the input again → ${lenaRestores.status}, then ${describePass(afterRestored)}`,
  );

  // ------------- 8. a sync that holds the base folder stops the whole run,
  //                  one that holds a folder only that folder's project
  const epsilon = [
    await mkcol('/Clients/Epsilon'),
    await put('/Clients/Epsilon/notes.txt', 'epsilon'),
  ];
  const countBeforeHeld = await projectCount(owner.orgId);
  /** A sync of the organization on `path` that the pass has to meet: the
   * library's, which runs (and so holds), or, with a project, another
   * project's, which holds stopped or not. `address` makes it a library sync
   * made for another address of the server. */
  const holdFolder = async (
    path: string,
    options: { projectId?: string; address?: string; userId?: string } = {},
  ): Promise<string> => {
    const projectId = options.projectId ?? null;
    const inserted = await sql<{ id: string }[]>`
      INSERT INTO app.webdav_sync_configs (
        org_id, user_id, item_type, item_id, item_name, item_path,
        target_bucket, status, created_at_ms, updated_at_ms, project_id
      ) VALUES (
        ${owner.orgId}, ${options.userId ?? lena.userId}, 'folder',
        ${webdavItemId(options.address ?? baseUrl, path)}, 'held',
        ${projectId === null ? 'held' : null}, 'documents',
        ${projectId === null ? 'active' : 'inactive'}, ${Date.now()},
        ${Date.now()}, ${projectId}
      )
      RETURNING id
    `;
    return inserted[0]?.id ?? '';
  };
  /** What "Stop syncing" does to a library sync: the sync is set inactive, and
   * nothing else is written. */
  const stopSync = (id: string) =>
    sql`
      UPDATE app.webdav_sync_configs
      SET status = 'inactive', updated_at_ms = ${Date.now()}
      WHERE id = ${id}
    `;
  const dropSync = (id: string) =>
    sql`DELETE FROM app.webdav_sync_configs WHERE id = ${id}`;

  const baseHolder = await holdFolder('/Clients');
  const heldBase = await fire(owner.orgId, automation);
  const countAfterHeldBase = await projectCount(owner.orgId);
  // Stopping the library's sync is all it takes: it holds nothing any more.
  await stopSync(baseHolder);
  const freed = await fire(owner.orgId, automation);
  await dropSync(baseHolder);
  const countAfterFreed = await projectCount(owner.orgId);
  const rootHolder = await holdFolder('/');
  const heldRoot = await fire(owner.orgId, automation);
  await dropSync(rootHolder);
  // The sync of another project holds the base folder just the same, and
  // keeps holding it stopped: a project's folder is the project's alone.
  const holder = await sql.begin((tx) =>
    createProject(
      tx,
      {
        organizationId: owner.orgId,
        userId: owner.userId,
        role: 'owner',
        teamIds: [],
      },
      { name: `Holder ${suffix}`, deriveKeyOnCollision: true },
    ),
  );
  const projectHolder = await holdFolder('/Clients', { projectId: holder });
  const heldByProject = await fire(owner.orgId, automation);
  await dropSync(projectHolder);
  const countAfterHeld = await projectCount(owner.orgId);
  record(
    'folder projects: a sync of the base folder, or of a folder above it, the library’s or another project’s, stops the whole run before a project is made, in the sync’s own sentence; stopping the library’s sync lets the next run go on, and a project’s sync holds the folder stopped or not',
    epsilon.join() === '201,201' &&
      heldBase.status !== 'success' &&
      heldBase.failure.includes('FOLDER_PROJECTS_BASE_FOLDER_SYNCED') &&
      countAfterHeldBase === countBeforeHeld &&
      freed.status === 'success' &&
      freed.pass?.created === 1 &&
      countAfterFreed === countBeforeHeld + 1 &&
      heldRoot.status !== 'success' &&
      heldRoot.failure.includes('FOLDER_PROJECTS_BASE_FOLDER_SYNCED') &&
      heldByProject.status !== 'success' &&
      heldByProject.failure.includes('FOLDER_PROJECTS_BASE_FOLDER_SYNCED') &&
      countAfterHeld === countBeforeHeld + 1,
    `library sync of /Clients: ${describePass(heldBase)}, projects ${countBeforeHeld} → ${countAfterHeldBase} (want equal); once it is stopped: ${describePass(freed)}, projects → ${countAfterFreed} (want ${countBeforeHeld + 1}); library sync of /: ${describePass(heldRoot)}; another project's stopped sync of /Clients: ${describePass(heldByProject)}; projects at the end ${countAfterHeld} (want ${countBeforeHeld + 1})`,
  );

  // A library sync the member made for another address of the same server
  // holds the base folder just as one for this address does, until it is
  // stopped: it fails now, and mirrors the whole tree into the library the
  // moment that address is connected again.
  const oldAddressHolder = await holdFolder('/Clients', {
    address: 'https://old-nas.example/dav',
    userId: mia.userId,
  });
  const heldByOldAddress = await fire(owner.orgId, automation);
  const countAfterOldAddress = await projectCount(owner.orgId);
  await stopSync(oldAddressHolder);
  const afterOldAddressStopped = await fire(owner.orgId, automation);
  await dropSync(oldAddressHolder);
  record(
    'folder projects: the member’s own library sync made for another address of the server holds the base folder until it is stopped',
    heldByOldAddress.status !== 'success' &&
      heldByOldAddress.failure.includes('FOLDER_PROJECTS_BASE_FOLDER_SYNCED') &&
      countAfterOldAddress === countBeforeHeld + 1 &&
      afterOldAddressStopped.status === 'success' &&
      afterOldAddressStopped.pass?.created === 0 &&
      afterOldAddressStopped.pass.failed === 0,
    `held: ${describePass(heldByOldAddress)}, projects ${countBeforeHeld + 1} → ${countAfterOldAddress} (want equal); once it is stopped: ${describePass(afterOldAddressStopped)}`,
  );

  // A sync that holds one folder, not the base folder, fails that folder alone
  // and makes no project for it: its sync would be refused, and the project
  // would stay without its files. The others go on, and the syncs of the
  // projects below the base folder do not stop the pass.
  const zeta = [
    await mkcol('/Clients/Zeta'),
    await put('/Clients/Zeta/plan.txt', 'zeta'),
  ];
  const countBeforeZeta = await projectCount(owner.orgId);
  const zetaHolder = await holdFolder('/Clients/Zeta');
  const heldFolder = await fire(owner.orgId, automation);
  const zetaRow = heldFolder.pass?.folders.find((row) => row.name === 'Zeta');
  const afterHeldFolder = await projectsOf(owner.orgId);
  await stopSync(zetaHolder);
  const released = await fire(owner.orgId, automation);
  await dropSync(zetaHolder);
  record(
    'folder projects: a folder a sync holds fails alone in the sync’s own sentence and gets no project, while the others go on; once the sync is stopped the next run makes it',
    zeta.join() === '201,201' &&
      heldFolder.status === 'success' &&
      heldFolder.pass?.created === 0 &&
      heldFolder.pass.failed === 1 &&
      zetaRow?.action === 'failed' &&
      zetaRow.projectId === null &&
      (zetaRow.error ?? '').includes('already synced') &&
      afterHeldFolder.length === countBeforeZeta &&
      !afterHeldFolder.some((project) => project.name === 'Zeta') &&
      released.status === 'success' &&
      released.pass?.created === 1 &&
      (await projectCount(owner.orgId)) === countBeforeZeta + 1,
    `held: ${describePass(heldFolder)}, Zeta row ${zetaRow?.action ?? 'missing'} (want failed) with project ${String(zetaRow?.projectId ?? null)} (want null), says synced=${(zetaRow?.error ?? '').includes('already synced')}, projects ${countBeforeZeta} → ${afterHeldFolder.length} (want equal); once stopped: ${describePass(released)}`,
  );

  // ------------- 9. another organization reads the same folders, the same
  //                  member, and makes projects of its own
  const other = await signUpOrgOwner(base, `fp-other-${suffix}`);
  await addMember(other.orgId, mia.userId, 'editor');
  const otherConnected = await connect(other.orgId, mia.cookie);
  const otherAutomation = `fp-other-${suffix}`;
  const otherCreated = await api(
    other.cookie,
    other.orgId,
    'POST',
    '/automation-templates/folder-projects/sync-projects/instantiate',
    {
      name: otherAutomation,
      displayName: 'Projects from folders, other organization (itest)',
      answers: {
        member: mia.userId,
        baseFolder: '/Clients',
        teamIds: [],
        onFolderGone: 'leave',
      },
      start: true,
    },
  );
  const firstSnapshot = await projectsOf(owner.orgId);
  const firstConfigs = await configsOf(owner.orgId);
  const otherRun = await fire(other.orgId, otherAutomation);
  const otherProjects = await projectsOf(other.orgId);
  const otherConfigs = await configsOf(other.orgId);
  const firstAfter = await projectsOf(owner.orgId);
  const firstConfigsAfter = await configsOf(owner.orgId);
  const sharedKeys = otherProjects.filter((project) =>
    firstAfter.some((own) => own.key === project.key),
  );
  const ownIds = new Set(firstAfter.map((project) => project.id));
  record(
    'folder projects: another organization with the same member and the same folder ids makes projects of its own with the same keys, and never touches the first one’s projects or syncs',
    otherConnected &&
      otherCreated.status === 201 &&
      otherRun.status === 'success' &&
      (otherRun.pass?.created ?? 0) >= 2 &&
      sharedKeys.length >= 1 &&
      otherProjects.every((project) => !ownIds.has(project.id)) &&
      JSON.stringify(firstAfter) === JSON.stringify(firstSnapshot) &&
      firstConfigsAfter.map((config) => config.id).join() ===
        firstConfigs.map((config) => config.id).join() &&
      otherConfigs.every((config) =>
        otherProjects.some((project) => project.id === config.projectId),
      ) &&
      otherConfigs.length === otherProjects.length,
    `connected=${otherConnected}, template → ${otherCreated.status}, ${describePass(otherRun)}, keys shared with the first organization=${sharedKeys.length}, shared project ids=${otherProjects.filter((project) => ownIds.has(project.id)).length} (want 0), first organization's projects unchanged=${JSON.stringify(firstAfter) === JSON.stringify(firstSnapshot)}, its syncs ${firstConfigs.length} → ${firstConfigsAfter.length} (want equal), the other's syncs=${otherConfigs.length} for ${otherProjects.length} projects`,
  );

  // ------------- 10. a refused password renames nothing, and the rename it
  //                   held back arrives with the password
  const nameList = async (): Promise<string[]> =>
    (await projectsOf(owner.orgId))
      .map((project) => `${project.id}:${project.name}`)
      .sort(byText);
  const epsilonProject = (await projectsOf(owner.orgId)).find(
    (project) => project.name === 'Epsilon',
  );
  const renamedOnNas = (
    await dav('/Clients/Epsilon', {
      method: 'MOVE',
      destination: '/Clients/Epsilon Renamed',
    })
  ).status;
  const namesBeforeRefusal = await nameList();
  await sql`
    UPDATE app.webdav_app_passwords SET revoked_at_ms = ${Date.now()}
    WHERE org_id = ${remote.orgId} AND revoked_at_ms IS NULL
  `;
  const refusedAgain = await fire(owner.orgId, automation);
  const namesAfterRefusal = await nameList();
  await sql`
    UPDATE app.webdav_app_passwords SET revoked_at_ms = NULL
    WHERE org_id = ${remote.orgId}
  `;
  const connectedForRename = await connect(owner.orgId, mia.cookie);
  const arrived = await fire(owner.orgId, automation);
  const epsilonNow = (await projectsOf(owner.orgId)).find(
    (project) => project.id === epsilonProject?.id,
  );
  record(
    'folder projects: a password the NAS refuses renames nothing — a folder renamed on the NAS keeps its old project name until the password is back, and then the project follows',
    epsilonProject !== undefined &&
      renamedOnNas < 300 &&
      refusedAgain.status !== 'success' &&
      refusedAgain.failure.includes('FOLDER_PROJECTS_NO_CONNECTION') &&
      namesAfterRefusal.join() === namesBeforeRefusal.join() &&
      connectedForRename &&
      arrived.status === 'success' &&
      epsilonNow?.name === 'Epsilon Renamed',
    `MOVE on the NAS → ${renamedOnNas}; refused: ${describePass(refusedAgain)}, names the connection=${refusedAgain.failure.includes('FOLDER_PROJECTS_NO_CONNECTION')}, project names unchanged=${namesAfterRefusal.join() === namesBeforeRefusal.join()}; reconnected=${connectedForRename}, then ${describePass(arrived)}, the project is now ${epsilonNow?.name ?? 'missing'} (want Epsilon Renamed)`,
  );

  // ------------- 10b. a folder made again under the name of a deleted one, and
  //                    an archived project
  // A folder deleted and made again under its name is another folder: the
  // server gives it another id, the sync of the old project does not hold it,
  // and the pass makes it a project and a sync of its own and reports the old
  // project gone (archived, as the pass is told to since step 5).
  const thetaMade = [
    await mkcol('/Clients/Theta'),
    await put('/Clients/Theta/first.txt', 'one'),
  ];
  const thetaFirst = await fire(owner.orgId, automation);
  const thetaOld = (await projectsOf(owner.orgId)).find(
    (project) => project.name === 'Theta',
  );
  const thetaDeleted = (await dav('/Clients/Theta', { method: 'DELETE' }))
    .status;
  const thetaAgain = [
    await mkcol('/Clients/Theta'),
    await put('/Clients/Theta/second.txt', 'two'),
  ];
  const configsBeforeTheta = (await configsOf(owner.orgId)).length;
  const thetaSecond = await fire(owner.orgId, automation);
  const thetas = (await projectsOf(owner.orgId)).filter(
    (project) => project.name === 'Theta',
  );
  const thetaNew = thetas.find((project) => project.id !== thetaOld?.id);
  const configsAfterTheta = await configsOf(owner.orgId);
  record(
    'folder projects: a folder made again under the name of a deleted one gets a project and a sync of its own, and the old project is reported gone — never taken for it',
    thetaMade.join() === '201,201' &&
      thetaFirst.status === 'success' &&
      thetaFirst.pass?.created === 1 &&
      thetaOld !== undefined &&
      thetaDeleted < 300 &&
      thetaAgain.join() === '201,201' &&
      thetaSecond.status === 'success' &&
      thetaSecond.pass?.created === 1 &&
      thetaSecond.pass.gone === 1 &&
      thetas.length === 2 &&
      thetaNew !== undefined &&
      thetaNew.key !== thetaOld.key &&
      thetaOld.archivedAt === null &&
      (await projectsOf(owner.orgId)).find(
        (project) => project.id === thetaOld.id,
      )?.archivedAt !== null &&
      configsAfterTheta.length === configsBeforeTheta + 1 &&
      configsAfterTheta.some((config) => config.projectId === thetaNew.id),
    `first: ${describePass(thetaFirst)}; DELETE → ${thetaDeleted}, made again → ${thetaAgain.join('/')}; second: ${describePass(thetaSecond)}, projects named Theta=${thetas.length} (want 2), a key of its own=${thetaNew !== undefined && thetaNew.key !== thetaOld?.key}, syncs ${configsBeforeTheta} → ${configsAfterTheta.length} (want +1)`,
  );
  // An archived project is neither renamed nor synced, whatever its folder
  // became: the pass skips it and says so.
  if (thetaNew !== undefined) {
    await sql`
      UPDATE app.projects SET archived_at_ms = ${Date.now()}
      WHERE id = ${thetaNew.id} AND org_id = ${owner.orgId}
    `;
  }
  const thetaMoved = (
    await dav('/Clients/Theta', {
      method: 'MOVE',
      destination: '/Clients/Theta Two',
    })
  ).status;
  const thetaSkipped = await fire(owner.orgId, automation);
  const thetaRow = thetaSkipped.pass?.folders.find(
    (row) => row.projectId === thetaNew?.id,
  );
  const thetaKept = (await projectsOf(owner.orgId)).find(
    (project) => project.id === thetaNew?.id,
  );
  record(
    'folder projects: an archived project is skipped — not renamed to its folder’s new name and given no sync — until a person restores it',
    thetaNew !== undefined &&
      thetaMoved < 300 &&
      thetaSkipped.status === 'success' &&
      thetaRow?.action === 'skipped' &&
      thetaSkipped.pass?.skipped === 1 &&
      thetaKept?.name === 'Theta' &&
      thetaKept.archivedAt !== null,
    `MOVE → ${thetaMoved}; ${describePass(thetaSkipped)}, the row says ${thetaRow?.action ?? 'missing'} (want skipped), the project is still ${thetaKept?.name ?? 'missing'} (want Theta) and archived=${thetaKept?.archivedAt !== null}`,
  );

  // ------------- 11. a listing the server cuts reaches the pass as cut
  // A folder the server holds more than a thousand entries of answers a cut
  // listing and says so; the real client, the real store and the platform
  // carry that on, and the pass reads nothing as gone from a cut. The store
  // is asked as the run of the first pass is, with no project made.
  const manyFolders = Array.from(
    { length: 1001 },
    (_, index) => `/Many/f${String(index).padStart(4, '0')}`,
  );
  const manyBase = await mkcol('/Many');
  const manyMade: number[] = [];
  for (let at = 0; at < manyFolders.length; at += 20) {
    manyMade.push(
      ...(await Promise.all(
        manyFolders.slice(at, at + 20).map((folder) => mkcol(folder)),
      )),
    );
  }
  const opened = await pgFolderProjectsStore(sql).forRun({
    organizationId: owner.orgId,
    runId: first.runId ?? '',
    writes: false,
  });
  const cut = opened.ok
    ? await opened.run.listFolders({
        member: mia.userId,
        baseFolder: '/Many',
      })
    : null;
  record(
    'folder projects: a listing the server cuts reaches the pass as cut, over the real client and store, so nothing could be read as gone from it',
    manyBase === 201 &&
      manyMade.every((status) => status === 201) &&
      cut !== null &&
      cut.ok &&
      cut.truncated &&
      cut.folders.length > 0 &&
      cut.folders.length <= 1000,
    `made ${manyMade.filter((status) => status === 201).length}/${manyFolders.length} folders under /Many; the store opened=${opened.ok}, listing ok=${cut?.ok ?? 'n/a'}, truncated=${cut?.ok === true ? cut.truncated : 'n/a'} (want true), folders=${cut?.ok === true ? cut.folders.length : 'n/a'} (want 1000, the server's cap)`,
  );
}
