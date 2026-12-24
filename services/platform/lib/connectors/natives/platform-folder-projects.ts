/**
 * Native backend for the `folder-projects` platform connector — projects
 * that follow the folders of a WebDAV server (a NAS): one project
 * for each DIRECT subfolder of one base folder, named after it, matched by
 * the id the server gives the folder and never by its path, so a rename on
 * the server renames the project and never the other way round.
 *
 * The whole pass is one step with bounded work inside it (four folders at a
 * time, five hundred folders, five minutes), because a loop with a step per
 * folder would spend its hundred-execution cap on about fifty of them. It is
 * safe to run again: a project is found by its key before one is made, a
 * name already right is not written, and a folder's sync is made once.
 *
 * A sync that is not set up yet — no base folder named, or a member who has
 * connected no WebDAV server — does nothing and SUCCEEDS, saying in one
 * sentence what it waits for. A schedule that is installed before its NAS is
 * connected must not fail five times and pause itself; a connection the
 * server refused, or a server that is away, is a failure as before.
 *
 * It acts AS THE RUN. Whose rights the writes use (the person who started
 * the run, or the automation alone when a trigger did) comes from the run
 * (`caller.runId`), and the organization from the call, never from the
 * step's input. The folders are read through the WebDAV connection of the
 * member the step names; the store owns everything past the rim — the
 * connection, the listing, the projects and their syncs — so this module
 * holds only the rules.
 */

import {
  PROJECT_NAME_MAX,
  PROJECT_SHARED_TEAMS_MAX,
} from '@tale/shared/schemas/projects';
import PQueue from 'p-queue';
import { z } from 'zod';

import type { FolderIdReason } from '../../../backend/core/webdav_source/folder_identity';
import type { FailureCause } from '../../engine/core/record/failure';
import { sanitizeUntrustedField } from '../../shared/sanitize-untrusted-field';
import { cutText, storableText } from '../../shared/utils/storable-text';
import { hasVisibleText } from '../../shared/utils/visible-text';
import type {
  CallerDocument,
  NativeConnectorContext,
  NativeConnectorImpl,
} from '../dispatcher';
import { ConnectorError, type ConnectorErrorCode } from '../errors';

/** Why a listing cannot be keyed by id: the file source's own reading of it
 * (`backend/core/webdav_source/folder_identity.ts`), read here and not
 * defined again. */
export type { FolderIdReason };

/** The most folders one call handles; the rest is reported as `truncated`. */
export const FOLDER_PROJECTS_MAX_FOLDERS = 500;

/** How many folders are handled at once. */
export const FOLDER_PROJECTS_CONCURRENCY = 4;

/** How long a call may keep starting folders; a folder not started by then
 * is reported failed and the next run carries on. */
export const FOLDER_PROJECTS_BUDGET_MS = 5 * 60 * 1000;

/** The longest sentence a folder's row keeps. */
const ROW_ERROR_MAX = 300;

// ------------------------------------------------------------ the store

/** One direct subfolder of the base folder, as the server listed it. */
export interface FolderProjectsFolder {
  readonly name: string;
  /** The folder's path on the server, which the sync reads it by. */
  readonly path: string;
  /** The id the server gives the folder; null when it gave this one none. */
  readonly remoteId: string | null;
  /** The key its project carries: a digest of the member and the base folder
   * with this folder's id, so it shows no address, path or name; null when
   * `remoteId` is, and when the id cannot make a key (`keyError`). */
  readonly externalItemId: string | null;
  /** Why this folder's id, which the server did give, cannot name a project
   * (too long, or not plain text), as a sentence for its row. The folder
   * fails alone; the others go on. */
  readonly keyError?: string;
}

/** A project the platform already has for a folder's key. */
export interface FolderProject {
  readonly id: string;
  readonly name: string;
  readonly archived: boolean;
}

/** A project bound to the base folder by a sync of its own. */
export interface FolderProjectBound {
  readonly projectId: string;
  readonly projectName: string;
  readonly archived: boolean;
  /** The id its folder had when it was bound; null for a sync made without
   * one, which can never be told gone. */
  readonly remoteId: string | null;
  /** The folder's path as the sync last knew it. */
  readonly remotePath: string;
}

