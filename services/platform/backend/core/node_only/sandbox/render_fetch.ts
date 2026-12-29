'use node';

/**
 * The crawler's render lane: fetch a batch of HTML pages through a headless
 * browser inside an ephemeral sandbox session, so JS-rendered sites (SPA
 * shells) yield their real content. This finishes wiring the `render`
 * session lane the platform already scaffolds (`sessionIdForRender`,
 * `ownerType: 'render'` with its own org quota).
 *
 * Division of labour with the crawl engine: the engine's plain probe GET
 * remains the authority on page LIFECYCLE (2xx/404/deletes, size caps,
 * content-type dispatch, SSRF guards for every byte download) — the render
 * worker only turns an already-probed HTML page into its rendered DOM.
 * Binaries never enter the sandbox.
 *
 * Failure semantics are two-tier by design:
 *  - Infra failures (quota, session create, exec transport, no output file,
 *    a worker that stopped before it attempted a page) THROW — the caller
 *    fails the whole scan visibly and retries next interval; per-page
 *    `fail_count` is never charged for a down sandbox.
 *    The worker reports the lane's own faults the same way, as a `halted`
 *    marker beside its pages: the egress proxy refusing the tunnel, or the
 *    browser gone — the caller stores what rendered and throws for the rest.
 *  - Per-URL render outcomes (nav timeout, blocked redirect, oversized DOM,
 *    a page that held the browser until the worker was cut off) come back
 *    as `failed` and are charged to that page alone. A navigation
 *    the browser lost (a crashed helper process, an aborted document) is
 *    retried once in a fresh context; when that fails too the outcome is
 *    `failed` with `transient` set, and the caller records it without a
 *    strike (`lib/knowledge/crawl-parse.ts`, the failure classes). So is a
 *    page the batch's end cut off before it had its own time.
 *
 * A page's status is its last document's, with the bot-check headers that
 * document carried (`BOT_CHECK_HEADERS`): a site's bot check whose script
 * passes in the browser reloads the page, so the navigation's first answer
 * is the check, and the page the browser ends on answered the reload. A
 * check whose page holds text (Cloudflare's) settles before its script is
 * done, so while the last document still carries a check's mark the worker
 * waits for the next one, within the page's own time.
 *
 * One session per batch, destroyed in `finally` — a session never spans
 * loop iterations or scan continuation links. A batch whose create failed
 * never had a session to destroy there: its row is left `failed` for the
 * sandbox watchdog to collect (`settleFailedCreate`).
 */

import { z } from 'zod';

import {
  RENDER_CRASH_ERROR_PATTERN,
  RENDER_PROXY_ERROR_PATTERN,
  RENDER_UNFINISHED_REASON,
  type RenderLaneHalt,
} from '../../../../lib/knowledge/crawl-parse';
import { BOT_CHECK_HEADERS } from '../../../../lib/net/bot-check';
import { crawlerUserAgent } from '../../knowledge/crawler_identity';
import type { ActionCtx } from '../../lib/ctx';
import { internal } from '../../lib/handler_names';
import { sessionIdForRender } from '../../sandbox/session_naming';
import {
  SessionDuplicateError,
  sessionCreate,
  sessionDestroy,
  sessionDestroyIfIdle,
  sessionIsAlive,
  sessionReadFile,
  sessionStageFiles,
  SpawnerBusyError,
} from './helpers/session_client';
import { RENDERED_LAYOUT_SCRIPT } from './render_layout';
import { runStepsInSession } from './session_exec';

/** Per-page navigation budget inside the worker. */
const RENDER_PAGE_TIMEOUT_MS = 20_000;
/** How long the worker waits for network-idle after DOMContentLoaded. */
const RENDER_IDLE_TIMEOUT_MS = 5_000;
/** The worker stops STARTING pages this far before the exec hard kill, so
 * it always exits cleanly with its partial results on disk. */
const WORKER_EXIT_MARGIN_MS = 20_000;
/** How long a render session may sit with nothing running before the
 * spawner reaps it. A batch keeps it busy throughout: its exec (at most
 * four minutes, the crawl's own cap) holds the session whatever its length,
 * and the create, staging, read-back and destroy around it are seconds
 * apart. The window only matters for a session whose batch died before its
 * destroy (the action was killed): such an orphan holds one of the
 * organization's render slots until the spawner reaps it, which would
 * otherwise take the deployment's whole idle window (30 minutes by
 * default). */
const RENDER_SESSION_IDLE_MS = 3 * 60_000;
/** Rendered-DOM caps in BYTES: per page, and for the whole output file —
 * `sessionReadFile` serves at most 20MB, and an output the host cannot read
 * back fails the batch deterministically (the crawl would retry the same
 * batch forever), so the worker bounds the serialized file before it admits
 * each page. */
