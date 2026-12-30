import type { Sql, TransactionSql } from 'postgres';

/**
 * Platform rate limiting on Postgres — the 0.5 replacement for
 * `@convex-dev/rate-limiter` (shard fields dropped: a single atomic UPSERT
 * per charge doesn't OCC-conflict the way Convex writes did). Charges run
 * inside the caller's transaction when one exists, so a rolled-back request
 * also rolls back its charge — matching 0.4 semantics, including under
 * serializable retry (the retry's re-charge lands on the rolled-back state).
 *
 * Every rule in `RATE_LIMITS` is charged by a live door — `rate-limit.test.ts`
 * fails on a rule nothing charges, so the catalog reads as the list of what
 * IS limited, never as what 0.4 once limited. Add the rule and its charge in
 * the same change.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface TokenBucketRule {
  kind: 'token bucket';
  /** Tokens added per `period`. */
  rate: number;
  period: number;
  capacity: number;
}

export interface FixedWindowRule {
  kind: 'fixed window';
  /** Requests allowed per `period` window. */
  rate: number;
  period: number;
}

export type RateLimitRule = TokenBucketRule | FixedWindowRule;

/** The rules the platform's doors charge, grouped by tier. */
export const RATE_LIMITS = {
  // TIER 2: external API calls
  // An organization's automation steps calling outside APIs through the
  // HTTP connector, across the deployment. How many run at once is the
  // native's own per-process gate.
  'automation:http': {
    kind: 'token bucket',
    rate: 120,
    period: MINUTE,
    capacity: 120,
  },
  // An organization's runs that are never stored — tries of a draft, tests
  // run by hand — counted per execution (a suite charges its tests). They
  // run in the API process, which also caps how many run at once.
  'automation:bench': {
    kind: 'token bucket',
    rate: 120,
    period: MINUTE,
    capacity: 240,
  },
  'external:onedrive-list': {
    kind: 'token bucket',
    rate: 100,
    period: MINUTE,
    capacity: 120,
  },
  'external:onedrive-read': {
    kind: 'token bucket',
    rate: 50,
    period: MINUTE,
    capacity: 60,
  },
  // The Google Drive picker and import lanes: the OneDrive twins' budgets,
  // in buckets of their own.
  'external:google-drive-list': {
    kind: 'token bucket',
    rate: 100,
    period: MINUTE,
    capacity: 120,
  },
  'external:google-drive-read': {
    kind: 'token bucket',
    rate: 50,
    period: MINUTE,
    capacity: 60,
  },
  // The WebDAV file source's picker and import lanes (a member's own NAS or
  // file server — one request per folder opened, per file read): the drives'
  // budgets, in buckets of their own.
  'external:webdav-source-list': {
    kind: 'token bucket',
    rate: 100,
    period: MINUTE,
    capacity: 120,
  },
  'external:webdav-source-read': {
    kind: 'token bucket',
    rate: 50,
    period: MINUTE,
    capacity: 60,
  },

  // A person listing a provider's models with a key the dialog holds or a
  // credential they name: each call goes out to the endpoint uncached, so
  // the budget is what keeps the button from probing keys against it.
  'provider:catalog-check': {
    kind: 'token bucket',
    rate: 10,
    period: MINUTE,
    capacity: 20,
  },

  // A person asking for the model prices to be read now: one public price
  // list for the whole deployment, whoever asks.
  'provider:price-refresh': { kind: 'fixed window', rate: 6, period: HOUR },

  // One project's metrics fold up to two years of its tasks and changes, for
  // anyone who can read the project.
  'metrics:project': {
    kind: 'token bucket',
    rate: 60,
    period: MINUTE,
    capacity: 60,
  },
  // A PDF report of the metrics reads up to two years of usage, chats, runs
  // and tasks at once.
  'metrics:report': {
    kind: 'token bucket',
    rate: 10,
    period: MINUTE,
    capacity: 10,
  },

  // TIER 3: file & folder operations
  'folder:mutate': { kind: 'fixed window', rate: 60, period: MINUTE },
  'file:upload': { kind: 'fixed window', rate: 50, period: MINUTE },
  'file:rag-retry': { kind: 'fixed window', rate: 10, period: MINUTE },

  // TIER 3.55: knowledge entries
  'knowledge:mutate': {
    kind: 'token bucket',
    rate: 10,
    period: MINUTE,
    capacity: 20,
  },
  // Agents writing entries (`knowledge_entry_write`) draw on a budget of
  // their own per organization, so an agent that loops on its writes runs
  // dry here while people's edits keep `knowledge:mutate` to themselves.
  'knowledge:agent-write': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },

  // TIER 3.6: projects
  'project:create': {
    kind: 'token bucket',
    rate: 30,
    period: MINUTE,
    capacity: 40,
  },
  'project:delete-cascade': {
    kind: 'token bucket',
    rate: 5,
    period: MINUTE,
    capacity: 8,
  },

  // TIER 3.7: tasks
  'task:create': {
    kind: 'token bucket',
    rate: 60,
    period: MINUTE,
    capacity: 90,
  },
  'task:comment': {
    kind: 'token bucket',
    rate: 60,
    period: MINUTE,
    capacity: 90,
  },

  // TIER 4: security
  'security:sse-auth': {
    kind: 'token bucket',
    rate: 60,
    period: MINUTE,
    capacity: 120,
  },
  'security:login-ip': { kind: 'fixed window', rate: 30, period: MINUTE },
  // Per user: one newsletter can carry dozens of remote images, and the
  // browser asks for all of them at once when the message opens.
  'security:image-proxy': {
    kind: 'token bucket',
    rate: 300,
    period: MINUTE,
    capacity: 600,
  },
  'webdav:auth-fail-ip': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  'webdav:auth-fail-org': {
    kind: 'token bucket',
    rate: 300,
    period: MINUTE,
    capacity: 600,
  },
  'webdav:app-password-create': {
    kind: 'fixed window',
    rate: 20,
    period: HOUR,
  },

  // TIER 5: workflow / agent / REST / runtime operations
  'connector:slack-events': {
    kind: 'token bucket',
    rate: 120,
    period: MINUTE,
    capacity: 240,
  },
  'rest:api': {
    kind: 'token bucket',
    rate: 120,
    period: MINUTE,
    capacity: 200,
  },
  // The inbound automation webhook door, which no key authenticates: every
  // delivery is charged to its sender's IP (trusted-proxy-derived, like
  // `rest:auth-fail-ip`) BEFORE the token is hashed or looked up, and an
  // accepted token's trigger has a budget of its own — the run-start lane's
  // size, since a delivery costs a durable run — so a leaked URL can start
  // at most a bounded number of runs a minute.
  'webhook:ip': {
    kind: 'token bucket',
    rate: 120,
    period: MINUTE,
    capacity: 240,
  },
  'webhook:trigger': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  // Bearer keys that FAIL to authenticate at the /api/v1 door, keyed on
  // the trusted-proxy-derived client IP — the pre-auth lane, so a stranger
  // never draws from a key holder's `rest:api` budget (the `webdav:auth-
  // fail-ip` posture on the REST door).
  'rest:auth-fail-ip': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  // The trusted-headers hand-off door: a presented key that resolves to no
  // live row is charged to the source IP before it learns anything — the
  // `rest:auth-fail-ip` posture on the browser-facing door.
  'trusted-headers:auth-fail-ip': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  'rest:execute': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  // Settings changes over MCP (`apply_settings`): a coding agent loops, and
  // every change runs a native writer that may snapshot a history file or
  // reach a vendor, so a key holder's changes have a budget of their own.
  'rest:settings': {
    kind: 'token bucket',
    rate: 30,
    period: MINUTE,
    capacity: 60,
  },
  // Coding agents that register themselves with the sign-in server (open
  // dynamic client registration, `auth/agent-oauth.ts`): a source registers
  // at most ten clients an hour, and the deployment 500 a day, before the
  // provider sees the request.
  'oauth:register-ip': { kind: 'fixed window', rate: 10, period: HOUR },
  'oauth:register-global': { kind: 'fixed window', rate: 500, period: DAY },
  // A token request the provider refused, charged to its source after the
  // answer: hosted agents share egress addresses, so a token request that
  // works costs nothing.
  'oauth:token-fail-ip': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  // The sandbox-device door: a join token or device secret that matches
  // nothing is charged to its source IP — the trusted-headers posture.
  'sandbox-devices:auth-fail-ip': {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 40,
  },
  'rest:upload': {
    kind: 'token bucket',
    rate: 240,
    period: MINUTE,
    capacity: 300,
  },

  // TIER 6: maintenance
  'cleanup:tts': { kind: 'token bucket', rate: 1, period: HOUR, capacity: 1 },

  // TIER 7: governance
  'governance:dsar_request': { kind: 'fixed window', rate: 5, period: DAY },

  // TIER 8: TTS
  'tts:synthesize:user': {
    kind: 'token bucket',
    rate: 40,
    period: MINUTE,
    capacity: 60,
  },
  'tts:synthesize:org': {
    kind: 'token bucket',
    rate: 200,
    period: MINUTE,
    capacity: 400,
  },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof RATE_LIMITS;