/** Why a call could not start, or the base folder could not be read. */
export type FolderProjectsRefusal =
  /** The member named is no active member of the organization. */
  | { kind: 'member_unknown'; member: string }
  /** The member named is active, but neither they nor an owner or admin set
   * this automation up (or started this run): a person's own connection is
   * used only by an automation that person, or an admin, has set up. `why`
   * says which cause: `started` (the run was started by someone who may not
   * lend it) or `saved` (what it reads was saved by someone else). `name` is
   * how the organization names the member, which a sentence says in place of
   * the id the step was given. */
  | {
      kind: 'member_not_theirs';
      member: string;
      why: 'started' | 'saved';
      name?: string;
    }
  /** The member named is active, but their rights do not reach the projects
   * the call would make: `role` says their role may not add files to the
   * knowledge base, `teams` that they cannot open a project the named teams
   * hold. The sync of each project runs under their connection and with
   * their rights. `name` is as above. */
  | {
      kind: 'member_cannot_sync';
      member: string;
      why: 'role' | 'teams';
      name?: string;
    }
  /** A password the server refused, or a host this deployment does not
   * admit; `detail` is the sentence to show. */
  | { kind: 'no_connection'; detail: string }
  /** The member has no WebDAV connection at all: never made, or
   * disconnected on purpose. A step that syncs is not set up yet then
   * (nothing broke); a preview fails like any missing connection. */
  | { kind: 'not_connected'; detail: string }
  /** The server did not answer, or not in time. */
  | { kind: 'server_away'; detail: string }
  /** The server answered, but the base folder cannot be listed. */
  | { kind: 'listing_failed'; detail: string }
  /** The base folder leads outside the connection (`..`). */
  | { kind: 'base_folder_invalid'; detail: string }
  /** A sync of the library, or of a project that is not one of these, holds
   * the base folder or a folder above it, so the sync of every folder in it
   * is refused; `detail` is the sentence the sync's own door refuses with. */
  | { kind: 'base_folder_synced'; detail: string }
  /** The person who started the run may not create or change projects. */
  | { kind: 'not_allowed' }
  /** The run is gone, or answers to nobody. */
  | { kind: 'no_run' };

export type FolderProjectsListing =
  | {
      readonly ok: true;
      /** The base folder in the one form the later calls name it by. */
      readonly parentPath: string;
      /** The address of the connection the folders were read from: the
       * server a sync that holds the base folder would be on. */
      readonly baseUrl: string;
      /** The part of every folder's key that names the member and the base
       * folder, which says whose projects these folders' are and under which
       * folder; null when the listing has no keys (`idSupport` is `none`). It
       * is the store's own: the native only hands it back. */
      readonly scope: string | null;
      /** `provided` only when every folder has an id and no two share one. */
      readonly idSupport: 'provided' | 'none';
      /** Why `idSupport` is `none`; absent when the source did not say. */
      readonly reason?: FolderIdReason;
      /** The server returned a cut of the folder: a folder missing from the
       * list is not known to be gone. */
      readonly truncated: boolean;
      readonly folders: readonly FolderProjectsFolder[];
    }
  | { readonly ok: false; readonly refusal: FolderProjectsRefusal };

/** Whether a member's rights reach the projects a call would make; when they
 * do not, how the organization names the member, if it does. */
export type FolderProjectsMemberCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly why: 'role' | 'teams';
      readonly name?: string;
    };

/** Whether a server folder is free of every sync that would refuse the sync
 * of a folder of the pass: `detail` is the sentence the sync's own door
 * refuses with. */
export type FolderProjectsSyncCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

export type FolderProjectCreated =
  | { readonly ok: true; readonly projectId: string }
  /** A project already has this key: another run made it a moment ago, or
   * the lookup could not see it. */
  | { readonly ok: false; readonly kind: 'key_taken' }
  | { readonly ok: false; readonly kind: 'refused'; readonly detail: string };

export type FolderProjectRenamed =
  /** Renamed, or already named so — nothing is written then. */
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: 'archived' }
  | { readonly ok: false; readonly kind: 'refused'; readonly detail: string };

export type FolderProjectSynced =
  | { readonly ok: true; readonly status: 'created' | 'existing' }
  /** The project's sync points at another folder than the one listed; the
   * store did not move it. */
  | {
      readonly ok: true;
      readonly status: 'repoint_needed';
      readonly pointsAt: string;
    }
  | { readonly ok: false; readonly kind: 'archived' }
  | { readonly ok: false; readonly kind: 'refused'; readonly detail: string };

export type FolderProjectArchived =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

/** What the rim needs from the platform for ONE run: its principal and its
 * organization are fixed by whoever opened it, never named by a call. */
