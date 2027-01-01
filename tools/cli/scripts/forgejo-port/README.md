# Forgejo port

Turns the workflows under `.github/` into the ones Forgejo's runner runs under `.forgejo/`.
It is a function of text: the files go in, the generated files, the checks a pull request
waits for and the list of what Forgejo would refuse come out. No workflow under `.github/` is
changed until the cut-over, which adds one condition to each of two of them (`github --write`,
below).

The unit tests of `@tale/cli` run the port over the workflows as they are today. They fail a
change when the generator crashes on a workflow, when `declared-checks.yml` no longer lists the
checks the port generates (`checks --write` rewrites it), when a composite action or a script the
manifest names is renamed or removed, and when this README lacks a row for a workflow or an edit
the manifest lists.
What Forgejo would refuse in a workflow, an action the node's mirror list below lacks, a rule
that no longer finds the text it changes (its `anchor` warning) and a local action the port does
not generate (its `local-action-unported` warning) are printed as warnings, so that a workflow
edited today is not held to a port applied later; `check` fails on all four. The rule that finds
nothing leaves its file as the GitHub workflow has it, so a ported file would then lack what the
rule exists to change, and a local action left as it is stays a call to the GitHub copy, which
the port itself calls GitHub-only.

The port is applied once, at the cut-over. After that `.forgejo/workflows/` is edited by hand
and the generator is not run again. Until then it stays current with `.github/` by being
re-run, which is why it names no job or step that Tale edits daily: a workflow is ported by
rules that find what to change from what it says.