export type RateLimitResult = { ok: true } | { ok: false; retryAfter: number };

export class RateLimitExceededError extends Error {
  readonly retryAfter: number;

  constructor(message: string, retryAfter: number) {
    super(message);
    this.name = 'RateLimitExceededError';
    this.retryAfter = retryAfter;
  }
}

/** The clock every charge reads: the wall clock, unless a test holds it.
 * `Date.now` is looked up at each call, so a test that stubs it is still
 * read. */
let rateLimitNow: () => number = () => Date.now();

/**
 * Test seam: charges read `now` instead of the wall clock until the returned
 * restore is called. A proof that a spent budget refuses, and serves again
 * once its wait has passed, holds the clock still and moves it by exactly
 * the wait, so how long the machine takes between two calls refills nothing.
 */
export function setRateLimitClockForTests(now: () => number): () => void {
  const previous = rateLimitNow;
  rateLimitNow = now;
  return () => {
    rateLimitNow = previous;
  };
}

/**
 * Charge `count` against a rule. One atomic UPSERT; over-limit charges leave
 * the stored state untouched and report `retryAfter` (ms). Pass a
 * transaction to tie the charge to the caller's commit/rollback.
 */
export async function limitRate(
  sql: Sql | TransactionSql,
  name: RateLimitName,
  opts: { key: string; count?: number },
): Promise<RateLimitResult> {
  const rule: RateLimitRule = RATE_LIMITS[name];
  const count = opts.count ?? 1;
  const now = rateLimitNow();

  if (rule.kind === 'token bucket') {
    if (count > rule.capacity) {
      return { ok: false, retryAfter: rule.period };
    }
    const ratePerMs = rule.rate / rule.period;
    const rows = await sql<{ value: string }[]>`
      INSERT INTO app.rate_limits AS rl (name, key, value, ts)
      VALUES (${name}, ${opts.key}, ${rule.capacity - count}, ${now})
      ON CONFLICT (name, key) DO UPDATE SET
        value = LEAST(
          ${rule.capacity}::double precision,
          rl.value + (${now} - rl.ts) * ${ratePerMs}::float8
        ) - ${count},
        ts = ${now}
      WHERE LEAST(
          ${rule.capacity}::double precision,
          rl.value + (${now} - rl.ts) * ${ratePerMs}::float8
        ) >= ${count}
      RETURNING value::text
    `;
    if (rows.length > 0) {
      return { ok: true };
    }
    const available = await readTokens(sql, name, opts.key, rule, now);
    const deficit = count - available;
    return { ok: false, retryAfter: Math.ceil(deficit / ratePerMs) };
  }

  const windowStart = Math.floor(now / rule.period) * rule.period;
  if (count > rule.rate) {
    return { ok: false, retryAfter: windowStart + rule.period - now };
  }
  const rows = await sql<{ value: string }[]>`
    INSERT INTO app.rate_limits AS rl (name, key, value, ts)
    VALUES (${name}, ${opts.key}, ${count}, ${windowStart})
    ON CONFLICT (name, key) DO UPDATE SET
      value = CASE WHEN rl.ts = ${windowStart}
                   THEN rl.value + ${count} ELSE ${count} END,
      ts = ${windowStart}
    WHERE (CASE WHEN rl.ts = ${windowStart} THEN rl.value ELSE 0 END)
          + ${count} <= ${rule.rate}
    RETURNING value::text
  `;
  if (rows.length > 0) {
    return { ok: true };
  }
  return { ok: false, retryAfter: windowStart + rule.period - now };
}