export interface FolderProjectsRun {
  /** The direct subfolders of `baseFolder` on the server of the member's
   * connection, each with the id the server gives it. A failed listing is a
   * refusal, never a short list. */
  listFolders(args: {
    member: string;
    baseFolder: string;
  }): Promise<FolderProjectsListing>;
  /** Whether the member's rights reach the projects the call would make,
   * each open to `teamIds` (every member when none): the sync of each runs
   * under their connection, and it is refused unless they may edit the
   * project. Asked before anything is made. */
  mayMemberSync(args: {
    member: string;
    teamIds: readonly string[];
  }): Promise<FolderProjectsMemberCheck>;
  /** Whether a sync of the library, or of a project, already holds the base
   * folder or a folder above it on this server: the sync of each folder
   * inside it is refused then, and a pass that made a project for each would
   * leave them all without their files. Asked once, before anything is
   * made, for the syncs `member`'s connection would run: a library sync that
   * was stopped holds nothing, and one the member made for another address of
   * the server still does. */
  checkBaseFolder(args: {
    baseUrl: string;
    parentPath: string;
    member: string;
  }): Promise<FolderProjectsSyncCheck>;
  /** Whether a sync of the library, or of a project, already holds this
   * folder, a folder inside it or one above it: the sync of this folder is
   * refused then, and a project made for it would stay without its files.
   * Asked before the project of a folder that has none is made, with the id
   * the server gives the folder: a folder made again under the name of a gone
   * one is not held by the sync of the folder that was there. Read as
   * {@link checkBaseFolder} reads, for the syncs of `member`. */
  checkFolder(args: {
    baseUrl: string;
    path: string;
    remoteId: string;
    member: string;
  }): Promise<FolderProjectsSyncCheck>;
  /** The projects of the organization that carry these keys. */
  findProjects(
    externalItemIds: readonly string[],
  ): Promise<ReadonlyMap<string, FolderProject>>;
  createProject(args: {
    externalItemId: string;
    name: string;
    teamIds: readonly string[];
  }): Promise<FolderProjectCreated>;
  renameProject(args: {
    projectId: string;
    name: string;
  }): Promise<FolderProjectRenamed>;
  /** One sync for the project's folder, made once: a project that has one
   * answers `existing`. */
  ensureSync(args: {
    member: string;
    projectId: string;
    folder: { path: string; remoteId: string };
    parentPath: string;
  }): Promise<FolderProjectSynced>;
  /** The projects bound to this base folder by a sync of this member's
   * connection and carrying a key of this listing's `scope`: the parent path
   * alone says neither whose connection nor which server it is under. */
  boundProjects(args: {
    member: string;
    scope: string;
    parentPath: string;
  }): Promise<readonly FolderProjectBound[]>;
  archiveProject(args: { projectId: string }): Promise<FolderProjectArchived>;
}

/** What the rim needs from the platform's projects, syncs and WebDAV
 * connections. */
export interface WorkflowFolderProjectsStore {
  /** Open the run's work: who it acts as (a person's rights, or the
   * automation's own for a schedule) and in which organization. `writes`
   * says the call will create or change projects. */
  forRun(args: {
    organizationId: string;
    runId: string;
    writes: boolean;
    /** The subautomations the step sits inside, outermost first, when it
     * sits inside any: the run's own version vouches for what it says, and
     * each of these for what it says. */
    documents?: readonly CallerDocument[];
  }): Promise<
    | { readonly ok: true; readonly run: FolderProjectsRun }
    | { readonly ok: false; readonly refusal: FolderProjectsRefusal }
  >;
}

export interface FolderProjectsOptions {
  /** The clock, for the time budget. */
  now?: () => number;
  /** How long the call may keep starting folders. */
  budgetMs?: number;
}

// ------------------------------------------------------------ the answer

export type FolderProjectAction =
  | 'created'
  | 'renamed'
  | 'unchanged'
  | 'skipped'
  | 'failed'
  | 'gone';

export interface FolderProjectRow {
  name: string;
  path: string;
  remoteId: string | null;
  projectId: string | null;
  action: FolderProjectAction;
  error?: string;
}

// ------------------------------------------------------------ the rules

/** The marks that redraw the text beside them: the embeddings and overrides
 * (U+202A to U+202E) and the isolates (U+2066 to U+2069). A folder named
 * "Invoices", an override, "gpj.exe" is a list entry that reads "Invoices
 * exe.jpg". The joiners and the left-to-right and right-to-left marks stay:
 * real scripts and emoji sequences are written with them. */
const REDRAWING_MARKS = /[\u202A-\u202E\u2066-\u2069]/gu;

/**
 * The project name a folder name makes: composed (NFC), trimmed, a control
 * character read as a space, the marks that redraw the text beside them
 * left out, and at most as long as a project's name may be — counted the
 * way the project counts it, in UTF-16 units — with an ellipsis where it was
 * cut. Null for a name that is nothing once cleaned, or that draws nothing
 * in the part it keeps: a project named by a zero-width space, or by as many
 * of them as the cut keeps ahead of a visible tail, would be a blank row in
 * every list. The name is composed last, once nothing is left between a
 * letter and its accent: a project keeps its name composed and trimmed, and a
 * name that composing again would change is never the one it holds.
 */
export function projectNameFromFolder(folderName: string): string | null {
  const name = folderName
    .toWellFormed()
    .replaceAll(/\p{Cc}/gu, ' ')
    .replaceAll(REDRAWING_MARKS, '')
    .normalize('NFC')
    .trim();
  if (name === '' || !hasVisibleText(name)) return null;
  if (name.length <= PROJECT_NAME_MAX) return name;
  let kept = '';
  for (const point of name) {
    if (kept.length + point.length > PROJECT_NAME_MAX - 1) break;
    kept += point;
  }
  // The ellipsis is visible whatever it follows, so it is the part kept that
  // has to draw something.
  if (!hasVisibleText(kept)) return null;
  return `${kept.trimEnd()}…`;
}

