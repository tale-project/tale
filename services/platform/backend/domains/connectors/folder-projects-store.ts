import { transactSerializable } from '@tale/shared/db/serializable';
import type { Sql } from 'postgres';

import type {
  FolderProject,
  FolderProjectArchived,
  FolderProjectBound,
  FolderProjectCreated,
  FolderProjectRenamed,
  FolderProjectsFolder,
  FolderProjectsListing,
  FolderProjectsMemberCheck,
  FolderProjectsRefusal,
  FolderProjectsRun,
  FolderProjectsSyncCheck,
  FolderProjectSynced,
  WorkflowFolderProjectsStore,
} from '../../../lib/connectors/natives/index.ts';
import { defineAbilityFor } from '../../../lib/permissions/ability.ts';
import { parseRunStarter } from '../../../lib/shared/run-starter.ts';
import { canonicalExternalKey } from '../../../lib/shared/utils/external-key.ts';
import { memberDisplayNames } from '../../auth/membership.ts';
import { checkProjectAccess } from '../../core/projects/access.ts';
import type { WebdavSession } from '../../core/webdav_source/client.ts';
import {
  normalizeRemotePath,
  parentPath as parentOfPath,
  WebdavSourceError,
} from '../../core/webdav_source/connection.ts';
import { authorizeActorRun } from '../automations/dispatch-store.ts';
import { connectionRefusalOf } from '../automations/member-connection.ts';
import { getRun, type RunRow } from '../automations/store.ts';
import {
  archiveProject,
  assertCanCreateProjects,
  createProject,
  getProjectAuthContext,
  ProjectError,
  updateProjectIdentity,
  type ProjectAuthContext,
} from '../projects/service.ts';
import { WEBDAV_RECONNECT_SENTENCE } from '../webdav_source/service.ts';
import {
  liveFolderProjectsPorts,
  type FolderProjectsPorts,
} from './folder-projects-ports.ts';

/**
 * The folder-projects natives over the platform's projects, their syncs and
 * the members' WebDAV connections — what `folder-projects.preview` and
 * `.sync` act through.
 *
 * A run is opened once per call, and with it who it acts as: the person who
 * started the run, with their rights, or — for a run a schedule or another
 * trigger started — the platform's own `system` owner, as the task natives
 * do. Every query and every write after it carries the organization the call
 * came from; a project id or key from another organization finds nothing.
 */

/** Whether `error` is the refusal of an actor the platform cannot name (the
 * person left, or never was a member). The class is private to its module,
 * so it is read by name, as the task store reads it. */
function isActorRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === 'ActorAuthError';
}

/** The unique index a Postgres 23505 names, or '' for any other error. */
function violatedIndex(error: unknown): string {
  if (error === null || typeof error !== 'object') return '';
  if (Reflect.get(error, 'code') !== '23505') return '';
  const name: unknown = Reflect.get(error, 'constraint_name');
  return typeof name === 'string' ? name : '';
}

/** How often a create looks for a free project key again when a concurrent
 * create took the one it derived. */
const KEY_ATTEMPTS = 3;

/** What a member who has connected no WebDAV server is told. */
const NOT_CONNECTED =
  'The member has not connected a WebDAV server. They connect it from Documents.';

/** What a refused base folder says when the server's top folder took the
 * password: the account lacks that folder's permission. */
const FOLDER_FORBIDDEN =
  'The server refused access to the base folder. The account may lack permission for it.';

/** What the row of a folder says when the id its server gave it cannot name
 * a project. */
const ID_CANNOT_NAME_A_PROJECT =
  'The server gave this folder an id that cannot name a project: it is too long or not plain text. Nothing was changed.';

/** The base folder as the server spells it: the folder its listing was
 * asked for, as the folders it holds write their parent — which differs from
 * what a member typed when the server writes names in another Unicode form —
 * or the one asked for when it listed none. */
function serverSpelling(
  asked: string,
  folders: ReadonlyArray<{ path: string }>,
): string {
  const first = folders[0];
  return first === undefined ? asked : parentOfPath(first.path);
}

/** One listed folder as the native handles it: its key, or the sentence that
 * says why an id the server did give makes none. A folder without an id has
 * no key and says nothing more. */
