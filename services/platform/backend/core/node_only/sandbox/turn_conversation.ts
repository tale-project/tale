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

import {
  conversationOfStoreFile,
  conversationStoreFile,
} from '../../../../lib/harnesses/exec-builder';
import { loadHarnesses } from '../../lib/providers/load_system_config';
import { sessionListFiles } from './helpers/session_client';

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
 * Where a turn finds the conversation it is to continue. A handle is found
 * only in the file its conversation was begun in, and one begun before its
 * family had a file is in the file the workspace shared. The family's own
 * file tells the two apart: every conversation begun since is in it, so while
 * it does not exist, the handle is from before, and the turn goes on in the
 * shared file. With neither file there is nothing to continue, and the turn
 * starts afresh, as for any lost handle.
 *
 * Asked at each start that resumes and never remembered: only the files
 * themselves stay true across a clean-up, a rollback and a server of the
 * release before. Best-effort: a listing that fails is logged and leaves the
 * handle in the family's own file, where all but the oldest are.
 */
export async function locateTurnConversation(args: {
  sessionId: string;
  harness: string;
  /** What the lane calls the family; see {@link conversationName}. */
  family: string;
  resume?: string;
}): Promise<TurnConversation> {
  const conversation = conversationName(args.family);
  if (args.resume === undefined) return { conversation };
  const own = { conversation, resume: args.resume };
  const store = loadHarnesses().find((h) => h.slug === args.harness)?.exec
    .conversationStore;
  if (store === undefined) return own;
  let names: Set<string>;
  try {
    const entries = await sessionListFiles(args.sessionId, folderOf(store));
    names = new Set((entries ?? []).map((entry) => entry.name));
  } catch (err) {
    console.warn(
      `[harness-turn] ${args.sessionId}: the conversations of ${args.harness} could not be listed; continuing in the turn's own:`,
      err,
    );
    return own;
  }
  if (names.has(conversationStoreFile(store, conversation))) return own;
  if (names.has(store.sharedFile)) return { ...own, inSharedStore: true };
  console.warn(
    `[harness-turn] ${args.sessionId}: the conversation this turn was to continue is no longer in the workspace — starting afresh`,
  );
  return { conversation };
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