export const RENDER_MAX_HTML_BYTES = 6 * 1024 * 1024;
const RENDER_MAX_TOTAL_BYTES = 15 * 1024 * 1024;

/** The bot-check headers (`BOT_CHECK_HEADERS`) of the document a page
 * ended on, when it carried any: a check the browser did not get past. */
type RenderedHeaders = Readonly<Record<string, string>>;

export type RenderPageOutcome =
  | {
      kind: 'ok';
      status: number;
      finalUrl: string;
      html: string;
      headers?: RenderedHeaders;
    }
  | {
      kind: 'failed';
      reason: string;
      /** The browser lost this navigation twice (a crashed helper process,
       * an aborted document), or the batch ended under a page it had
       * started too late: the row records the reason, uncharged. */
      transient: boolean;
      headers?: RenderedHeaders;
      /** The site answered 429 and no bot check marked the answer: it asks
       * for a wait, named by `retryAfter` when its `Retry-After` did. */
      rateLimit?: { readonly retryAfter: string | null };
    }
  | { kind: 'not_attempted' };

/** One batch as the worker left it: an outcome per URL, and why it stopped
 * early when it did — a lane fault the caller fails the scan over. */
export interface RenderBatchResult {
  readonly outcomes: Map<string, RenderPageOutcome>;
  readonly halted: RenderLaneHalt | null;
}

export interface RenderBatchArgs {
  organizationId: string;
  urls: readonly string[];
  /** Unique per batch — feeds the session id AND the per-owner slot, so
   * concurrent batches (different domains, same org) never collide. */
  batchKey: string;
  /** Wall-clock budget for the sandbox exec, already clamped by the caller
   * against its own action deadline. */
  execTimeoutMs: number;
  /** The site's robots.txt `Crawl-delay`, in ms — the pause the worker
   * keeps between two page loads (2026-09-18 evaluation, J6-8). */
  crawlDelayMs?: number;
  /** Who the session row names as its creator: the crawler by default, the
   * member whose chat asked for the page otherwise. */
  createdBy?: string;
  /** How the browser introduces itself: the crawler's `TaleBot` token by
   * default; a chat read, which never consults robots.txt, carries its own. */
  userAgent?: string;
}

/**
 * The organization's render-session budget is spent (`QUOTA_EXCEEDED` from
 * the slot reservation): every session is held by another scan. Not an
 * infrastructure failure — the caller waits for a slot or defers the batch
 * to its next link; failing the scan over it discarded everything the scan
 * had fetched (2026-09-18 evaluation, J6-3).
 */
