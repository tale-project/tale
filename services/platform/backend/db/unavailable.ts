import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Whether the database is unavailable — restarting, failing over, a host
 * that is down — as opposed to a statement that failed against a healthy
 * connection.
 *
 * Managed upgrades recreate `db` on every release and on-prem hosts
 * restart, so this is an operational event, not a defect: a request answers
 * a retryable 503 (`error-reporting.ts`), the `/events` stream backs off
 * (`realtime/sse.ts`), a job fails for pg-boss to retry (`jobs/runner.ts`),
 * pg-boss's failing polls log one line per outage (`jobs/boss.ts`), a process
 * that starts meanwhile waits for the database before it migrates
 * (`db/migrate.ts`) and for the knowledge database before it checks the
 * search indexes there (`domains/knowledge/boot.ts`), and none of them
 * reports an error.
 *
 * Deliberately narrower than its two neighbours. `isTransientDbError`
 * (`@tale/shared/db/retry`) decides whether to rerun an operation in place
 * and also retries resource exhaustion (53xxx); `isConnectionFailure`
 * (`core/knowledge/pool.ts`) judges reachability and counts rejected
 * credentials (28xxx) and a missing database (3D000). Those need an operator,
 * not a retry, so they stay out of this one and keep being reported.
 *
 * A knowledge database is not the platform's. The knowledge pools
 * (`core/knowledge/pool.ts`) are postgres.js clients too — the deployment's
 * default corpus database and each organization's own — and an error says
 * nothing of which client raised it, so they mark what they reject a query
 * with ({@link markKnowledgeDatabaseError}). A marked error never reads as
 * the platform's database going away: {@link knowledgeDatabaseUnavailable}
 * judges it by the same rule, and the doors answer it with a code of its own,
 * `KNOWLEDGE_DATABASE_UNAVAILABLE`. What waits either out alike — a boot
 * step, the scan of a corpus's indexes, a job — asks
 * {@link isAnyDatabaseUnavailable}.
 */

/**
 * How long the database may stay unavailable and still count as a routine
 * restart: only logged, never reported. `/events` reports an outage that
 * outlasts it, once, at warning level (`realtime/sse.ts`); a process that
 * starts during an outage waits this long for the database before its boot
 * fails and is reported (`db/migrate.ts`), and this long for the knowledge
 * database before it boots without the steps that need it and reports that
 * once (`domains/knowledge/boot.ts`).
 */
export const ROUTINE_RESTART_MS = 60_000;

/** admin_shutdown, crash_shutdown, cannot_connect_now: the server is going
 * away, or not taking connections yet. */
const UNAVAILABLE_SQLSTATES: ReadonlySet<string> = new Set([
  '57P01',
  '57P02',
  '57P03',
]);