function folderOf(
  ports: Pick<FolderProjectsPorts, 'folderKey'>,
  scope: string | null,
  folder: { name: string; path: string; remoteId: string | null },
): FolderProjectsFolder {
  const { name, path, remoteId } = folder;
  if (remoteId === null || scope === null) {
    return { name, path, remoteId, externalItemId: null };
  }
  try {
    return {
      name,
      path,
      remoteId,
      externalItemId: ports.folderKey(scope, remoteId),
    };
  } catch (error) {
    // One folder's id is unusable: that folder alone fails, with a sentence.
    console.warn(
      '[folder-projects] a folder id could not make a key:',
      error instanceof Error ? error.message : String(error),
    );
    return {
      name,
      path,
      remoteId,
      externalItemId: null,
      keyError: ID_CANNOT_NAME_A_PROJECT,
    };
  }
}

/** What a server's refusal means for a call: the connection, the server's
 * answer, or the base folder. */
function serverRefusal(error: WebdavSourceError): FolderProjectsRefusal {
  switch (error.code) {
    case 'UNAUTHORIZED':
      return { kind: 'no_connection', detail: WEBDAV_RECONNECT_SENTENCE };
    case 'HOST_REFUSED':
      return { kind: 'no_connection', detail: error.message };
    case 'UNREACHABLE':
    case 'SERVER_ERROR':
      return { kind: 'server_away', detail: error.message };
    case 'INVALID_URL':
      return { kind: 'base_folder_invalid', detail: error.message };
    default:
      return { kind: 'listing_failed', detail: error.message };
  }
}

/** The principal a run acts as, with the run it is. */
async function principalOf(
  sql: Sql,
  organizationId: string,
  runId: string,
): Promise<
  | { ok: true; auth: ProjectAuthContext; run: RunRow }
  | { ok: false; refusal: FolderProjectsRefusal }
> {
  const run = await getRun(sql, organizationId, runId);
  if (run === null) return { ok: false, refusal: { kind: 'no_run' } };
  const starter = parseRunStarter(run.startedBy);
  if (starter.kind === 'trigger') {
    return {
      ok: true,
      auth: await getProjectAuthContext(sql, {
        organizationId,
        userId: 'system',
        role: 'owner',
      }),
      run,
    };
  }
  if (starter.kind === 'user' || starter.kind === 'api-key') {
    try {
      return {
        ok: true,
        auth: await authorizeActorRun(
          sql,
          organizationId,
          starter.userId,
          'membership',
        ),
        run,
      };
    } catch (error) {
      if (isActorRefusal(error)) {
        return { ok: false, refusal: { kind: 'no_run' } };
      }
      throw error;
    }
  }
  // The project's dispatch, or a door this build does not know: nobody who
  // may change projects.
  return { ok: false, refusal: { kind: 'no_run' } };
}