export class RenderCapacityError extends Error {
  /** When to ask again, from a sandbox host that keeps a first-come line
   * and said when this render's place comes up; undefined otherwise. */
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'RenderCapacityError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** A sandbox host that keeps a first-come line says when the render's
 * place comes up; a waiting scan asks again then, within these bounds. */
const RENDER_QUEUED_POLL_MIN_MS = 5_000;
const RENDER_QUEUED_POLL_MAX_MS = 60_000;

/** How long a render refused for room waits before asking again: its
 * place's hint when the host gave one, else the caller's own poll. */
export function renderCapacityPollMs(
  error: RenderCapacityError,
  fallbackMs: number,
): number {
  if (error.retryAfterMs === undefined) return fallbackMs;
  return Math.min(
    Math.max(error.retryAfterMs, RENDER_QUEUED_POLL_MIN_MS),
    RENDER_QUEUED_POLL_MAX_MS,
  );
}

/** Whether a slot-reservation failure is the quota refusal (the sessions
 * domain's `SandboxQuotaError`, which the crawl ctx shim passes through
 * as-is) rather than a store or transport fault. */
function isSandboxQuotaRefusal(error: unknown): error is Error {
  return (
    error instanceof Error && 'code' in error && error.code === 'QUOTA_EXCEEDED'
  );
}

/** The worker's output file is a boundary: validate, never trust. Records
 * that fail the schema are ignored (their URL stays `not_attempted`). */
const renderRecordSchema = z.object({
  url: z.string(),
  attempted: z.boolean().optional(),
  status: z.number().optional(),
  finalUrl: z.string().optional(),
  html: z.string().optional(),
  error: z.string().optional(),
  transient: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  retryAfter: z.string().optional(),
});
const renderHaltSchema = z.object({
  reason: z.enum(['egress_proxy', 'browser']),
  error: z.string(),
});
const renderPayloadSchema = z.object({
  pages: z.array(z.unknown()),
  halted: renderHaltSchema.nullish(),
});

/**
 * Map the worker's output file onto per-URL outcomes. A URL the worker never
 * reached (or a malformed record) is `not_attempted` — the row stays due and
 * the next continuation link retries it. A `halted` marker the file carries
 * is handed on as it is; a malformed one reads as no halt.
 */
export function parseRenderResults(
  payload: unknown,
  urls: readonly string[],
): RenderBatchResult {
  const byUrl = new Map<string, RenderPageOutcome>();
  for (const url of urls) byUrl.set(url, { kind: 'not_attempted' });
  const parsed = renderPayloadSchema.safeParse(payload);
  if (!parsed.success) return { outcomes: byUrl, halted: null };
  for (const entry of parsed.data.pages) {
    const record = renderRecordSchema.safeParse(entry);
    if (!record.success) continue;
    const { url, attempted, status, finalUrl, html, error, transient } =
      record.data;
    if (!byUrl.has(url) || attempted !== true) continue;
    const headers = botCheckHeadersOf(record.data.headers);
    if (html !== undefined && status !== undefined) {
      byUrl.set(url, {
        kind: 'ok',
        status,
        finalUrl: finalUrl ?? url,
        html,
        ...(headers !== null ? { headers } : {}),
      });
      continue;
    }
    byUrl.set(url, {
      kind: 'failed',
      reason:
        error !== undefined && error.length > 0
          ? error
          : 'render produced no content',
      transient: transient === true,
      ...(headers !== null ? { headers } : {}),
      ...(status === 429 && headers === null
        ? { rateLimit: { retryAfter: record.data.retryAfter ?? null } }
        : {}),
    });
  }
  return { outcomes: byUrl, halted: parsed.data.halted ?? null };
}

/** The bot-check headers of a record, and no other: the worker is asked
 * for these alone, and its file is read as untrusted. */
function botCheckHeadersOf(
  headers: Record<string, string> | undefined,
): RenderedHeaders | null {
  if (headers === undefined) return null;
  const kept: Record<string, string> = {};
  for (const name of BOT_CHECK_HEADERS) {
    const value = headers[name];
    if (value !== undefined) kept[name] = value;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

/**
 * Render one batch of URLs in a throwaway sandbox session and return the
 * per-URL outcomes, with the worker's halt marker when it stopped early.
 * Throws on any infrastructure failure of its own (see module doc).
 */
export async function renderUrlsInSandbox(
  ctx: ActionCtx,
  args: RenderBatchArgs,
): Promise<RenderBatchResult> {
  const sessionId = sessionIdForRender(args.batchKey);
  let rowId: string;
  try {
    rowId = await ctx.runMutation(
      internal.sandbox.session_mutations.reserveSessionSlotAndInsert,
      {
        organizationId: args.organizationId,
        sessionId,
        profile: 'default',
        ownerType: 'render',
        ownerId: sessionId,
        createdBy: args.createdBy ?? 'system:crawler',
      },
    );
  } catch (error) {
    if (isSandboxQuotaRefusal(error)) {
      throw new RenderCapacityError(error.message);
    }
    throw error;
  }

  let created = false;
  try {
    try {
      await sessionCreate({
        sessionId,
        organizationId: args.organizationId,
        profile: 'default',
        // Knowledge crawling is the deployment's own work: renders never
        // leave the server for an organization's device.
        placement: 'server',
        idleTimeoutMs: RENDER_SESSION_IDLE_MS,
      });
      created = true;
    } catch (error) {
      await settleFailedCreate(ctx, { rowId, sessionId, error });
      // A sandbox host at capacity or short of memory is a wait like a spent
      // render budget: the scan polls for room instead of failing the batch.
      if (error instanceof SpawnerBusyError) {
        throw new RenderCapacityError(
          'the sandbox host is busy; the render waits for room',
          error.queue !== undefined ? error.retryAfterMs : undefined,
        );
      }
      throw error;
    }
    await ctx.runMutation(internal.sandbox.session_mutations.setSessionStatus, {
      rowId,
      status: 'active',
    });

    const workerInput = {
      urls: args.urls,
      perPageTimeoutMs: RENDER_PAGE_TIMEOUT_MS,
      idleTimeoutMs: RENDER_IDLE_TIMEOUT_MS,
      softBudgetMs: Math.max(
        30_000,
        args.execTimeoutMs - WORKER_EXIT_MARGIN_MS,
      ),
      // When the exec is cut: what tells a page that held the browser with
      // its whole time ahead of it from one started too late to finish.
      hardBudgetMs: args.execTimeoutMs,
      maxHtmlBytes: RENDER_MAX_HTML_BYTES,
      maxTotalBytes: RENDER_MAX_TOTAL_BYTES,
      // The site's robots.txt `Crawl-delay` paces the render leg too, not
      // just the probe leg (2026-09-18 evaluation, J6-8).
      crawlDelayMs: args.crawlDelayMs ?? 0,
      // The same identity the probe leg sends (2026-09-15 evaluation, i6).
      userAgent: args.userAgent ?? crawlerUserAgent(process.env.TALE_VERSION),
      // What is the lane's fault, not the page's — one definition, handed
      // in because the worker cannot import it.
      proxyErrorPattern: RENDER_PROXY_ERROR_PATTERN.source,
      crashErrorPattern: RENDER_CRASH_ERROR_PATTERN.source,
      // What a bot check is marked with, kept of the document a page ends
      // on: a caller tells a check the browser did not pass from the page.
      botCheckHeaders: BOT_CHECK_HEADERS,
    };
    await sessionStageFiles(sessionId, [
      {
        path: 'code/render.mjs',
        contentBase64: Buffer.from(RENDER_WORKER_SOURCE, 'utf8').toString(
          'base64',
        ),
      },
      {
        path: 'code/urls.json',
        contentBase64: Buffer.from(
          JSON.stringify(workerInput),
          'utf8',
        ).toString('base64'),
      },
    ]);

    const run = await runStepsInSession(sessionId, {
      stepPaths: ['/agent/code/render.mjs'],
      timeoutMs: args.execTimeoutMs,
    });
    const detail = (): string =>
      [`status ${run.status}`, run.errorMessage ?? '', run.stderr.slice(-400)]
        .filter((part) => part.length > 0)
        .join(' — ');
    // The worker rewrites its output after every page, so even a hard-killed
    // exec leaves partial results behind; a MISSING file is an infra failure
    // worth failing the scan over.
    const file = await sessionReadFile(sessionId, '/agent/output/pages.json');
    if (!file) {
      throw new Error(`render worker produced no output (${detail()})`);
    }
    const payload: unknown = JSON.parse(new TextDecoder().decode(file.bytes));
    const result = parseRenderResults(payload, args.urls);
    // So is a file on which no page was even attempted and that names no
    // halt: the worker writes it before it launches the browser, so a
    // Chromium that would not start leaves every URL `not_attempted`. Handed
    // back as-is, the crawl would re-probe and re-render the same batch
    // round after round, a session each, and end hours later blaming its
    // continuation budget.
    if (
      result.halted === null &&
      args.urls.length > 0 &&
      [...result.outcomes.values()].every(
        (outcome) => outcome.kind === 'not_attempted',
      )
    ) {
      throw new Error(
        `sandbox session rendered no page: the render worker stopped before its first one (${detail()})`,
      );
    }
    return result;
  } finally {
    // Only a session this batch created is torn down here. A failed create's
    // row already reads `failed`: settling it `destroyed` would hide it from
    // the watchdog's COLLECT pass, the one pass that reaches what the create
    // may have left behind.
    if (created) {
      let destroyed = false;
      try {
        await sessionDestroy(sessionId);
        destroyed = true;
      } catch (error) {
        console.warn(
          `[render] session ${sessionId} destroy failed (the watchdog's release pass reaps it):`,
          error instanceof Error ? error.message : error,
        );
        // A destroy that answered badly (a timed-out request whose removal
        // still finished, a passing 502) may still have taken the session:
        // a definitive "gone" frees the org's render slot now, rather than
        // after the release pass's ten-minute horizon.
        destroyed = await sessionIsAlive(sessionId).then(
          (alive) => !alive,
          (probeError: unknown) => {
            console.warn(
              `[render] session ${sessionId} liveness after a failed destroy unknown:`,
              probeError instanceof Error ? probeError.message : probeError,
            );
            return false;
          },
        );
      }
      // A session whose destroy failed may still run: its row stays live,
      // the one state the watchdog's release pass reaches. Settled as
      // destroyed, its container outlived every pass, outside the budget.
      if (destroyed) {
        try {
          await ctx.runMutation(
            internal.sandbox.session_mutations.markSessionRowDestroyed,
            { organizationId: args.organizationId, sessionId },
          );
        } catch (error) {
          console.warn(
            `[render] session ${sessionId} row flip failed:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    }
  }
}

/**
 * Settle the reserved row of a render create that failed: it reads `failed`
 * with `destroyed_at_ms` unset, which frees the batch's slot and leaves the
 * row to the sandbox watchdog's COLLECT pass — the only pass that reaches a
 * `failed` row. A create the spawner refused for want of room (429) made
 * nothing, so it destroys nothing and its row is settled as collected: a
 * host that stays full refuses each of a scan's polls, and each would
 * otherwise cost a destroy round trip now and a COLLECT visit later. A create cut short between Docker's create and start leaves a
 * container in state `created` that the spawner never adopts, and it pins its
 * runtime image through every later deploy until something destroys it.
 *
 * Before the flip, while the still-`creating` row holds the batch's one slot
 * (once it reads `failed`, a second run of the same batch may reserve the id
 * and create, and a later destroy would hit that run's session):
 *  - a DUPLICATE (409) destroys nothing. This create made nothing: the
 *    spawner already holds the id, or is creating it, for another run. The
 *    batch key is deterministic (domain, scan start, link, batch number), so
 *    a link that runs twice (a job retry, or a continuation enqueued twice)
 *    asks for the same id. And the spawner answers a probe with 404 while it
 *    is still creating a session, so the reconcile pass may already have
 *    settled the other run's row while that run renders in the session.
 *    Between its create and its exec that session is idle, so `if_idle`
 *    would not spare it. The COLLECT pass settles this row past its grace:
 *    without a spawner call while a newer or live row carries the id, and
 *    otherwise with the same idle-only destroy.
 *  - any other failure asks the spawner to destroy what it holds under the
 *    id, when idle, as the agent lane does. Best-effort: a busy answer or a
 *    failed destroy is logged and left to the COLLECT pass, and never masks
 *    the create's error.
 */
async function settleFailedCreate(
  ctx: ActionCtx,
  args: { rowId: string; sessionId: string; error: unknown },
): Promise<void> {
  const { rowId, sessionId } = args;
  if (args.error instanceof SpawnerBusyError) {
    await ctx.runMutation(internal.sandbox.session_mutations.setSessionStatus, {
      rowId,
      status: 'failed',
      collected: true,
    });
    return;
  }
  if (args.error instanceof SessionDuplicateError) {
    console.warn(
      `[render] session ${sessionId} already exists spawner-side; this batch destroys nothing and the watchdog collects its failed row`,
    );
  } else {
    await sessionDestroyIfIdle(sessionId)
      .then(({ busy }) => {
        if (busy)
          console.warn(
            `[render] session ${sessionId} runs an exec after this failed create; the watchdog collects it once idle`,
          );
      })
      .catch((destroyError: unknown) => {
        console.warn(
          `[render] destroy after failed create of ${sessionId} failed (the watchdog collects it):`,
          destroyError instanceof Error ? destroyError.message : destroyError,
        );
      });
  }
  await ctx.runMutation(internal.sandbox.session_mutations.setSessionStatus, {
    rowId,
    status: 'failed',
  });
}

/**
 * The worker staged into the sandbox. Plain node ESM (`.mjs` — the step
 * runner has no TS interpreter). Resolves playwright from the paths the
 * sandbox image bakes and verifies at build time; launches Chromium with the
 * egress proxy passed EXPLICITLY (Chromium ignores proxy env vars, and the
 * sandbox bridge is internal-only — without `--proxy-server` every
 * navigation dies), and with no bypass: the hosts NO_PROXY names for the
 * session's programs, loopback included, are the proxy's to refuse for a
 * page's requests. Re-validates hostnames because the engine-side SSRF
 * guard does not travel into the sandbox: single-label hosts (docker service
 * aliases like `convex`) and private/link-local IP literals are refused, on
 * the original URL and again on the post-redirect landing host. A page's HTML
 * comes back with its CSS layout written in (`RENDERED_LAYOUT_SCRIPT`).
 */
export const RENDER_WORKER_SOURCE = `
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const requireModule = createRequire(import.meta.url);
const PLAYWRIGHT_CANDIDATES = [
  '/opt/agents/lib/node_modules/@playwright/mcp/node_modules/playwright-core',
  '/opt/agents/skills/visual-aspect-analyzer/node_modules/playwright',
  'playwright-core',
  'playwright',
];

function loadChromium() {
  const failures = [];
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      const mod = requireModule(candidate);
      if (mod && mod.chromium) return mod.chromium;
      failures.push(candidate + ': no chromium export');
    } catch (error) {
      failures.push(candidate + ': ' + (error && error.message ? error.message : String(error)));
    }
  }
  throw new Error('playwright is not resolvable in this sandbox image: ' + failures.join(' | '));
}

function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === '' || !host.includes('.')) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  const ipv4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (host.includes(':')) return true;
  return false;
}

const UNFINISHED_PAGE_REASON = ${JSON.stringify(RENDER_UNFINISHED_REASON)};

// The page's HTML with its CSS layout written in, so the host's tag-level
// text pass separates what the page shows separated; the plain
// serialization when the page refuses the script.
const LAYOUT_SCRIPT = ${JSON.stringify(RENDERED_LAYOUT_SCRIPT)};
async function renderedHtml(page) {
  const layout = await page.evaluate(LAYOUT_SCRIPT).catch(() => null);
  return typeof layout === 'string' && layout !== '' ? layout : page.content();
}

const input = JSON.parse(readFileSync('/agent/code/urls.json', 'utf8'));
const urls = Array.isArray(input.urls) ? input.urls : [];
const perPageTimeoutMs = input.perPageTimeoutMs || 20000;
const idleTimeoutMs = input.idleTimeoutMs || 5000;
const softBudgetMs = input.softBudgetMs || 180000;
const hardBudgetMs = input.hardBudgetMs || softBudgetMs + 20000;
const maxHtmlBytes = input.maxHtmlBytes || 6291456;
const maxTotalBytes = input.maxTotalBytes || 15728640;
const crawlDelayMs = Number(input.crawlDelayMs) || 0;
// What one page may take by its own budgets: the load, the idle wait and
// the settle loop (a bot check's reload is awaited within it); the room it
// needs is twice that, for the retry in a fresh context.
const pageTimeMs = perPageTimeoutMs + idleTimeoutMs + Math.min(perPageTimeoutMs, 15000);
const pageRoomMs = 2 * pageTimeMs;
const userAgent =
  typeof input.userAgent === 'string' && input.userAgent !== ''
    ? input.userAgent
    : undefined;
// The host's one definition of what is the lane's fault, not the page's
// (lib/knowledge/crawl-parse.ts): a proxy refusal halts the batch, a
// browser crash earns the page one retry in a fresh context.
const proxyErrorPattern = compilePattern(input.proxyErrorPattern);
const crashErrorPattern = compilePattern(input.crashErrorPattern);
// The headers a site's bot protection marks its check with
// (lib/net/bot-check.ts), kept of the document a page ends on so the host
// can tell a check the browser did not get past from the page.
const botCheckHeaderNames = Array.isArray(input.botCheckHeaders)
  ? input.botCheckHeaders.filter((name) => typeof name === 'string' && name !== '')
  : [];

function compilePattern(source) {
  if (typeof source !== 'string' || source === '') return null;
  try {
    return new RegExp(source, 'i');
  } catch (error) {
    console.warn('render worker: unusable error pattern ' + JSON.stringify(source) + ': ' + errorText(error));
    return null;
  }
}
function errorText(error) {
  return error && error.message ? String(error.message) : 'navigation failed';
}
function failureClass(message) {
  if (proxyErrorPattern && proxyErrorPattern.test(message)) return 'proxy';
  if (crashErrorPattern && crashErrorPattern.test(message)) return 'crash';
  return 'page';
}
// Whether a response is a document of the page itself: a navigation of its
// main frame, not a frame's, a script's or a service worker's.
function isMainDocument(page, response) {
  try {
    const request = response.request();
    return request.isNavigationRequest() && request.frame() === page.mainFrame();
  } catch {
    // A service worker's request has no frame: it is no document of the page.
    return false;
  }
}
// The bot-check headers a document carried, or undefined for none.
function markedHeaders(response) {
  if (!response || botCheckHeaderNames.length === 0) return undefined;
  let all;
  try {
    all = response.headers();
  } catch (error) {
    console.warn('render worker: unreadable response headers: ' + errorText(error));
    return undefined;
  }
  const marked = {};
  for (const name of botCheckHeaderNames) {
    const value = all[name];
    if (typeof value === 'string' && value !== '') marked[name] = value.slice(0, 100);
  }
  return Object.keys(marked).length > 0 ? marked : undefined;
}

const startedAt = Date.now();
const records = new Map();
for (const url of urls) records.set(url, { url, attempted: false });
// Set when the lane itself failed: the host stores what rendered and fails
// the scan for the rest, charging no page.
let halted = null;
mkdirSync('/agent/output', { recursive: true });
// Rewrites the whole output after every page and returns its size in BYTES —
// the budget is what the host reads back (UTF-8, JSON-escaped), never a count
// of UTF-16 code units.
function flush() {
  const pages = Array.from(records.values());
  const serialized = JSON.stringify(halted ? { pages, halted } : { pages });
  writeFileSync('/agent/output/pages.json', serialized);
  return Buffer.byteLength(serialized, 'utf8');
}
// The bytes a page would add to the output: its record serialized with the
// rendered fields, minus the record as it stands (escaping included).
function admissionBytes(record, fields) {
  return (
    Buffer.byteLength(JSON.stringify({ ...record, ...fields }), 'utf8') -
    Buffer.byteLength(JSON.stringify(record), 'utf8')
  );
}
let fileBytes = flush();

const chromium = loadChromium();
const proxyServer =
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy;
const launchOptions = { headless: true };
if (proxyServer) {
  // Everything the page asks for goes through the egress proxy, which
  // refuses loopback, private and metadata destinations. NO_PROXY is no
  // bypass here: it names the session's own neighbours (the model gateway,
  // the backend), which the session's programs reach directly and a page's
  // scripts must not. \`<-loopback>\` takes back the bypass Chromium keeps
  // for localhost of its own.
  launchOptions.proxy = { server: proxyServer, bypass: '<-loopback>' };
}

const browser = await chromium.launch(launchOptions);
// The batch's context, under the crawler's own User-Agent (handed in by the
// host: a site owner can name TaleBot in robots.txt and tell its traffic
// apart in their logs). A crash retry replaces it, closing the crashed one
// first, so the browser never carries a broken context on.
let context = null;
async function openContext() {
  const previous = context;
  context = null;
  if (previous) await previous.close().catch(() => {});
  context = await browser.newContext(userAgent ? { userAgent } : {});
}

// SPAs go network-quiet between boot and their data fetch, so idle alone
// captures the shell. Wait until the rendered TEXT stops growing: stable
// across two samples (or the cap) is the document. Never past \`deadline\`.
async function settle(page, deadline) {
  await page
    .waitForLoadState('networkidle', {
      timeout: Math.max(1, Math.min(idleTimeoutMs, deadline - Date.now())),
    })
    .catch(() => {});
  const settleDeadline = Math.min(Date.now() + Math.min(perPageTimeoutMs, 15000), deadline);
  let previousLength = -1;
  let stableSamples = 0;
  while (Date.now() < settleDeadline && stableSamples < 2) {
    const length = await page
      .evaluate('document.body ? document.body.innerText.length : 0')
      .catch(() => 0);
    if (length === previousLength && length > 0) stableSamples += 1;
    else stableSamples = 0;
    previousLength = length;
    if (stableSamples < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

// One navigation. \`ok\` carries the rendered document. A failure carries the
// browser's words and their class: \`page\` (this page's own — a non-2xx, a
// blocked redirect, an oversized DOM, a load timeout), \`crash\` (the browser
// lost the navigation), \`proxy\` (the egress proxy refused the tunnel) or
// \`browser\` (no page could be opened at all). Status and headers are the
// page's last document's: a bot check whose script passes reloads the page,
// and the page the browser ends on answered that reload, not the navigation
// that met the check.
async function renderOnce(url) {
  let page;
  try {
    page = await context.newPage();
  } catch (error) {
    return { ok: false, cls: 'browser', error: errorText(error) };
  }
  const pageDeadline = Date.now() + pageTimeMs;
  let lastDocument = null;
  // Set while the next main document is awaited; called when it arrives.
  let documentArrived = null;
  page.on('response', (response) => {
    if (!isMainDocument(page, response)) return;
    lastDocument = response;
    if (documentArrived) documentArrived();
  });
  try {
    const navigated = await page.goto(url, {
      timeout: perPageTimeoutMs,
      waitUntil: 'domcontentloaded',
    });
    await settle(page, pageDeadline);
    // A bot check whose page holds text (Cloudflare's "Just a moment...")
    // settles before its script has passed and reloaded the page. While the
    // last document still carries a check's mark, the next one is awaited
    // within the page's own time, and settles in turn.
    while (markedHeaders(lastDocument || navigated) && Date.now() < pageDeadline) {
      const arrived = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), pageDeadline - Date.now());
        documentArrived = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      documentArrived = null;
      if (!arrived) break;
      await settle(page, pageDeadline);
    }
    const response = lastDocument || navigated;
    const headers = markedHeaders(response);
    // A document whose body broke off after its headers (the browser's
    // network service died mid-download) parses as a page — a shell with a
    // few words that would be stored as the content. The request knows.
    if (response) {
      await response.finished().catch(() => null);
      const failure = response.request().failure();
      if (failure) {
        return {
          ok: false,
          cls: 'crash',
          error: 'document download broke off: ' + (failure.errorText || 'unknown cause'),
          headers,
        };
      }
    }
    const finalUrl = page.url();
    let finalHost = '';
    try {
      finalHost = new URL(finalUrl).hostname;
    } catch {
      finalHost = '';
    }
    const status = response ? response.status() : 0;
    if (finalHost === '' || isBlockedHost(finalHost)) {
      return { ok: false, cls: 'page', error: 'redirected to a blocked host' };
    }
    if (status < 200 || status >= 300) {
      const retryAfter = status === 429 ? response.headers()['retry-after'] : undefined;
      return { ok: false, cls: 'page', status, error: 'HTTP ' + status + ' at render time', headers, retryAfter };
    }
    const html = await renderedHtml(page);
    if (Buffer.byteLength(html, 'utf8') > maxHtmlBytes) {
      return { ok: false, cls: 'page', error: 'rendered HTML exceeds the per-page bound' };
    }
    return { ok: true, status, finalUrl, html, headers };
  } catch (error) {
    const message = errorText(error);
    return { ok: false, cls: failureClass(message), error: message, headers: markedHeaders(lastDocument) };
  } finally {
    await page.close().catch(() => {});
  }
}

let budgetExhausted = false;
// Pages stored in this batch's output so far.
let admitted = 0;
try {
  await openContext();
  let renderedOne = false;
  for (const url of urls) {
    // The site's Crawl-delay between two page loads (never before the
    // first) counts against the budget: a page is not started after it,
    // and the pause used to be slept through before anyone looked.
    const pauseMs = renderedOne ? crawlDelayMs : 0;
    if (Date.now() - startedAt + pauseMs > softBudgetMs) break;
    if (pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    renderedOne = true;
    const record = records.get(url);
    record.attempted = true;
    let hostname = '';
    try {
      hostname = new URL(url).hostname;
    } catch {
      record.error = 'unparseable URL';
      flush();
      continue;
    }
    if (isBlockedHost(hostname)) {
      record.error = 'blocked host';
      flush();
      continue;
    }
    // On file until the page settles: a worker killed mid-page leaves this
    // reason behind, and the host records it instead of handing the page
    // back to every batch. A page that held the browser with its whole
    // time ahead of it is charged; one started too close to the batch's
    // end to have had that time is recorded without a strike.
    record.error = UNFINISHED_PAGE_REASON;
    if (hardBudgetMs - (Date.now() - startedAt) < pageRoomMs) record.transient = true;
    fileBytes = flush();
    let result = await renderOnce(url);
    delete record.error;
    delete record.transient;
    if (!result.ok && result.cls === 'crash') {
      // Once more, in a fresh context: a helper process the host killed is
      // back by now. A second loss is the page's row to show, uncharged.
      let reopened = true;
      try {
        await openContext();
      } catch (error) {
        reopened = false;
        result = { ok: false, cls: 'browser', error: errorText(error) };
      }
      if (reopened) {
        const retry = await renderOnce(url);
        result = !retry.ok && retry.cls === 'crash' ? { ...retry, transient: true } : retry;
      }
    }
    if (!result.ok && (result.cls === 'proxy' || result.cls === 'browser')) {
      // The lane, not the page: hand the page back untouched, say why, stop.
      record.attempted = false;
      halted = {
        reason: result.cls === 'proxy' ? 'egress_proxy' : 'browser',
        error: result.error.slice(0, 500),
      };
      flush();
      break;
    }
    if (!result.ok) {
      record.error = result.error.slice(0, 500);
      if (result.status !== undefined) record.status = result.status;
      if (result.headers) record.headers = result.headers;
      if (result.transient) record.transient = true;
      if (result.retryAfter) record.retryAfter = result.retryAfter;
    } else {
      const fields = { status: result.status, finalUrl: result.finalUrl, html: result.html };
      if (result.headers) fields.headers = result.headers;
      // Admit the page only while the output stays under the batch cap —
      // decided BEFORE storing, in bytes. A page that does not fit is
      // handed back (not attempted) for the next batch, and this batch
      // ends here. The one that does not fit an empty batch fits no batch:
      // it is the page's failure, or it would lead every batch for good.
      if (fileBytes + admissionBytes(record, fields) <= maxTotalBytes) {
        Object.assign(record, fields);
        admitted += 1;
      } else if (admitted === 0) {
        record.error = 'rendered HTML exceeds the batch output bound';
      } else {
        record.attempted = false;
        budgetExhausted = true;
      }
    }
    fileBytes = flush();
    if (budgetExhausted) break;
    // A site that asks for a wait (429 without a bot check's mark) is asked
    // for nothing more: the other pages are handed back not attempted.
    if (!result.ok && result.status === 429 && !result.headers) break;
  }
} finally {
  await browser.close().catch(() => {});
}
flush();
`;