function byPath(a: FolderProjectsFolder, b: FolderProjectsFolder): number {
  if (a.path < b.path) return -1;
  return a.path > b.path ? 1 : 0;
}

function sentence(text: string): string {
  return cutText(storableText(text), ROW_ERROR_MAX);
}

const BUDGET_SPENT =
  'The run ran out of time before this folder was reached. The next run carries on.';
const NO_FOLDER_ID =
  'The server gave this folder no id, so no project can follow it. Nothing was changed.';
const SAME_FOLDER_ID =
  'The server gave this folder the same id as another folder, so a project cannot tell them apart. Nothing was changed.';
const NO_FOLDER_NAME =
  'The folder has no name a project can take. Nothing was changed.';
const KEY_TAKEN =
  "A project already has this folder's key but could not be matched to it. Nothing was changed.";
const UNEXPECTED =
  'Something went wrong while this folder was handled. The server log has the details; the next run tries again.';
const NOT_SET_UP_NO_FOLDER =
  'Not set up yet: no base folder is named, so there is nothing to read. Name the folder whose subfolders become projects, and the next run starts.';
const NOT_SET_UP_NO_SERVER =
  'Not set up yet: the member has not connected a WebDAV server. They connect it from Documents, and the next run starts.';

// ------------------------------------------------------------ the failures

type ActionName = 'preview' | 'sync';

/** A refusal that knows its cause in the run record's words. */
class FolderProjectsFailure extends ConnectorError {
  readonly failure: FailureCause;

  constructor(
    action: ActionName,
    code: ConnectorErrorCode,
    message: string,
    failure: FailureCause,
    hint: string,
  ) {
    super(code, message, { connector: 'folder-projects', action, hint });
    this.failure = failure;
  }
}

function refused(
  action: ActionName,
  refusal: FolderProjectsRefusal,
): ConnectorError {
  const at = `folder-projects.${action}`;
  switch (refusal.kind) {
    case 'member_unknown':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} reads the folders with the WebDAV connection of the member it names, and "${refusal.member}" is not an active member of this organization`,
        {
          reason: 'FOLDER_PROJECTS_MEMBER_UNKNOWN',
          params: { member: refusal.member },
        },
        'name an active member of the organization by their user id',
      );
    case 'member_not_theirs':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        refusal.why === 'started'
          ? `${at} reads the folders with the WebDAV connection of "${refusal.member}", and a person's own connection is used only by a run that person, or an owner or admin, started`
          : `${at} reads the folders with the WebDAV connection of "${refusal.member}", and a person's own connection is used only by an automation that person, or an owner or admin, has set up`,
        {
          reason: 'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
          // The member as a person is named: by the name the organization
          // has for them, else by the id the step was given.
          params: {
            member: refusal.name ?? refusal.member,
            why: refusal.why,
          },
        },
        refusal.why === 'started'
          ? 'have that member, or an owner or admin, start the run, or let a schedule run it'
          : 'have that member, or an owner or admin, save and deploy a new version of the automation and then save its trigger, or set it up again from the template',
      );
    case 'base_folder_synced':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} changed nothing: ${refusal.detail}`,
        {
          reason: 'FOLDER_PROJECTS_BASE_FOLDER_SYNCED',
          params: { detail: refusal.detail },
        },
        'stop that sync if it belongs to the library, or name another base folder',
      );
    case 'no_connection':
    case 'not_connected':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} could not open the member's WebDAV connection: ${refusal.detail}`,
        {
          reason: 'FOLDER_PROJECTS_NO_CONNECTION',
          params: { detail: refusal.detail },
        },
        'the member connects the WebDAV server again from Documents',
      );
    case 'server_away':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} could not reach the WebDAV server: ${refusal.detail}`,
        {
          reason: 'FOLDER_PROJECTS_SERVER_AWAY',
          params: { detail: refusal.detail },
        },
        'run again once the server answers',
      );
    case 'listing_failed':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} could not list the base folder: ${refusal.detail}`,
        {
          reason: 'FOLDER_PROJECTS_LISTING_FAILED',
          params: { detail: refusal.detail },
        },
        'check the base folder and that the connection may read it',
      );
    case 'base_folder_invalid':
      // The engine's own words for an input that does not fit its action.
      return new FolderProjectsFailure(
        action,
        'INPUT_INVALID',
        `${at} input is invalid: baseFolder: ${refusal.detail}`,
        {
          reason: 'CONNECTOR_INPUT_REFUSED',
          params: {
            connector: 'folder-projects',
            action: at,
            keyword: 'pattern',
            property: '/baseFolder',
            detail: refusal.detail,
          },
        },
        'name a folder below the connection address, such as /Clients',
      );
    case 'member_cannot_sync':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        refusal.why === 'teams'
          ? `${at} gives each project the sync of its folder under the connection of "${refusal.member}", who cannot open the projects the teams it names hold, and nothing was changed`
          : `${at} gives each project the sync of its folder under the connection of "${refusal.member}", whose role may not add files to the knowledge base, and nothing was changed`,
        {
          reason: 'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
          params: { member: refusal.name ?? refusal.member, why: refusal.why },
        },
        refusal.why === 'teams'
          ? 'name a member of one of the teams, or an administrator, or leave the teams empty'
          : 'name a member with the Editor role or higher',
      );
    case 'not_allowed':
      return new FolderProjectsFailure(
        action,
        'LIVE_BODY_FAILED',
        `${at} changes projects with the rights of the person who started the run, and that person may not create or change projects`,
        { reason: 'FOLDER_PROJECTS_NOT_ALLOWED', params: {} },
        'have an editor or an administrator run it, or let a schedule run it',
      );
    case 'no_run':
      return new ConnectorError(
        'LIVE_BODY_FAILED',
        'The run no longer exists, or answers to nobody, so there is nothing to act as',
        { connector: 'folder-projects', action },
      );
    default: {
      const unknown: never = refusal;
      throw new Error(`unknown refusal ${JSON.stringify(unknown)}`);
    }
  }
}