async function readTokens(
  sql: Sql | TransactionSql,
  name: string,
  key: string,
  rule: TokenBucketRule,
  now: number,
): Promise<number> {
  const rows = await sql<{ value: string; ts: string }[]>`
    SELECT value::text, ts::text FROM app.rate_limits
    WHERE name = ${name} AND key = ${key}
  `;
  const row = rows[0];
  if (!row) {
    return rule.capacity;
  }
  const refilled =
    Number(row.value) + (now - Number(row.ts)) * (rule.rate / rule.period);
  return Math.min(rule.capacity, refilled);
}

function throwIfLimited(name: RateLimitName, result: RateLimitResult): void {
  if (!result.ok) {
    throw new RateLimitExceededError(
      `Rate limit exceeded for ${name}. Try again in ${Math.ceil(result.retryAfter / 1000)} seconds.`,
      result.retryAfter,
    );
  }
}

/** Charge an org-scoped rule; throws `RateLimitExceededError` when over. */
export async function checkOrganizationRateLimit(
  sql: Sql | TransactionSql,
  name: RateLimitName,
  organizationId: string,
  count = 1,
): Promise<void> {
  throwIfLimited(
    name,
    await limitRate(sql, name, { key: `org:${organizationId}`, count }),
  );
}

/** Charge a user-scoped rule; throws `RateLimitExceededError` when over. */
export async function checkUserRateLimit(
  sql: Sql | TransactionSql,
  name: RateLimitName,
  userId: string,
  count = 1,
): Promise<void> {
  throwIfLimited(
    name,
    await limitRate(sql, name, { key: `user:${userId}`, count }),
  );
}

/** Charge an IP-scoped rule; throws `RateLimitExceededError` when over. */
export async function checkIpRateLimit(
  sql: Sql | TransactionSql,
  name: RateLimitName,
  ip: string,
  count = 1,
): Promise<void> {
  throwIfLimited(name, await limitRate(sql, name, { key: `ip:${ip}`, count }));
}

/** Charge a rule keyed on a resource the caller names (`trigger:<id>`);
 * throws `RateLimitExceededError` when over. */
export async function checkKeyedRateLimit(
  sql: Sql | TransactionSql,
  name: RateLimitName,
  key: string,
  count = 1,
): Promise<void> {
  throwIfLimited(name, await limitRate(sql, name, { key, count }));
}
