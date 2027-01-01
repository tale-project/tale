# CI scheduling, caches and readiness

Optimize both time to feedback and total runner work. Inspect job queue time separately
from step duration before adding shards: a short test behind a large setup cost usually
needs fewer runners, while a long CPU-bound suite can benefit from more slices.

## Recovering a canceled workflow tail

A required `CI ready` job uses `always()` so it can explicitly reject canceled or
missing evidence. Under runner pressure, a canceled workflow can keep that final job
queued while a newer duplicate waits on the workflow concurrency lock. Keep the final
check enforced: a skipped required job can count as passing.

The CLI workspace owns a bounded recovery command for one explicitly selected pair:

```sh
bun tools/cli/scripts/ci-retire-tail.ts --pr 123 --older-run 1000 --replacement-run 1001
```

Its default is a read-only manifest. Both runs must belong to the same open, non-draft
Tale PR, current head and base, branch, event and native workflow. The replacement
must be newer and pending with no jobs. The predecessor must have exactly one
unallocated, queued final check; every other job must be terminal with at least one
cancellation and no failure. GitHub reports an unassigned runner as either `0` or
`null`; a missing runner field or a positive runner ID is refused. Complete,
attempt-bound job inventories are paged with
fixed limits. A changed, stale, incomplete, foreign or unreadable observation preserves
both runs. Actual work that is still queued or running is never eligible.

After reviewing an eligible manifest, add `--apply --receipt /absolute/private/path.jsonl`
to cancel that predecessor. The command repeats the complete observation, refuses a
changed graph, exclusively creates an owner-only receipt, flushes its file and parent directory, and
sends at most one
cancellation request using existing `gh` authentication. It creates no credential or
permission grant. Without existing Actions write access, keep the read-only manifest
for an authorized operator. Metadata reads and writes share a 60-second, 40-request
budget; each read includes at most five pages of 100 jobs.

The receipt distinguishes confirmed cancellation, accepted but still pending readback,
and an unknown outcome after dispatch. A lost response is never retried automatically:
inspect the exact run before another decision and retain the receipt. Reusing its path
is refused. GitHub does not offer a compare-and-cancel operation, so re-observation
bounds the race but cannot make the read and cancellation atomic. A later run attempt,
new head, a different PR containing the same code, workflow aggregates still queued,
or all-success predecessors need separate source review; this command does not infer
that they are disposable. It changes no required check or merge rule and is not an
org-wide cancellation scheduler. Applying requires a POSIX filesystem that supports
file and directory synchronization; Windows retains read-only operation. Any receipt
or directory-flush failure preserves the runs before dispatch.

The caller owns credential selection. A managed worker supplies its existing,
authorized credential as `GH_TOKEN` for this command's process, following its
provisioned instructions; an operator may use their existing `gh` authentication.
The shared command does not look up agent secrets or change global authentication.

## Where Linux jobs run

The Linux x64 jobs of `checks`, `e2e`, `cli`, `security`, `sast` and `commitlint` run on
the runner the repository variable `LINUX_RUNNER` names, and on `ubuntu-latest` while it is unset.
Set it to `tale-hetzner` to use the organization's self-hosted runners of that label; delete it to
go back to GitHub-hosted runners without a code change. The jobs that hold time budgets — the platform's
and the workspaces' unit lanes, the UI shards, `Performance`, `Browser`, the Playwright jobs of
`e2e`, the `Opengrep` scan and every job of `build` — take their runner from `LINUX_TEST_RUNNER` instead, so they keep the dedicated CPUs of
`ubuntu-latest` while self-hosted machines are shared by many jobs at once. Build's budget is its jobs'
time caps: on the shared machines each of the 11 pushes to `main` measured from 2026-10-29 to
2026-12-02 had a job canceled at its cap, on GitHub-hosted runners none of 16. A pull request from a
fork always runs on `ubuntu-latest`, so code from outside never reaches a self-hosted machine. Each self-hosted runner
has a Docker daemon of its own that is emptied after every job, so jobs keep the fixed ports,
container names and prune steps they use on hosted runners. The release and its tag, the Incus end-to-end
suite, the load test, the workspace upgrade check and the macOS, Windows and arm64 legs stay on
GitHub-hosted runners.

## Current execution graph

- **Checks / Unit** is the stable required aggregate. Two platform Vitest shards run
  `test` with `--shard=N/2`; a separate job runs every other workspace's `test` once
  with Turbo concurrency limited to two. Both platform runners retain the live
  YouTube service and environment and the PII project's isolation policy. The aggregate
  needs no checkout or installation and rejects failed, cancelled, skipped or missing
  results. Candidate receipts require the aggregate, both platform shards and the
  other-workspace job.
- **Checks / UI** is the stable required aggregate. Four platform UI shards run the same
  suite with Vitest's `--shard=N/4`; shard 1 also runs other workspaces' `test:ui` once.
  The aggregate fails on failed, cancelled, skipped or missing shard results. It needs no
  checkout or dependency installation. Its `always()` predicate admits cancellation so
  the explicit result check can reject missing evidence. Keep all matrix legs in the
  candidate receipt.
- **E2E** builds the platform preview bundle once using the ordinary Turbo build task,
  then uploads it for four single-worker Playwright shards. Each shard owns its database,
  backend and worker-scoped org fixture. Reports still capture failed tests and retries.
  The web and docs suites restore/build their complete output once through
  Turbo and opt into `E2E_USE_BUILD=1` preview. Web SEO runs the workspace script directly
  against those production bytes and still runs after a browser failure when the build
  succeeded. Calling its Turbo prerequisite again would rebuild an older candidate, whose
  build fetches the releases into a tracked snapshot. Historical candidates use an
  uncached compatibility lane with forced complete builds before browsers and SEO: their
  older browser configs may rebuild only the client and overwrite prerendered HTML. Pull requests first compute affected service
  scope from the PR diff; missing or nonboolean filter results fail the scope job.
  Nightly, manual and candidate rounds always select platform, web and docs. The web and docs
  suites use two workers. Ordinary
  interactive web and docs journeys await a test-only root snapshot marker being removed
  by the client commit (`@tale/e2e/client-page`), so prerendered nodes cannot satisfy
  their readiness check. The docs suite blocks the
  site's service worker: a navigation it serves never reaches the `page.route` that
  adds the marker. Cold-start tests still exercise the transition itself.
- **Sandbox Incus E2E** is a required check (`CI ready (Sandbox Incus E2E)`) but no
  part of the candidate receipts: a release candidate does not run it. On a runner it
  builds the Incus node `services/sandbox/docs/incus.md` describes (Zabbly's pinned
  build, a ZFS pool on a file, and the document's own operator block, run verbatim),
  builds the runtime and egress images from the checkout into a local registry that
  Incus pulls from, starts the spawner from the checkout and drives its signed HTTP API
  through the session contract. Every pull request into `main` or a release line starts it
  (`sandbox-incus-e2e.yml` names no other base); its PR scope runs the lab
  on GitHub's runner only for the `sandbox-incus` paths of `.github/ci-scope.yml` (the
  sandbox, runtime and egress services, the sandbox's Incus client `packages/incus` and
  its own file), once the pull request is ready for review and not from a fork. A
  draft is held, as in the other heavy
  workflows, so a draft is tried by dispatching the workflow on its branch, which names
  its runner (a Ubicloud label by default) and, if wanted, a few suites. It reads
  Build's layer caches and writes none. Each suite leaves its log as an artifact the
  moment it ends, so a run in progress can be read; the job summary holds the timings.
  `services/sandbox/e2e/incus/README.md` says what each suite proves.