/** The refusal of a listing whose ids cannot be used as keys, in the words
 * of why: a server that gives none is not a server that gave some folders
 * one and others none, nor one that gave two folders the same. */
function noFolderIds(why: FolderIdReason): ConnectorError {
  const what: Record<FolderIdReason, string> = {
    unsupported:
      'the server gives its folders no id, so a project could not follow a folder through a rename',
    missing:
      'the server gives some of its folders no id, so a project could not follow those folders through a rename',
    duplicate:
      'the server gives two folders the same id, so a project could not tell them apart',
  };
  return new FolderProjectsFailure(
    'sync',
    'LIVE_BODY_FAILED',
    `folder-projects.sync changed nothing: ${what[why]}`,
    { reason: 'FOLDER_PROJECTS_NO_FOLDER_IDS', params: { why } },
    why === 'unsupported'
      ? 'use a server that gives folders an id, such as Nextcloud, or run preview to see what the server answers'
      : 'run preview to see which folders the server gives no id, or the same id',
  );
}

function allFailed(count: number, first: string): ConnectorError {
  const detail = sentence(`All ${count} folders failed. The first: ${first}`);
  return new FolderProjectsFailure(
    'sync',
    'LIVE_BODY_FAILED',
    `folder-projects.sync: ${detail}`,
    { reason: 'FOLDER_PROJECTS_ALL_FAILED', params: { detail } },
    'fix what the first folder says, then run again',
  );
}

function interrupted(): ConnectorError {
  return new ConnectorError(
    'INTERRUPTED',
    'folder-projects.sync was interrupted because its server is shutting down',
    { connector: 'folder-projects', action: 'sync' },
  );
}

// ------------------------------------------------------------ the input

const memberField = z.string().trim().min(1).max(200);
const baseFolderField = z.string().trim().min(1).max(1024);

const previewInput = z
  .object({ member: memberField, baseFolder: baseFolderField })
  .strict();

// A sync may be told no base folder yet: the step then waits to be set up.
const syncInput = z
  .object({
    member: memberField,
    baseFolder: z.string().trim().max(1024),
    // A project's audience holds one team more than its shared-teams cap.
    teamIds: z
      .array(z.string().trim().min(1).max(200))
      .max(PROJECT_SHARED_TEAMS_MAX + 1)
      .optional(),
    onFolderGone: z.enum(['leave', 'archive']).default('leave'),
  })
  .strict();

function parseInput<Shape extends z.ZodType>(
  action: ActionName,
  schema: Shape,
  raw: unknown,
): z.infer<Shape> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ConnectorError(
    'INPUT_INVALID',
    `folder-projects.${action} input is invalid: ${parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ')}`,
    { connector: 'folder-projects', action },
  );
}

/** The run a call acts as: only an automation run's step has one. */
function runIdOf(ctx: NativeConnectorContext, action: ActionName): string {
  if (ctx.caller?.kind !== 'workflow') {
    throw new ConnectorError(
      'CALLER_UNKNOWN',
      `folder-projects.${action} acts as an automation run, and this call is not a step of one`,
      { connector: 'folder-projects', action },
    );
  }
  return ctx.caller.runId;
}

async function openRun(
  store: WorkflowFolderProjectsStore,
  ctx: NativeConnectorContext,
  action: ActionName,
  writes: boolean,
): Promise<FolderProjectsRun> {
  const runId = runIdOf(ctx, action);
  const documents =
    ctx.caller?.kind === 'workflow' ? (ctx.caller.documents ?? []) : [];
  const opened = await store.forRun({
    organizationId: ctx.organizationId,
    runId,
    writes,
    ...(documents.length > 0 && { documents }),
  });
  if (!opened.ok) throw refused(action, opened.refusal);
  return opened.run;
}

