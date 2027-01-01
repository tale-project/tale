'use node';

/**
 * Where a workspace keeps the conversations of its harness turns, for a
 * harness whose own default is one file for all of them (OpenCode's
 * `opencode.db`; `conversationStore` in its YAML). Such a file only grew
 * while a project agent's worker served task after task, and once it met the
 * largest file a sandbox may write, no turn of that worker started any more.
 * So each conversation family has a file of its own: a task, or an agent step
 * of an automation run.
 */

import { createHash } from 'node:crypto';

import type { ConversationStoreFacts } from '@tale/shared/schemas/providers';

import { conversationOfStoreFile } from '../../../../lib/harnesses/exec-builder';
import { loadHarnesses } from '../../lib/providers/load_system_config';
import {
  sessionDeleteFiles,
  sessionListFiles,
  type SessionFsEntry,
} from './helpers/session_client';

/** The name of a conversation family, made of what its lane calls it: a
 * task's id, or an agent step's path in its run (`review[0:1]/book`). A name
 * of plain letters is kept, so a file says whose it is; any other is folded
 * into its hash. */
export function conversationName(family: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(family)
    ? family
    : `sha256-${createHash('sha256').update(family).digest('hex')}`;
}

/** The conversation a turn works in, as `buildExternalTurnExec` hands it to
 * the harness. */
export interface TurnConversation {
  /** The family's name ({@link conversationName}). */
  conversation: string;
  /** The handle to continue it with; absent, the turn starts afresh. */
  resume?: string;
  /** The handle is in the file all conversations of the workspace shared. */
  inSharedStore?: true;
}

/**
 * The largest file a turn still goes on in. A task that is worked for weeks
 * resumes one conversation each time and would fill a file of its own as
 * surely as a shared one; only a standing role's begins a new one with each
 * occurrence (`beginsRoleWork`). This leaves a turn 128 MiB to write even in a
 * sandbox started when 512 MiB was the most one could write to a file, and
 * more under today's limit (`SANDBOX_AGENT_FSIZE_BYTES`). Under a lower one
 * the file fills first: the resumed start then fails at once, and the run
 * starts afresh the same way.
 */
const CONTINUED_FILE_MAX_BYTES = 384 * 1024 * 1024;

/**
 * Where a turn finds the conversation it is to continue, or an empty file to
 * begin one in.
 *
 * A handle is found only in the file its conversation was begun in, and one
 * begun before its family had a file is in the file the workspace shared. The
 * family's own file tells the two apart: every conversation begun since is in
 * it, so while it does not exist, the handle is from before, and the turn goes
 * on in the shared file. With neither file, or one too large to go on in
 * ({@link CONTINUED_FILE_MAX_BYTES}), the turn starts afresh, as for any lost
 * handle. A turn that starts afresh finds nothing left of its family: only
 * the latest conversation is ever continued, so what an earlier one wrote
 * would take room for nobody.
 *
 * Asked at each start and never remembered: only the files themselves stay
 * true across a clean-up, a rollback and a server of the release before.
 * Best-effort: a listing that fails is logged and leaves the handle in the
 * family's own file, where all but the oldest are.
 */
export async function prepareTurnConversation(args: {
  sessionId: string;
  harness: string;
  /** What the lane calls the family; see {@link conversationName}. */
  family: string;
  resume?: string;
}): Promise<TurnConversation> {
  const conversation = conversationName(args.family);
  const continued = {
    conversation,
    ...(args.resume !== undefined ? { resume: args.resume } : {}),
  };
  const store = loadHarnesses().find((h) => h.slug === args.harness)?.exec
    .conversationStore;
  if (store === undefined) return continued;
  let entries: SessionFsEntry[];
  try {
    entries = (await sessionListFiles(args.sessionId, folderOf(store))) ?? [];
  } catch (err) {
    console.warn(
      `[harness-turn] ${args.sessionId}: the conversations of ${args.harness} could not be listed; continuing in the turn's own:`,
      err,
    );
    return continued;
  }
  const own = entries.filter(
    ({ name }) => conversationOfStoreFile(store, name) === conversation,
  );
  if (args.resume !== undefined) {
    const files =
      own.length > 0
        ? own
        : entries.filter(
            ({ name }) =>
              name === store.sharedFile ||
              name.startsWith(`${store.sharedFile}-`),
          );
    const bytes = Math.max(...files.map(({ size }) => size));
    if (files.length > 0 && bytes <= CONTINUED_FILE_MAX_BYTES) {
      return own.length > 0 ? continued : { ...continued, inSharedStore: true };
    }
    console.warn(
      `[harness-turn] ${args.sessionId}: the conversation this turn was to continue ${files.length === 0 ? 'is no longer in the workspace' : `has filled its file (${bytes} bytes)`} — starting afresh`,
    );
  }
  if (own.length > 0) {
    await removeConversationFiles(
      args.sessionId,
      own.map(({ name }) => `${folderOf(store)}/${name}`),
    );
  }
  return { conversation };
}

/** Best-effort: what cannot be removed is logged, and the turn starts beside
 * it. */
async function removeConversationFiles(
  sessionId: string,
  paths: string[],
): Promise<void> {
  try {
    const { skipped } = await sessionDeleteFiles(sessionId, paths);
    for (const { path, reason } of skipped) {
      console.warn(
        `[harness-turn] ${sessionId}: the earlier conversation's file ${path} could not be removed: ${reason}`,
      );
    }
  } catch (err) {
    console.warn(
      `[harness-turn] ${sessionId}: removing the earlier conversation's files failed (continuing):`,
      err,
    );
  }
}

function folderOf(store: ConversationStoreFacts): string {
  return `/agent/${store.folder}`;
}

/** The files a workspace keeps of one conversation family. */
export interface KeptConversation {
  conversation: string;
  /** Its files, a database's side files included. */
  paths: string[];
  /** When one of them was last written, epoch ms. */
  mtimeMs: number;
}

/** The conversation families a workspace keeps files of, whichever harness
 * they are of: an agent may have changed its runtime since. */
export async function listKeptConversations(
  sessionId: string,
): Promise<KeptConversation[]> {
  const kept: KeptConversation[] = [];
  for (const { exec } of loadHarnesses()) {
    const store = exec.conversationStore;
    if (store === undefined) continue;
    const byName = new Map<string, KeptConversation>();
    for (const entry of (await sessionListFiles(sessionId, folderOf(store))) ??
      []) {
      const conversation = conversationOfStoreFile(store, entry.name);
      if (conversation === undefined || entry.type !== 'file') continue;
      const known = byName.get(conversation) ?? {
        conversation,
        paths: [],
        mtimeMs: 0,
      };
      known.paths.push(`${folderOf(store)}/${entry.name}`);
      known.mtimeMs = Math.max(known.mtimeMs, entry.mtimeMs);
      byName.set(conversation, known);
    }
    kept.push(...byName.values());
  }
  return kept;
}