- **CLI Incus E2E** (`cli-incus-e2e.yml`, `CI ready (CLI Incus E2E)`) is no part of the
  candidate receipts either. On a runner it builds the same Incus node from
  `services/sandbox/e2e/incus/lab.sh` (`install`, `storage`, `api`, `registry`), builds the
  CLI and the stack's eight images from the checkout into the local registry (for this
  revision and for an empty commit on top of it, the release it upgrades to), runs
  `@tale/incus`'s real tests in the project bootstrap made, then drives the compiled CLI
  through the managed path: `tale incus bootstrap`, `deploy prepare`, `deploy --bundle`
  served through the edge, and a release upgrade (refused on Incus until the recovery
  snapshot exists), with the suites `tools/cli/e2e/incus/README.md` lists; what each still
  holds as a to-do (`accept`, `observe`, the upgrade's window) is named there. The specification declares the lab's registry as
  `runtime.incus.registryMirrors` for `ghcr.io`, so the images keep the names a release
  gives them. Its PR scope runs the lab for the `cli-incus` paths of `.github/ci-scope.yml`
  (what the CLI's Incus runtime compiles, plans and applies, the managed path, the eight stack
  images' builds, `packages/incus` and the lab), held by `ci-ready-workflows.test.ts` to the import
  closure of `tools/cli/src/lib/runtime/incus`. While the runtime is experimental the
  verdict blocks only when a pull request touches a `cli-incus-required` path
  (`tools/cli/src/lib/runtime/incus/**`, `packages/incus/**`, the workflow) or owes a full
  scope; on the rest of the filter the lab runs and `CI ready (CLI Incus E2E)` passes with
  the lab's result in its summary (`reported, not required on these paths`). After ten
  consecutive green runs of the lab on pull requests into `main`, the broad filter becomes blocking: the
  `cli-incus-required` filter then lists the paths of `cli-incus`, in one change with this
  paragraph. Drafts and forks are held as in the sandbox lab, and a dispatch on a branch
  runs it with a runner and a choice of suites.
- **Build** distinguishes the platform stack from standalone services: the web, docs and
  ui-docs sites, which ship the same way (their own image, compose stack, container test and
  Playwright job, outside the platform stack). Standalone-only changes run their container tests
  without building the eight-image platform stack. Shared package, dependency, toolchain and
  test-harness inputs expand to full coverage. Release candidates always run the complete graph,
  regardless of changed paths.
  Edits to the three service-specific container probes select their standalone container
  job without the platform stack; shared probes, helper libraries and platform sources
  retain full stack coverage. Storybook still scans those probe files for CSS classes.
  Forks build on their consuming smoke and image-validation runners rather than additionally
  scheduling eight isolated builds that those runners cannot use. Published image checks
  preflight every digest receipt, pull at most three images concurrently, and check each
  source revision before tagging it locally. Every child must succeed before the runtime
  alias is created.
  Image metadata/document checks and sandbox runtime conformance then run as two
  independent processes against those accepted images. Their containers own private
  temporary filesystems; both processes finish and print their separate logs even when
  one fails, and either failure rejects the job. Full or partial logs are retained for
  seven days, including when a probe times out. Forks retain their sequential local
  build and conformance path.
- The three standalone container tests load their cached Buildx image into Docker and pass
  `SKIP_BUILD=true` and `PULL_POLICY=never` to the existing probes. Their Compose commands
  test those local bytes. Compose produces the Bake plan, preserving its build arguments,
  overrides, targets and tags. They reclaim disk only below 20 GiB of free space;
  full-stack builders aim for 40 GiB and pull-only gates for 28 GiB. Cleanup logs free
  space, removes existing tool directories one at a time and stops when the job's
  target is met. If all existing cleanup still leaves less space, it warns and preserves
  the existing build behavior; these targets are not new admission requirements.
  The cleanup's last resort, an image prune, runs as the job's own user, like the job's
  other Docker steps: `sudo` would reset the environment and drop the `DOCKER_HOST`
  through which a self-hosted runner reaches its daemon.
  Published-image smoke and validation jobs also log disk usage after their probes,
  including failures. Compare that remaining headroom with preparation's measurement;
  the completion measurement does not establish peak disk usage during the probes.
- **Release** starts sandbox-runtime and platform builds first within its existing
  six-job limit. Separate service/architecture registry cache images survive tag boundaries;
  main's amd64 service caches can warm a first release. Only trusted Release writes registry
  caches; a failed optional export does not block publication.
- **Release tag** (`release-tag.yml`) runs on a `release-tag` repository dispatch only. It
  refuses a malformed request and a commit that is not on `main`, runs the release gate in the
  candidate's checkout, and pushes the version tag at an `eligible` candidate with the deploy
  key that only its `release` environment holds; a deploy key's push starts Release.
  `tools/cli/scripts/release-tag-workflow.test.ts` runs the job step by step against a local
  remote. [`RELEASING.md`](RELEASING.md) step 4 says how to ask for a tag and how the key is set up.
- **CLI** runs source tests on native Linux, macOS and Windows rows. Cross-compilation rows
  still generate and build their binaries; repeating the same source suite on the same
  host OS adds no platform coverage. On Forgejo that holds for a whole job: a pull request into
  `main` or `release/**` has the suite in Checks, Unit (workspaces), so its CLI job leaves it out,
  builds both programs and runs the command suites against the Linux one. The nightly round runs
  it in the CLI job too, in one process, as GitHub's rows do: a file that only passes in a
  process of its own shows there. Cross legs use a proven CLI-only frozen install
  and keep its download cache in a separate namespace. Native source tests retain
  the full workspace install because they import platform auth modules. Windows
  keeps its normalized download store beside the checkout, outside the source tree,
  so Bun can use hardlinks when the physical filesystem permits them. Its native row
  skips archive restore/save and runs that complete frozen install directly.
  Matched dependency inputs took 70 seconds cold, versus 25 seconds restoring plus
  55 seconds installing from a warm archive; compare final hosted results before
  treating that difference as a fixed saving. Linux/macOS native and cross rows
  retain their download archives.
  A trusted inline Windows step records the effective store and samples the
  installed TypeScript file against cache entries with matching package metadata.
  It reports hardlinks only for distinct regular files with confirmed NTFS,
  matching nonzero BigInt volume/file IDs and at least two links; unsupported
  layouts report unknown. The observation follows installation and precedes
  embedded source generation.
  Source tests
  and compiled smoke discovery run serially on all three hosts. Two workers made
  Windows fixtures exceed their unchanged 30-second limits; Linux two-worker runs
  failed to finish promptly, and a macOS candidate reached the unchanged 15-minute
  job cap without a source summary. Serial suites retain all assertions and the same
  limits. The native command fixture checks complete discovery, serial case order,
  real synchronous/asynchronous subprocess completion, two-file Git indexing, and
  one process without worker IDs under every host's selected command.
  Binary artifacts use fast compression; all five targets still build, native binaries
  retain smoke tests, and both macOS targets retain signature checks. Command suites
  run source cases before compilation, then select only the explicit `TALE_BINARY`
  artifact in the smoke lane. A missing selected artifact fails instead of falling
  back to source; every command suite remains part of smoke discovery.
  All targets compile the identity generated from the clean checkout before CI injects
  the release version. Windows uses `build:windows:compile` for that step; the public
  `build:windows` command still regenerates identity for local builds. When a trusted
  workflow checks out an older candidate/tag without the helper, it derives the helper
  after generation and version injection by removing only the known generate prefix
  from that source's `bun build --compile …` script. The selected source remains the
  authority for compiler arguments and bundle validation; malformed scripts fail closed.
  Do not regenerate after CI changes the tracked manifest or bypass dirty-source
  rejection.
  Native command fixtures write their workflow and metadata before the initial Git commit,
  rather than creating and replacing an unused minimal revision. Ordinary fixture defaults,
  executable-file tracking and every later release/catalogue commit remain covered.

## Cache boundaries

Turbo owns workspace task caching. Generic checks depend on `^transit`: scriptless
nodes hash dependency workspaces recursively and propagate shared-package changes
without forcing real tests or compilers to run sequentially. Each check's effective
inputs still hash its own selected source; component tasks can omit unrelated trees.
The packages' transit and build omit what no consumer can load (tests, stories, lint rules and
the README): an edit there keeps consumer hashes stable, while the package's own checks and the
CLI's publication tests retain their inputs. Runtime source, exports, catalogs and the Tailwind
preset continue to invalidate consumers. The root manifest depends on no workspace, since Turbo
adds one it depends on to the hash of every task; the isolated real-Turbo fixture guards both.
The platform's and the CLI's unit suites are split into lanes with inputs of their own, which
Turbo starts together (`with`): `--filter=@tale/platform` runs all five. A shard reaches only the
tasks the command names, whatever Turbo's dry run prints, so Forgejo's Unit jobs name every lane;
GitHub's copy names `test` alone, and each of its two shards runs the other four lanes whole.
Explicit `inputs` cover files read outside a workspace dependency. Catalog input lists
omit nested task logs and TypeScript's incremental `*.tsbuildinfo` outputs, which
CLI embedding already skips. Creating or rewriting these artifacts preserves
consumer hashes; catalog source and toolchain edits still invalidate them. Root `tsconfig*.json`,
lint and formatter configurations, `bunfig.toml`, patches and the Bun setup action
participate in the global hash. Bun download caches separate OS and CPU architecture.

Shared checks install the exact Node version from the production platform image once.
Their actual Bun, Node, OS, architecture and Linux distribution fingerprint participates
in task hashes, preventing runtime changes from replaying source-identical verdicts.
Performance and backend integration also support older candidate composites without the
Node-version output: only those checkouts resolve and install their production Node at the
job level. Current composites skip that fallback. Integration evidence verifies and records
the actual selected version.

Docker Bun builders, runtimes and the React service generator use the same Bun
version as the root `packageManager` and CI, pinned to official `oven/bun`
multiarchitecture image digests. Update every flavor together; the CLI toolchain
guard rejects drift and native image checks execute the runtime version. Client
builds share `packages/ui/bin/build-client.ts`, which awaits Vite and its plugin
output before an explicit success exit. Keep each service's working directory;
SSR and development/watch commands retain their own arguments. The completion
marker distinguishes a build that resolved from a stalled process exit; it is
not proof of the cause of a stall before Vite resolves.

Shared checks and native CLI builds use the same Bun download key inputs: the root
manifest, every declared workspace manifest, lockfile, patches and `bunfig.toml`.
The independent document-node npm manifest is outside that workspace identity.
Native caches retain OS, architecture and Bun version separation; cross-compilation
keeps its separate namespace and every path retains its prefix fallback.
A frozen install remains authoritative after a cache hit, and successful downloads
are saved before the workload begins. Browser checks and E2E share an exact
installed Playwright version, OS and architecture cache for the Chromium headless
shell. Cold Browser jobs and every E2E runner install native dependencies. Checks can skip
Chromium provisioning only when the actual Turbo plan proves every executable Browser
prerequisite has a local cached verdict. Candidates, forced runs, unknown plans and
uncached prerequisites retain provisioning. Both the probe and unconditional final test
command disable size and age eviction so planned verdict archives stay available. A
malformed version fails
before cache restoration or browser installation.

Unit and UI jobs also share a job-local Node compile cache between their workers.
It stores bytecode, not test verdicts, and its temporary location passes through Turbo
without affecting task hashes. The formatter's uv cache hashes the manifest that
pins Ruff instead of walking installed dependencies.

Checks skip workspace setup scripts that only print a message. CLI checks keep their real
generation prerequisite. A workspace that adds substantive setup must attach it to its checks;
the dependency fixture guards this distinction.

Platform component tasks exclude backend trees they do not execute and manual/E2E evidence.
Their input guard follows runtime imports and re-exports and checks every visited module against
Turbo's actual hashed inputs, including workspace dependencies and source text read by tests.
An isolated fixture verifies that unrelated backend edits preserve these hashes while imported
policy edits invalidate them.

`setup-turbo` restores `.turbo/cache` through GitHub's native cache action. Keys
separate task scope, OS, architecture, Bun version and lockfile; the checked-out
source SHA and workflow/job/matrix writer make successful writes immutable. Restore prefixes
stay within that task scope. Separate writer keys let E2E save its platform bundle
without preventing Checks from saving the larger build archive.
Checks, E2E platform builds and static sites share the `build` scope. Static matrix jobs
set `cache-writer` per service, so their immutable writes stay distinct within E2E too.
Every Unit and UI platform shard has its own scope; other-workspace unit tests use
their own scope.
Turbo still compares task hashes before replaying any restored result.

Runtime image stages declare release-version arguments after filesystem work. Docker
implicitly adds declared arguments to later `RUN` environments, so an early `VERSION`
declaration invalidated unchanged installation and permission layers on every release.
DB, proxy, static services, and platform runner/dev now retain those layers across version
changes while applying the current version to their final metadata and runtime environment.
The React and Docker service generator templates preserve the same boundary for new services.
The DB integration build can also reuse the producer's versioned filesystem cache with its
local `dev` version. Image assembly, provenance and runtime validation still run.

Hosted jobs normally set Turbo's native `TURBO_CACHE_MAX_SIZE=512MB` (512 MiB).
Browser's admission probe and final test command disable eviction as described above.
Turbo attempts to evict the oldest archive entries in a background thread at startup.
This is a best-effort target: very short runs can finish before eviction, and
current-run outputs can grow the final archive beyond it. Cache hits do not refresh archive write times, so
an old matching task may be evicted and safely execute again. The setup action
sets this policy only on GitHub-hosted Actions runners and pins the cache to
that checkout. Local and persistent self-hosted caches retain their existing
policy. See [Turbo's cache size setting](https://turborepo.com/docs/reference/system-environment-variables#turbo_cache_max_size).

GitHub restricts a pull request's cache to its merge ref; `main` cannot restore it.
This preserves the [documented cache visibility boundary](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)
without an artifact-server token or repository-wide artifact lookup. Do not restore
untrusted run artifacts as executable build outputs or successful test verdicts.

A candidate can predate this setup action while its trusted workflow is newer.
Callers therefore keep the old token input and explicitly set `start-turbo-cache=false`:
an older checkout installs dependencies and runs uncached; the current action ignores
those deprecated inputs and uses `turbo-cache` and `cache-scope`. The old artifact
server must stay disabled in every caller during this compatibility period.

CLI generation and builds embed Git revision and clean-state metadata, so they are
uncached. Their outside catalog and reference sources are declared inputs; generated skill
task logs are excluded. Source-only hashes cannot certify that identity. E2E has no independent
hand-maintained file-list cache for its preview bundle; it reuses the ordinary build
inputs. Uploads use attempt-specific names, and shards validate and download the
successful build's immutable artifact ID. Failed-only reruns reuse that original ID;
full reruns publish a new artifact.

Build and Release share [pull-ci-images.sh](.github/scripts/pull-ci-images.sh), which validates
all receipts before Docker work, uses three bounded workers and checks source revision
labels before tagging. Candidate image gates fetch only that helper from the exact
trusted workflow commit into an isolated sparse checkout, preserving an older
candidate's source and image receipts.

Every image Build or Release pushes repeats its `org.opencontainers.image.*` labels
(and the platform's writer protocol) as annotations on its manifest. The final stage
of the service's Dockerfile declares title, description and links once; `Resolve image
annotations` reads them from there, and `Verify image annotations` reads the pushed
manifest back by digest and fails the job unless every annotation equals the image
config's label. A buildx older than 0.12 drops `annotations` and still reports a green
build, which is why the read-back exists. Release then writes one OCI image index per
service with `docker buildx imagetools create`, annotated the same way.
`tools/cli/scripts/oci-image-metadata.test.ts` runs both steps against every
Dockerfile and a stand-in registry, and holds the Dockerfiles to the label set.

Image vulnerability reporting uses Trivy 0.70.0 JSON and local SARIF conversion,
retaining every finding severity and the existing suppressions. CycloneDX publication
uses a separate direct image analysis: this engine computes Node and Python package
hashes only when scanning for an SBOM format. JSON conversion loses those hashes.
The SBOM analysis uses an in-memory artifact cache so previous checksum-free analysis
cannot supply incomplete package metadata. It retains the complete package inventory
and the original policy of omitting vulnerability records.

A real pinned-engine check verifies Node and Python package hashes once per scan
matrix, including JSON-conversion negative controls. It uses offline temporary rootfs
fixtures and the already installed engine. The helper comes from the immutable workflow
commit, preserving historical candidate source checkouts. Failed analysis, conversion
or regression checks fail the informational job; reports that exist are uploaded.
The direct SBOM pass reuses the pinned scanner installation and skips a second cache transfer.

Release publication keeps full commit/tag history for contract comparisons, while its
working tree selects authored release notes and the two dependency-free renderers.
Historical API snapshots still come from `git show` and fetch on demand from this public
repository. An anonymous partial clone reproduced the full-checkout notes byte for byte
without retained checkout credentials or installed dependencies.

Blocking source and dependency security gates retain their triggers.

**Workspace upgrade** (`workspace-upgrade.yml`) is informational too and runs nightly and
manually. It builds the CLI from the checked-out source, stamped with the newest published
release, and runs `tools/cli/scripts/workspace-upgrade-check.ts` twice: from v0.5.77, the only
release the automation writer protocol cutover starts from, and from the release before the
newest. Each leg deploys the older release with its own CLI on the hosted runner, signs up an
owner and creates an organization, moves the workspace with `tale update -v`, deploys with the
CLI under test, and requires the migrations, the account, the organization and a sign-in to
survive, a second deploy to succeed and, across the cutover, `tale rollback` to be refused.
v0.5.79–v0.5.89 refused every v0.5.77 workspace at that cutover while no check ran an
operator's upgrade. It is not a release-candidate receipt: check its newest run before tagging.

Security's production Bun audit uses one registry response per attempt for both
reporting and its blocking HIGH/CRITICAL threshold. Native JSON output retains all
advisory severities; Bun decides the exit status. Each bounded attempt is retained,
including transport failures. Findings fail immediately, while a degraded registry
keeps the existing three-attempt retry policy and delay.

CLI checks additionally depend on their own `transit`, whose inputs cover embedded
source trees and platform modules reached by relative imports. Module-closure and
generator-tree guards require those effective inputs.
Keep arbitrary outside reads explicit; workspace dependencies alone cannot hash them.
The CLI's Vitest policy guard also hashes the platform PostCSS config and the shared
YAML Vite plugin it loads, and disables Storybook discovery in that probe.
The native document fixture executes the real helper while mocking only its process
boundary. Its workbook fixtures, Python requirements, Node manifest and lockfile are
explicit outside inputs, so changing those bytes invalidates the CLI verdict.

Source archive regressions verify the complete ZIP inventory and CRCs, full TAR extraction
and inventory, and Git symlink identity. The TAR probe dereferences the setup action and
every tracked symlink, comparing each target's complete file bytes, names and types.
It avoids copying unrelated assets a second time. The inspected source held 8,750 files
and about 569 MB; the symlink targets held 292 files and about 4 MB. A local TAR proof
finished in 19.76s within its unchanged 60s budget; the former whole-tree copy timed out
under shared-machine contention. These observations are not a hosted speedup guarantee.

Website builds cache `dist/`, `dist-ssr/`, `dist-seo/`, generated frontmatter and translated
search indexes together. The tracked web release snapshot remains an input, so a snapshot-only
commit rebuilds its bundle. A real cold/warm docs proof restored all 3,793 artifacts byte-for-byte
and passed 15 prerender/crawl tests; the preview served matching pages, JS and search bytes.
The observed local build times were 83.982s cold and 6.242s warm, not hosted CI guarantees.

Keep platform tests in build inputs: Tailwind's automatic source scanner read 639 files under
`tests/` in the inspected tree. Their class strings can alter CSS and service-worker revisions.
Narrowing those inputs requires explicit production-only Tailwind sources and an output-
equivalence check.

Only ordinary main pushes publish the shared platform-stack and three standalone
service Docker layer caches; pull requests and candidates read them. This removes
costly PR-local exports and prevents old release
candidates from replacing main's cache. PR reruns may rebuild layers unique to that PR.
The platform's production dependency stage shares the builder's minimal Bun/Debian
base but reads only workspace manifests, patches and the installed lockfile. Application
source edits therefore preserve that stage's cache. The runtime takes pruned dependencies
from this stage and application files from the builder; the production install and
swap still fail closed.
Ephemeral hosted builders skip teardown. Forks build on the runners that test their
images and retain builtin catalog validation, without a second unused image matrix.
SAST scans once: normal runs serialize SARIF from the same result while retaining the
engine's blocking exit status and text diagnostics. Candidates keep the complete blocking
scan without publishing a report against moving main. A real pinned-engine regression suite
runs in the same SAST job and checks findings, suppressions, exclusions and fatal errors.
Writing a requested SARIF report must also succeed; reporting failures fail the scan.

Release validation overlaps isolated stack probes and standalone sites, waits for every
verdict and preserves separate logs. Remote manifest inspections have three workers.
Image validation resolves Compose once and reads one validated metadata snapshot per
image, including the sandbox LLM gateway. Failed inspection, missing image references,
disabled health checks, root users with group suffixes and concealed secret values fail
the gate. Summaries report the actual verdict. The two probes stream their lines as they
run, each marked with its probe, and their complete logs follow grouped once both verdicts
are in, so a job its limit stops still shows how far each probe got. That limit is 25
minutes, as the fork-PR job's: a slow registry pull on a loaded runner took 8 of the 15
minutes the job had and left the runtime probe too little to finish.

CLI publication downloads exactly five binary artifacts, validates the complete nonempty
set and refuses symlinks before checksumming. It rechecks the prepared release source
before upload and bounds readiness waits within the job budget.

Security retains each advisory retry and scanner result independently of SARIF publishing.
Blocking Trivy checks still run after informational reporting failures; reporting and
upload budgets leave time for the blocking scan. Read-only checkouts do not retain tokens.
The independent filesystem gate reuses the engine and database provisioned by a
successful report scan, then executes its own blocking HIGH/CRITICAL vulnerability scan.
Failed, cancelled, skipped or missing report outcomes retain full installation and cache
restoration; candidates still use that fallback because their reporting step is skipped.

The built-site crawler keeps its bounded worker pool active as links appear, schedules
addresses once, includes active requests in URL caps and reports interrupted response
bodies. Startup failures reject promptly, keep bounded diagnostics and terminate wedged
children. These changes apply to the E2E helper, not the product's ingestion crawler.

See [the repo contract](.agents/repo.md#a-green-check-is-not-always-a-run) before
interpreting a green cached result. Backend integration always executes its strict lanes;
performance measurements and Playwright journeys are never replayed as tests.
Its shared database, session and process state requires serial lanes. The disposable
hosted integration runner skips only Buildx teardown; it still builds the database
from the checked-out source and requires every lane to run.

Turbo 2.10.11's [SCM summary code](https://github.com/vercel/turborepo/blob/v2.10.11/crates/turborepo-run-summary/src/scm.rs)
prefers the CI vendor's environment SHA over Git when it is present. Candidate
`b3e73c51d` ran under workflow `b04bbb5e6`, so its summaries report H even though
all fourteen substantive Checks checkout logs and actual cache source keys identify C.
Use that checkout evidence for source identity and the task summaries for HIT/MISS
and exit results; a cached verdict can legitimately come from another source with
the same declared inputs.

## Evidence and regression checks

The 2026-10-04 audit used [Checks run 37219931026](https://github.com/tale-project/tale/actions/runs/37219931026)
and [E2E run 37216457306](https://github.com/tale-project/tale/actions/runs/37216457306).
The UI job spent 10m48s executing; platform E2E slices spent roughly 22–37s testing after
70–100s of setup. Both runs also showed queue waits exceeding 100 minutes. Moving E2E
from sixteen to four runners removes twelve repeated stack setups; UI gets four slices
without increasing its worker pool. These are baseline observations and graph changes,
not a claim about the duration of a future hosted run. The audit at checkout `79dc863fd`
partitioned all 595 UI files once as 149/149/149/148; the E2E audit partition proof covered
all 67 tests once as 17/17/17/16. Later source changes require a fresh inventory.

A follow-up [Checks run 37253041672](https://github.com/tale-project/tale/actions/runs/37253041672)
at `4f95bd54d` executed all four platform UI shards: each Turbo summary records a cache
miss, with task durations of 151.7, 98.1, 180.3 and 183.6 seconds. The stable UI aggregate
completed 4m02s after run creation, including queue and setup time. This follow-up and
the baseline used different revisions and queue conditions, so they do not establish a
controlled speedup.

[E2E run 37248634565](https://github.com/tale-project/tale/actions/runs/37248634565)
at `f04fe7c73` built web in 39.8 seconds and passed all 93 browser tests, then spent
about 38 seconds rebuilding web before the SEO assertions. Its build wrote a new
release snapshot timestamp, changing its own input hash; invoking Turbo again for
`test:prerender` therefore missed the build cache. The same duplicate build occurred
in [run 37245899655](https://github.com/tale-project/tale/actions/runs/37245899655)
even though its first build was restored. Ordinary E2E invokes the existing workspace SEO
suite directly after the successful build, preserving release-snapshot invalidation
while avoiding a second build and keeping both suites on identical output.
The first observed follow-up, [E2E run 37255219568](https://github.com/tale-project/tale/actions/runs/37255219568)
at `dc2ded7a3`, restored web in one second and passed its browser and SEO steps;
SEO took 15 seconds without rebuilding the site.

[Release run 37136987405](https://github.com/tale-project/tale/actions/runs/37136987405)
took 31m21s, with sandbox-runtime starting about eleven minutes after Prepare.
Starting it first removes that scheduling delay when capacity is available.
[Build candidate 37199185890](https://github.com/tale-project/tale/actions/runs/37199185890)
spent 70–113s reclaiming disk per standalone site, before doing any site work.

[Build run 37208030678](https://github.com/tale-project/tale/actions/runs/37208030678)
spent 148 seconds exporting the platform's PR-local cache and 47 seconds deleting its
ephemeral builder. [CLI run 37210592060](https://github.com/tale-project/tale/actions/runs/37210592060)
repeated source tests for 132 seconds on macOS and 115 seconds on Linux cross rows.

In [CLI run 37252195260](https://github.com/tale-project/tale/actions/runs/37252195260),
Windows smoke repeated 19 source command cases that had already passed before
compilation. Those repeats consumed 47.8 seconds, alongside 38.3 seconds of compiled
command cases. Selecting only the compiled target in the second lane removes that
duplicate work while retaining both source and binary coverage.

[Checks run 37256749343](https://github.com/tale-project/tale/actions/runs/37256749343)
at `8b6723935` spent 297 seconds executing all 230 backend integration lanes and
9 seconds tearing down its disposable builder. Its Unit step spent 146 seconds on
fresh CLI tests; the platform's 438.6-second result was a cache replay. In
[Build run 37253041674](https://github.com/tale-project/tale/actions/runs/37253041674),
image validation took 13 seconds and runtime conformance took 91 seconds, after
their shared image pulls. Overlapping these independent probes avoids extra runner
setup and another download of the roughly 6 GB runtime image. These baseline durations
identify the work being overlapped; they do not establish a controlled speedup.

A local inventory verified that the 67 platform Playwright tests partition exactly once across
the four shards (17, 17, 17 and 16 tests). An isolated Bun 1.4.2 checkout installed 265 packages
for cross compilation and built both Linux arm64 and macOS x64 CLI binaries successfully.

The 2026-10-05 follow-up used [Checks run 37253041672](https://github.com/tale-project/tale/actions/runs/37253041672),
whose platform unit task executed for 438.6s while the other fifteen unit tasks were
cache hits. The installed Vitest sequencer at checkout `4f95bd54` partitioned all
1,054 platform unit files once across two shards (527 each, including all nine PII
files). File counts do not promise balanced durations: the live YouTube and PII
corpus tests concentrate substantial work in one shard. Backend integration's 230
strict lanes retain their sequential execution because they share mutable process state.

[Build run 37253041674](https://github.com/tale-project/tale/actions/runs/37253041674)
spent 50–119s reclaiming disk on full-stack jobs. Those logs did not record initial
free space, so the new stop targets need hosted observation before claiming savings.

The build-scope archive in that Build run was 2,080.8 MB; sixty retained build
archives totaled 86.3 GB. A warm build spent 17.5s restoring and 10s saving the
archive versus 15.3s executing build tasks. The native size policy limits that
accumulated history when eviction completes, while preserving the existing GitHub
cache visibility boundary.

At `ab8d18ec`, [Checks run 37260796248](https://github.com/tale-project/tale/actions/runs/37260796248)
passed both platform Unit shards as fresh executions in 151.4s and 198.7s. All fifteen
other workspace test tasks also executed and passed. The largest platform task was
shorter than the earlier 438.6s full-platform task, but revisions, runner conditions
and queue times differed; this does not establish a controlled whole-pipeline speedup.
The current docs and UI-docs builds remained cache hits on their next Turbo invocation.

In [Build run 37260796293](https://github.com/tale-project/tale/actions/runs/37260796293),
all eight cleanup calls at the 20/28/40 GiB targets found about 85 GiB free and stopped
after one measurement, with zero-second rounded step durations. All image builds,
standalone tests, smoke and image/runtime gates passed. These observations prove the
ample-space path; low-space deletion paths remain covered by executable fixtures.

[CLI run 37260796143](https://github.com/tale-project/tale/actions/runs/37260796143)
passed Linux, macOS and both cross targets, but Windows source tests took 365.5s with
two workers and timed out two unchanged Git/ZIP fixtures at 30 seconds. The later
temporary-file errors followed timeout cleanup. Earlier serial Windows source runs
took 191–216s and passed. Windows therefore retains the serial command and all existing
assertions and timeout limits. In [CLI run 37262821778](https://github.com/tale-project/tale/actions/runs/37262821778),
Windows source and compiled smoke passed completely. macOS source and signed compiled
smoke also passed in both later runs with two workers; that mode was withdrawn after
the later candidate failures documented below.

Linux's [later two-worker source run](https://github.com/tale-project/tale/actions/runs/37262217358)
remained unfinished when cancelled after 418s,
with three unchanged PowerShell checksum case receipts missing and no failure or
timeout summary. The next run also remained unfinished beyond five minutes. These
logs localize an unfinished fixture but do not establish the subprocess or worker
cause. Full serial CLI tests in Checks passed freshly in 117.6s and 136.7s, so Linux
returned to the serial command. macOS initially retained two workers after its
successful hosted runs.

At `1dcc2e523`, [candidate CLI run 37271160243](https://github.com/tale-project/tale/actions/runs/37271160243)
reached the native macOS job's unchanged 15-minute cap without a source-test summary;
compilation and smoke were skipped. The [same-source push run](https://github.com/tale-project/tale/actions/runs/37271033868)
completed 2,290 source cases (2,270 passed, 20 skipped, zero failures) in 171.91
seconds and passed its signed compiled smoke suite.
The candidate's silence does not identify the specific worker or subprocess cause.
macOS therefore also uses the complete plain serial command, preserving every
assertion, the 30-second case budget and the 15-minute job deadline.

In [Build run 37265214548](https://github.com/tale-project/tale/actions/runs/37265214548),
new gateway size coverage compared a 100 MiB limit calibrated from packed layers with
Docker inspection's 255 MiB result. The exact gateway images from this run and
Build run 37260011687 contain the same seven layer descriptors, totaling 86.45 MiB
packed; the image did not grow. The gateway limit is now 300 MiB, about 18% above
its observed inspection size, using the existing metric. Other image budgets stay
unchanged. Executable fixtures accept 255 and 300 MiB and reject 301 MiB while
retaining gateway user, health, secret and required-image checks.

[Build run 37283199187](https://github.com/tale-project/tale/actions/runs/37283199187)
at `4653d3e3b` spent 434 seconds building and pushing the platform image, including
223 seconds exporting its complete layer cache. The production dependency stage
inherited the application builder, so source edits also repeated its install and
runtime dependency copy. The manifest-only stage removes that dependency without
changing the cache backend or its branch isolation.

In [Build run 37291275081](https://github.com/tale-project/tale/actions/runs/37291275081)
at `d934290d8`, the independent production install ran for 13.9 seconds while the
22.3-second frontend build was active. The complete platform build/push took 297
seconds, including 129 seconds exporting the unchanged GHA cache. Other source and
runner differences contributed to this comparison; it is not an isolated measure
of the Dockerfile change. Local real BuildKit warm and application-source mutation
builds kept the production install cached. All fifteen runtime COPY paths and the
production install/cleanup instructions stayed unchanged.

The later changed-lock [Build run 37293441007](https://github.com/tale-project/tale/actions/runs/37293441007)
at `b3e73c51d` took 530 seconds for that step, including 358.9 seconds of GHA cache
export. Its protected candidate took 177 seconds without exporting that cache.
Both amd64 production installs retained the same 1,543 packages; the native SBOM's
1,414 npm components and every metadata hash matched `d934290d8`, with the new
test-only glob library absent. Cache export remains a substantial, variable cost;
these changes do not establish an overall pipeline speedup.

A local Linux/amd64 comparison of the `6e0cadb2c` and `d934290d8` Dockerfiles
executed both production installs with identical workspace metadata, patches and
resolved base images. The dependency trees matched across all 65,920 entries,
including 57,751 regular files and 96 symlinks: bytes, file types, modes, ownership
and symlink targets were identical. Modification times, traversal order and
physical inode representation were excluded. The isolated pruner executed without
frontend vertices; its final dependency COPY reused the original build's content
cache. This proves artifact parity at those inputs, not a controlled timing
improvement or a new artifact comparison after later manifest changes.
The Docker guard rejects source ancestry through FROM, COPY, ADD and RUN mounts,
and pins complete runtime copies, ownership and the production install's required
failure propagation.

In the [same-source CLI run](https://github.com/tale-project/tale/actions/runs/37283199170),
Windows downloaded its 254 MiB Bun cache in about one second, then spent about
128 seconds extracting it and 41 seconds installing dependencies. Its home-directory
store used a `C:` path and its checkout used a `D:` path; that run did not record
volume or file identities. Moving the store beside the checkout permits Bun's
[documented Windows hardlinks](https://bun.sh/docs/pm/global-cache#fast-copying);
it does not establish a reduction in cache extraction time. That path change started
a new cache version, and the first hosted runs used a cold store.

The Windows sibling is resolved with Bun's `node:path.win32.resolve`. While its
archive was enabled, the cache glob consumer rejected `.` and `..` path segments
even when the install accepted them. At `d934290d8`, all five CLI targets passed, but the Windows
save warned and retained no archive; its 75.80-second install was cold. The regression
uses the cache action's pinned `@actions/glob` 0.5.1 to reject that original path and
accept a resolved, populated store. A passing install alone does not prove cache reuse.

The corrected [main publisher](https://github.com/tale-project/tale/actions/runs/37293503192)
at `b04bbb5e6` passed all five targets and saved a 252,814,413-byte archive from the
absolute sibling path after a cold 70.18-second install.
The protected [CLI run](https://github.com/tale-project/tale/actions/runs/37293674424)
checked out corrected source `b3e73c51d` under that workflow and restored the exact
archive. All five targets compiled and uploaded; source and compiled smoke tests
passed on the three native hosts, and both macOS targets passed strict signatures.

| Windows step | Earlier `4653d3e3b` run | Corrected warm run |
| --- | --- | --- |
| Cache extraction | 128.2 seconds | 28.18 seconds |
| Frozen install | 40.73 seconds | 55.65 seconds |

The corrected frozen install retained the complete workspace and installed 1,909
packages. The earlier run installed 1,903; the archive contents and runners also
differ. These are observed samples, not a controlled percentage improvement. Later
dispatched runs and [the ordinary `628a1c623` run](https://github.com/tale-project/tale/actions/runs/37294480506)
restored the same exact key and archive: restoration took 25–36 seconds and
installation took 54–56 seconds, with every source and compiled smoke case retained.
These phase measurements prove archive reuse; no native volume or file identities
were recorded in these runs.

Later main (`74935ed9b`) keeps the normalized sibling store but skips native
Windows archive restore/save and runs the complete frozen install directly. The
measurements above describe the validated preceding archive strategy; current
Linux/macOS native and cross targets still use their archives.

The complete protected round for corrected source `b3e73c51d` passed all seven
workflows under workflow `b04bbb5e6`: [Checks](https://github.com/tale-project/tale/actions/runs/37293674390),
[Build](https://github.com/tale-project/tale/actions/runs/37293674333),
[CLI](https://github.com/tale-project/tale/actions/runs/37293674424),
[E2E](https://github.com/tale-project/tale/actions/runs/37293674312),
[SAST](https://github.com/tale-project/tale/actions/runs/37293674345),
[Security](https://github.com/tale-project/tale/actions/runs/37293674361) and
[Commitlint](https://github.com/tale-project/tale/actions/runs/37293674367).
Strict backend integration executed all 1,576 checks across 232 lanes. The task
summaries record 22 fresh executions and 49 valid cache hits. E2E passed 214 browser
tests and 822 SEO tests without retries, retaining one existing skip. Both ordinary
and protected Build passed all eight images, 45 image checks, 83 runtime probes and
29 smoke tests. Receipt identities, actual checkouts and scanner coverage limits are
recorded separately; cancelled ordinary checks and the red full local gate are not
represented as complete passes.

Run workflow and source-identity regressions with:

```bash
bun test --timeout 30000 tools/cli/scripts/ci-*.test.ts \
  tools/cli/scripts/build-ci.test.ts \
  tools/cli/scripts/cli-workflow.test.ts \
  tools/cli/scripts/cli-ci.test.ts \
  tools/cli/scripts/deployment-ci.test.ts \
  tools/cli/scripts/release-candidate-workflows.test.ts \
  tools/cli/scripts/release-candidate-gate.test.ts \
  tools/cli/scripts/release-tag-workflow.test.ts \
  tools/cli/scripts/release-source.test.ts
```

Also run `actionlint`, the cache-input guards, and `bun run check`. When a matrix or
required job changes, update `CANDIDATE_JOBS` in
`tools/cli/scripts/release-candidate-gate.ts` and its workflow graph tests together.
A release receipt must reject missing or skipped shards even if an aggregate is green.

Type check logs the compiler's version, its diagnostics and its peak memory. The compiler is
native, so no Node heap bounds it: the platform's program needs a machine with about 4 GiB for
it. Other
Turbo check commands print failing logs; the seven-day `turbo-*` artifacts preserve task
hashes, timings and cache status, including failed jobs. Use `--output-logs=full` to inspect
replayed logs locally and `--force` for fresh execution. Candidate SAST and dependency scans
retain their blocking policies while omitting SARIF that cannot be published.


The final optimization round's focused gates passed: 105 Checks/cache regressions,
66 container/release regressions, 171 publication/cleanup/candidate regressions and
57 E2E/security regressions. A historical-checkout probe fixture added 158 assertions
across two tests. Exact Bun 1.4.2 lint/types, formatting and actionlint passed.
Local SAST exited zero with no findings. The first two cold local full checks encountered
unchanged five-second sandbox process-fixture timeouts on the shared machine. A complete
continuation then finished 47 of 49 tasks successfully, including the sandbox suite;
the remaining platform tasks identified a compiler-scope contract regression, a PII
throughput overrun under load, and old locale imports retained across a main update.
On a stable checkout all 34 RunDetail tests and all five PII throughput cases passed
with their original assertions and budgets; the 50 KB prose case took 183 ms against
its unchanged 1,500 ms limit. The scope filter uses literal compiler paths and guards
coverage of every root compiler configuration.

The full [E2E run 37265091303](https://github.com/tale-project/tale/actions/runs/37265091303)
at `4a77db784`, directly above the landed optimization round, passed all four platform
shards plus web and docs: 214 browser tests with zero retries and one preexisting
`test.fixme` skip. All six browser jobs confirmed first-attempt results. Web's 822 SEO
tests passed in 9.12 seconds against the same output. The immutable preview artifact
was built once. [Security run 37264873901](https://github.com/tale-project/tale/actions/runs/37264873901)
and [SAST run 37265214552](https://github.com/tale-project/tale/actions/runs/37265214552)
also passed. Hosted validation caught legacy Compose fixtures, GitHub's different
Turbo failure-output rendering and two narrow Knip findings; the follow-up tests
exercise the real release JavaScript and preserve provenance, concurrency, failure
propagation and container restrictions. Cancelled runs and cached tasks remain
separate from fresh execution evidence.

The frozen follow-up local gate finished in 30m50s with 47 of 49 tasks passing,
including fresh platform unit (82,098 tests) and CLI (2,247 tests, 29 existing skips)
executions and both affected workspaces' lint/type checks. Thirty-eight task verdicts
were cache replays. The monolithic gate remained red for unchanged sandbox process
fixtures and UI timeouts under heavy shared-machine load. All twelve failed UI files
then passed their 241 tests sequentially with one worker, unchanged assertions and
unchanged time limits; the unhandled rejection did not recur. This isolation evidence
does not turn the original full run green. A new full SAST scan exited zero with no
findings across 476 applicable rules and 4,541 files; 91 files were only partially
analyzed under the existing engine policy. Hosted follow-up verdicts are recorded for
their exact tested source.


After the production corrections, [Checks run 37271033992](https://github.com/tale-project/tale/actions/runs/37271033992)
passed at `1dcc2e523`, including backend integration and both stable test aggregates.
Some UI and Browser verdicts were cache replays, so this is not an all-fresh run.
[CLI run 37271033868](https://github.com/tale-project/tale/actions/runs/37271033868)
passed all five targets at the same source, including every native source and compiled
smoke lane; the two cross targets retain their intentional source-test skips.
[Security run 37271160205](https://github.com/tale-project/tale/actions/runs/37271160205)
validated that same exact candidate and passed both blocking scans.
[SAST run 37271033889](https://github.com/tale-project/tale/actions/runs/37271033889)
also passed its policy and nine real-engine regression tests; its fourteen raw findings
were accepted under the existing policy and 36 files were only partially analyzed.

The ordinary [Build run 37269909176](https://github.com/tale-project/tale/actions/runs/37269909176)
at `3184c0b2b` passed all eight stack builders, smoke, image/runtime checks and the
selected platform scan. Its real Trivy 0.70.0 check verified Node/Python SBOM hashes
and rejected the JSON-conversion negative controls. Standalone sites were not selected
in this push. The successful candidate-dispatch jobs headed at `3184c0b2b` selected
`ea02ea465` as source; they prove historical-candidate compatibility, rather than
current-source execution.


The final guard follow-up passed the six compiler scope cases and the combined real
Compose helper/input-closure suite (122 tests, 2,403 assertions). Both explicit
local/Actions cache-failure cases preserve the successful archive's bytes and inventory
and prove a changed hash, cache miss and failing execution. An integration batch passed
185 other release/metadata/Build/deployment/cache cases; its initial fixture-import
closure failure was corrected and the unchanged closure guard passed in the combined
suite. Five affected-workspace lint/type/generate tasks executed freshly and passed;
Knip, actionlint, formatting and commit hooks also passed. No original assertion or
time budget was relaxed, and these follow-up corrections do not increase the ledger.

The cache fixture emits its changed-source rejection diagnostic synchronously before
exiting with status 1. This keeps Bun's multiline error rendering from truncating the
marker collected by Turbo. The exact task-log assertion and every cache, hash, exit
status and archive-integrity assertion remain in place; this correction adds no ledger entry.

Protected candidate `91ac292ca` passed [Checks](https://github.com/tale-project/tale/actions/runs/37273313395),
[Build](https://github.com/tale-project/tale/actions/runs/37273313417),
[E2E](https://github.com/tale-project/tale/actions/runs/37273313365),
[Security](https://github.com/tale-project/tale/actions/runs/37273313414) and
[SAST](https://github.com/tale-project/tale/actions/runs/37273313397). The candidate
receipts bind that selected source separately from workflow commit `2c3fe20c`;
Turbo's SCM environment alone can name the latter. E2E passed 214 browser tests and
822 SEO tests with zero retries. All eight image builds, four standalone sites and
smoke/image/runtime gates passed.

Its [CLI run](https://github.com/tale-project/tale/actions/runs/37273313502) passed four
targets but macOS hit 25 existing runtime-fixture timeouts, followed by the 15-minute
job limit. The new document and cache guards had already passed. Runtime fixture
setup creates only `compose.yml` and `services/proxy/Caddyfile`; repeated `git add`
stalls therefore do not show excess copying or a larger source index. The same
relevant source, Git/Bun versions and runner image passed comparison macOS steps in
172 and 136 seconds; the worker/subprocess liveness cause remains unproven. macOS
returns to serial source execution with every assertion, 30-second test limit and
15-minute job budget retained. CI-114 is recorded as withdrawn rather than counted
as an improvement or replaced with another count for this correction.

The newer product source `2c3fe20c` passed ordinary
[Checks](https://github.com/tale-project/tale/actions/runs/37273116498),
[CLI](https://github.com/tale-project/tale/actions/runs/37273116351) and
[Build](https://github.com/tale-project/tale/actions/runs/37273116429). This confirms
its separate product changes without relabelling the failed `91ac292ca` CLI run.

After serial scheduling landed, latest `main` source `4653d3e3b` passed
[CLI run 37283199170](https://github.com/tale-project/tale/actions/runs/37283199170)
on all five targets. macOS executed 2,366 source cases (2,346 passed, 20 skipped,
zero failures) in 246.41 seconds and its compiled smoke suite passed 56 cases
with one existing skip in 47.29 seconds. This observes the restored production
scheduling; the additional two-file Git regression still needs its own final run.

The continued 2026-10-05 round retained incoming sparse/audit/cache work and added
conditional Trivy provisioning reuse, narrow release rendering and native-Node execution
inside the existing sparse Git guards. All affected CLI generation, lint, type and source
tests executed and passed: 2,345 tests, 29 existing skips and 37,614 assertions. The focused
combined guard suite passed 76 cases; the actual sparse action source also passed under
checksummed Node 24.9.0 without a package manifest or dependencies. An anonymous partial
clone retained every remote tag and reproduced the 8,685-byte release notes while historical
snapshots fetched on demand. The materialized release tree contained six files/23,100 bytes.
These are working-tree measurements, not a measured network or pipeline speedup.
After rebasing onto `6bd227fdc`, the integration guards passed 143 cases/2,169 assertions;
affected CLI lint, types and all-workflow actionlint also passed. The subsequent Windows-cache
integration passed all 128 CI guard cases plus lint/types/actionlint. Its combined
container batch had one unchanged five-second fixture timeout, which passed alone
within the original budget.

Ordinary [Security run 37293502987](https://github.com/tale-project/tale/actions/runs/37293502987)
passed at `b04bbb5e6`. Its blocking gate resolved `skip-setup-trivy=true` and `cache=false`,
skipped repeated binary/database restoration and executed its independent vulnerability
scan. Final-source validation is recorded separately from this ordinary reuse observation.

The broader local gate remains recorded as red. The bounded run passed 5,800 platform UI
cases but failed 27 cases in twelve files, with Unit cancelled afterward. A one-worker
recheck passed 426 cases and failed seven. A subsequent four-file recheck passed 122
cases and failed one; that remaining skills file then passed all six cases in isolation.
These overlapping retries do not make the full gate green. No assertions or time limits
were relaxed; hosted validation must judge the final revision separately. A filtered native
CLI install was rejected because modest size savings did not establish a reliable benefit.

## Pull-request CI readiness

Each validation workflow emits one direct terminal context on every PR into `main` or `release/**`:
`CI ready (Checks)`, `CI ready (Commitlint)`, `CI ready (SAST)`, `CI ready (Security)`,
`CI ready (CLI)`, `CI ready (E2E)`, `CI ready (Build)`, `CI ready (Sandbox Incus E2E)`, and
`CI ready (CLI Incus E2E)`.
The terminal job always runs
after its native dependencies, including failed or skipped dependencies. It reads only that
workflow's `needs` results, not another workflow's API or a previously stored green verdict.
Its summary records source, run and attempt. The source graph guard requires every actual
job to be classified and preserves all current matrix legs.

An applicable blocking job must succeed. Missing, cancelled, failed, unknown and unexpected
skipped results hold readiness. Drafts are held; `ready_for_review` runs the applicable
checks again at the same head. Candidate source/receipt jobs and CLI manual publication are
explicitly inapplicable on ordinary PRs. Release-candidate receipts keep their separate
required graph: the new ordinary-only contexts are permitted there only as completed skips.

`.github/ci-scope.yml` owns the PR path policy for Build, E2E, CLI and Security,
plus Checks' existing backend integration scope. Scope jobs validate exact boolean outputs
and compare the frozen event's base/head/file count with PR metadata before and after
discovery. Source movement, a changed count, or 3000 or more changed files requires complete
coverage. API failure, malformed metadata, missing output, duplicate paths or incomplete
discovery fails. The pinned filter expands renames into added/deleted paths: any mixed
added/deleted set conservatively requires full coverage, so expanded path counts never
certify API-row completeness. Unambiguous discovery requires an exact unique path count.
Shared gate/scope changes also require complete coverage.
Push, schedule, manual and candidate admission remains separate.

Build's detailed service outputs still decide which containers and Storybook are owed;
outer workflow applicability alone is not a service matrix. PR service decisions come from
the same validated discovery; queued Build jobs never query the mutable PR files again.
Root image inputs expand that decision to every image consumer and test. A standalone site
requires its own container test; compose-service selection or `ci_tests` requires the platform
stack. Readiness validates the explicit stack output against both causes. Forks skip the
publishing matrix and require both native local alternatives.
E2E platform, web and docs decisions use the same frozen discovery. The
existing E2E scope job validates the service outputs before scheduling its four platform
shards or selected static-site matrix; failed scope discovery and incomplete full coverage hold readiness.
Existing fork PRs use local
smoke/image validation without new write privileges. Every image vulnerability scan a non-fork
PR starts must finish: a scan that fails or times out (Trivy's limit is 15 minutes) fails
`CI ready (Build)`. A finished scan still proves only that the image was scanned: its
findings go to code scanning and fail nothing. Security's Bun audit/Trivy gates and SAST's
Opengrep remain the blocking vulnerability checks. Recovered Playwright retries still need their diagnostic
artifact review as described in the repo contract.

Scope and verdict actions use the repository-pinned `actions/github-script` Node 24 runtime
and a dependency-free evaluator; they do not install the monorepo or start another CI graph.
Their pinned checkouts use non-cone sparse paths: scope materializes only its action,
the central policy and evaluator, while readiness needs only its action and evaluator.
Checks' integration scope retains its exact candidate-source ref and PR condition.
Native Git fixtures execute both actions from those minimal trees and retain scope
pre/postflight API checks and failed or incomplete readiness verdicts.
An official checksummed Node 24 runtime also imports the sparse TypeScript and executes
the actual action scripts with both `package.json` and `node_modules` absent.
The tracked Git fixtures also execute those scripts with native Node, including every
scope policy and passed, failed and incomplete readiness evidence.

### Activation and observation

Source alone does not activate branch protection. Before requiring these contexts, observe
their exact live names and GitHub Actions application identity (15368), positive and negative
PR cases, and failed/latest rerun behavior. Bind the nine contexts to that app; generic
candidate or skipped execution jobs cannot substitute for them. Keep the coordinator's
exact-head checks and independent review until enforcement is active and observed. Independent
review remains a separate obligation; a CI readiness result does not certify it.

### Landing on main

How a change lands is [the merge trains' contract](.agents/train.md): two release lines,
`main` (stable, 0.5.x) and `release/0.6` (feature, 0.6.x), the trains `train` and `feature-train`
that carry the autonomous development cycle's work into them, and the pull requests of its own
beside them. What CI does for each:

- **A train's pull request** (`train-<YYYYMMDD-HHMM>` into `main`, `feature-train-<YYYYMMDD-HHMM>`
  into `release/0.6`) runs the full CI once for the whole train instead of once per task, and
  lands by fast-forward once its `CI ready (…)` contexts pass, so each task stays one commit on
  its line. No workflow runs on a push to a train or to a departure branch: until a train
  departs, the fast gate on each squashed task commit is its only check.
- **A pull request of its own** (a person's, or an R2 change's) runs every suite its paths owe,
  the heavy ones included, so a red shows on the pull request where its author is, and
  squash-merges once its `CI ready (…)` contexts pass on its head and its review approves. A
  Renovate update rides a train like a task; its own pull request is closed, never merged.

A pull request into `release/**` runs the same checks as one into `main` and reports the same
`CI ready (…)` contexts: the pull-request workflows name both in their `pull_request` branches
(CLI and SAST name none and run for every pull request), pushes stay on `main` alone (on Forgejo
`main.yml` takes them: "A landing costs one small job", below), and
`.github/release-candidate-contract.json` and `tools/cli/scripts/ci-ready-workflows.test.ts` hold
them to it. Scope, readiness and commit ranges compare a pull request with its own base, so one
into `release/0.6` is judged against `release/0.6`, never against `main`.

`main`'s rule does not require a branch to be up to date before merging (GitHub's ruleset **Tale
required CI**; on Forgejo, `blockOnOutdatedBranch: false` in `repositories.tale` of ops's
`config/forgejo.yml`). Two changes that pass on their own can still conflict in meaning; the full
validation of each push to `main` catches that. On Forgejo it runs when it can tell something new: a
branch that does not stand on `main`'s head lands as a new commit, which no check has seen. The
release gate binds a candidate to the one pull
request whose merge commit it is: a squash merge's commit, or a train's last commit (GitHub records
it as the rebase merge's merge commit; a Forgejo fast-forward makes it `main`'s head). A commit
inside a train is not a release candidate. The gate reads those records on GitHub's
`tale-project/tale` only (`gh api`), so a commit merged on Forgejo has no pull request there and
stays blocked until the gate reads Forgejo's.

The complete [release-candidate gate](RELEASING.md) remains required before tagging a release.

## Forgejo

Pull requests and `main` are checked on Forgejo by `.forgejo/workflows/`, which
`tools/cli/scripts/forgejo-port/` made from the workflows under `.github/workflows/` when the
repository moved (#5591). The files under `.forgejo/` are edited by hand. The workflows under
`.github/workflows/` serve the release lane on GitHub and what only GitHub runs; the port added
two conditions to them, on the `publish` job of `publish-packages.yml` and the `tag` job of
`release-tag.yml`, so that they publish and tag nothing while the repository variable
`TALE_SOURCE` is `forgejo`.
The unit tests of `@tale/cli` still run the port over
those workflows. They fail a change when the generator crashes on a workflow, when
`declared-checks.yml` no longer lists the `CI ready (…)` checks the workflows define (a change
that adds, renames or removes one runs `bun tools/cli/scripts/forgejo-port.ts checks --write`),
or when a composite action or a script the port names is renamed or removed.

**Images** builds what a release builds, with Docker itself (`scripts/build-images.sh`,
`bun run docker:check` on your machine), and keeps nothing, so it needs no credential. An image holds
only what its `Dockerfile` copies and its own ignore list lets through: a file missing there fails no
job that has the whole tree. A pull request builds all but two in Checks. Of the sandbox runtime it
builds the stages with our sources, because the rest is some 2 GB of downloads, and the database's image
is built and started by Backend integration (below). From an empty cache that took 257 seconds on a builder as
big as the job's machine, with 2.5 GB of downloads, 4.2 GiB of memory and 16 GB of disk (December 2026).
A runner's machine can hold the steps and the npm packages already, and then the job uses them: with a
changed manifest and a changed source file the two heaviest images took 53 seconds and 8 MB (January 2027).
That holds while the steps stand in the order of how seldom they change: Debian's packages, the manifests,
`bun install`, the sources.
Every night at 01:00 UTC `images.yml` builds all of them complete and without a cache, because a
download can break an image without a change of ours. A new service or stage goes on the list in
`checks-jobs.yml`, or into `tools/cli/scripts/image-builds.test.ts` with the reason why it can wait for the
night: that test fails until it has one of the two.

**Backend integration** is the longest job, so it stands first in Checks. It is one command,
`bun run backend:proof`, which you can run as well (`services/platform/backend/README.md`). It builds the
database's image for the machine's own processor, with the builder inside Docker: where the image's layers
are there already, that takes a second. The suite runs in two halves at the same time, each with a database
and an object store of its own: 312 lanes in 2 minutes instead of 6 on a machine of eight processors
(January 2027). Every Saturday at 00:30 UTC `backend-amd64.yml` runs it on the image for amd64, which the
servers run and the runners have to emulate.

**Isolated tests** (`isolated-tests.yml`) runs every night, an hour after E2E, and by hand. It gives the
suites whose workers run many files a worker for every file again (`TALE_TEST_ISOLATE=true`). A
package stays in a shared worker with whatever one file did to it, so code that leans on that passes
in Checks. No pull request waits for this run: red here and green in Checks on the same commit is
such a case, and the workflow's header says what to do. It also takes a real video's captions from
YouTube (`ytdlp_live.test.ts`), which downloads its tools and waits for YouTube for minutes. On GitHub
the release lane's Unit workers still do that.

**Scheduled runs** (`scheduled-runs.yml`) looks every morning at 06:30 UTC at the runs that were due
since midnight: Images, the nightly round, E2E and Isolated tests every night, Security on Monday, SAST
on Tuesday, the backend on amd64 on Saturday. One that is not green, or never started, opens an issue.
While that issue is open, every further such
morning adds a comment to it. A workflow that gets a schedule needs a line in its table:
`tools/cli/scripts/scheduled-runs.test.ts` fails until it has one. It also opens an issue when the last
landing on `main` ended red, and when the image of its own machine is two weeks old or lacks 200
packages of `main`.

The forge reads the schedules again with every landing, but only if git calls the landed commit `main`.
While the branch of the pull request stands on the same commit, git may choose that name instead. Then
the schedules stay as they were, on the commit of the landing before, until the next one. So let the merge
delete the branch.

**No job waits twice.** The forge hands out what waits by the time it became ready, so a job that
waited for another one goes to the end of the queue, behind every job of every other push. A job that
only looks at others, or only decides whether they run, costs a push that wait once more. Together
these waits were a third of the time a pull request took, worked out from the pushes of 1 January 2027
on four machines. So:

- The jobs of a workflow are in a file of their own (`checks-jobs.yml`), and the workflow a push starts
  (`checks.yml`) has one job that calls it: `CI ready (Checks)`. The forge itself gives that job its
  verdict when the called jobs have ended, red if one of them is red, and no machine runs for it. To
  repeat a red job is enough: the verdict follows.
- The forge counts a **skipped** job as good. So no job there has a condition, and a check that is not
  owed is a step that ends early, never a job that is left out.
- Inside a called workflow `github.event_name` is `workflow_call`. A step that treats a pull request in
  another way looks at `github.event.pull_request`.
- No job waits for another one. What several jobs need, each makes for itself: the four parts of the
  browser tests each build the platform, in half a minute. While one job built it for all of them, half of
  the rounds waited more than seven minutes for the first part.
- The longest job stands first in its file.

`tools/cli/scripts/forge-verdicts.test.ts` fails for a job with a condition, for a job that waits and for
a step that asks for `github.event_name`.

**A landing costs one small job.** A pull request that stands on `main`'s head lands by fast-forward, so
`main` then holds the very commit that its checks have proven. Repeating them kept the runners busy for
32 to 57 minutes after each landing, just when the next pull request started its own (January 2027).
Now `main.yml` asks the forge for the commit's verdicts: every name that the rule of `main` asks for,
green, not left out, and not older than the pull request. Then nothing else runs, and the verdicts to
look at on `main` are those that end in `(pull_request)`. Whatever is missing or unclear means the whole
round: a direct push, a merge commit, a forge that does not answer.
`tools/cli/scripts/main-round.test.ts` runs the question against a stand-in for the forge.

**The nightly round** (`nightly-round.yml`) runs Checks and CLI on `main` once more, every night at 01:30
UTC. The code has passed them before, so what is red there is red by chance, or because something
outside has changed. One such night is only said in the log of Scheduled runs, with the job's name. A job
that is red on two of seven nights gets an issue: in a pull request a second try would hide it.

**The runner's image brings a job's packages**: Node, Bun, every npm package of one release's lock file
and Chromium, in the places where the jobs' own set-up looks first. No workflow knows of it. The npm
packages come from a small server in the machine, packed, so `bun install` checks each against `bun.lock`.
What the image does not hold, the server sends on to npm. So a job of any commit works, and an old image only
costs time. The image is made from the last public release and never from `main`, because other
repositories run their jobs in it too.

**Every workflow gives Node five seconds for an address** (`NODE_OPTIONS` above its jobs). The runner
VMs have no IPv6 route, and with Node's own 250 ms a job on a busy link can fail with `ETIMEDOUT`
although its work is done. `tools/cli/scripts/workflow-network.test.ts` fails for a workflow without
the setting, and for a job or a step whose own `NODE_OPTIONS` drop it.

### What a checkout brings

A pull request checks the tree out in nearly thirty jobs. A whole checkout moves 369 MB (December
2026), and nine tenths of it are pictures and films, which few jobs open. So every checkout lists
what it leaves out (`sparse-checkout`), and the forge sends the rest alone (`filter` names the same
list, as a file under `.forgejo/checkouts/`):

| The job…                                                             | Leaves out                                                                   | Moves  |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------ |
| opens no picture and no film: all but the six below                  | `*.avif`, `*.mp4`, `*.webm`, `*.webp` and the pictures in `design/sources/`  | 41 MB  |
| opens the sites' pictures: static sites, isolated tests, screenshots | the pictures in `design/sources/` and the films of the docs                  | 102 MB |
| opens the films of the docs too: Build, Unit (workspaces), `images.yml` | the pictures in `design/sources/`                                            | 337 MB |

- **A checkout starts from the last public release, where the machine holds it.** The runners' image
  can hold that release with all its files. The step before each checkout copies a template for
  `git init` out of the image, and the forge then sends only what the release has not: 138 KB for a
  branch twelve commits after it, with every list, instead of what the table says. A machine without
  the release fetches as the table says. The image holds a release and never `main`: the same
  machines serve other repositories, and a release is on GitHub for everybody. Format and Commitlint
  want the history, which no release brings, and start from nothing.
  `tools/cli/scripts/checkout-start.test.ts` fails for a new checkout without the step, and checks
  out commits before, beside and after a release, with and without it.
- **Every text file comes**, captions, manifests and design files included, so the format, conflict,
  link and secret checks read what a whole checkout has. `lint:links` asks Git for the names of the
  files that were left out: the site serves them, and a page that shows one is no broken link.
- **The files come with the fetch.** The action repeats a fetch that breaks, up to three times, but
  not the `git checkout` after it. With the action's own filter for a list, `blob:none`, the contents
  came during that checkout, in a second request that nothing repeated: one broken stream was a failed
  job. The forge now reads the list from the commit it sends (`sparse:oid`). The two jobs that need the
  whole history (Format, Commitlint) keep `blob:none`: with a list they would get every version of
  every file.
- **A new job copies the list of the first row and the `filter` above it.**
  `tools/cli/lists/checkouts.test.ts` fails for a checkout without them, for a list that differs from
  the forge's, and for a job whose tasks have an input that its checkout leaves out, whether Turbo
  starts them or `bun run`. A job that does open pictures is named there. So is every other command of
  a job without them, with the reason why it needs none.
- **What did not come cannot be fetched later.** The forge answers nobody without a login, and a job
  keeps none. A test that asks Git for the content of a left-out file, or of an older commit, fails
  there (`git archive`, `git show`), while a clone on your machine fetches it unnoticed. On a machine
  that holds the release Git may know that content all the same: do not count on it. To try a list
  or a new command as a job has it, cut the clone off first:

  ```sh
  git clone --depth=1 --filter=blob:none --no-checkout https://git.tale.dev/tale/tale.git lean
  cd lean
  git sparse-checkout set --no-cone '/*' '!*.avif' '!*.mp4' '!*.webm' '!*.webp' '!/design/sources/**/*.png'
  git checkout && git remote set-url origin cut-off && bun install
  ```
- **A task's `inputs` say whether it reads pictures.** Turbo hashes what is on disk: a task that
  counts pictures it never opens has another hash in a lean checkout, and runs again there.

On Forgejo too a pull request runs its whole suite and lands on its own: which files it touches
would take GitHub's API to list, so the port's scope answers that it owes everything, Security
included. The
[README](tools/cli/scripts/forgejo-port/README.md) says what the port does and what stays on
GitHub; `bun tools/cli/scripts/forgejo-port.ts report` shows it on the workflows as they are.