/** The base folder's folders in a stable order, cut at the cap. */
interface CutListing {
  parentPath: string;
  baseUrl: string;
  scope: string | null;
  idSupport: 'provided' | 'none';
  reason: FolderIdReason;
  all: readonly FolderProjectsFolder[];
  shown: readonly FolderProjectsFolder[];
  /** The list is a cut of the folder: by this call's cap, or by the server
   * before the call saw it. Either way a folder missing from it may still be
   * there. */
  truncated: boolean;
}

function cutListing(
  listing: Extract<FolderProjectsListing, { ok: true }>,
): CutListing {
  const all = [...listing.folders].sort(byPath);
  return {
    parentPath: listing.parentPath,
    baseUrl: listing.baseUrl,
    scope: listing.scope,
    idSupport: listing.idSupport,
    reason: listing.reason ?? 'unsupported',
    all,
    shown: all.slice(0, FOLDER_PROJECTS_MAX_FOLDERS),
    truncated: listing.truncated || all.length > FOLDER_PROJECTS_MAX_FOLDERS,
  };
}

async function readListing(
  run: FolderProjectsRun,
  action: ActionName,
  input: { member: string; baseFolder: string },
): Promise<CutListing> {
  const listing = await run.listFolders({
    member: input.member,
    baseFolder: input.baseFolder,
  });
  if (!listing.ok) throw refused(action, listing.refusal);
  return cutListing(listing);
}

function keysOf(folders: readonly FolderProjectsFolder[]): string[] {
  return folders.flatMap((folder) =>
    folder.externalItemId === null ? [] : [folder.externalItemId],
  );
}

// ------------------------------------------------------------ preview

async function preview(
  store: WorkflowFolderProjectsStore,
  raw: unknown,
  ctx: NativeConnectorContext,
) {
  const input = parseInput('preview', previewInput, raw);
  const run = await openRun(store, ctx, 'preview', false);
  const listing = await readListing(run, 'preview', input);
  // A server that gives no ids matches no project: nothing to look up.
  const keys = listing.idSupport === 'none' ? [] : keysOf(listing.shown);
  const projects =
    keys.length === 0
      ? new Map<string, FolderProject>()
      : await run.findProjects(keys);
  return {
    idSupport: listing.idSupport,
    truncated: listing.truncated,
    folders: listing.shown.map((folder) => {
      const project =
        folder.externalItemId === null
          ? undefined
          : projects.get(folder.externalItemId);
      return {
        name: storableText(folder.name),
        path: storableText(folder.path),
        remoteId: listing.idSupport === 'none' ? null : folder.remoteId,
        projectId: project?.id ?? null,
        projectName: project?.name ?? null,
      };
    }),
  };
}

// ------------------------------------------------------------ sync

interface SyncPass {
  readonly run: FolderProjectsRun;
  readonly member: string;
  /** The address of the server the folders were read from, which a sync
   * that holds a folder is looked for on. */
  readonly baseUrl: string;
  /** The part of every key of this listing that names the member and the
   * base folder; null only for a listing with no keys, which never gets
   * here. */
  readonly scope: string | null;
  readonly parentPath: string;
  readonly teamIds: readonly string[];
  readonly known: ReadonlyMap<string, FolderProject>;
  /** Keys the server gave to more than one folder. */
  readonly ambiguous: ReadonlySet<string>;
  readonly spent: () => boolean;
  readonly stopped: () => boolean;
}

/** The folders that share a key with another folder of the listing. */
function sharedKeys(keys: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) shared.add(key);
    seen.add(key);
  }
  return shared;
}

/** One folder's pass: find or create its project, rename it when the name
 * differs, and make its sync. Never throws but for an interrupted call: a
 * failure is the folder's row. */