function runOf(
  sql: Sql,
  ports: FolderProjectsPorts,
  organizationId: string,
  auth: ProjectAuthContext,
  run: Pick<RunRow, 'name' | 'version' | 'startedBy' | 'input'>,
  /** The subautomations the step sits inside, outermost first. */
  documents: ReadonlyArray<{ name: string; version: number }>,
): FolderProjectsRun {
  /** Members this run already knows to be active, with their rights. */
  const members = new Map<string, ProjectAuthContext>();
  const memberOf = async (
    member: string,
  ): Promise<ProjectAuthContext | null> => {
    const known = members.get(member);
    if (known !== undefined) return known;
    let named: ProjectAuthContext;
    try {
      named = await authorizeActorRun(
        sql,
        organizationId,
        member,
        'membership',
      );
    } catch (error) {
      if (isActorRefusal(error)) return null;
      throw error;
    }
    // The actor parser reads a door's spelling (`user:ada`, `api-key:ada`) as
    // the user behind it. A connection and its syncs are kept under the user
    // id alone, so a member spelled any other way would wait for a
    // connection that is never found, every run, with nothing failing.
    if (named.userId !== member) return null;
    members.set(member, named);
    return named;
  };
  const isActiveMember = async (member: string): Promise<boolean> =>
    (await memberOf(member)) !== null;
  /** How this organization names an active member, for a sentence that says
   * who: nothing when it has no name or email for them, which a sentence reads
   * as the id the step was given. Only ever asked of a member who is one: the
   * lookup is the organization's own, so a name never crosses organizations. */
  const nameOf = async (
    member: string,
  ): Promise<{ name: string } | Record<string, never>> => {
    const name = (await memberDisplayNames(sql, organizationId, [member])).get(
      member,
    );
    return name === undefined ? {} : { name };
  };

  /** What a refused password met on the base folder means. Apache answers
   * 401, not 403, to an account it knows that lacks a folder's permission,
   * so the server's top folder is asked before a member who only named a
   * closed folder is sent to type a password that was right: the file
   * source's own doors ask it the same way. */
  const refusedBelowTheTop = async (
    refusal: WebdavSourceError,
    session: WebdavSession,
    ref: { organizationId: string; userId: string },
  ): Promise<FolderProjectsRefusal> => {
    try {
      await ports.probeConnection(session);
    } catch (error) {
      if (!(error instanceof WebdavSourceError)) throw error;
      if (error.code !== 'UNAUTHORIZED') return serverRefusal(error);
      // The top folder refuses it too: the saved password is the refused
      // one, and the member is told at once, as a sync run tells it.
      await ports.markNeedsReauth(sql, ref);
      return serverRefusal(refusal);
    }
    return { kind: 'listing_failed', detail: FOLDER_FORBIDDEN };
  };

  return {
    async listFolders({ member, baseFolder }): Promise<FolderProjectsListing> {
      // The path first, before anything is read: a path that leaves the
      // connection is refused without a query.
      let parentPath: string;
      try {
        parentPath = normalizeRemotePath(baseFolder);
      } catch (error) {
        if (error instanceof WebdavSourceError) {
          return {
            ok: false,
            refusal: { kind: 'base_folder_invalid', detail: error.message },
          };
        }
        throw error;
      }
      if (!(await isActiveMember(member))) {
        return { ok: false, refusal: { kind: 'member_unknown', member } };
      }
      // A member's own connection is theirs to lend: before it is so much as
      // opened, the run must be one the member, or an owner or admin, set up,
      // and so must every subautomation the step sits in. The refusal says
      // which cause it is, since each has its own remedy.
      const notTheirs = await connectionRefusalOf(sql, {
        organizationId,
        run,
        ...(documents.length > 0 && { documents }),
        member,
      });
      if (notTheirs !== null) {
        return {
          ok: false,
          refusal: {
            kind: 'member_not_theirs',
            member,
            why: notTheirs,
            ...(await nameOf(member)),
          },
        };
      }
      const ref = { organizationId, userId: member };
      const resolved = await ports.resolveSession(sql, ref);
      if (!resolved.success) {
        // A member who made no connection, or disconnected it, broke
        // nothing: a step that syncs is waiting to be set up. One whose
        // connection exists and does not work says so by its status, and a
        // host the deployment no longer admits is not the member's doing.
        if (resolved.needsReauth === true) {
          const connection = await ports.readConnection(sql, ref);
          if (!connection.connected && connection.status === undefined) {
            return {
              ok: false,
              refusal: { kind: 'not_connected', detail: NOT_CONNECTED },
            };
          }
        }
        return {
          ok: false,
          refusal: { kind: 'no_connection', detail: resolved.error },
        };
      }
      try {
        const listing = await ports.listSubfolders(
          resolved.session,
          parentPath,
        );
        const provided = listing.idSupport === 'provided';
        // The keys of this listing share one scope: the member and the base
        // folder, named by the id the server gives it. The address of the
        // server is in it only for a server that gives the base folder no id,
        // so the same NAS reached at a new address keeps its projects. A
        // server that gives no folder an id has no key to build.
        const scope = provided
          ? ports.folderScope({
              memberId: member,
              parentRemoteId: listing.parentRemoteId,
              normalizedBase: resolved.session.baseUrl,
            })
          : null;
        return {
          ok: true,
          // The base folder as the SERVER spells it, which the folders'
          // paths show: a sync is registered under it and found under it,
          // whatever spelling the member typed.
          parentPath: serverSpelling(parentPath, listing.folders),
          baseUrl: resolved.session.baseUrl,
          scope,
          idSupport: listing.idSupport,
          ...(listing.reason === undefined ? {} : { reason: listing.reason }),
          truncated: listing.truncated,
          folders: listing.folders.map((folder) =>
            folderOf(
              ports,
              scope,
              provided ? folder : { ...folder, remoteId: null },
            ),
          ),
        };
      } catch (error) {
        if (!(error instanceof WebdavSourceError)) throw error;
        if (error.code !== 'UNAUTHORIZED') {
          return { ok: false, refusal: serverRefusal(error) };
        }
        return {
          ok: false,
          refusal: await refusedBelowTheTop(error, resolved.session, ref),
        };
      }
    },

    async mayMemberSync({
      member,
      teamIds,
    }): Promise<FolderProjectsMemberCheck> {
      const named = await memberOf(member);
      // A member who is none was refused when the folders were listed.
      if (named === null) return { ok: false, why: 'role' };
      if (defineAbilityFor(named.role).cannot('write', 'knowledgeWrite')) {
        return { ok: false, why: 'role', ...(await nameOf(member)) };
      }
      // The projects are made as the automation; each one's sync is made
      // with this member's rights, which edit a project they can open.
      const access = checkProjectAccess({ teamIds }, named.teamIds, named.role);
      if (access.canEdit) return { ok: true };
      return {
        ok: false,
        why: access.canRead ? 'role' : 'teams',
        ...(await nameOf(member)),
      };
    },

    async findProjects(externalItemIds) {
      // The key is stored composed and trimmed: ask for it that way, and
      // answer under the spelling it was asked for.
      const asked = new Map(
        externalItemIds.map((key) => [canonicalExternalKey(key), key]),
      );
      const found = new Map<string, FolderProject>();
      if (asked.size === 0) return found;
      const rows = await sql<
        {
          externalItemId: string;
          id: string;
          name: string;
          archivedAt: number | null;
        }[]
      >`
        SELECT external_item_id AS "externalItemId", id, name,
               archived_at_ms::float8 AS "archivedAt"
        FROM app.projects
        WHERE org_id = ${organizationId}
          AND external_item_id = ANY(${[...asked.keys()]})
      `;
      for (const row of rows) {
        const key = asked.get(row.externalItemId);
        if (key === undefined) continue;
        found.set(key, {
          id: row.id,
          name: row.name,
          archived: row.archivedAt !== null,
        });
      }
      return found;
    },

    async createProject({
      externalItemId,
      name,
      teamIds,
    }): Promise<FolderProjectCreated> {
      for (let attempt = 1; attempt <= KEY_ATTEMPTS; attempt += 1) {
        try {
          const projectId = await transactSerializable(sql, (tx) =>
            createProject(
              tx,
              auth,
              {
                name,
                externalItemId,
                teamIds: [...teamIds],
                // Many folders of one NAS begin alike: a taken task prefix
                // gets a suffix, as it does for a project made over REST.
                deriveKeyOnCollision: true,
              },
              // The key of a folder's project is the platform's own: no other
              // door may write one, so a project found by it is the pass's.
              { reservedExternalItemId: true },
            ),
          );
          return { ok: true, projectId };
        } catch (error) {
          if (error instanceof ProjectError) {
            return error.code === 'PROJECT_DUPLICATE_EXTERNAL_ID'
              ? { ok: false, kind: 'key_taken' }
              : { ok: false, kind: 'refused', detail: error.message };
          }
          const index = violatedIndex(error);
          if (
            index === 'projects_org_external_item' ||
            index === 'projects_org_external_item_canonical'
          ) {
            return { ok: false, kind: 'key_taken' };
          }
          // Another create took the prefix this one derived a moment ago:
          // derive it again.
          if (index === 'projects_org_key' && attempt < KEY_ATTEMPTS) continue;
          if (index === 'projects_org_key') break;
          throw error;
        }
      }
      return {
        ok: false,
        kind: 'refused',
        detail: 'No free project key was found. The next run tries again.',
      };
    },

    async renameProject({ projectId, name }): Promise<FolderProjectRenamed> {
      try {
        await transactSerializable(sql, (tx) =>
          updateProjectIdentity(tx, auth, { projectId, name }),
        );
        return { ok: true };
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        return error.code === 'PROJECT_ARCHIVED'
          ? { ok: false, kind: 'archived' }
          : { ok: false, kind: 'refused', detail: error.message };
      }
    },

    async ensureSync({
      member,
      projectId,
      folder,
      parentPath,
    }): Promise<FolderProjectSynced> {
      if (!(await isActiveMember(member))) {
        return {
          ok: false,
          kind: 'refused',
          detail: 'The member whose connection syncs this folder is gone.',
        };
      }
      const answer = await ports.ensureProjectSync(sql, {
        organizationId,
        userId: member,
        projectId,
        remotePath: folder.path,
        remoteId: folder.remoteId,
        parentPath,
      });
      switch (answer.status) {
        case 'created':
        case 'existing':
          return { ok: true, status: answer.status };
        case 'repoint_needed':
          return {
            ok: true,
            status: 'repoint_needed',
            pointsAt: answer.pointsAt,
          };
        case 'archived':
          return { ok: false, kind: 'archived' };
        case 'refused':
          return { ok: false, kind: 'refused', detail: answer.detail };
        default: {
          const unknown: never = answer;
          throw new Error(`unknown sync answer ${JSON.stringify(unknown)}`);
        }
      }
    },

    async boundProjects({
      member,
      scope,
      parentPath,
    }): Promise<readonly FolderProjectBound[]> {
      // A parent path is a path on SOME server, and what a member's account
      // sees of it is theirs: only the syncs of this member's own connection
      // say which projects this listing could have held, and of those only
      // the projects that carry the key this listing's scope gives their
      // folder — another server's, or another base folder's, never do.
      const syncs = (
        await ports.listProjectSyncs(sql, { organizationId, parentPath })
      ).filter((entry) => entry.userId === member && entry.remoteId !== null);
      if (syncs.length === 0) return [];
      const rows = await sql<
        {
          id: string;
          name: string;
          archivedAt: number | null;
          externalItemId: string | null;
        }[]
      >`
        SELECT id, name, archived_at_ms::float8 AS "archivedAt",
               external_item_id AS "externalItemId"
        FROM app.projects
        WHERE org_id = ${organizationId}
          AND id = ANY(${syncs.map((entry) => entry.projectId)})
      `;
      const projects = new Map(rows.map((row) => [row.id, row]));
      return syncs.flatMap((entry) => {
        const project = projects.get(entry.projectId);
        if (project === undefined || entry.remoteId === null) return [];
        let key: string;
        try {
          key = ports.folderKey(scope, entry.remoteId);
        } catch (error) {
          // An id no key can be made of is no folder of this listing.
          console.warn(
            `[folder-projects] the sync of project ${entry.projectId} holds an id that makes no key:`,
            error instanceof Error ? error.message : String(error),
          );
          return [];
        }
        if (
          project.externalItemId === null ||
          canonicalExternalKey(project.externalItemId) !==
            canonicalExternalKey(key)
        ) {
          return [];
        }
        return [
          {
            projectId: entry.projectId,
            projectName: project.name,
            archived: project.archivedAt !== null,
            remoteId: entry.remoteId,
            remotePath: entry.remotePath,
          },
        ];
      });
    },

    async checkBaseFolder({
      baseUrl,
      parentPath,
      member,
    }): Promise<FolderProjectsSyncCheck> {
      // What every folder directly inside would meet: a sync of the base
      // folder or of one above it. The syncs below it are the pass's own. The
      // syncs the pass makes are known by their folders' keys and run under
      // this member's connection, which is how the door reads the folder.
      const held = await ports.findHeldSync(sql, {
        organizationId,
        baseUrl,
        remotePath: parentPath,
        enclosingOnly: true,
        keyedFor: member,
      });
      return held === null ? { ok: true } : { ok: false, detail: held.detail };
    },

    async checkFolder({
      baseUrl,
      path,
      remoteId,
      member,
    }): Promise<FolderProjectsSyncCheck> {
      // The whole read the sync door makes for a folder of its own, with the
      // id the listing gave the folder, as the door asks it: a folder made
      // again under the name of a gone one is not held by that one's sync.
      const held = await ports.findHeldSync(sql, {
        organizationId,
        baseUrl,
        remotePath: path,
        remoteId,
        keyedFor: member,
      });
      return held === null ? { ok: true } : { ok: false, detail: held.detail };
    },

    async archiveProject({ projectId }): Promise<FolderProjectArchived> {
      try {
        await transactSerializable(sql, (tx) =>
          archiveProject(tx, auth, projectId),
        );
        return { ok: true };
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        return { ok: false, detail: error.message };
      }
    },
  };
}

export function pgFolderProjectsStore(
  sql: Sql,
  ports: FolderProjectsPorts = liveFolderProjectsPorts(),
): WorkflowFolderProjectsStore {
  return {
    async forRun({ organizationId, runId, writes, documents }) {
      const principal = await principalOf(sql, organizationId, runId);
      if (!principal.ok) return principal;
      if (writes) {
        try {
          assertCanCreateProjects(principal.auth);
        } catch (error) {
          if (error instanceof ProjectError) {
            return { ok: false, refusal: { kind: 'not_allowed' } };
          }
          throw error;
        }
      }
      return {
        ok: true,
        run: runOf(
          sql,
          ports,
          organizationId,
          principal.auth,
          principal.run,
          documents ?? [],
        ),
      };
    },
  };
}