/** postgres.js's own connection-lifecycle codes. */
const POSTGRES_JS_CODES: ReadonlySet<string> = new Set([
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);

/** node-postgres raises its closed-socket and connect-timeout errors — the
 * counterparts of postgres.js's `CONNECTION_CLOSED` and `CONNECT_TIMEOUT` —
 * with no code at all. */
const NODE_POSTGRES_MESSAGES: ReadonlySet<string> = new Set([
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
]);

/** Socket errors on the way to the server. Any client raises these — the
 * object store's, a model provider's, the sandbox's — so they count only
 * for an error that came from a database client. */
const SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  // No route to the server's host or network — a host that is down, or one
  // whose network is not up yet as it boots.
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** How far down a `cause` chain the classifier looks. */
const MAX_CAUSE_DEPTH = 5;

export interface DatabaseErrorOrigin {
  /**
   * The caller knows the error came from a database client, so a bare
   * socket error counts. Better Auth's pool is node-postgres, whose socket
   * errors carry no mark of where they came from; the key lookup and the
   * session read touch nothing else.
   */
  fromDatabase?: boolean;
}

/** Which knowledge database raised an error: the deployment's default corpus
 * database, or one an organization brought itself. */
export type KnowledgeDatabase = 'deployment' | 'organization';

/** The errors a knowledge pool rejected a query with, and whose database it
 * was. Weak, so a mark lives exactly as long as its error. */
const knowledgeErrors = new WeakMap<object, KnowledgeDatabase>();

/**
 * Mark `error` as raised by a knowledge database — `core/knowledge/pool.ts`
 * marks every rejection as it leaves the client; the error itself is not
 * touched. The first mark wins. Answers whether this call made it: every
 * query queued on a connection that fails is rejected with the same error,
 * so a caller counts that failure once.
 */
export function markKnowledgeDatabaseError(
  error: unknown,
  database: KnowledgeDatabase,
): boolean {
  if (error === null || typeof error !== 'object') return false;
  if (knowledgeErrors.has(error)) return false;
  knowledgeErrors.set(error, database);
  return true;
}

/**
 * Whether `error` — or an error in its `cause` chain — says the platform's
 * database is unavailable: SQLSTATE 57P01/57P02/57P03 or class 08 (either
 * driver), one of postgres.js's connection-lifecycle codes, node-postgres's
 * closed-socket or connect-timeout error, or a refused, reset, unreachable,
 * unresolved or timed-out socket on a database client's query. Never one a
 * knowledge database raised: that is {@link knowledgeDatabaseUnavailable}'s.
 */
export function isDatabaseUnavailable(
  error: unknown,
  origin: DatabaseErrorOrigin = {},
): boolean {
  const found = unavailableLink(error, origin.fromDatabase === true);
  return found !== undefined && found.knowledge === undefined;
}

/** postgres.js raises these only for a client its owner ended
 * (`CONNECTION_ENDED`) or destroyed (`CONNECTION_DESTROYED`): the app's pool
 * as the process shuts down, a knowledge pool the platform retired while a
 * query still held it — a defect, never the database's outage. */
const SELF_ENDED_CODES: ReadonlySet<string> = new Set([
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);

/**
 * Which knowledge database `error` says is unavailable, or null: the rule
 * {@link isDatabaseUnavailable} applies to the platform's, for an error a
 * knowledge pool marked ({@link markKnowledgeDatabaseError}) — except a pool
 * the platform ended or destroyed itself, a defect to report. Rejected
 * credentials (28xxx) and a missing database (3D000) stay out as well: an
 * organization's own database answering them needs its operator.
 */
export function knowledgeDatabaseUnavailable(
  error: unknown,
): KnowledgeDatabase | null {
  const found = unavailableLink(error, false);
  if (found?.knowledge === undefined) return null;
  const code: unknown = Reflect.get(found.link, 'code');
  return typeof code === 'string' && SELF_ENDED_CODES.has(code)
    ? null
    : found.knowledge;
}

/**
 * Whether `error` says a database is unavailable, whichever it is: the
 * platform's ({@link isDatabaseUnavailable}) or a knowledge database
 * ({@link knowledgeDatabaseUnavailable}). For what waits either out alike: a
 * boot step's wait (`db/boot-wait.ts`), whose clock is the one database its
 * steps run on, the knowledge database's boot steps
 * (`domains/knowledge/boot.ts`) and its index scan
 * (`core/knowledge/index_health.ts`), a log line ({@link logDetail}). What
 * answers, reports or names the two apart asks each.
 */
export function isAnyDatabaseUnavailable(
  error: unknown,
  origin: DatabaseErrorOrigin = {},
): boolean {
  return (
    isDatabaseUnavailable(error, origin) ||
    knowledgeDatabaseUnavailable(error) !== null
  );
}

/** The first link of `error`'s cause chain that says a database is
 * unavailable, with the knowledge database that raised it when one did: the
 * mark on that link or on an error that wraps it. A marked error came from a
 * database client, so a bare socket error counts under it. */
function unavailableLink(
  error: unknown,
  fromDatabase: boolean,
):
  | { readonly link: object; readonly knowledge: KnowledgeDatabase | undefined }
  | undefined {
  let knowledge: KnowledgeDatabase | undefined;
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return undefined;
    knowledge ??= knowledgeErrors.get(current);
    if (
      signalsUnavailability(current, fromDatabase || knowledge !== undefined)
    ) {
      return { link: current, knowledge };
    }
    current = Reflect.get(current, 'cause');
  }
  return undefined;
}

function signalsUnavailability(error: object, fromDatabase: boolean): boolean {
  const code: unknown = Reflect.get(error, 'code');
  if (typeof code === 'string') {
    if (UNAVAILABLE_SQLSTATES.has(code)) return true;
    // SQLSTATE class 08, connection_exception: 08000, 08006, 08001, …
    if (code.length === 5 && code.startsWith('08')) return true;
    if (POSTGRES_JS_CODES.has(code)) return true;
    if (SOCKET_CODES.has(code))
      return fromDatabase || stampedByPostgresJs(error);
  }
  const message: unknown = Reflect.get(error, 'message');
  return typeof message === 'string' && NODE_POSTGRES_MESSAGES.has(message);
}

/** postgres.js stamps every error it rejects a query with — a refused
 * connection included — with the statement's `query` and `parameters`
 * (`queryError`), before the statement text even exists. */
function stampedByPostgresJs(error: object): boolean {
  return Object.hasOwn(error, 'query') && Object.hasOwn(error, 'parameters');
}

/** One line for a log: the code, when the message does not already name
 * it, then the message. Reads any object that carries a message — pg-boss
 * re-emits an error as a plain copy of its fields (`jobs/boss.ts`). */
export function describeDatabaseError(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error);
  const rawMessage: unknown = Reflect.get(error, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage : '';
  const code: unknown = Reflect.get(error, 'code');
  if (typeof code !== 'string' || message.includes(code)) return message;
  return message === '' ? code : `${code} ${message}`;
}

/**
 * What to hand `console` for a failure that may be a database going away —
 * the platform's or a knowledge database: the one line
 * {@link describeDatabaseError} writes when it is, the error itself, stack
 * and all, when it is not. A restart fails every query in flight, and a log
 * that printed each one's stack buried the lines around it; a defect still
 * prints the evidence it needs.
 *
 * Every statement postgres.js rejects is stamped as its own, so a refused
 * socket on the app's pool counts without help. Say `fromDatabase` only for a
 * catch that holds database calls alone: the same socket error from a model
 * provider's `fetch` is the provider's, and keeps its cause and stack.
 */
export function logDetail(
  error: unknown,
  origin: DatabaseErrorOrigin = {},
): unknown {
  return isAnyDatabaseUnavailable(error, origin)
    ? describeDatabaseError(error)
    : error;
}

/**
 * A database error a library logged and replaced — Better Auth's session
 * read catches its adapter's error, logs it, and throws its own
 * `INTERNAL_SERVER_ERROR` in its place. From 1.7.16 the replacement carries the
 * adapter's error as its cause, but a node-postgres socket error there does not
 * say it came from the database, so a handler that judged by the replacement
 * alone would read a database restart as a defect in every session-gated
 * request. The library's logger notes the original here (`auth/auth.ts`), in a
 * slot that lives as long as the request.
 */
const swallowed = new AsyncLocalStorage<{ error?: unknown }>();

/** Run `next` — the rest of a request — with a slot for a database error
 * a library swallows on the way (`app.ts` wraps every request in it). */
export function runWithSwallowedDatabaseErrors<T>(
  next: () => Promise<T>,
): Promise<T> {
  return swallowed.run({}, next);
}

/** Note `error` when it says the database is unavailable. The first note
 * wins; outside a request this does nothing. */
export function noteSwallowedDatabaseError(error: unknown): void {
  const slot = swallowed.getStore();
  if (slot === undefined || slot.error !== undefined) return;
  if (isDatabaseUnavailable(error, { fromDatabase: true })) slot.error = error;
}

/**
 * The database error a library swallowed while this request ran, if any —
 * what {@link noteSwallowedDatabaseError} kept. For an answer the library
 * built itself from a failed read, such as Better Auth's 401 for a session it
 * could not look up, which no error handler ever sees.
 */
export function swallowedDatabaseError(): unknown {
  return swallowed.getStore()?.error;
}

/**
 * The database error behind `error`, or `undefined` when the database is not
 * why the request failed: `error` itself when it says the database is
 * unavailable, else — when `error` is a library's own 500 — the
 * database error noted while this request ran.
 */
export function databaseUnavailableCause(
  error: unknown,
  origin: DatabaseErrorOrigin = {},
): unknown {
  if (isDatabaseUnavailable(error, origin)) return error;
  return isBareServerError(error) ? swallowed.getStore()?.error : undefined;
}

/** Better Auth's `APIError` for a 500 it raised in place of the real
 * error. */
function isBareServerError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  return (
    Reflect.get(error, 'statusCode') === 500 ||
    Reflect.get(error, 'status') === 'INTERNAL_SERVER_ERROR'
  );
}