async function syncFolder(
  pass: SyncPass,
  folder: FolderProjectsFolder,
): Promise<FolderProjectRow> {
  const head = {
    name: storableText(folder.name),
    path: storableText(folder.path),
    remoteId: folder.remoteId,
  };
  const failed = (
    error: string,
    projectId: string | null = null,
  ): FolderProjectRow => ({
    ...head,
    projectId,
    action: 'failed',
    error: sentence(error),
  });
  if (pass.stopped()) throw interrupted();
  if (pass.spent()) return failed(BUDGET_SPENT);
  const { externalItemId: key, remoteId } = folder;
  // An id the server did give, which cannot name a project: this folder
  // alone fails, and says why.
  if (folder.keyError !== undefined) return failed(folder.keyError);
  if (key === null || remoteId === null) return failed(NO_FOLDER_ID);
  if (pass.ambiguous.has(key)) return failed(SAME_FOLDER_ID);
  const name = projectNameFromFolder(folder.name);
  if (name === null) return failed(NO_FOLDER_NAME);

  try {
    let project = pass.known.get(key);
    let action: 'created' | 'renamed' | 'unchanged' = 'unchanged';
    if (project === undefined) {
      // The folder's own sync is refused when a sync already holds it, and a
      // project made first would stay without its files, run after run.
      const held = await pass.run.checkFolder({
        baseUrl: pass.baseUrl,
        path: folder.path,
        remoteId,
        member: pass.member,
      });
      if (!held.ok) return failed(held.detail);
      const made = await pass.run.createProject({
        externalItemId: key,
        name,
        teamIds: pass.teamIds,
      });
      if (made.ok) {
        project = { id: made.projectId, name, archived: false };
        action = 'created';
      } else if (made.kind === 'refused') {
        return failed(made.detail);
      } else {
        // Another run made it between the lookup and the insert.
        project = (await pass.run.findProjects([key])).get(key);
        if (project === undefined) return failed(KEY_TAKEN);
      }
    }
    // An archived project is read-only: not renamed, not synced.
    if (project.archived) {
      return { ...head, projectId: project.id, action: 'skipped' };
    }
    if (action !== 'created' && project.name !== name) {
      const renamed = await pass.run.renameProject({
        projectId: project.id,
        name,
      });
      if (!renamed.ok) {
        return renamed.kind === 'archived'
          ? { ...head, projectId: project.id, action: 'skipped' }
          : failed(renamed.detail, project.id);
      }
      action = 'renamed';
    }
    const synced = await pass.run.ensureSync({
      member: pass.member,
      projectId: project.id,
      folder: { path: folder.path, remoteId },
      parentPath: pass.parentPath,
    });
    if (!synced.ok) {
      return synced.kind === 'archived'
        ? { ...head, projectId: project.id, action: 'skipped' }
        : failed(synced.detail, project.id);
    }
    if (synced.status === 'repoint_needed') {
      // Reported, never forced: moving a sync is a person's decision.
      return failed(
        `The sync of this project still points at "${synced.pointsAt}", not at this folder. It was left as it is.`,
        project.id,
      );
    }
    return { ...head, projectId: project.id, action };
  } catch (error) {
    // The path is the server's text: one line, whatever it was called, and one
    // string, so that a percent sign in it is no directive of the console's
    // format and cannot swallow the reason that follows.
    console.warn(
      `[folder-projects] folder "${sanitizeUntrustedField(folder.path, ROW_ERROR_MAX)}" failed: ${sanitizeUntrustedField(
        error instanceof Error ? error.message : String(error),
        ROW_ERROR_MAX,
      )}`,
    );
    return failed(UNEXPECTED);
  }
}

/** Run every folder, four at a time, and give each one's row in order. */
async function syncFolders(
  pass: SyncPass,
  folders: readonly FolderProjectsFolder[],
): Promise<FolderProjectRow[]> {
  const queue = new PQueue({ concurrency: FOLDER_PROJECTS_CONCURRENCY });
  try {
    const rows = await Promise.all(
      folders.map((folder) => queue.add(() => syncFolder(pass, folder))),
    );
    return rows.filter((row): row is FolderProjectRow => row !== undefined);
  } finally {
    queue.clear();
  }
}

/** The projects whose folder the server no longer lists in the base folder,
 * as rows: reported, and archived only when asked. */
async function goneFolders(
  pass: SyncPass,
  listedIds: ReadonlySet<string>,
  onFolderGone: 'leave' | 'archive',
): Promise<FolderProjectRow[]> {
  // A listing with no keys binds no project to it: nothing is gone from it.
  if (pass.scope === null) return [];
  let bound: readonly FolderProjectBound[];
  try {
    bound = await pass.run.boundProjects({
      member: pass.member,
      scope: pass.scope,
      parentPath: pass.parentPath,
    });
  } catch (error) {
    // The folders were handled; what is gone is found again by the next run.
    console.warn(
      '[folder-projects] the projects bound to the base folder could not be read:',
      error instanceof Error ? error.message : String(error),
    );
    return [];
  }
  const gone = bound
    .filter(
      (entry) =>
        !entry.archived &&
        entry.remoteId !== null &&
        !listedIds.has(entry.remoteId),
    )
    .sort(
      (a, b) =>
        a.projectName.localeCompare(b.projectName) ||
        a.projectId.localeCompare(b.projectId),
    );
  const rows: FolderProjectRow[] = [];
  for (const entry of gone) {
    const row: FolderProjectRow = {
      name: storableText(entry.projectName),
      path: storableText(entry.remotePath),
      remoteId: entry.remoteId,
      projectId: entry.projectId,
      action: 'gone',
    };
    if (onFolderGone === 'leave') {
      rows.push(row);
      continue;
    }
    if (pass.stopped()) throw interrupted();
    try {
      const archived = await pass.run.archiveProject({
        projectId: entry.projectId,
      });
      rows.push(
        archived.ok
          ? row
          : { ...row, action: 'failed', error: sentence(archived.detail) },
      );
    } catch (error) {
      console.warn(
        `[folder-projects] project ${entry.projectId} could not be archived:`,
        error instanceof Error ? error.message : String(error),
      );
      rows.push({ ...row, action: 'failed', error: UNEXPECTED });
    }
  }
  return rows;
}

