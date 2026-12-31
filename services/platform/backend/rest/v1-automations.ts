import { transactSerializable } from '@tale/shared/db/serializable';
import { replayRequestSchema } from '@tale/shared/schemas/automation-replay';
import {
  type TriggerWrite,
  triggerWriteSchema,
} from '@tale/shared/schemas/automation-trigger';
import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';

import { paramToAutomationSlug } from '../../lib/automations/slug.ts';
import { compareVersions, dispatch } from '../../lib/engine/api/dispatch.ts';
import { REPORT_DETAILS } from '../../lib/engine/api/report-details.ts';
import { RUN_STATUSES } from '../../lib/engine/api/run-statuses.ts';
import {
  NODE_PAGE_DEFAULT,
  NODE_PAGE_MAX,
} from '../../lib/engine/core/record/read.ts';
import { MAX_TESTS } from '../../lib/engine/core/test-limits.ts';
import { isValidAutomationName } from '../../lib/engine/core/validate/name.ts';
import { hasVisibleText } from '../../lib/shared/utils/visible-text.ts';
import { isRecord } from '../../lib/utils/type-utils.ts';
import { assembleAutomationAuthoringHost } from '../core/automations/authoring_host.ts';
import { answerRunAskAs } from '../domains/automations/ask-answer.ts';
import { memberNamesOf } from '../domains/automations/author-names.ts';
import { refusalDataOf } from '../domains/automations/authoring-refusal.ts';
import {
  deploymentEventWire,
  listDeploymentEvents,
  liveDeploymentWire,
} from '../domains/automations/deployments.ts';
import { pgAutomationStore } from '../domains/automations/dispatch-store.ts';
import { legacyRunStopSchema } from '../domains/automations/legacy-quarantine.ts';
import {
  automationHidden,
  automationVisible,
  readableProjectIds,
} from '../domains/automations/project-visibility.ts';
import {
  readReplayPlan,
  replayRunInTx,
} from '../domains/automations/replay.ts';
import {
  readNodeDetail,
  readNodePage,
  readRunComparison,
  readRunRecord,
} from '../domains/automations/run-record.ts';
import {
  AutomationError,
  automationExists,
  automationRunsExist,
  beginRun,
  beginRunIdempotent,
  beginRunIdempotentInTx,
  beginRunInTx,
  bindingProjectIds,
  bindProjectInTx,
  cancelRun,
  cancelRunInTx,
  deleteAutomationCascade,
  deleteRunInTx,
  deleteTrigger,
  deployedVersion,
  getPendingAskForRun,
  getRun,
  type DeployResult,
  type IdempotentStart,
  listAutomations,
  type ListRunsOptions,
  listRunsPage,
  listTriggers,
  requestLegacyRunStopInTx,
  type RunRow,
  setTrigger,
  toRunDetail,
  toRunSummary,
  triggerBodyRefusal,
  unbindProjectInTx,
  versionRow,
} from '../domains/automations/store.ts';
import {
  listVersionHistory,
  readTestReport,
} from '../domains/automations/versions.ts';
import { getProjectAuthContext } from '../domains/projects/service.ts';
import { requestIdOf } from '../error-reporting.ts';
import { RateLimitExceededError } from '../lib/rate-limit.ts';
import { runInRequestChannel } from '../lib/request-channel.ts';
import {
  requestChannelOf,
  restOrigin,
  type WriteOrigin,
} from '../lib/write-origin.ts';
import {
  actedBy,
  actorBodySchema,
  refusedForActor,
  resolveRequestActor,
} from './actor.ts';
import {
  chargeLane,
  domainErrorResponse,
  formatKeysetCursor,
  hasDeveloperCapability,
  houseIssueMessage,
  invalidBodyResponse,
  invalidQueryResponse,
  loadRestProject,
  mintCursor,
  noQuery,
  nonBlank,
  notFound,
  PAGE_QUERY,
  parseBody,
  queryFilter,
  readIdempotencyKey,
  readJsonBody,
  readKeysetCursor,
  readPageLimit,
  readQuery,
  readSignedCursor,
  requireDeveloper,
  restApiKeyId,
  restRateLimited,
  type RestEnv,
  restProjectAuth,
} from './shared.ts';

/**
 * Organization automation definitions and explicitly scoped run resources.
 * Project routes additionally enforce the key holder's project permissions;
 * global run routes expose only runs without a project — bar the all-runs
 * listing, which answers every run the key holder can see with the scope
 * of each row named.
 * Starting a run needs NO trigger row: the API key IS the entitlement,
 * which keeps the programmatic surface symmetric with the app.
 *
 * Authoring (save/deploy) deliberately has no REST route — 0.4 parity: the
 * builder writes ride the session surface.
 */

/** The full-row fields a listing omits unless asked (`?include=`). */
const RUN_INCLUDES = [
  'input',
  'output',
  'trace',
  'effects',
  'checkpoints',
] as const;

/**
 * The most a run page may inline through `?include=`, in serialized bytes.
 * The ceiling is the API's, never the caller's data: a page of 200 rows
 * with 4 MB inputs used to answer 800 MB inside one request budget. A page
 * that would cross it ends early — `isDone: false` and a cursor at the
 * last row that fit — so the walk stays complete; a single row above the
 * ceiling still answers, as a page of one.
 */
const RUN_PAGE_INLINE_BUDGET_BYTES = 8 * 1024 * 1024;

/** The most rows an inlining page reads: the byte budget bounds the wire,
 * this bounds what the store hauls into the process before the cut — a
 * `limit=200` with inlined inputs fetched every full row first. Clamped,
 * as every out-of-range `limit` is. */
const RUN_INCLUDE_PAGE_MAX = 25;

/** The keys a run read answers; `?fields=` names the subset a poller
 * wants — `status,finishedAt` turns a multi-megabyte run into a line. */
const RUN_FIELDS = [
  'id',
  'organizationId',
  'name',
  'version',
  'projectId',
  'status',
  'mode',
  'startedBy',
  'input',
  'output',
  'checkpoints',
  'trace',
  'effects',
  'detail',
  'failureCode',
  'legacyQuarantine',
  'claimEpoch',
  'chainSeq',
  'startedAt',
  'finishedAt',
  'resumeCount',
  'stalled',
] as const satisfies readonly (keyof RunRow)[];
// Every key the full read answers must be selectable: a `RunRow` column
// added without a `RUN_FIELDS` entry fails here, not as a 400 in production.
// `askPending` is the read's own input to `waitingFor`, the two resume
// stamps the read's input to `lastResume`, and the three replay columns its
// input to `replayOf`, stripped before the wire — never fields a caller
// names.
type RunFieldsMissing = Exclude<
  keyof Omit<
    RunRow,
    | 'askPending'
    | 'lastResumeReason'
    | 'lastResumedAt'
    | 'replayOfRunId'
    | 'replayKind'
    | 'replayFromNode'
  >,
  (typeof RUN_FIELDS)[number]
>;
const RUN_FIELDS_COMPLETE: [RunFieldsMissing] extends [never] ? true : never =
  true;
void RUN_FIELDS_COMPLETE;

/** The query a run read takes: the fields to keep, or all of them. */
const RUN_READ_QUERY = { fields: queryFilter(256).optional() };

/** The query of a run's record: a delta since a cursor, and what to add. */
const RUN_RECORD_QUERY = {
  since: queryFilter(16).optional(),
  include: queryFilter(64).optional(),
};
const RUN_RECORD_INCLUDES = ['travels'] as const;

/** The query of one unit of a run's record. */
const RUN_NODE_QUERY = {
  node: queryFilter(512),
  item: queryFilter(10).optional(),
  pass: queryFilter(10).optional(),
};

/** The query of a replay's plan: the request a replay takes. */
const REPLAY_PLAN_QUERY = {
  kind: queryFilter(16),
  from: queryFilter(200).optional(),
  version: queryFilter(16).optional(),
  mode: queryFilter(8).optional(),
};

/** The query of a page of a step's items and passes. */
const RUN_ITEMS_QUERY = {
  ...PAGE_QUERY,
  node: queryFilter(512),
  status: queryFilter(16).optional(),
};

/** The most an answer may carry — the store clamps at the same figure. */
const ASK_ANSWER_MAX = 20_000;

/** What a run read may project: every stored key, plus the wait family
 * the read derives while a run is parked (`waitingFor`), and why and when
 * it was last handed on (`lastResume`). */
const RUN_READ_FIELDS = [
  ...RUN_FIELDS,
  'waitingFor',
  'startedVia',
  'lastResume',
  'replayOf',
] as const;

/** The query every run listing takes: the page pair, a status set and the
 * full-row fields to inline. */