The cut-over is made (#5591). `.forgejo/workflows/docs-screenshots.yml`, `images.yml`,
`issue-labeler.yml`, `isolated-tests.yml`, `main.yml`, `nightly-round.yml` and `scheduled-runs.yml` have no
source under `.github/`, so `generate --write --force` would delete them. The six workflows of a pull request have parted from it
too: their jobs are in `checks-jobs.yml` and its five siblings, `images` has no model on GitHub, and the
forge gives their verdict itself (CI.md, "No job waits twice"). So no workflow runs `ready.ts` any more.

## Commands

```sh
bun tools/cli/scripts/forgejo-port.ts report               # what the port does to each file
bun tools/cli/scripts/forgejo-port.ts check                # fail on a problem, a rule with nothing to change, a local action left as GitHub's, a stale declared-checks.yml
bun tools/cli/scripts/forgejo-port.ts check --runner PATH  # also hold every file to a forgejo-runner
bun tools/cli/scripts/forgejo-port.ts generate [--write]   # the files of .forgejo/ (the cut-over); --force to overwrite what differs
bun tools/cli/scripts/forgejo-port.ts checks [--write]     # the checks a pull request waits for
bun tools/cli/scripts/forgejo-port.ts github [--write]     # the edits GitHub's copies of the workflows that stay need
```

`--root DIR` names another checkout and `--out DIR` another place to write to.

`generate --write` overwrites a generated file whose contents differ and deletes any file in
`.forgejo/workflows`, `.forgejo/actions` and `.forgejo/scripts` that it does not generate, a
hand-written one included. The dry run lists them as `changed` and `stale`, and `--write` refuses
until `--force` is given.

## What it does

| Where | What | Why |
| --- | --- | --- |
| Triggers | `repository_dispatch` is removed; `pull_request` loses the types Forgejo has no event for; the rest stay as GitHub has them, and a path that names a file the port generates names its Forgejo copy | Forgejo fires no such event, and a push to main is validated as GitHub validates it |
| Release candidate | the `candidate-source` and `candidate-gate` jobs, `run-name`, and every condition on them | the candidate runs are GitHub's dispatch, which only the release lane on GitHub receives |
| Conditions | folded by what the port knows (the events the workflow has, the jobs it lost, the size of a matrix); a job or step that can never run is removed; a condition that called `always()`, `cancelled()`, `failure()` or `success()` still calls one when it folds to true | Forgejo evaluates `if` on the runner, so a skipped job still takes a runner; an `if:` that calls no status function waits for its `needs` to succeed |
| Scope | the `ci-scope` step is replaced by what it answers when a run owes everything (below); Security runs on every pull request | the answer is then a function of the event, and the files a pull request touches need GitHub's API |
| Readiness | each `CI ready (…)` job sets up the Bun of Tale's toolchain action (the manifest's `toolchain`: its pinned `oven-sh/setup-bun` and `bun-version` default) and runs `forgejo-port/ready.ts`, which hands a pull request's needs to Tale's own policy (`../ci-ready.ts`) | the check a pull request waits for is the one GitHub's pull request waits for; GitHub's version runs on `actions/github-script`, and the lane's machines hold no Bun |
| Services | `services:` become `docker run` steps on the loopback address; a service's `credentials` and `volumes` are not carried over and are reported as warnings | a runner in host mode never starts them |
| Matrix | `strategy.job-total` is written as the number; rows whose runner the pool does not serve are removed | the runner leaves `job-total` empty, and a label it does not serve falls back to a Docker image instead of waiting |
| Runner | a `runs-on` that takes its label from a repository variable (`vars.LINUX_RUNNER`, `vars.LINUX_TEST_RUNNER`), with or without the fork guard, is written as the label it falls back to, when the pool serves it | the label must be known when the file is generated, and a pull request from a fork is not validated on Forgejo |
| Lane | each GitHub label the lane serves (`ubuntu-latest`, `ubuntu-24.04`), in a `runs-on` or a matrix row, is written as the lane's: `tale-ci`, or `tale-ci-large` for a job whose `NODE_OPTIONS` give Node more heap than the standard machine holds (4096 MiB) | the runner Macs' lane `ci` names its own labels, one per machine size (ops `config/runners.yml`), and Type check's 8 GiB heap does not fit the standard machine's 6 GiB |
| Browser tests | a lane's `turbo run test:browser` gets `--concurrency=1`: the workspaces run one after the other | Vitest opens a Chromium page per CPU but one in each workspace, and `--maxWorkers` does not reach its browser pool: a machine of 8 CPUs and 12 GiB cannot hold both at once, and a test that waits for a lazy chunk times out |
| Actions | each external action is kept, replaced, dropped or refused from one table (`actions.ts`) | the node mirrors every action a workflow pins; the artifact actions have Forgejo forks; the runner cache is per instance |
| Trivy's install | a job that runs `aquasecurity/trivy-action` or `setup-trivy` gets git config in its `env` that resets the `http.extraheader` of github.com | the install clones `aquasecurity/trivy` from github.com with the job token, which is Forgejo's, and GitHub refuses a token it does not know even for a public repository; the clone is anonymous instead |
| Registry | CI images go to `git.tale.dev` with the token of the secret `CI_PACKAGES_TOKEN`; BuildKit's `type=gha` cache becomes a registry cache written by pushes to main. No ported workflow logs in today: `build.yml`, the one that pushes, waits for a lane that may | the job token can log in but cannot push a package |
| Link check | `lint:links` runs with `LINT_LINKS_BASE` set to the merge base with the branch a pull request targets (`main` or a release line) and to the commit before it on a push, and the Format job fetches the whole history | GitHub checks a pull request out as a merge commit, so `HEAD^1` is the base there; a Forgejo run checks out the pull request's head, so `HEAD^1` would hide a page retired in an earlier commit of it |
| Release feed | a build that GitHub hands `GITHUB_TOKEN` gets `GITHUB_TOKEN: ''` and `TALE_RELEASES_SNAPSHOT: committed` (the manifest names no `githubApiTokenSecret`): it keeps the committed release snapshot and calls api.github.com not at all; with a secret named, the token becomes that secret | the web site's release feed calls api.github.com, which refuses Forgejo's token, and Forgejo's runner puts the job token in every step's `GITHUB_TOKEN`, which only a step's own `env` overrides; the lane holds no credential, and its machines share one address, which GitHub's limit for unsigned calls (60 an hour) would fail at random, four pages a build |
| Publisher | `publish-packages.yml` pushes to the Forgejo repository and runs on a `v*.*.*` tag as well, once it is ported (it waits for the trusted lane, below) | Forgejo is the source, and the sync carries its `main`, `dist/*` branches and tags to GitHub by fast-forward and never forces: snapshots and pins made on GitHub would part the two |

