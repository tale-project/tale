import { parseRunStarter } from '../run-starter.ts';

// Synthetic agentSlug sentinels for ledger rows that have no real assistant
// owning the call. The usage metrics bucket each kind under its own sentinel,
// so the table of assistants names it precisely instead of collapsing
// everything into a single fallback.
// `__direct_api__` also names the model endpoints for API keys: a request
// relayed through `/api/v1/openai` or `/api/v1/anthropic` has no assistant,
// so it books under this sentinel, beside the person and the key.
export const DIRECT_API_AGENT_SLUG = '__direct_api__';
const CONNECTOR_SLUG = '__connector__';
export const TRANSCRIPTION_SLUG = '__transcription__';
export const TTS_SLUG = '__tts__';
// Embedding requests — the vectors knowledge indexing writes and every
// knowledge search reads with: their own row, never folded into an
// assistant's.
export const EMBEDDING_SLUG = '__embedding__';

/** The chat assistant every workspace has, which answers unless a project
 * agent does. A chat keeps no assistant of its own for it, so a reader of
 * chats fills this in. */
export const CHAT_ASSISTANT_SLUG = 'assistant';
/** The short call that names a new chat: apart from the chat's own, so what
 * a conversation cost and what naming it cost are two figures. */
export const TITLE_AGENT_SLUG = 'thread-title';
/** A reply rewritten with "Improve with AI" in the inbox. */
export const IMPROVE_AGENT_SLUG = 'inbox-improve';

// The ledger's `user_id` for spend that no PERSON is responsible for: a
// managed agent turn of an automation run that a trigger (schedule, webhook,
// event) started. Every other row names a member by bare user id. The read
// sides treat this subject as a bucket, never as a user: the usage page
// labels its row, the active-user count skips it, and the budget gate binds
// only the organization's caps (and a key's, were one involved) to it.
export const AUTOMATION_SUBJECT_ID = '__automation__';

/**
 * What asked for a booked call, in the order the pages list them:
 *
 *  - `chat`: the assistant's replies, with their titles, tools and images;
 *  - `agent`: a project agent working on a task;
 *  - `automation`: an automation's agents and AI steps;
 *  - `api`: the model endpoints for API keys;
 *  - `knowledge`: the vectors that index and search knowledge;
 *  - `voice`: speech, read aloud and written down;
 *  - `inbox`: a reply improved in the inbox.
 */
export const USAGE_SOURCES = [
  'chat',
  'agent',
  'automation',
  'api',
  'knowledge',
  'voice',
  'inbox',
] as const;

export type UsageSource = (typeof USAGE_SOURCES)[number];

export function isAutomationSubject(userId: string): boolean {
  return userId === AUTOMATION_SUBJECT_ID;
}

/**
 * The subject a ledger row's `user_id` names. Every lane books a bare user id
 * (or the automation sentinel) today, but rows the workflow lane wrote before
 * it derived the person from the run's starter carry the door forms verbatim
 * (`user:<id>`, `api-key:<id>`, `trigger:<id>`). History is not rewritten;
 * every reader folds those rows onto the person (or the sentinel for a
 * trigger) so one member is one row and one cap, whichever door booked it.
 * An unknown form stays as booked.
 */
export function usageLedgerSubject(userId: string): string {
  const starter = parseRunStarter(userId);
  switch (starter.kind) {
    case 'user':
    case 'api-key':
      return starter.userId;
    case 'trigger':
    case 'dispatch':
      return AUTOMATION_SUBJECT_ID;
    case 'unknown':
      return userId;
  }
}

/** Every `user_id` value a person's spend may be booked under — the bare id
 * and the legacy door forms — for a SQL `= ANY(...)` over the ledger. */
export function usageLedgerSubjectForms(userId: string): string[] {
  return [userId, `user:${userId}`, `api-key:${userId}`];
}

type UsageRowKind = 'llm' | 'connector' | 'transcription' | 'tts';

// Subset of usageLedger fields needed to classify a row by kind. Kept
// intentionally narrow so client and server code can share the helper without
// pulling in Convex schema types.
interface UsageLedgerDiscriminators {
  agentSlug?: string;
  model?: string;
  provider?: string;
  connectorName?: string;
  audioDurationSec?: number;
  characterCount?: number;
}

// Classify a usageLedger row by precedence over its natural discriminators.
// Order matters: connectorName beats audioDurationSec because a hypothetical
// audio-bearing connector is still a connector row first. TTS rows are
// identified by `characterCount` alone — character-billing is unique to TTS
// in the current schema, so the discriminator works regardless of whether
// the row carries the synthetic `TTS_SLUG` (legacy) or a real assistant
// `agentSlug` (post per-assistant-attribution).
//
// A discriminator counts only when it is a positive quantity: the ledger's
// upsert used to stamp `0` (never NULL) on `audio_duration_sec` and
// `character_count` the moment a bucket took its second request, so nearly
// every LLM bucket carries `0` seconds and `0` characters. A row with no
// audio is not a transcription; a row with no characters is not speech.
export function classifyUsageRow(row: UsageLedgerDiscriminators): UsageRowKind {
  if (row.connectorName !== undefined) return 'connector';
  if (row.audioDurationSec !== undefined && row.audioDurationSec > 0) {
    return 'transcription';
  }
  if (row.characterCount !== undefined && row.characterCount > 0) return 'tts';
  return 'llm';
}

// Resolve the bucket key for the table of assistants. TTS rows always bucket
// under the `TTS_SLUG` sentinel regardless of any stored `agentSlug` so voice
// cost surfaces as a row of its own there instead of silently folding into
// the calling agent's row (this also routes pre-change historical
// TTS rows correctly without a backfill). For other kinds, prefer the
// real `agentSlug` when present and fall back to the kind sentinel.
export function bucketAgentSlug(
  row: UsageLedgerDiscriminators,
  kind: UsageRowKind = classifyUsageRow(row),
): string {
  if (kind === 'tts') return TTS_SLUG;
  if (row.agentSlug !== undefined && row.agentSlug !== '') return row.agentSlug;
  switch (kind) {
    case 'connector':
      return CONNECTOR_SLUG;
    case 'transcription':
      return TRANSCRIPTION_SLUG;
    case 'llm':
      return DIRECT_API_AGENT_SLUG;
  }
}

export function isDirectApiSlug(slug: string): boolean {
  return slug === DIRECT_API_AGENT_SLUG;
}

export function isTranscriptionSlug(slug: string): boolean {
  return slug === TRANSCRIPTION_SLUG;
}

export function isTtsSlug(slug: string): boolean {
  return slug === TTS_SLUG;
}

export function isEmbeddingSlug(slug: string): boolean {
  return slug === EMBEDDING_SLUG;
}

// True for any sentinel slug — used by the UI to suppress drilldown click
// affordance on rows that don't represent a real agent.
export function isSyntheticAgentSlug(slug: string): boolean {
  return (
    isDirectApiSlug(slug) ||
    slug === CONNECTOR_SLUG ||
    isTranscriptionSlug(slug) ||
    isTtsSlug(slug) ||
    isEmbeddingSlug(slug)
  );
}
