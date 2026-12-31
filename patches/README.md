# Dependency patches

Bun applies each patch here at install time, through the root `package.json`'s
`patchedDependencies`; `bun.lock` records the same map. Make or change one with
`bun patch <package>`, edit `node_modules/<package>`, then `bun patch --commit node_modules/<package>`
(drop any `.bun-tag-*` file the command adds to the diff).

`bun install` refuses to run when a listed patch file is missing, so every Dockerfile that installs
from the root manifests copies them first: the platform (its `workspace-deps` stage and its pruner),
web, docs, ui-docs and the service template in `tools/plop`. The sites and the template copy the
patch files alone (`COPY patches/*.patch ./patches/`), not the whole directory: whether this page
comes along depends on an image's ignore list, and a changed page would install everything again.

One directory holds a patch Bun does not apply: `dumb-init/` patches a C program that six images
build from source (see its entry below).

## `postgres@3.4.7.patch`

**Why.** postgres.js 3.4.7 (and 3.4.9, the latest 3.x release) crashes the process when a PostgreSQL
server process dies under an open transaction or a reserved connection: a crash, the OOM killer, an
immediate shutdown, `docker kill` ([#4041](https://github.com/tale-project/tale/issues/4041)). The
closed connection's socket is nulled, then `begin()`'s `ROLLBACK`, or the reservation's next
statement, is written to it from an Immediate: an uncaught
`TypeError: Cannot read properties of null (reading 'write')`. Upstream:
[porsager/postgres#1154](https://github.com/porsager/postgres/issues/1154) and
[#1208](https://github.com/porsager/postgres/issues/1208), with the guard proposed in
[#1209](https://github.com/porsager/postgres/pull/1209); all closed when 4.0.0 was released (see
**Remove it when**).

A second defect, found by the 2026-10 load run: under load a transaction can start without owning its
connection. `begin()` learns which connection its `BEGIN` runs on only through the `onexecute` hook,
which `execute()` calls last in an `&&` chain behind `sent.length < max_pipeline` (and behind the
socket's backpressure answer). When the pool has pipelined `max_pipeline` (100) plain statements onto a
busy connection and the `BEGIN` is the one that fills it, the hook is skipped though the `BEGIN` is
written. Its `CommandComplete` then finds no reservation (`UNSAFE_TRANSACTION`) and the connection goes
back to the pool inside the transaction. The next `begin` on it logs `there is already a transaction in
progress` or fails with 25001 (`SET TRANSACTION ISOLATION LEVEL must be called before any query`), and
the aborted transaction never returns to idle, so its slot leaks. A 4,000-user spike answered HTTP 500s
and left `idle in transaction (aborted)` sessions; a steady 4,000-user run did not, because pipelines
stay shallow. Upstream:
[porsager/postgres#1189](https://github.com/porsager/postgres/issues/1189) (this ordering),
[#823](https://github.com/porsager/postgres/issues/823) (the intermittent symptom) and
[#1210](https://github.com/porsager/postgres/issues/1210); the earlier fix proposal #1159 was closed
unmerged.

**What.** The same change goes into each build the package ships: `src/` (`import`, Bun), `cjs/src/`
(`require`) and `cf/src/` (workerd).

- `connection.js`, `execute`: `onexecute` runs once the statement is written, whether or not the
  connection can take more pipelined statements, so a full pipeline or a backpressured socket no longer
  skips it. Its return value is unchanged: the connection still counts as full while a transaction
  holds it.

- `connection.js`, `nextWrite`: #1209's guard, verbatim. A write to a closed connection rejects
  the pending statements with `CONNECTION_CLOSED` instead of throwing.
- `connection.js`, `closed()`, beyond #1209:
  - It settles what is still pending even after a socket error. On a reset, the error event
    rejects what was pending then, but begin()'s `ROLLBACK` is written before the close. Unsettled,
    that `ROLLBACK` would take the reconnected connection's first answer.
  - It drops a cancelled write together with its timer, which would otherwise keep the next
    StartupMessage from ever being sent.
  - It no longer leaves the settled statement in `query`, where it kept `sql.end()` from resolving.
- `connection.js`, `PortalSuspended`, where a cursor goes on once its callback has taken a batch
  ([#4066](https://github.com/tale-project/tale/issues/4066)): when the connection closed meanwhile,
  `closed()` has rejected the cursor and dropped it from `query`, and a reconnect may already run
  another caller's statement there. The cursor then neither reads `query` nor writes for itself, and
  its callback's error writes `Sync` only while the cursor still holds the connection. It used to
  read the dropped `query`: `TypeError: Cannot read properties of null (reading 'reject')`, an
  unhandled rejection that ended the process. Unpatched 3.4.7 crashes there too, through `nextWrite`.
- `query.js`, `cursor()`'s async iterator: an error that arrives while the caller holds a batch, with
  no `next()` pending to take it, is thrown by the next `next()`. Upstream dropped it, and the
  `for await` loop ended as if it had read every row
  ([porsager/postgres#1166](https://github.com/porsager/postgres/issues/1166)). As for the cursor's
  promise, the first error is the one thrown.
- `index.js`, beyond #1209 (the hunks marked `Tale:`):
  - A transaction's or a reservation's statement runs only while it still holds its connection
    (`c.reserved` is still its own). Otherwise it rejects: with `CONNECTION_CLOSED` when that
    connection closed while the transaction ran or the reservation held it, and with
    `UNSAFE_TRANSACTION` (`The transaction has ended`, `The reserve has ended`, as postgres.js 4
    words it) when the caller ended the transaction or released the reservation and kept using it.
  - Statements queued behind a busy connection reject when it closes.
  - `release()` changes nothing once the reservation no longer holds its connection.

  Without these, the regression suite caught several failures. A one-connection pool hung or kept
  failing on the dead connection. An idle transaction whose connection the pool had reconnected for
  another caller ran its next statement there, outside the transaction, where it committed on its own
  (as unpatched 3.4.7 does).

**Proof.** `services/platform/backend/db/connection-loss.test.ts` runs postgres.js in a child process
through both its ESM and its CommonJS build. The child talks to a fake server that closes or resets the
connection the way a killed server process or a proxy does, or terminates it (FATAL 57P01), also in the
middle of a cursor or of authentication. Without the patch, the cut cases crash the child, hang it, or
commit the stray statement. With #1209's guard alone, they hang or fail on the dead connection. The
`begin-fills-the-pipeline` case (a pool of two with `max_pipeline: 3`, the `begin` the seventh
statement) fails unpatched with `UNSAFE_TRANSACTION`; patched, the transaction commits and no other
statement ever runs on a connection inside it. Each change is pinned on its own: with any one of them
removed from `src/` and `cjs/src/`, at least one case fails in both builds.

**Behaviour change.** A statement issued on a transaction handle after its `COMMIT` or `ROLLBACK`
(a manual `COMMIT` inside `sql.begin` included), or on a released reservation, now rejects with
`UNSAFE_TRANSACTION` instead of running on the pool's connection outside the transaction, as in
postgres.js 4. The platform reports it as the defect it is: only a lost connection
(`CONNECTION_CLOSED`) reads as the database being unavailable (`backend/db/unavailable.ts`). No
platform code does this (checked by grep). A `for await` loop over a cursor whose connection is lost
throws instead of ending early; no platform code reads a cursor.

**Not changed.**

- A `sql.reserve()` that waits for a connection can still be dropped if another connection closes
  and the pool reconnects that one for it: upstream's `onclose` hands the request to the reconnect,
  whose type fetch discards it.
- A statement pipelined behind a manual `COMMIT` inside `sql.begin`, sent before that `COMMIT`'s
  ReadyForQuery is back, still runs outside the transaction: postgres.js learns that the transaction
  ended only from that ReadyForQuery.

**Remove it when** a postgres.js release fixes all of this. That means the write to a closed
connection, what `closed()` leaves pending, the pool's hand-back of a closed connection, a cursor
that loses its connection, and the order in which `execute()` calls `onexecute` (#1189). Then bump
the pin in `services/platform` and `packages/shared`, delete this file's entry and its
`patchedDependencies` line, and keep the regression suite: it must pass on that release unpatched. If a
release fixes only part of it, regenerate the rest against that release with `bun patch`.
postgres.js 4.0.0 (2026-10-29) is the candidate: it rewrites the pool and the connection, and the
upstream issues above, #1166 among them, were closed with it. It also types parameters differently
and drops `sql.array()` and the CommonJS build (the suite's `cjs` cases go with it), so moving to it
is an upgrade of its own.

## `@tanstack%2Frouter-core@1.168.9.patch`

**Why.** `loadRouteMatch` reads a preload's match again once the preload's wait ends, and a
navigation in the meantime can have dropped it: `TypeError: Cannot read properties of undefined
(reading '_nonReactive')`, which `preloadRoute` logs. Router-core already returns early when the
match is gone before its loader runs (`shouldSkipLoader`); only the two reads after an await lacked
the check. A preload gets there two ways:

- **A split route without a loader.** The platform build splits every route component outside the
  sign-in pages and the landing into a chunk of its own (`services/platform/vite.config.ts`,
  `ENTRY_ROUTES`; [#4089](https://github.com/tale-project/tale/issues/4089)), so preloading such a
  route waits on its chunk. When a navigation commits during that wait, `clearExpiredCache` drops
  the cached matches of routes without a loader. The sidebar's links preload their sections on
  render, so every landing through `/` or `/dashboard` logged it three times.
- **A loader the router awaits**, which needs no split
  ([#4911](https://github.com/tale-project/tale/issues/4911)). Opening a route while its preload's
  loader runs moves the preload's match out of the cache into the navigation's pending matches, and
  leaving before the loader answers drops it from those too. The project page
  (`/dashboard/$id/projects/$projectId`) awaits its project in its loader for the document title,
  and the projects list preloads it on row hover. A route left without being opened logs nothing:
  the cache keeps the match of a route with a loader until its `preloadGcTime`.

Upstream tracks both as [TanStack/router#7759](https://github.com/TanStack/router/issues/7759),
closed by the loader rewrite in
[TanStack/router#7805](https://github.com/TanStack/router/pull/7805); router-core 1.171.16 is the
first release with it (`load-client.js` in place of `load-matches.js`). 1.168.18, the last 1.168
release, reads the matches the same way as 1.168.9.

**What.** In `loadRouteMatch` (`dist/esm/load-matches.js` and `dist/cjs/load-matches.cjs`), each
`inner.router.getMatch(matchId)` after an await returns `inner.matches[index]` when the match is
gone, as the branch that skips the loader does. The hunks are marked `Tale:`.

**Proof.** `services/platform/app/lib/router-split-preload.test.ts` takes both ways in. It preloads
a split route without a loader, navigates elsewhere while its chunk is pending, then delivers the
chunk. And it preloads a route whose loader is pending, opens it, leaves, then lets the loader
answer. Unpatched, each preload logs the `TypeError` from `load-matches.js:489`; patched, each
settles quietly, an uninterrupted preload still loads the split route, and the route that was left
opens again. Both cases fail with the second hunk alone removed and pass with the first alone
removed: no case reaches the first hunk's read, which follows a wait on a load that another preload
or navigation started.

**Behaviour change.** None beyond the missing error: the dropped match was never going to be used.

**Remove it when** the router packages move to a release on which both cases pass unpatched
(router-core 1.171.16 or later is the candidate). Bump `@tanstack/react-router` and the router
plugin together, delete this entry and its `patchedDependencies` line, and keep the test.

## `zod@4.6.6.patch`

**Why.** zod 4.6.6 is the first release that fixes
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (memory exhaustion while
validating an oversized constrained collection), which the Security workflow's audit gates refuse.
The 4.4 and 4.5 releases on the way also changed four behaviours Tale is built on, and the patch
keeps them as 4.3.6 had them, so the upgrade changes nothing a caller sees:

- **String length.** `.min()`, `.max()` and `.length()` count Unicode code points since 4.5
  ([colinhacks/zod#6441](https://github.com/colinhacks/zod/pull/6441)). Tale states every string cap
  in UTF-16 code units, `String.length` ("most emoji count as 2"), in the API reference, the MCP
  page and its own refusals, and its domain checks measure the same unit.
- **Error precedence.** Since 4.5 a schema's own error map also phrases the issues its checks raise,
  ahead of the map the parse call passes ([#6426](https://github.com/colinhacks/zod/pull/6426)).
  The doors parse with `houseIssueMessage` and give a schema an error of its own for its type alone
  (`z.int({ error: 'must be a whole number' }).min(1)`), so a range, or an issue a refinement raises
  again, lost its house words; the repository has about 300 such schema-level errors.
- **JSON Schema.** Since 4.5 `toJSONSchema` folds an `anyOf` of bare types into a `type` array
  ([#6339](https://github.com/colinhacks/zod/pull/6339)). That rewrote ten nullable fields of the
  tool schemas the MCP endpoint advertises, and with them its contract fingerprint. The OpenAPI
  document renders for `openapi-3.0`, which Zod never folds.
- **Absent keys.** Since 4.4 an object refuses a missing key unless its schema is optional on input
  (`.optional()`, a default or a catch), even when the schema takes `undefined`: `z.unknown()`,
  `z.any()`, `.or(z.undefined())` or an unchecked `z.custom()`. The issue says `nonoptional`
  ([#5661](https://github.com/colinhacks/zod/pull/5661)). Tale reads keys like these as possibly
  missing: the `document` of an automation save or check, the `input` and `caller` of a connector
  action run on an automation's or a chat's behalf. The integration check's reader of a shared chat
  refused the snapshot, whose messages leave an empty `blockedReason` and `error` out.

**What.** The same change goes into each build the package ships: `v4/core/*.js` (`import`),
`v4/core/*.cjs` (`require`) and `src/v4/core/*.ts` (the `@zod/source` condition). The hunks are
marked `Tale:`.

- `util`, `codePointLength`: returns `str.length`. Every length check, interpreted or compiled
  (`compile`), measures a string through it.
- `util`, `finalizeIssue`: the owning schema's map is no longer asked about a check's issue.
- `to-json-schema`, `compactTypeUnion`: returns at once.
- `schemas`, `handlePropertyResult` and the compiled object parser (`$ZodObjectJIT`): an absent key
  is judged as in 4.3.6. No `nonoptional` issue is raised, an optional-out schema's issues are
  dropped, and the key is written only when the schema made a value of it.

**Proof.** `packages/shared/src/schemas/zod-patch.test.ts` states the four behaviours on plain
schemas; on unpatched 4.6.6 each of its cases fails. In context, these failed on 4.6.6 without the
patch: `services/platform/backend/rest/shared.test.ts` (an emoji counts 2 against a cap),
`services/platform/backend/domains/mcp/protocol.test.ts` (a range and a version field keep their
house words), `services/platform/lib/mcp/contract.test.ts` (the advertised schemas and their
fingerprint), and the integration check's two share-link checks (the snapshot's messages).

**Behaviour change.** None against 4.3.6, which Tale ran before. The other changes of 4.4 to 4.6 are
taken as they come; their "potentially breaking" fixes of the release notes leave every suite green.
The CLI's provider policy and break-glass checks say `.optional()` where a key may be absent, which
reads the same with the patch and without it.

**Remove it when** Tale decides each behaviour on purpose. That means counting caps in code points
(the API reference, the MCP page and the domain checks change with it, in every locale), scoping its
schema-level errors to the issues they name, advertising type arrays under a new
`API_CONTRACT_VERSION`, and marking `.optional()` every object key that may be missing. A hunk can
go on its own: regenerate the rest with `bun patch`, and keep the proof test's cases for the
behaviours that stay.

## `@vitest/browser-playwright@4.1.12.patch`

**Why.** The platform's browser tests (`bun run test:browser`) serve every `vi.mock` through a
Playwright route on the browser context. When a test file ends, its cleanup unroutes the mocks, and
a handler still awaiting a mock factory then calls `route.fulfill` on a route Playwright has already
settled: `Error: route.fulfill: Route is already handled!`. Nothing awaits the handler, so it is an
unhandled rejection, which fails the run after every test has passed. It struck the Browser job of
Checks on `main`, on a Renovate branch and on `feature-train` within three hours on 2026-11-03,
and `main`'s next run passed unchanged. Upstream tracks the family of races in the provider's mock
routes as [vitest-dev/vitest#10819](https://github.com/vitest-dev/vitest/issues/10819) and
[#11467](https://github.com/vitest-dev/vitest/issues/11467); the handler is unguarded in 5.1.0 too.

**What.** In `dist/index.js`, `createMocker`'s `register`: the route handler's body moves into
`serve`, and the handler ignores a rejection whose message is `Route is already handled` (logged
under `DEBUG=vitest:browser:playwright`) and rethrows every other. The hunks are marked `Tale:`.

**Proof.** `services/platform/tests/guards/vitest-browser-mock-route.guard.test.ts` registers a manual
mock on the real provider with a stand-in page. A `fulfill` that rejects with the message settles; one
that rejects otherwise still rejects; an unhandled route is still answered. Unpatched, the first case
fails with the rejection. The race itself needs a file's cleanup to land inside a factory's wait, so
no test provokes it on purpose.

**Behaviour change.** None beyond the missing rejection: a request whose route was already handled has
been served by Playwright, and its test file has ended.

**Remove it when** `@vitest/browser-playwright` guards that `fulfill` itself, or a release on which
the proof test passes unpatched. Bump `vitest` and the `@vitest/*` packages together,
delete this entry and its
`patchedDependencies` line, and keep the test.

## `@radix-ui%2Freact-toast@1.2.15.patch`

**Why.** Radix's toast arms a close timer when it opens (5 s: the `Toaster` of `packages/ui` sets
the provider's `duration`) and clears it on a pause or a restart, but not when the toast unmounts. A
toast that a newer one replaced (the store keeps one) or that unmounted with its tree leaves the timer
running, and when it falls due, `handleClose` reads `document.activeElement`. In a jsdom test file
the environment can be gone by then: `ReferenceError: document is not defined` at
`dist/index.mjs:319:45`, an uncaught exception after the file's teardown that failed a
`test:ui` run though every test had passed
([#5390](https://github.com/tale-project/tale/issues/5390); Checks run 42057462986, job
127349657622). Any UI test file that mounts the `Toaster` (directly, through
`renderInShell` or the settings router, or with the app's root route) and raises a toast can leave
such a timer. In the apps, which mount the `Toaster` once at their root, the stale timer only
dismissed a toast the store had already dropped.
Upstream: [radix-ui/primitives#3703](https://github.com/radix-ui/primitives/issues/3703), fixed by
[#3794](https://github.com/radix-ui/primitives/pull/3794), which 1.2.18 is the first release to
carry.

**What.** Upstream's fix, in `ToastImpl` (`dist/index.mjs` and `dist/index.js`): an effect whose
cleanup clears the close timer when the toast unmounts. The hunks are marked `Tale:`.

**Proof.** `packages/ui/src/components/feedback/toaster.test.tsx`, its `close timer` cases: a toast
still closes once its time is up, and no close timer is left once a newer toast replaces it or the
`Toaster` unmounts. Unpatched, the last two fail.

**Behaviour change.** None that a person sees: a mounted toast closes, pauses and resumes as before,
and an unmounted toast no longer dismisses itself late.

**Remove it when** `@radix-ui/react-toast` 1.2.18 or later is locked. Bump it in `packages/ui` and
`services/platform` together, delete this entry and its `patchedDependencies` line, and keep the
test.

## `dumb-init/maxsig-64.patch`

**Why.** Incus runs `/init` as PID 1 of an OCI container and stops it with a halt signal: SIGPWR,
or SIGRTMIN+3 (signal 37) when PID 1 blocks that signal. liblxc picks it in `do_lxcapi_shutdown`
([lxccontainer.c](https://github.com/lxc/lxc/blob/main/src/lxc/lxccontainer.c)), and a
restricted Incus project cannot change it (`raw.lxc` is host root). PostgreSQL handles neither
signal, and either one ends it without a clean shutdown, so its next start runs a crash recovery. dumb-init can
rewrite a signal to the image's stop signal (`--rewrite 30:2`), but 1.2.5 caps a rewrite at signal
31 (`MAXSIG`) and refuses `--rewrite 37:…` at start-up. dumb-init blocks every signal and waits in
`sigwait`, so liblxc normally sends SIGPWR; in a race (one stop in 30 under a SIGCHLD storm, Incus
7.6) it sends SIGRTMIN+3, and only a real-time rewrite catches that one. Upstream has no
real-time rewrite; [Yelp/dumb-init](https://github.com/Yelp/dumb-init) is asked for one.

**What.** `MAXSIG` goes from 31 to 64 in `dumb-init.c`, so `--rewrite` takes every signal up to
SIGRTMAX and the rewrite table covers them. The same stage in each of the six stack images' Dockerfiles
(db, platform, proxy, sandbox, sandbox-egress, sandbox-llm-gateway) fetches the 1.2.5 source tarball
by its sha256, applies this patch, builds `/init` statically with musl, and copies it into the
image; the label `dev.tale.init=dumb-init-1.2.5+maxsig64` says so.
`tools/cli/scripts/oci-image-metadata.test.ts` holds the six stages byte-equal and pinned, the
patch to that one change, and the copy and the label to every image.

**Proof.** On Incus, the CLI starts each instance as `/init --single-child --rewrite 30:S
--rewrite 37:S --rewrite 38:S -- <entrypoint>`, where S is the stop signal. Measured on Incus 7.6:
`tale-db` under it logs `database system is shut down` on `incus stop --timeout 60`, and its next
start reads `was shut down at` with no recovery; under Incus's own init it logged
`not properly shut down; automatic recovery` after a stop under load, and the released dumb-init
refuses `--rewrite 37:2`. The stop suite of the CLI's Incus end-to-end check repeats the first
measurement on every run.

**Behaviour change.** None under Docker or Kubernetes: no image's `ENTRYPOINT` names `/init`, so
nothing runs it there. Under Incus the halt signal reaches the service as its stop signal.

**Remove it when** dumb-init releases a real-time rewrite, or Incus stops an OCI container with
the image's `StopSignal`. Then build that release unpatched (or drop the stage, if Incus's own
init is enough), keep the label in step, and delete this entry and the directory.