const RUN_LIST_QUERY = {
  ...PAGE_QUERY,
  status: queryFilter(128).optional(),
  include: queryFilter(128).optional(),
};

export function createAutomationRestRoutes(deps: { sql: Sql }): Hono<RestEnv> {
  const app = new Hono<RestEnv>();

  /** The automation the URL names (`__` for `/`) — or the 404 for a
   * segment that is not a name at all (`../../models`, five hundred
   * characters of garbage), so no query ever sees it. The answer is the
   * one an unknown automation gets: existence is not revealed either way.
   * The path is a SINGLE segment, and `__` is the only spelling of `/` in
   * it: a raw `billing/dunning` used to match a multi-segment pattern and
   * silently resolve to `billing` alone, and a `%2F` the router decodes
   * into the parameter used to resolve as an undocumented alias. */
  const decodeName = (c: Context<RestEnv>): string | Response => {
    const raw = c.req.param('name') ?? '';
    // A slash in the segment — raw, or as the `%2F` a client wrote when it
    // built the URL from the `name` the API handed back — is the one wrong
    // spelling worth a hint: the 404 stays, its sentence says how the name
    // travels. Existence is still not revealed either way.
    if (raw.includes('/') || /%2f/i.test(raw)) {
      return notFound(
        c,
        'Automation not found — a name’s "/" travels as "__" in the URL ("billing/dunning" is /automations/billing__dunning)',
        'AUTOMATION_NOT_FOUND',
      );
    }
    const name = paramToAutomationSlug(raw);
    return isValidAutomationName(name)
      ? name
      : notFound(c, 'Automation not found', 'AUTOMATION_NOT_FOUND');
  };
  const emptyBody = z.object({}).strict();

  /** The projects the key holder may see, archived ones included — the
   * filter every binding listing goes through, so a catalog read never
   * reveals a hidden project's installations. */
  const visibleProjectIds = async (
    c: Context<RestEnv>,
  ): Promise<Set<string>> => {
    const auth = await restProjectAuth(deps.sql, c);
    return new Set(await readableProjectIds(deps.sql, auth));
  };
  const runBody = z
    .object({
      input: z.unknown().optional(),
      mode: z.enum(['mock', 'live']).optional(),
      version: z.number().int().min(1).optional(),
    })
    .strict();
  /**
   * The trigger body: the shared contract (`triggerWriteSchema`), one strict
   * shape per kind. A key of another kind (`cron` on a webhook) is refused
   * as the unknown key it is, named under `data.issues` — it used to be
   * stored and read back as a webhook that also ran on a schedule. A rule
   * of the trigger (a schedule with neither a repeat rule nor a cron, a
   * blank zone, a fixed input naming a trigger field) answers the store's
   * own `AUTOMATION_TRIGGER_INVALID`, each problem coded, as do the rules
   * only the store can judge (a cron that cannot be read, an event the
   * platform never raises).
   */
  const triggerBody = async (
    c: Context<RestEnv>,
  ): Promise<TriggerWrite | Response> => {
    const body = await readJsonBody(c);
    const parsed = triggerWriteSchema.safeParse(body, {
      reportInput: true,
      error: (issue) => {
        // The union's own issue is the discriminator's: absent reads as
        // required, anything else as the closed set of kinds — the house
        // phrases, not zod's "no matching discriminator".
        if (issue.code === 'invalid_union') {
          return isRecord(issue.input) && issue.input.kind === undefined
            ? 'is required'
            : 'must be one of "schedule", "webhook", "event"';
        }
        return houseIssueMessage(issue);
      },
    });
    if (parsed.success) return parsed.data;
    const refusal = triggerBodyRefusal(parsed.error, body);
    return refusal === null
      ? invalidBodyResponse(c, parsed.error)
      : domainErrorResponse(c, refusal);
  };

  /** Whether any version of the automation exists in this org — the
   * trigger and run doors answer 404 for a name nobody saved, never a
   * "bound" trigger or a "not deployed" refusal for a typo. */
  const exists = (c: Context<RestEnv>, name: string): Promise<boolean> =>
    automationExists(deps.sql, c.get('organizationId'), name);

  const automationNotFound = (c: Context<RestEnv>) =>
    notFound(c, 'Automation not found', 'AUTOMATION_NOT_FOUND');

  /** Who a definition write made with an API key is, and through which
   * door: the key holder through the key, `api-key:<userId>` — the actor a
   * coding agent's same write over MCP records, so the audit row reads
   * "API", never a click in the app — over the REST API, with the key's id
   * (`write-origin.ts`). */
  const keyOrigin = (c: Context<RestEnv>): WriteOrigin =>
    restOrigin({ userId: c.get('userId'), apiKeyId: restApiKeyId(c) });

  /** Run a definition write so every audit row it writes names the key
   * that made it and the request (`via: 'api-key'`, `apiKeyId`,
   * `requestId` — `lib/request-channel.ts`): an admin reading the row of a
   * delete made with a leaked key knows which key to revoke. The channel is
   * opened from the origin the write records. */
  const asKeyWrite = <T>(
    c: Context<RestEnv>,
    write: (origin: WriteOrigin) => Promise<T>,
  ): Promise<T> => {
    const origin = keyOrigin(c);
    const channel = requestChannelOf(origin, { requestId: requestIdOf(c) });
    return channel === undefined
      ? write(origin)
      : runInRequestChannel(channel, () => write(origin));
  };

  /** Whether the automation is installed only in projects the key holder
   * cannot read — it then answers exactly like one that does not exist
   * (`automationHidden`), on every read and write of it. */
  const hiddenFrom = async (
    c: Context<RestEnv>,
    name: string,
  ): Promise<boolean> => {
    return automationHidden(
      await bindingProjectIds(deps.sql, c.get('organizationId'), name),
      () => visibleProjectIds(c),
    );
  };

  app.get('/automations', noQuery, async (c) => {
    // Definitions are shared by the organization — those it can see: an
    // organization automation, or one installed in a project the key holder
    // can read. Their project install ids are the caller's only way to start
    // a project-bound automation (the org URL refuses it) — answered as the
    // projects the caller can SEE, so a catalog read never reveals a hidden
    // project.
    const visible = await visibleProjectIds(c);
    return c.json({
      automations: (await listAutomations(deps.sql, c.get('organizationId')))
        .filter((definition) =>
          automationVisible(definition.projectIds, visible),
        )
        .map((definition) =>
          Object.assign(definition, {
            projectIds: definition.projectIds.filter((id) => visible.has(id)),
          }),
        ),
    });
  });

  /** Retire an automation: every version, its trigger, its installations.
   * A run still in flight refuses the delete (409) — the stepper needs the
   * versions it would remove. */
  app.delete('/automations/:name', async (c) => {
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      await asKeyWrite(c, (origin) =>
        deleteAutomationCascade(deps.sql, {
          organizationId: c.get('organizationId'),
          name,
          origin,
        }),
      );
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** The engine store a version read or write runs on: the key's own door
   * and, for a read, only the automations the key holder can see. */
  const engineStore = (c: Context<RestEnv>, origin: WriteOrigin) =>
    pgAutomationStore(deps.sql, {
      organizationId: c.get('organizationId'),
      origin,
      visibleOnly: true,
    });

  /** A refusal the engine answered as data, as this door's `{error, code}`:
   * the status its code carries, and what it names beside the sentence
   * (the problems of a document, the report of the tests that failed) under
   * `data`. A write's own store refusal (a stale base, a stale deploy) is
   * thrown, not answered, and reaches `domainErrorResponse` with its own
   * status and data. */
  const AUTHORING_REFUSAL_STATUS: Readonly<Record<string, 400 | 404 | 409>> = {
    AUTOMATION_NOT_FOUND: 404,
    AUTOMATION_VERSION_UNKNOWN: 404,
    AUTOMATION_NOT_DEPLOYED: 404,
    AUTOMATION_INVALID: 409,
    AUTOMATION_TESTS_FAILING: 409,
    AUTOMATION_DEPLOY_REJECTED: 409,
  };
  const authoringRefusal = (
    c: Context<RestEnv>,
    result: unknown,
  ): Response | null => {
    if (!isRecord(result) || typeof result.error !== 'string') return null;
    const code =
      typeof result.code === 'string' ? result.code : 'AUTOMATION_INVALID';
    const status = AUTHORING_REFUSAL_STATUS[code] ?? 400;
    const data = refusalDataOf(result);
    return domainErrorResponse(
      c,
      Object.assign(new Error(result.error), {
        // A compare names a live version that is not there as an unknown
        // version, as `?version=deployed` does.
        code:
          code === 'AUTOMATION_NOT_DEPLOYED'
            ? 'AUTOMATION_VERSION_UNKNOWN'
            : code,
        status,
        ...(data !== undefined && { data }),
      }),
    );
  };

  /** The version a path names, or null when it is not a version number: no
   * such version, answered as one the automation never saved. */
  const versionOfPath = (c: Context<RestEnv>): number | null => {
    const raw = c.req.param('version') ?? '';
    return /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null;
  };

  /** The version history, newest first, with the deployed one marked and,
   * for each version, who saved it (a member's name while they are one),
   * through which door and client, what it was based on and restored from,
   * what it changed and how its tests went. Without `limit` the answer is
   * the whole history in one page, as it always was; with it a page, and
   * `continueCursor` (signed for this list) reads the next. */
  app.get('/automations/:name/versions', async (c) => {
    const name = decodeName(c);
    if (name instanceof Response) return name;
    const query = readQuery(c, PAGE_QUERY);
    if (query instanceof Response) return query;
    const list = `automation-versions:${name}`;
    const cursor = readSignedCursor(c, list);
    if (cursor instanceof Response) return cursor;
    let before: number | undefined;
    if (cursor !== null) {
      if (!/^[1-9]\d{0,8}$/.test(cursor)) {
        return invalidQueryResponse(
          c,
          'INVALID_CURSOR',
          'The "cursor" query parameter is not a cursor this list answered — pass the cursor the previous page answered, unchanged, or omit it for the first page',
          [{ path: 'cursor', message: 'is not a cursor this list answered' }],
        );
      }
      before = Number(cursor);
    }
    let limit: number | undefined;
    if (query.limit !== undefined) {
      const read = readPageLimit(c, { fallback: 50, max: 200 });
      if (read instanceof Response) return read;
      limit = read;
    }
    if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
      return automationNotFound(c);
    }
    const organizationId = c.get('organizationId');
    let page = await listVersionHistory(deps.sql, organizationId, name, {
      limit: limit ?? 200,
      ...(before !== undefined && { before }),
    });
    const rows = [...page.versions];
    // No limit named: the whole history, a page of the most one read holds
    // at a time.
    if (limit === undefined) {
      while (page.nextBefore !== null) {
        page = await listVersionHistory(deps.sql, organizationId, name, {
          limit: 200,
          before: page.nextBefore,
        });
        rows.push(...page.versions);
      }
    }
    const names = await memberNamesOf(
      deps.sql,
      organizationId,
      rows.map((row) => row.createdBy),
    );
    return c.json({
      name,
      deployedVersion: page.deployedVersion,
      latestVersion: page.latestVersion,
      versions: rows.map((row) => ({
        version: row.version,
        message: row.message,
        testsPassed: row.testsPassed,
        testsCheckedAt: row.testsCheckedAt,
        createdBy: row.createdBy,
        createdByName: names.get(row.createdBy) ?? null,
        createdAt: row.createdAt,
        createdVia: row.via,
        viaInferred: row.viaInferred,
        clientName: row.clientName,
        basedOnVersion: row.basedOnVersion,
        restoredFromVersion: row.restoredFromVersion,
        changes: row.changes,
        tests: row.tests,
        deployed: row.live,
        lastDeployedAt: row.lastDeployedAt,
      })),
      isDone: page.nextBefore === null || limit === undefined,
      continueCursor:
        limit !== undefined && page.nextBefore !== null
          ? mintCursor(c, list, String(page.nextBefore))
          : '',
    });
  });

  /** When each version went live, newest first, and what is live now with
   * its runs still going — a page at a time, `continueCursor` signed for
   * this list. */
  app.get('/automations/:name/deployments', async (c) => {
    const name = decodeName(c);
    if (name instanceof Response) return name;
    const query = readQuery(c, PAGE_QUERY);
    if (query instanceof Response) return query;
    const list = `automation-deployments:${name}`;
    const before = readKeysetCursor(c, list);
    if (before instanceof Response) return before;
    const limit = readPageLimit(c, { fallback: 50, max: 200 });
    if (limit instanceof Response) return limit;
    if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
      return automationNotFound(c);
    }
    const organizationId = c.get('organizationId');
    const history = await listDeploymentEvents(deps.sql, organizationId, name, {
      limit,
      ...(before !== null && { before }),
    });
    const names = await memberNamesOf(deps.sql, organizationId, [
      ...history.events.map((event) => event.actor),
      ...(history.live === null ? [] : [history.live.actor]),
    ]);
    return c.json({
      name,
      live:
        history.live === null
          ? null
          : {
              ...liveDeploymentWire(history.live),
              deployedByName: names.get(history.live.actor) ?? null,
            },
      deployments: history.events.map((event) => ({
        ...deploymentEventWire(event),
        deployedByName: names.get(event.actor) ?? null,
      })),
      isDone: history.nextBefore === null,
      continueCursor:
        history.nextBefore === null
          ? ''
          : mintCursor(
              c,
              list,
              formatKeysetCursor(history.nextBefore.at, history.nextBefore.id),
            ),
    });
  });

  /** What one version changed against another, node by node — or, in the
   * unified format, a patch over the two versions' YAML. `from` defaults to
   * the version saved before `to` and `to` to the latest; either takes a
   * version number, `latest` or `deployed`, and `from` also `previous`. */
  app.get('/automations/:name/compare', async (c) => {
    const name = decodeName(c);
    if (name instanceof Response) return name;
    const query = readQuery(c, {
      from: queryFilter(16).optional(),
      to: queryFilter(16).optional(),
      format: queryFilter(16).optional(),
    });
    if (query instanceof Response) return query;
    if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
      return automationNotFound(c);
    }
    const answer = await compareVersions(engineStore(c, keyOrigin(c)), {
      name,
      from: query.from,
      to: query.to,
      format: query.format,
    });
    const refusal = authoringRefusal(c, answer);
    if (refusal === null) return c.json(answer);
    // A value the request could not carry is a refused query, named.
    if (answer.code === 'INVALID_PARAMS') {
      return invalidQueryResponse(
        c,
        'INVALID_QUERY',
        `invalid query: ${String(answer.error)}`,
        [
          {
            path: /params\.(from|to)\b/.test(String(answer.error))
              ? (/params\.(from|to)\b/.exec(String(answer.error))?.[1] ??
                'from')
              : 'format',
            message: String(answer.hint ?? answer.error),
          },
        ],
      );
    }
    return refusal;
  });

  const deployBody = z
    .object({
      version: z.number().int().min(1),
      expectedDeployedVersion: z.number().int().min(1).nullable().optional(),
    })
    .strict();

  /** Put a saved version live. The same gate as the app's and the agent's
   * deploy — the version must still validate and its tests must pass —
   * and `expectedDeployedVersion` (`null` for none) refuses the deploy when
   * another version went live meanwhile, so a pipeline never undoes a
   * colleague's. An older version rolls back; `kind` says which it was. */
  app.post('/automations/:name/deployments', async (c) => {
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const body = await parseBody(c, deployBody);
      if (body instanceof Response) return body;
      // Charged once the body passed, before anything is looked up, as
      // every request that starts work is.
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited !== null) return limited;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      assembleAutomationAuthoringHost();
      let storeError: unknown;
      let deployed: DeployResult | undefined;
      const result = await asKeyWrite(c, (origin) => {
        const store = engineStore(c, origin);
        return dispatch(
          'deploy_automation',
          {
            name,
            version: body.version,
            ...(body.expectedDeployedVersion !== undefined && {
              expectedDeployedVersion: body.expectedDeployedVersion,
            }),
          },
          {
            store: {
              ...store,
              deploy: (...args) =>
                store.deploy(...args).then(
                  (answer) => {
                    deployed = answer;
                    return answer;
                  },
                  (error: unknown) => {
                    storeError = error;
                    throw error;
                  },
                ),
            },
          },
        );
      });
      if (storeError !== undefined) throw storeError;
      const refusal = authoringRefusal(c, result);
      if (refusal !== null) return refusal;
      if (deployed === undefined) {
        throw new Error('the deploy passed its checks but deployed nothing');
      }
      return c.json({
        name: deployed.name,
        version: deployed.version,
        previousVersion: deployed.previousVersion,
        kind: deployed.kind,
        deploymentId: deployed.deploymentId,
        trigger:
          deployed.trigger === null
            ? null
            : {
                kind: deployed.trigger.kind,
                enabled: deployed.trigger.enabled,
                nextRunAt: deployed.trigger.nextRunAt,
                warnings: deployed.trigger.warnings.map((warning) => ({
                  code: warning.code,
                  message: warning.message,
                })),
              },
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  const restoreBody = z
    .object({
      message: nonBlank(500).optional(),
      baseVersion: z.number().int().min(1).optional(),
    })
    .strict();

  /** Bring an older version back as the newest: its document passes a
   * save's own checks and runs its own tests, and is saved restored from
   * that version (201) — or nothing is saved when its content is the
   * latest already (200, `unchanged`). Never a deploy. `baseVersion` refuses
   * the restore when a version was saved since the one the caller read. */
  app.post('/automations/:name/versions/:version/restore', async (c) => {
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const body = await parseBody(c, restoreBody, { optional: true });
      if (body instanceof Response) return body;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      const version = versionOfPath(c);
      if (version === null) {
        return notFound(
          c,
          `Automation "${name}" has no version "${c.req.param('version') ?? ''}"`,
          'AUTOMATION_VERSION_UNKNOWN',
        );
      }
      assembleAutomationAuthoringHost();
      let storeError: unknown;
      const result = await asKeyWrite(c, (origin) => {
        const store = engineStore(c, origin);
        return dispatch(
          'save_automation',
          {
            name,
            restoreVersion: version,
            ...(body.message !== undefined && { message: body.message }),
            ...(body.baseVersion !== undefined && {
              baseVersion: body.baseVersion,
            }),
          },
          {
            store: {
              ...store,
              save: (automation, message, options) =>
                store
                  .save(automation, message, options)
                  .catch((error: unknown) => {
                    storeError = error;
                    throw error;
                  }),
            },
          },
        );
      });
      if (storeError !== undefined) throw storeError;
      const refusal = authoringRefusal(c, result);
      if (refusal !== null) return refusal;
      if (!isRecord(result) || typeof result.version !== 'number') {
        throw new Error('the restore passed its checks but saved nothing');
      }
      const unchanged = result.unchanged === true;
      return c.json(
        {
          name,
          version: result.version,
          restoredFrom: version,
          ...(unchanged && { unchanged: true }),
          ...(typeof result.testsPassed === 'boolean' && {
            testsPassed: result.testsPassed,
          }),
          warnings: Array.isArray(result.warnings)
            ? result.warnings.flatMap((warning: unknown) =>
                isRecord(warning) &&
                typeof warning.code === 'string' &&
                typeof warning.message === 'string'
                  ? [{ code: warning.code, message: warning.message }]
                  : [],
              )
            : [],
        },
        unchanged ? 200 : 201,
      );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** The 404 for a version the automation never saved. */
  const unknownVersion = (c: Context<RestEnv>, name: string): Response =>
    notFound(
      c,
      `Automation "${name}" has no version "${c.req.param('version') ?? ''}"`,
      'AUTOMATION_VERSION_UNKNOWN',
    );

  const versionTestsBody = z
    .object({
      tests: z.array(nonBlank(1_000)).min(1).max(MAX_TESTS).optional(),
      detail: z
        .array(z.enum(REPORT_DETAILS))
        .max(REPORT_DETAILS.length)
        .optional(),
    })
    .strict();

  /** Run the tests of a saved version on the mocks — all of them, or those
   * named by their name — and answer each with whether it passed and, for
   * one that did not, what differed (`detail` adds what each run returned,
   * did and went through). The whole suite, run to its end, is recorded on
   * the version as its verdict, made by hand with this key; a part of it is
   * not. The runs happen here and draw from the organization's budget for
   * runs that are never stored, beside the key holder's execution budget. */
  app.post('/automations/:name/versions/:version/tests', async (c) => {
    try {
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const body = await parseBody(c, versionTestsBody, { optional: true });
      if (body instanceof Response) return body;
      // Charged once the body passed, before anything is looked up, as
      // every request that starts work is.
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited !== null) return limited;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      const version = versionOfPath(c);
      if (version === null) return unknownVersion(c, name);
      assembleAutomationAuthoringHost();
      const saved = await engineStore(c, keyOrigin(c)).get(name, version);
      if (saved === null) return unknownVersion(c, name);
      // A version with no tests has nothing to run, charge or record.
      const tests = isRecord(saved.automation) ? saved.automation.tests : null;
      if (!Array.isArray(tests) || tests.length === 0) {
        return c.json({ name, version, passed: 0, failed: 0, results: [] });
      }
      const result = await asKeyWrite(c, (origin) =>
        dispatch(
          'test_automation',
          {
            name,
            version,
            ...(body.tests !== undefined && { tests: body.tests }),
            ...(body.detail !== undefined && { detail: body.detail }),
          },
          { store: engineStore(c, origin) },
        ),
      );
      if (!isRecord(result)) {
        throw new Error('the tests ran but answered nothing');
      }
      if (result.code === 'RATE_LIMITED') {
        const data = isRecord(result.data) ? result.data : {};
        return restRateLimited(
          c,
          new RateLimitExceededError(
            String(result.error),
            typeof data.retryAfterMs === 'number' ? data.retryAfterMs : 1_000,
          ),
        );
      }
      if (
        result.code === 'INVALID_PARAMS' &&
        typeof result.error === 'string'
      ) {
        const message =
          typeof result.hint === 'string'
            ? `${result.error} — ${result.hint}`
            : result.error;
        return c.json(
          {
            error: `invalid body: "tests" ${message}`,
            code: 'INVALID_BODY',
            data: { issues: [{ path: 'tests', message }] },
          },
          400,
        );
      }
      // A version that no longer passes today's checks cannot be tested: the
      // problems are the answer, as a deploy's are.
      const refusal = authoringRefusal(
        c,
        result.status === 'invalid'
          ? {
              error: 'The automation does not pass the checks.',
              code: 'AUTOMATION_INVALID',
              errors: result.errors,
              warnings: result.warnings,
            }
          : result,
      );
      if (refusal !== null) return refusal;
      return c.json(result);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** What a saved version's tests found the last time they ran: the
   * verdict, when, which act made it and who (a member's name while they
   * are one), and the report — null when the verdict has none of its own. */
  app.get('/automations/:name/versions/:version/tests', noQuery, async (c) => {
    try {
      const name = decodeName(c);
      if (name instanceof Response) return name;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      const version = versionOfPath(c);
      if (version === null) return unknownVersion(c, name);
      const organizationId = c.get('organizationId');
      const found = await readTestReport(
        deps.sql,
        organizationId,
        name,
        version,
      );
      if (found === undefined) return unknownVersion(c, name);
      const names =
        found.by === null
          ? new Map<string, string | null>()
          : await memberNamesOf(deps.sql, organizationId, [found.by]);
      return c.json({
        name,
        version,
        testsPassed: found.testsPassed,
        testsCheckedAt: found.testsCheckedAt,
        via: found.via,
        by: found.by,
        byName: found.by === null ? null : (names.get(found.by) ?? null),
        report: found.report,
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/automations/:name/triggers', noQuery, async (c) => {
    const name = decodeName(c);
    if (name instanceof Response) return name;
    if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
      return automationNotFound(c);
    }
    return c.json({
      name,
      triggers: await listTriggers(deps.sql, c.get('organizationId'), name),
    });
  });

  /** Bind what starts the automation. `token` is present exactly once per
   * minted webhook secret — the row keeps only its hash. `deployed` says
   * whether the automation has a version to run: a trigger bound to one
   * that has none is accepted (binding before deploying is a legitimate
   * order) and then skips every occurrence as `not_deployed` until a
   * version is deployed — the 200 used to say nothing about it. */
  app.put('/automations/:name/triggers', async (c) => {
    const body = await triggerBody(c);
    if (body instanceof Response) return body;
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      const organizationId = c.get('organizationId');
      const result = await asKeyWrite(c, (origin) =>
        setTrigger(deps.sql, {
          organizationId,
          name,
          trigger: body,
          origin,
        }),
      );
      const deployed =
        (await deployedVersion(deps.sql, organizationId, name)) !== undefined;
      return c.json({ name, ...result, deployed });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Unbind the automation's trigger — idempotent for an automation that
   * exists (204 whether or not a trigger was bound); an unknown name is a
   * 404, so a typo never reads as "unbound". Versions and run history stay. */
  app.delete('/automations/:name/triggers', async (c) => {
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      await asKeyWrite(c, (origin) =>
        deleteTrigger(deps.sql, c.get('organizationId'), name, origin),
      );
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/projects/:id/automations', noQuery, async (c) => {
    try {
      const auth = await restProjectAuth(deps.sql, c);
      const project = await loadRestProject(deps.sql, auth, c.req.param('id'));
      const visible = await visibleProjectIds(c);
      return c.json({
        automations: (await listAutomations(deps.sql, auth.organizationId))
          .filter((definition) => definition.projectIds.includes(project.id))
          .map((definition) =>
            Object.assign(definition, {
              projectIds: definition.projectIds.filter((id) => visible.has(id)),
            }),
          ),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Uninstall from the URL project — the inverse of the install: the
   * binding goes, the definition, its other installations and its run
   * history stay. 404 when the automation is unknown or not installed here. */
  app.delete('/projects/:id/automations/:name', async (c) => {
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const auth = await restProjectAuth(deps.sql, c);
      const hidden = await hiddenFrom(c, name);
      const result = await asKeyWrite(c, (origin) =>
        transactSerializable(deps.sql, async (tx) => {
          const project = await loadRestProject(
            tx,
            auth,
            c.req.param('id') ?? '',
            { write: true },
          );
          if (
            hidden ||
            !(await automationExists(tx, auth.organizationId, name))
          )
            return null;
          return unbindProjectInTx(tx, {
            organizationId: auth.organizationId,
            name,
            projectId: project.id,
            origin,
          });
        }),
      );
      if (result === null) return automationNotFound(c);
      if (!result.unbound) {
        return notFound(
          c,
          `"${name}" is not installed in this project`,
          'AUTOMATION_NOT_INSTALLED',
        );
      }
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Idempotent install into the URL project; authorization and binding
   * share one transaction, and no caller can override the scope in JSON. */
  const installAutomation = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, emptyBody, { optional: true });
    if (body instanceof Response) return body;
    try {
      requireDeveloper(c);
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const auth = await restProjectAuth(deps.sql, c);
      const hidden = await hiddenFrom(c, name);
      const result = await asKeyWrite(c, (origin) =>
        transactSerializable(deps.sql, async (tx) => {
          const project = await loadRestProject(
            tx,
            auth,
            c.req.param('id') ?? '',
            { write: true },
          );
          if (
            hidden ||
            !(await automationExists(tx, auth.organizationId, name))
          )
            return null;
          return bindProjectInTx(tx, {
            organizationId: auth.organizationId,
            name,
            projectId: project.id,
            origin,
          });
        }),
      );
      if (result === null) return automationNotFound(c);
      return c.json({ name, added: result.bound }, result.bound ? 201 : 200);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };

  // ---- run listings ------------------------------------------------------

  /** A comma-separated set parameter, each member one of `allowed`, or the
   * 400 naming every member that is not — an unknown status used to be a
   * silent unfiltered list. */
  const readSetQuery = (
    c: Context<RestEnv>,
    name: string,
    raw: string | undefined,
    allowed: readonly string[],
  ): string[] | undefined | Response => {
    if (raw === undefined) return undefined;
    const values = raw.split(',').map((value) => value.trim());
    const unknown = values.filter((value) => !allowed.includes(value));
    if (unknown.length > 0) {
      return invalidQueryResponse(
        c,
        'INVALID_QUERY',
        `invalid query: "${name}" takes ${allowed.join(', ')} (comma-separated), not "${unknown[0] ?? ''}"`,
        unknown.map((value) => ({
          path: name,
          message: `"${value}" is not one of ${allowed.join(', ')}`,
        })),
      );
    }
    return [...new Set(values)];
  };

  interface RunListQuery {
    statuses: string[] | undefined;
    include: string[];
    before: { at: number; id: string } | null;
    limit: number;
  }

  /** The query of a run listing, parsed and refused as one: the page pair
   * (`cursor` signed for `list`), the status set, the fields to inline. */
  const readRunListQuery = (
    c: Context<RestEnv>,
    list: string,
  ): RunListQuery | Response => {
    const query = readQuery(c, RUN_LIST_QUERY);
    if (query instanceof Response) return query;
    const statuses = readSetQuery(c, 'status', query.status, RUN_STATUSES);
    if (statuses instanceof Response) return statuses;
    const include = readSetQuery(c, 'include', query.include, RUN_INCLUDES);
    if (include instanceof Response) return include;
    const before = readKeysetCursor(c, list);
    if (before instanceof Response) return before;
    const limit = readPageLimit(c, { fallback: 50, max: 200 });
    if (limit instanceof Response) return limit;
    const inlined = include !== undefined && include.length > 0;
    return {
      statuses,
      include: include ?? [],
      before,
      limit: inlined ? Math.min(limit, RUN_INCLUDE_PAGE_MAX) : limit,
    };
  };

  /** A listing row: the summary, plus the full-row fields the caller
   * asked for — exactly the values the single read answers. */
  const runListRow = (row: RunRow, include: readonly string[]) => ({
    ...toRunSummary(row),
    ...(include.includes('input') ? { input: row.input } : {}),
    ...(include.includes('output') ? { output: row.output } : {}),
    ...(include.includes('trace') ? { trace: row.trace } : {}),
    ...(include.includes('effects') ? { effects: row.effects } : {}),
    ...(include.includes('checkpoints')
      ? { checkpoints: row.checkpoints }
      : {}),
  });

  /**
   * The rows of a page that fit the inline budget, in order: every row
   * when nothing is inlined (a summary is a few hundred bytes), else the
   * longest prefix whose serialized rows stay under
   * {@link RUN_PAGE_INLINE_BUDGET_BYTES} — never fewer than one.
   */
  const withinInlineBudget = <Entry extends { wire: unknown }>(
    entries: readonly Entry[],
    inlined: boolean,
  ): Entry[] => {
    if (!inlined) return [...entries];
    const kept: Entry[] = [];
    let bytes = 0;
    for (const entry of entries) {
      bytes += Buffer.byteLength(JSON.stringify(entry.wire));
      if (bytes > RUN_PAGE_INLINE_BUDGET_BYTES && kept.length > 0) break;
      kept.push(entry);
    }
    return kept;
  };

  /** One page of runs in `scope`, newest first, as `{runs, isDone,
   * continueCursor}` — the cursor signed for `list`, so it redeems only on
   * the listing that answered it. An inlining page that would cross the
   * byte budget ends at the last row that fit, and its cursor points
   * there. */
  const answerRunPage = async (
    c: Context<RestEnv>,
    list: string,
    query: RunListQuery,
    scope: Pick<ListRunsOptions, 'name' | 'projectId' | 'visibleProjectIds'>,
  ) => {
    const page = await listRunsPage(deps.sql, c.get('organizationId'), {
      ...scope,
      ...(query.statuses === undefined ? {} : { statuses: query.statuses }),
      ...(query.before === null ? {} : { before: query.before }),
      limit: query.limit,
    });
    const rows = page.runs.map((row) => ({
      row,
      wire: runListRow(row, query.include),
    }));
    const kept = withinInlineBudget(rows, query.include.length > 0);
    const cut = kept.length < rows.length;
    const last = kept.at(-1)?.row;
    const next = cut
      ? last === undefined
        ? null
        : { at: last.startedAt, id: last.id }
      : page.next;
    return c.json({
      runs: kept.map((entry) => entry.wire),
      isDone: page.isDone && !cut,
      continueCursor:
        next === null
          ? ''
          : mintCursor(c, list, formatKeysetCursor(next.at, next.id)),
    });
  };

  /** One automation's runs inside exactly the URL scope. */
  const readRuns = async (c: Context<RestEnv>) => {
    try {
      const name = decodeName(c);
      if (name instanceof Response) return name;
      const projectId = c.req.param('id');
      const list = `runs:${projectId ?? 'org'}:${name}`;
      const query = readRunListQuery(c, list);
      if (query instanceof Response) return query;
      if (projectId !== undefined) {
        const auth = await restProjectAuth(deps.sql, c);
        await loadRestProject(deps.sql, auth, projectId);
      }
      // A deleted automation keeps its runs: the by-name history stays
      // readable here as it does on `/runs` and by id; only a name neither
      // an automation nor a run ever bore is the 404 (K8-5). An automation
      // installed only in projects the key holder cannot read is known
      // here only by runs in the URL's own scope, which the caller can
      // read — otherwise an empty page would confirm a name every other
      // read hides (`hiddenFrom`).
      const known =
        ((await exists(c, name)) && !(await hiddenFrom(c, name))) ||
        (await automationRunsExist(deps.sql, c.get('organizationId'), name, {
          projectId: projectId ?? null,
        }));
      if (!known) return automationNotFound(c);
      return answerRunPage(c, list, query, {
        name,
        projectId: projectId ?? null,
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/automations/:name/runs', readRuns);
  app.get('/projects/:id/automations/:name/runs', readRuns);

  /** Every run the key holder can see, whatever started it: organization
   * runs and the runs of visible projects, each row naming its
   * `projectId` — the one listing a dashboard needs to answer "what failed
   * today" without walking every automation in both scopes. */
  app.get('/runs', async (c) => {
    try {
      const list = 'runs:all';
      const query = readRunListQuery(c, list);
      if (query instanceof Response) return query;
      const visible = await visibleProjectIds(c);
      return answerRunPage(c, list, query, {
        visibleProjectIds: [...visible],
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** Every run of the URL project, whatever automation ran. */
  app.get('/projects/:id/runs', async (c) => {
    try {
      const projectId = c.req.param('id') ?? '';
      const list = `runs:${projectId}`;
      const query = readRunListQuery(c, list);
      if (query instanceof Response) return query;
      const auth = await restProjectAuth(deps.sql, c);
      const project = await loadRestProject(deps.sql, auth, projectId);
      return answerRunPage(c, list, query, { projectId: project.id });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  // ---- run start ---------------------------------------------------------

  /** Start a run of the deployed version (or a named one). Answers 202 with
   * the run's identity; poll its detail URL in the same scope. A live
   * run can act on the organization's behalf, so it needs the developer
   * capability; a mock run reaches nothing outside the process. An
   * `Idempotency-Key` names the start: a repeat within a day answers the
   * run it already started (`duplicate: true`), a repeat with a different
   * body is refused. */
  const startRun = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, runBody, { optional: true });
    if (body instanceof Response) return body;
    const mode = body.mode ?? 'live';
    const name = decodeName(c);
    if (name instanceof Response) return name;
    // A blank key is no key; a key outside printable ASCII is the 400
    // `INVALID_HEADER` — before the capability gate and the lane charge, a
    // header the contract refuses spends nothing.
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey instanceof Response) return idempotencyKey;
    try {
      // The capability gate before the lane charge: a caller the role
      // refuses must not spend the key holder's run-start budget.
      if (mode === 'live') requireDeveloper(c);
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited) return limited;
      const organizationId = c.get('organizationId');
      const projectId = c.req.param('id');
      const auth =
        projectId === undefined ? null : await restProjectAuth(deps.sql, c);
      if (auth !== null && projectId !== undefined) {
        await loadRestProject(deps.sql, auth, projectId, { write: true });
      }
      if (!(await exists(c, name)) || (await hiddenFrom(c, name))) {
        return automationNotFound(c);
      }
      if (body.version !== undefined) {
        const named = await versionRow(
          deps.sql,
          organizationId,
          name,
          body.version,
        );
        if (named === null) {
          return c.json(
            {
              error: `"${name}" has no version ${body.version}.`,
              code: 'AUTOMATION_VERSION_UNKNOWN',
            },
            404,
          );
        }
        // The deploy gate holds on this door too: a LIVE run acts on the
        // organization's behalf, so it may only run the version the gate
        // promoted. Naming any saved version is the mock lane's privilege —
        // the builder's test run, which reaches nothing outside the process.
        if (
          mode === 'live' &&
          (await deployedVersion(deps.sql, organizationId, name)) !==
            body.version
        ) {
          return c.json(
            {
              error: `"${name}@${body.version}" is not the deployed version — deploy it first, or run it in mock mode.`,
              code: 'AUTOMATION_VERSION_NOT_DEPLOYED',
            },
            409,
          );
        }
      }
      // The key that authenticated the start: the run's spend books to it
      // beside the starter's own usage, so the key's caps see it.
      const keyId = restApiKeyId(c);
      const args = {
        organizationId,
        name,
        // An absent input is an empty one; a null input is the null the
        // caller sent, for the inputs schema to accept or refuse.
        input: body.input === undefined ? {} : body.input,
        mode,
        startedBy: `api-key:${c.get('userId')}`,
        ...(keyId !== undefined ? { apiKeyId: keyId } : {}),
        ...(body.version !== undefined ? { version: body.version } : {}),
      };
      let started: IdempotentStart | null;
      if (auth !== null && projectId !== undefined) {
        started = await transactSerializable(deps.sql, async (tx) => {
          const project = await loadRestProject(tx, auth, projectId, {
            write: true,
          });
          const scoped = { ...args, projectId: project.id };
          if (idempotencyKey !== undefined) {
            return beginRunIdempotentInTx(tx, scoped, { key: idempotencyKey });
          }
          const fresh = await beginRunInTx(tx, scoped);
          return fresh === null ? null : { ...fresh, duplicate: false };
        });
      } else if (idempotencyKey !== undefined) {
        started = await beginRunIdempotent(
          deps.sql,
          { ...args, requireOrgScope: true },
          { key: idempotencyKey },
        );
      } else {
        const fresh = await beginRun(deps.sql, {
          ...args,
          requireOrgScope: true,
        });
        started = fresh === null ? null : { ...fresh, duplicate: false };
      }
      if (started === null) {
        return c.json(
          {
            error: `"${name}" has no version to run — save a version and deploy it first.`,
            code: 'AUTOMATION_NOT_DEPLOYED',
          },
          409,
        );
      }
      return c.json(
        {
          runId: started.runId,
          version: started.version,
          name,
          mode,
          ...(started.duplicate ? { duplicate: true } : {}),
        },
        202,
      );
    } catch (error) {
      // The refusal names its precondition: the projects this automation
      // is installed in (those the caller can see), so the recovery —
      // start it at `/api/v1/projects/{id}/automations/{name}/runs` — is
      // in the answer rather than only in the product UI.
      if (
        error instanceof AutomationError &&
        error.code === 'AUTOMATION_PROJECT_SCOPE_REQUIRED'
      ) {
        const visible = await visibleProjectIds(c);
        const projectIds = (
          await bindingProjectIds(deps.sql, c.get('organizationId'), name)
        ).filter((id) => visible.has(id));
        return c.json(
          { error: error.message, code: error.code, data: { projectIds } },
          409,
        );
      }
      return domainErrorResponse(c, error);
    }
  };
  app.post('/automations/:name/runs', startRun);
  app.post('/projects/:id/automations/:name/runs', startRun);
  app.post('/projects/:id/automations/:name', installAutomation);

  /** One version's document: the latest saved one by default, the deployed
   * one — the version a live run executes — with `?version=deployed`, or a
   * numbered one. An unknown version of a known automation is its own 404,
   * so a version-pinning client can tell "never saved" from "deleted". */
  app.get('/automations/:name', async (c) => {
    const query = readQuery(c, {
      version: z
        .string()
        .regex(
          /^(?:deployed|latest|[1-9]\d{0,8})$/,
          'must be "deployed", "latest" or a positive integer',
        )
        .optional(),
    });
    if (query instanceof Response) return query;
    const name = decodeName(c);
    if (name instanceof Response) return name;
    if (await hiddenFrom(c, name)) return automationNotFound(c);
    const organizationId = c.get('organizationId');
    const deployed = await deployedVersion(deps.sql, organizationId, name);
    let version: number | undefined;
    if (query.version === 'deployed') {
      if (deployed === undefined) {
        if (!(await exists(c, name))) return automationNotFound(c);
        return c.json(
          {
            error: `"${name}" has no deployed version — nothing is deployed. Read a saved version with ?version=latest or ?version=<n>, and deploy one for live runs.`,
            code: 'AUTOMATION_VERSION_UNKNOWN',
          },
          404,
        );
      }
      version = deployed;
    } else if (query.version !== undefined && query.version !== 'latest') {
      version = Number(query.version);
    }
    const row = await versionRow(deps.sql, organizationId, name, version);
    if (row === null) {
      if (version !== undefined && (await exists(c, name))) {
        return c.json(
          {
            error: `"${name}" has no version ${version}.`,
            code: 'AUTOMATION_VERSION_UNKNOWN',
          },
          404,
        );
      }
      return automationNotFound(c);
    }
    const visible = await visibleProjectIds(c);
    const projectIds = (
      await bindingProjectIds(deps.sql, organizationId, name)
    ).filter((id) => visible.has(id));
    return c.json({
      name: row.name,
      version: row.version,
      document: row.document,
      ...(row.message !== undefined ? { message: row.message } : {}),
      ...(row.testsPassed !== undefined
        ? { testsPassed: row.testsPassed }
        : {}),
      // When the verdict was reached — null beside a null verdict.
      testsCheckedAt: row.testsCheckedAt ?? null,
      // One spelling of "nothing deployed" on both the listing and this
      // read: null, never an absent key.
      deployedVersion: deployed ?? null,
      projectIds,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    });
  });

  // ---- runs ----------------------------------------------------------------
  /** The run in full, or — with `?fields=` — only the keys named: a
   * poller after `status` no longer moves the input, the trace and the
   * checkpoints on every read (one run here weighed 4 MB to convey nine
   * bytes of status). An unknown key answers 400 `INVALID_QUERY`. */
  const readRun = async (c: Context<RestEnv>) => {
    const query = readQuery(c, RUN_READ_QUERY);
    if (query instanceof Response) return query;
    const fields = readSetQuery(c, 'fields', query.fields, RUN_READ_FIELDS);
    if (fields instanceof Response) return fields;
    try {
      const projectId = c.req.param('id');
      if (projectId !== undefined) {
        const auth = await restProjectAuth(deps.sql, c);
        await loadRestProject(deps.sql, auth, projectId);
      }
      const run = await getRun(
        deps.sql,
        c.get('organizationId'),
        c.req.param('runId') ?? '',
      );
      if (run === null || run.projectId !== (projectId ?? null))
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      const detail = toRunDetail(run);
      if (fields === undefined) return c.json(detail);
      return c.json(
        Object.fromEntries(
          RUN_READ_FIELDS.filter((key) => fields.includes(key)).map((key) => [
            key,
            detail[key],
          ]),
        ),
      );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId', readRun);
  app.get('/projects/:id/runs/:runId', readRun);

  // ---- a run step by step ---------------------------------------------------
  /** Whether the run the URL names is readable on this path, as `readRun`
   * reads it: on the global path a run outside every project, on a
   * project's path that project's run. */
  const restRunVisible = async (
    c: Context<RestEnv>,
    runId: string,
  ): Promise<boolean> => {
    const projectId = c.req.param('id');
    if (projectId !== undefined) {
      const auth = await restProjectAuth(deps.sql, c);
      await loadRestProject(deps.sql, auth, projectId);
    }
    const run = await getRun(deps.sql, c.get('organizationId'), runId);
    return run !== null && run.projectId === (projectId ?? null);
  };

  /** A whole number in a query parameter, at least `min`; the 400 naming
   * it otherwise. */
  const readWholeQuery = (
    c: Context<RestEnv>,
    name: string,
    raw: string | undefined,
    min: number,
  ): number | undefined | Response => {
    if (raw === undefined) return undefined;
    const value = /^-?\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(value) && value >= min) return value;
    return invalidQueryResponse(
      c,
      'INVALID_QUERY',
      `invalid query: "${name}" takes a whole number from ${min}`,
      [{ path: name, message: `is not a whole number from ${min}` }],
    );
  };

  const readRecordRoute = async (c: Context<RestEnv>) => {
    const query = readQuery(c, RUN_RECORD_QUERY);
    if (query instanceof Response) return query;
    const since = readWholeQuery(c, 'since', query.since, 0);
    if (since instanceof Response) return since;
    const include = readSetQuery(
      c,
      'include',
      query.include,
      RUN_RECORD_INCLUDES,
    );
    if (include instanceof Response) return include;
    try {
      const runId = c.req.param('runId') ?? '';
      if (!(await restRunVisible(c, runId))) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      const record = await readRunRecord(deps.sql, {
        organizationId: c.get('organizationId'),
        runId,
        ...(since !== undefined && { since }),
        travels: include?.includes('travels') === true,
      });
      return record === null
        ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
        : c.json(record);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/record', readRecordRoute);
  app.get('/projects/:id/runs/:runId/record', readRecordRoute);

  const readNodeRoute = async (c: Context<RestEnv>) => {
    const query = readQuery(c, RUN_NODE_QUERY);
    if (query instanceof Response) return query;
    const item = readWholeQuery(c, 'item', query.item, -1);
    if (item instanceof Response) return item;
    const pass = readWholeQuery(c, 'pass', query.pass, -1);
    if (pass instanceof Response) return pass;
    try {
      const runId = c.req.param('runId') ?? '';
      if (!(await restRunVisible(c, runId))) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      const node = await readNodeDetail(deps.sql, {
        organizationId: c.get('organizationId'),
        runId,
        path: query.node,
        ...(item !== undefined && { item }),
        ...(pass !== undefined && { pass }),
      });
      return node === null
        ? notFound(
            c,
            'The run has no record of that step',
            'NODE_RUN_NOT_FOUND',
          )
        : c.json(node);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/record/node', readNodeRoute);
  app.get('/projects/:id/runs/:runId/record/node', readNodeRoute);

  /** A step's items and passes, a page at a time: `{path, units, isDone,
   * continueCursor}`, the cursor signed for this run's step. */
  const readItemsRoute = async (c: Context<RestEnv>) => {
    const query = readQuery(c, RUN_ITEMS_QUERY);
    if (query instanceof Response) return query;
    const limit = readPageLimit(c, {
      fallback: NODE_PAGE_DEFAULT,
      max: NODE_PAGE_MAX,
    });
    if (limit instanceof Response) return limit;
    const status = readSetQuery(c, 'status', query.status, ['all', 'failed']);
    if (status instanceof Response) return status;
    const runId = c.req.param('runId') ?? '';
    const list = `run-units:${runId}:${query.node}`;
    const after = readSignedCursor(c, list);
    if (after instanceof Response) return after;
    try {
      if (!(await restRunVisible(c, runId))) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      const page = await readNodePage(deps.sql, {
        organizationId: c.get('organizationId'),
        runId,
        path: query.node,
        ...(after !== null && { cursor: after }),
        limit,
        ...(status?.includes('failed') === true && { status: 'failed' }),
      });
      if (page === null) return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      return c.json({
        path: page.path,
        units: page.units,
        isDone: page.next === null,
        continueCursor:
          page.next === null ? '' : mintCursor(c, list, page.next),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/record/items', readItemsRoute);
  app.get('/projects/:id/runs/:runId/record/items', readItemsRoute);

  const compareRoute = async (c: Context<RestEnv>) => {
    try {
      const runId = c.req.param('runId') ?? '';
      const otherRunId = c.req.param('otherRunId') ?? '';
      if (
        !(await restRunVisible(c, runId)) ||
        !(await restRunVisible(c, otherRunId))
      ) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      const diff = await readRunComparison(deps.sql, {
        organizationId: c.get('organizationId'),
        runId,
        otherRunId,
      });
      return diff === null
        ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
        : c.json(diff);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/compare/:otherRunId', noQuery, compareRoute);

  // ---- run a run again ------------------------------------------------------
  /** What a replay would do: what it reuses, what it runs again and sends
   * out a second time, or why it cannot start. */
  const replayPlanRoute = async (c: Context<RestEnv>) => {
    const query = readQuery(c, REPLAY_PLAN_QUERY);
    if (query instanceof Response) return query;
    const version =
      query.version === undefined || !/^[1-9]\d{0,6}$/.test(query.version)
        ? query.version
        : Number(query.version);
    const request = replayRequestSchema.safeParse({
      kind: query.kind,
      ...(query.from !== undefined && { from: query.from }),
      ...(version !== undefined && { version }),
      ...(query.mode !== undefined && { mode: query.mode }),
    });
    if (!request.success) {
      return invalidQueryResponse(
        c,
        'INVALID_QUERY',
        `invalid query: ${request.error.issues[0]?.message ?? 'not a replay'}`,
        request.error.issues.map((issue) => ({
          path: issue.path.join('.') || 'kind',
          message: issue.message,
        })),
      );
    }
    try {
      const runId = c.req.param('runId') ?? '';
      if (!(await restRunVisible(c, runId))) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      const plan = await readReplayPlan(deps.sql, {
        organizationId: c.get('organizationId'),
        sourceRunId: runId,
        request: request.data,
        canStartLive: hasDeveloperCapability(c),
      });
      return plan === null
        ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
        : c.json(plan);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/replay', replayPlanRoute);
  app.get('/projects/:id/runs/:runId/replay', replayPlanRoute);

  /** Run a run again, in its own project: a live replay needs the developer
   * capability, a project's replay its write access, and every replay draws
   * from the execution budget like a start. */
  const replayRoute = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, replayRequestSchema);
    if (body instanceof Response) return body;
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey instanceof Response) return idempotencyKey;
    try {
      const organizationId = c.get('organizationId');
      const runId = c.req.param('runId') ?? '';
      const projectId = c.req.param('id');
      const auth =
        projectId === undefined ? null : await restProjectAuth(deps.sql, c);
      if (auth !== null && projectId !== undefined) {
        await loadRestProject(deps.sql, auth, projectId, { write: true });
      }
      const run = await getRun(deps.sql, organizationId, runId);
      if (run === null || run.projectId !== (projectId ?? null)) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      // The capability gate before the lane charge, as on a start.
      if ((body.mode ?? run.mode) === 'live') requireDeveloper(c);
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited) return limited;
      const keyId = restApiKeyId(c);
      const started = await transactSerializable(deps.sql, async (tx) => {
        if (auth !== null && projectId !== undefined) {
          await loadRestProject(tx, auth, projectId, { write: true });
        }
        return replayRunInTx(tx, {
          organizationId,
          sourceRunId: runId,
          request: body,
          startedBy: `api-key:${c.get('userId')}`,
          canStartLive: hasDeveloperCapability(c),
          ...(keyId !== undefined && { apiKeyId: keyId }),
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        });
      });
      return started === null
        ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
        : c.json(started, 202);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.post('/runs/:runId/replay', replayRoute);
  app.post('/projects/:id/runs/:runId/replay', replayRoute);
  app.get(
    '/projects/:id/runs/:runId/compare/:otherRunId',
    noQuery,
    compareRoute,
  );

  /** Stop a run at its next node boundary. A run that is not there is a
   * 404 — `{cancelled: false}` is reserved for a run that exists and had
   * already finished, so a mistyped id never reads as "nothing to cancel". */
  const stopRun = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, emptyBody, { optional: true });
    if (body instanceof Response) return body;
    try {
      requireDeveloper(c);
      const runId = c.req.param('runId') ?? '';
      const projectId = c.req.param('id');
      if (projectId !== undefined) {
        const auth = await restProjectAuth(deps.sql, c);
        const result = await transactSerializable(deps.sql, async (tx) => {
          await loadRestProject(tx, auth, projectId, { write: true });
          const run = await getRun(tx, auth.organizationId, runId);
          if (run === null || run.projectId !== projectId) return null;
          return cancelRunInTx(tx, auth.organizationId, runId, auth.userId);
        });
        return result === null
          ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
          : c.json(result);
      }
      const run = await getRun(deps.sql, c.get('organizationId'), runId);
      if (run === null || run.projectId !== null) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      return c.json(
        await cancelRun(
          deps.sql,
          c.get('organizationId'),
          runId,
          c.get('userId'),
        ),
      );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.post('/runs/:runId/cancel', stopRun);
  app.post('/projects/:id/runs/:runId/cancel', stopRun);

  /** Request owned-session stops for a held legacy run. This records an
   * acknowledgement; it does not establish termination or clear the hold. */
  const requestLegacyStop = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, legacyRunStopSchema);
    if (body instanceof Response) return body;
    try {
      requireDeveloper(c);
      const runId = c.req.param('runId') ?? '';
      const projectId = c.req.param('id');
      const auth =
        projectId === undefined
          ? undefined
          : await restProjectAuth(deps.sql, c);
      const organizationId = c.get('organizationId');
      const result = await transactSerializable(deps.sql, async (tx) => {
        if (projectId !== undefined && auth !== undefined)
          await loadRestProject(tx, auth, projectId, { write: true });
        const run = await getRun(tx, organizationId, runId);
        if (run === null || run.projectId !== (projectId ?? null)) return null;
        return requestLegacyRunStopInTx(tx, {
          organizationId,
          runId,
          actor: c.get('userId'),
          request: body,
        });
      });
      return result === null
        ? notFound(c, 'Run not found', 'RUN_NOT_FOUND')
        : c.json(result);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.post('/runs/:runId/legacy-quarantine', requestLegacyStop);
  app.post('/projects/:id/runs/:runId/legacy-quarantine', requestLegacyStop);

  /**
   * The live question of a run — null when nothing waits on a person.
   * Membership for an organization run, project read access for a project
   * run: the same visibility as reading the run, no developer capability.
   */
  const readAsk = async (c: Context<RestEnv>) => {
    try {
      const runId = c.req.param('runId') ?? '';
      const projectId = c.req.param('id');
      const organizationId = c.get('organizationId');
      if (projectId !== undefined) {
        const auth = await restProjectAuth(deps.sql, c);
        await loadRestProject(deps.sql, auth, projectId);
      }
      const run = await getRun(deps.sql, organizationId, runId);
      if (run === null || run.projectId !== (projectId ?? null))
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      return c.json({
        ask: await getPendingAskForRun(deps.sql, organizationId, runId),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.get('/runs/:runId/ask', readAsk);
  app.get('/projects/:id/runs/:runId/ask', readAsk);

  // A blank answer is the door's own refusal, `EMPTY_ANSWER`, not the
  // schema's `INVALID_BODY`: the reference and the code registry promised
  // the code, and the schema's `min(1)` spoke first, so no client ever saw
  // it (2026-09-19 evaluation, K3-1). Trimmed here, as the store trims it.
  const askAnswerBody = z
    .object({
      answer: z.string().trim().max(ASK_ANSWER_MAX),
      actor: actorBodySchema.optional(),
    })
    .strict();

  /**
   * Answer a run's question. The agent asked a PERSON, not a role, so any
   * member may answer an organization run's question and any project
   * writer a project run's (the app's 0.4 gate) — and the record names who:
   * the `actor` the caller relays for (see `./actor.ts`), else the key.
   * Recording the answer enqueues the run's resume in the same transaction
   * (`answerAsk`); the answer is then mirrored onto the task timeline as
   * that person's comment, the way the app's task panel does it, so the
   * thread shows who decided what.
   */
  const answerRunAsk = async (c: Context<RestEnv>) => {
    const body = await parseBody(c, askAnswerBody);
    if (body instanceof Response) return body;
    if (!hasVisibleText(body.answer)) {
      return c.json(
        {
          error: 'The answer is blank — send the text the run should resume on',
          code: 'EMPTY_ANSWER',
        },
        400,
      );
    }
    try {
      const runId = c.req.param('runId') ?? '';
      const askId = c.req.param('askId') ?? '';
      const projectId = c.req.param('id');
      const organizationId = c.get('organizationId');
      // The gate on naming an actor runs before any member row is read.
      const actor = await resolveRequestActor(deps.sql, c, body.actor);
      const keyHolder = await restProjectAuth(deps.sql, c);
      if (projectId !== undefined) {
        await loadRestProject(deps.sql, keyHolder, projectId, { write: true });
      }
      const run = await getRun(deps.sql, organizationId, runId);
      if (run === null || run.projectId !== (projectId ?? null))
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      const keyId = restApiKeyId(c);
      // A relayed person's access, the key's spend: an agent the mirrored
      // answer names runs on the key too.
      const author =
        actor === null
          ? keyHolder
          : await getProjectAuthContext(
              deps.sql,
              { organizationId, userId: actor.userId, role: actor.role },
              actor.email,
              keyId !== undefined ? { apiKeyId: keyId } : {},
            );
      // The PERSON must be able to see the project the run belongs to —
      // judged before anything is recorded in their name, and named as
      // theirs: the key holder's own access was proven above.
      if (actor !== null && projectId !== undefined) {
        await loadRestProject(deps.sql, author, projectId).catch(
          refusedForActor,
        );
      }
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited) return limited;
      const answeredBy = actedBy(actor, c);
      const answered = await answerRunAskAs(deps.sql, {
        organizationId,
        run,
        askId,
        answer: body.answer,
        answeredBy,
        author,
        auditMetadata: { via: 'api-key', keyHolderUserId: c.get('userId') },
      });
      return c.json({
        ok: true,
        askId,
        runId,
        answeredBy,
        ...(actor === null ? {} : { actorUserId: actor.userId }),
        taskId: answered.taskId,
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.post('/runs/:runId/asks/:askId', answerRunAsk);
  app.post('/projects/:id/runs/:runId/asks/:askId', answerRunAsk);

  /** Remove a FINISHED run — its row, its questions, the delivery and
   * idempotency entries that pointed at it. Mirrors the stop route: the
   * developer capability, the project's write access, the URL scope. A run
   * still in flight is a 409 (`RUN_ACTIVE`); one that is not there, or not
   * in this scope, the same 404 every run door answers. */
  const deleteRun = async (c: Context<RestEnv>) => {
    try {
      requireDeveloper(c);
      const runId = c.req.param('runId') ?? '';
      const projectId = c.req.param('id');
      const organizationId = c.get('organizationId');
      const actor = c.get('userId');
      const auth =
        projectId === undefined ? null : await restProjectAuth(deps.sql, c);
      const result = await transactSerializable(deps.sql, async (tx) => {
        if (auth !== null && projectId !== undefined) {
          await loadRestProject(tx, auth, projectId, { write: true });
        }
        const run = await getRun(tx, organizationId, runId);
        if (run === null || run.projectId !== (projectId ?? null)) return null;
        return deleteRunInTx(tx, { organizationId, runId, actor });
      });
      if (result === null || !result.deleted) {
        return notFound(c, 'Run not found', 'RUN_NOT_FOUND');
      }
      return c.body(null, 204);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };
  app.delete('/runs/:runId', deleteRun);
  app.delete('/projects/:id/runs/:runId', deleteRun);

  return app;
}