The rules are in `rules.ts`, `scope.ts`, `triggers.ts`, `actions.ts`, `cache.ts` and
`workflow-rules.ts`; the folder is `expression.ts` and `workflow.ts`; `manifest.ts` is the
one place that names a workflow, a label, a secret or a file.

## What a pull request owes

Every suite of every workflow, whatever files it touches: listing them would take GitHub's API,
so its scope steps answer that it owes everything. Each pull request lands on its own once its
`CI ready (…)` checks pass, as on GitHub.

## What the lane must hold

The ported jobs run on the runner Macs' lane `ci` (ops `config/runners.yml`): a per-job Linux
virtual machine on an Apple silicon Mac, registered on `tale/tale` alone, with no credential of the
fleet. A job runs natively on arm64; an amd64 program runs through Rosetta once the lane has it.

| Of | What the generated workflows need |
| --- | --- |
| Mirrors (the instance resolves `uses:` at itself) | `actions/checkout`, `actions/setup-node`, `aquasecurity/trivy-action`, `astral-sh/setup-uv`, `docker/bake-action`, `docker/build-push-action`, `docker/login-action`, `docker/setup-buildx-action`, `dorny/paths-filter`, `forgejo/download-artifact`, `forgejo/upload-artifact`, `oven-sh/setup-bun`; and the pins those actions resolve before a job starts: `aquasecurity/setup-trivy`, `actions/cache` |
| Runner labels | `tale-ci` (the standard machine: 4 CPUs, 6 GiB of memory, 80 GiB of disk) and `tale-ci-large` (8 CPUs, 12 GiB, 150 GiB: Type check, whose Node heap is 8 GiB, and by night `images.yml`); a job that names a label no Mac offers waits for one |
| Runner image | Node (JavaScript actions run in host mode), git, jq, Docker with buildx and compose, and passwordless `sudo` for the runner's user; each job sets up its own Bun |
| amd64 programs | Rosetta, registered as the x86_64 `binfmt_misc` handler so containers use it too: the CLI's `linux` row runs its x64 binary, Checks' backend integration and docs screenshots build `tale-db` for `linux/amd64` and run the object store's amd64-only pin. Without it those jobs fail; every other job runs natively on arm64 |
| Secrets of the repository | none: the lane holds no credential, and no ported workflow reads a secret but the job's own token |

`build.yml` and `publish-packages.yml` wait for a lane that may push: the first builds the CI images
and pushes them to `git.tale.dev` with `CI_PACKAGES_TOKEN`, the second pushes the package
snapshots. Each moves with the trusted lane (ops `BL-2690`, `BL-2691`), and the registry and its
secret come back to this table with it.

`report` prints the actions the generated files use; `check` holds the Mirrors row to them.

## What stays on GitHub

| File | Plan | Reason |
| --- | --- | --- |
| `release.yml` | github | the release lane: its jobs and runs are what the release adopter reads, it builds arm64 images, signs the macOS and Windows binaries and creates the GitHub release |
| `release-candidate-source.yml`, `release-candidate-receipt.yml` | github | reusable workflows of the candidate dispatch, which only GitHub can send |
| `release-tag.yml` | github | pushes a release tag with a deploy key that a GitHub environment holds, on a repository dispatch only GitHub can send |
| `load.yml` | github | a manual load test GitHub-hosted runners serve as it is |
| `workspace-upgrade.yml` | github | upgrades a workspace from the published releases, resolved through GitHub's release API |
| `build.yml` | later | builds the CI images and pushes them to a registry: the lane holds no credential and publishes nothing, and its machines are arm64 while the images are amd64 |
| `publish-packages.yml` | later | pushes the package snapshots' branches and tags, a publication: the lane publishes nothing |
| `sandbox-incus-e2e.yml` | later | builds an Incus node with a ZFS pool on the runner, which needs a virtual machine |
| `cli-incus-e2e.yml` | later | builds the same Incus node as the sandbox's lab, which needs a virtual machine |
| `cli.yml` | port | ported without its manual `release` job and without the macOS and Windows rows; since then its source suite leaves out the pull requests that have it in Checks, Unit (workspaces) |