/** What a step that is not set up yet answers: a success that did nothing
 * and says what it waits for, so a schedule that waits is never counted as
 * failing. */
function notSetUp(note: string) {
  const folders: FolderProjectRow[] = [];
  return {
    configured: false,
    note,
    created: 0,
    renamed: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    gone: 0,
    truncated: false,
    folders,
  };
}

async function sync(
  store: WorkflowFolderProjectsStore,
  options: FolderProjectsOptions,
  raw: unknown,
  ctx: NativeConnectorContext,
) {
  const input = parseInput('sync', syncInput, raw);
  // A call that is no step of a run is refused whatever it names.
  runIdOf(ctx, 'sync');
  // No base folder named yet: nothing is read and nothing is opened.
  if (input.baseFolder === '') return notSetUp(NOT_SET_UP_NO_FOLDER);
  const run = await openRun(store, ctx, 'sync', true);
  const read = await run.listFolders({
    member: input.member,
    baseFolder: input.baseFolder,
  });
  if (!read.ok) {
    // A member who has connected nothing is a step waiting to be set up; a
    // connection the server refused, a server that is away and a base
    // folder that cannot be read are failures a person has to look at.
    if (read.refusal.kind === 'not_connected') {
      return notSetUp(NOT_SET_UP_NO_SERVER);
    }
    throw refused('sync', read.refusal);
  }
  const listing = cutListing(read);
  // Without ids a folder could only be matched by its path, and a rename
  // would read as one folder gone and another new.
  if (listing.idSupport === 'none') throw noFolderIds(listing.reason);

  // Each project's sync runs with the member's rights, which the first
  // project made would find out too late: a project made and then refused
  // its sync stays behind, and every later run only makes it worse.
  const teamIds = [...new Set(input.teamIds ?? [])];
  const may = await run.mayMemberSync({ member: input.member, teamIds });
  if (!may.ok) {
    throw refused('sync', {
      kind: 'member_cannot_sync',
      member: input.member,
      why: may.why,
      ...(may.name !== undefined && { name: may.name }),
    });
  }

  // A sync that holds the base folder, or a folder above it, refuses the sync
  // of every folder inside: asked once, before the first project is made, so
  // that the refusal is one sentence and no project is left without its
  // files.
  if (listing.shown.length > 0) {
    const free = await run.checkBaseFolder({
      baseUrl: listing.baseUrl,
      parentPath: listing.parentPath,
      member: input.member,
    });
    if (!free.ok) {
      throw refused('sync', {
        kind: 'base_folder_synced',
        detail: free.detail,
      });
    }
  }

  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? FOLDER_PROJECTS_BUDGET_MS);
  const keys = keysOf(listing.shown);
  const pass: SyncPass = {
    run,
    member: input.member,
    baseUrl: listing.baseUrl,
    scope: listing.scope,
    parentPath: listing.parentPath,
    teamIds,
    known: keys.length === 0 ? new Map() : await run.findProjects(keys),
    // The whole listing, not only the folders handled: a twin beyond the
    // cap still makes the key ambiguous.
    ambiguous: sharedKeys(keysOf(listing.all)),
    spent: () => now() >= deadline,
    stopped: () => ctx.signal?.aborted === true,
  };

  const handled = await syncFolders(pass, listing.shown);
  const failures = handled.filter((row) => row.action === 'failed');
  if (handled.length > 0 && failures.length === handled.length) {
    throw allFailed(handled.length, failures[0]?.error ?? UNEXPECTED);
  }

  // A listing that is cut (by this call's cap or by the server), empty, or
  // lacks an id for a folder it lists says nothing about what is gone: a
  // share that is away reads like an empty folder, and nothing may be
  // archived on it.
  const complete =
    !listing.truncated &&
    listing.all.length > 0 &&
    listing.all.every((folder) => folder.remoteId !== null);
  const gone = complete
    ? await goneFolders(
        pass,
        new Set(listing.all.flatMap((folder) => folder.remoteId ?? [])),
        input.onFolderGone,
      )
    : [];

  const folders = [...handled, ...gone];
  const count = (action: FolderProjectAction) =>
    folders.filter((row) => row.action === action).length;
  return {
    configured: true,
    created: count('created'),
    renamed: count('renamed'),
    unchanged: count('unchanged'),
    skipped: count('skipped'),
    failed: count('failed'),
    gone: count('gone'),
    truncated: listing.truncated,
    folders,
  };
}

export function folderProjectsNatives(
  store: WorkflowFolderProjectsStore,
  options: FolderProjectsOptions = {},
): Record<
  'folder-projects.preview' | 'folder-projects.sync',
  NativeConnectorImpl
> {
  return {
    'folder-projects.preview': (raw, ctx) => preview(store, raw, ctx),
    'folder-projects.sync': (raw, ctx) => sync(store, options, raw, ctx),
  };
}