`github` prints the two edits GitHub's own copies need: `publish-packages.yml` publishes
nothing and `release-tag.yml` tags nothing while the repository variable `TALE_SOURCE` is
`forgejo`, because the sync carries Forgejo's refs to GitHub by fast-forward alone and a ref
GitHub made itself would part the two for good. No workflow then runs the release gate before a
tag: a person pushes the tag to Forgejo after the gate (`RELEASING.md`, step 4) until a
Forgejo workflow tags behind it, with the lane that may push.

## Checks

`declared-checks.yml` lists the checks a pull request waits for, one `CI ready (…)` per
workflow. `check` fails when it differs from what the port generates; `checks --write`
rewrites it.

`check --runner PATH` runs `forgejo-runner validate` on every generated workflow and action
and `forgejo-runner exec --list` on every workflow, so a file that parses but cannot be
planned fails too. The tests run it when `FORGEJO_RUNNER` names a binary, or on linux/amd64
by downloading the pinned build (`runner.ts`: version 13.2.0, the digest the ops repository
pins for the node) into a directory only the user can use; a download that fails or does not match
the digest is reported. A problem the port or the runner reports about the workflows as they are
today is printed as a warning by the tests, so that a workflow edited today is not held to a port
applied later.

`forgejo-runner` is a Linux binary. On a workstation that is not Linux, `FORGEJO_RUNNER` may
name a script that runs the same version from its container image (the version, not the
pinned bytes), with the scratch directory shared at the same path:

```sh
#!/bin/sh
exec docker run --rm -v "$TMPDIR:$TMPDIR" --entrypoint /bin/forgejo-runner \
  code.forgejo.org/forgejo/runner:13.2.0 "$@"
```

Set `TMPDIR` to a directory the container engine shares. Give the script to `check --runner`,
or set `FORGEJO_RUNNER` to it for the tests. Without a runner the test says so and skips the
check.

## What the port leaves as it is

| What | On Forgejo | Why it stays |
| --- | --- | --- |
| `$GITHUB_STEP_SUMMARY` | Forgejo 15.0.9 discards the summary | the readiness job prints its verdict table to the job log |
| SARIF uploads to the Security tab | dropped with `github/codeql-action/upload-sarif`: Forgejo has no code scanning | a job that already retains the SARIF as an artifact keeps doing so |
| Comments that describe GitHub's behaviour | carried through unchanged | they are read and tidied by hand in the cut-over commit |

## Changing the port

1. Find what the rule has to recognise in the workflow itself (a job id Tale's readiness table
   lists, a label the pool serves, one exact line) and nothing else.
2. Say what was done in the report and what was not found in `warnings`; a rule that finds
   nothing to do does nothing. A rule whose text is gone says so with `rule: 'anchor'`, which
   `check` fails on.
3. Test it on a small workflow, then on the real ones with `report`.
4. Run `check --runner` before the cut-over.

## Cut-over

1. `check --runner PATH` is clean: no problem in the generated files, no rule without the text
   it changes, no local action left as GitHub's, `declared-checks.yml` is current and the
   Mirrors row lists every action the files use.
2. `generate --write` in a branch of the Forgejo repository; read the diff, in particular the
   comments that describe GitHub's behaviour.
3. `github --write` in the same branch: the sync carries the edit to GitHub's copy, where it is
   neutral until the repository variable `TALE_SOURCE` is `forgejo`, set once the sync runs.
4. The ops repository's `docs/guides/tale-cutover.md` has the rest: the accounts, the
   secrets, the checks main requires and the order.
