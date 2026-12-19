# The merge trains

How a change reaches `main` and the feature line in `tale/tale` on Forgejo
(`https://git.tale.dev/tale/tale`): the two release lines, the merge trains that feed them, and
the pull requests that go beside them. [`AGENTS.md`](../AGENTS.md) defers to this file on how a
change lands; [`repo.md`](repo.md) holds the rest of the contract, and
[`.github/CI.md`](../.github/CI.md#landing-on-main) what each lane's checks run. Read it before
you push a branch, open a pull request or touch a train, and read
[Not yet in force](#not-yet-in-force) before you rely on any rule below.

The hub's agents run the trains. In the ops repository their train role is
`deployments/tale/platform/pr/agents/src/roles/trains-forgejo.md` with its R2 parts
(`roles/trains-forgejo-r2.md`, `roles/trains-forgejo-r2-tend.md`), the Development board's
stable-line parts in `crates/deploykit/src/agents_declaration/texts.rs` (`forgejo_stable_line`)
and the board's texts under `src/boards/tale/forgejo/`; `config/forgejo.yml`
(`repositories.tale`) declares the branch rules that hold everyone to it. This file states the
protocol those texts carry out. Where it and they differ, one of them is wrong. Forgejo's rules
bind everyone; the hub's agents keep to their own texts in the hub's order (a board's over
Fleet's) and say so on their task, and anyone else says so to the person they act for. A person
then changes both in one step: never settle a difference by following the text you prefer. The
differences known today are under [Not yet in force](#not-yet-in-force).

## The branches

| Branch | What it is | Who moves it, and how |
| --- | --- | --- |
| `main` | the stable line, 0.5.x | nobody pushes it; it moves by a merged pull request: a departed `train` or the feature line's promotion by fast-forward, any other by squash |
| `release/0.6` | the feature line, 0.6.x: `main` plus its own commits | the Reviewer: a merge commit that takes `main` in, a departed `feature-train` by fast-forward; a person: a pull request by squash, the train role's R2 pull requests, a feature train held for an R2 path |
| `train` | the open stable train: `main` plus the reviewed tasks not yet landed | the Reviewer alone: one squashed commit per task, a fix, a revert, a merge commit that takes `main` in |
| `feature-train` | the open feature train: `release/0.6` plus its own tasks | the Reviewer alone: as on `train`, with merge commits that take `release/0.6` in and commits cherry-picked from `train` |
| `train-<YYYYMMDD-HHMM>` | a departed stable train: the head of one pull request into `main` | the Reviewer, while that pull request is open |
| `feature-train-<YYYYMMDD-HHMM>` | a departed feature train: the head of one pull request into `release/0.6` | the Reviewer, as above |
| `<type>/<kebab-slug>` | a task's branch, or a person's | its author (a task's branch rebased onto its train, pushed with `--force-with-lease`); the Reviewer deletes a task's branch once its commit is on a train, restores one it took out, and pushes an R2 commit's branch `<type>/<task key>` |

The Reviewer is the hub's Forgejo account `reviewer`; the Coder, `coder`, pushes task branches
and is on no rule. Nothing on `main`, `release/*`, `train` or `feature-train` is ever rewritten:
Forgejo refuses a force push of a protected branch to every account, administrators included, so
each move of those is a fast-forward or a merge commit, and a commit leaves a train by a revert on
top of it. The departure branches carry no rule (outside ops a rule names one branch or
`release/*`): only this protocol keeps them forward-only, and nobody but the Reviewer pushes them.

## Which line a change belongs to

- **`main`** takes fixes alone: a `fix`, a `test`, `docs` or `ci` change about what `main` already
  ships, and a minor or patch dependency update (`chore(deps)`, or `fix(deps)` for a security
  one).
- **`release/0.6`** takes everything else: a `feat`, `perf` or `refactor`, a `chore` other than
  `chore(deps)`, a major upgrade that changes behaviour, and a fix of what only the feature line
  holds. When in doubt, a change belongs to the feature line. Where a major upgrade that keeps
  behaviour goes is not settled: the hub's triage keeps it on the stable line, the Reviewer's line
  rule sends it to the feature line.
- **The Incus runtime program** is the one exception: it ships on `main`, through pull requests a
  person merges once their checks pass (never on a train), until the program completes or the
  feature line becomes the stable one. Neither this repository nor the hub's texts write down which
  changes belong to the program or whether it is still open: ask before you take this lane, which
  stops the stable train like any pull request of its own (see [A red train](#a-red-train)).

## A task on a train

The autonomous development cycle's tasks open no pull request of their own:

1. The Coder branches from its line's open train, `train` or `feature-train`, keeps the branch
   linear on that base (`git rebase --onto origin/<train> <base>`, never a merge of the train) and
   pushes it.
2. The Reviewer reviews the change as it would land on the train and, once it accepts it,
   squashes it into one commit on top of that train: a commitlint-shaped subject, and a message
   whose last lines are `Closes #<n>` or `Refs #<n>` when the task came from an issue or a pull
   request, then `Task: <task key>`.
3. That commit is pushed only if the fast gate passes on it, with the tests the change touches as
   [`repo.md`](repo.md) names them:

   ```bash
   bun install --frozen-lockfile
   bun run format:check
   NODE_OPTIONS=--max-old-space-size=6144 bunx turbo run typecheck build --continue
   ```

4. The task's branch is deleted. The full CI runs once for the whole train, on its pull request.

**A Renovate update rides a train too.** Renovate's pull requests target `main`
(`.github/renovate.json` names no base branch), and none is merged: the Development board's
Renovate intake makes each one a task (`source:renovate`). Its Coder carries the update onto a
branch from `train` (from `feature-train` for a major upgrade that changes behaviour) and never
pushes to `renovate/*`; the Reviewer squashes it onto that train under the update's own
`chore(deps)` or `fix(deps)` message, and whoever lands or cancels it closes Renovate's pull
request with the reason. Merging one into `main` by hand moves `main` outside the trains.

## Departure

The train role runs four times a day, at 03:20, 11:20, 15:20 and 23:20 UTC. At a run, a line's
train departs when it holds commits its line lacks, no train pull request of that line is open,
and the last one was opened at least 8 hours earlier (or there is none). Its head is pushed as
`train-<YYYYMMDD-HHMM>` or `feature-train-<YYYYMMDD-HHMM>` (UTC), and the Reviewer opens one pull
request from it into its line, titled `chore: merge train <stamp>` or
`chore: feature train <stamp>`. The body opens with `Cut: <sha>`, the train commit it departed
at, then lists the commits and their task keys. The train keeps collecting. Forgejo's train pull
requests carry no label: the role finds its own by their poster and head branch.

- One train pull request per line is open at a time; the next departure of that line waits until
  it has landed.
- Before the stable train departs, every commit on it must be the stable line's: a `feat`,
  `perf`, `refactor` or `chore` other than `chore(deps)` leaves `train` by a revert and is
  cherry-picked onto `feature-train`, both commented on its task.
- A commit that changes an R2 path (the person-only paths of `risk.yml` beside the agents' texts:
  `.github/`, `.forgejo/`, `.husky/`, `.claude/`, `.agents/`, `AGENTS.md`, `CLAUDE.md`) leaves its
  train the same way, for a pull request of its own into its line, titled with the commit's subject,
  whose body opens with `R2: <task key>` and lists its R2 files; a person lands it.
- The feature train departs only while pull requests into `release/0.6` run the checks (its
  `.forgejo/workflows/checks.yml` names `release/**` among its `pull_request` branches); until
  then it only collects.

## Landing

- A train's pull request lands by **fast-forward only**, with its head pinned (Forgejo's
  `fast-forward-only` merge with `head_commit_id`): the line becomes the train's head, each task
  stays one commit on it, and the train's last commit is the one a release candidate names.
- **Into `main`**: while its checks run and none has failed, the Reviewer schedules the
  fast-forward on the current head (`merge_when_checks_succeed` with `head_commit_id`, once per
  head), and Forgejo lands it once every `CI ready (…)` check `main`'s rule requires has passed; if
  it is still open an hour after they passed, the Reviewer lands it itself.
- **Into `release/0.6`**, whose rule requires no check, once every `CI ready (…)` check has passed
  on its head: the Reviewer lands it.
- **A train that still changes an R2 path** is a person's to land: the Reviewer cancels a scheduled
  merge, comments `Waits for a person: land this train` on the pull request, naming the files, and
  lands nothing. The person lands it the same way, with Forgejo's *Fast-forward only* style: a
  squash or a merge commit puts on the line a commit its train lacks.
- **A hold stops a landing, however green.** A hold is a comment that says who holds what until
  when, 72 hours at most (the board's opens `Hold: TALE:` on its `Decide` task), on the board, a
  task, a branch or a pull request. While it stands, nothing it covers is pushed, squashed onto a
  train, merged or tagged; the train role reads the holds first.
- No agent bypasses or disables a check, forces a merge (`force_merge`) or closes a train's pull
  request. A merge Forgejo refuses is never retried: the Reviewer comments Forgejo's answer for a
  person.
- Once it landed, nothing moves: the train already holds what landed. The Reviewer tells each task
  where it landed, closes an issue still open, and wakes the Lead, since a release may be due.

## A red train

A train's pull request is repaired on its train and never rewritten:

- **A real failure:** a fix commit on the train (commitlint-shaped, the fast gate passed), then the
  departure branch fast-forwards to the train. That also brings into the pull request every task
  that reached the train since its cut, once the commits a departure takes out have left; the
  Reviewer says so on the pull request.
- **One task's commit causes it, and the fix is not small:** a revert of that commit on the train,
  then the same fast-forward. The task's branch is restored at that commit (`-2` appended when the
  name is taken), and the task is parked (`Blocked: waits for merge train #<n>`, or
  `waits for feature train #<n>` on the feature line, naming the failing check, its run, the commit
  and the restored branch) until the train has landed; then it goes back to its Coder.
- **A job that also fails on `main`'s latest run of its workflow**, in code the train does not
  touch, is the baseline's flake: both run IDs are recorded and a person is asked to rerun it,
  since Forgejo's API reruns nothing.
- **`main` moved outside the train.** When every new commit on `main` came from an R2 pull request
  of the train role, `train` takes `main` by a merge commit, pushed to `train` and to the open
  departure branch. After any other merge into `main` (a pull request of its own, the Incus
  program's, a person's R2 change), the role stops the stable line with
  `Waits for a person: main moved outside the train` on the train's pull request and on its task
  `Trains: Development`, and moves nothing on that line; no account but the Reviewer may push
  `train`. The line resumes when a person answers on that task (for example, that `train` takes
  `main` by a merge commit); the next run follows the answer.

## The feature line follows `main`

Whenever `main` has moved and no feature-train pull request is open, the Reviewer merges `main`
into `release/0.6`, then `release/0.6` into `feature-train`, in the same run and with the fast gate
after each: every fix reaches the feature line without a rebase. A conflict is resolved keeping
both intents (the feature line's change on top of the fix); one that cannot be resolved is aborted,
nothing is pushed, and the Lead decides (`Needs a decision:`).

When the feature line becomes stable with its release (the hub's Lead proposes it as an issue;
[`.github/RELEASING.md`](../.github/RELEASING.md) says how the release goes), `main` takes the
feature line's commits and `release/0.7` opens as the next feature line. Whether 0.5.x then ends,
or goes on as the backport line `release/0.5` that ops's `release/*` rule names, is not decided
yet. Every text in this repository and in ops that names `release/0.6` changes in that step.

## A pull request of its own

A person's change and an R2 change a person makes do not ride a train:

- Branch from the line the change belongs to, never from whatever branch the clone is on
  (`git switch -c <type>/<kebab-slug> origin/main`, or `origin/release/0.6`, where `origin` is
  `https://git.tale.dev/tale/tale.git`; GitHub's `tale-project/tale` lands nothing), and open the
  pull request into that line. It squash-merges, so its title is itself commitlint-shaped.
- **Into `main`** it lands once every required `CI ready (…)` check has passed on its head and a
  reviewer other than its author has approved that head; a person of `staff` merges it. `main` then
  moves outside the trains, which stops the stable train until a person answers (see
  [A red train](#a-red-train)).
- **Into `release/0.6`** a person squash-merges it once its `CI ready (…)` checks have passed and
  its review approves, while no feature-train pull request is open: that pull request lands by
  fast-forward alone, which a commit on `release/0.6` it lacks would refuse.
- Its own CI runs every suite its paths owe, the heavy ones included, so a red shows on the pull
  request where its author is.
- A pull request into `main` need not be up to date with it (`blockOnOutdatedBranch: false` in its
  rule): never rebase it, merge `main` in or update it just because it reads *behind*. One into
  `release/0.6` must be up to date under the declared rule, and the train role's merges of `main`
  keep moving that line: update it right before it is merged (Forgejo's *Update branch*). Rebase
  only for a real conflict, found with `git merge-tree --write-tree --name-only origin/<its base>
  HEAD`, and never merge past a red or pending check (but see
  [Not yet in force](#not-yet-in-force)).

## Releases

A release tags one validated candidate on `main`: the full SHA of a squash merge or of a train's
last commit, never a commit inside a train. [`.github/RELEASING.md`](../.github/RELEASING.md) says
how and from where. No train role pushes a tag; on Forgejo the declared tag rules let only the
`release` account push `v*.*.*` and `[0-9]*.*.*`.

## Never

- Push to `main`, `release/*`, `train`, `feature-train` or a departure branch, unless this file
  names your account for it.
- Force-push, delete or rewrite any of them, or push a tag.
- Open a pull request for a task the cycle works (the train role's R2 pull requests aside), or
  merge one into a train.
- Close a train's pull request, or merge one with a check red, pending or bypassed (but see
  [Not yet in force](#not-yet-in-force)).
- Name a branch `train`, `feature-train`, `train-*`, `feature-train-*` or `release/*` for anything
  else: those names belong to the trains and the lines.

## Not yet in force

The repository moved to Forgejo on 2026-12-13, and the trains have not run here yet. As read on
2026-12-19 at `main` 63b42ed87, until each item below ends the rule it names does not hold:

- **No branch rule applies.** ops's `config/forgejo.yml` declares the rules above, but
  `repositories.tale.enabled` is still `false`: nothing is protected, no team or agent account is
  granted the repository (so only the organization's owners and the site's administrators can push
  or merge here; anyone else opens a pull request from a fork), and every merge style is open, with
  a merge commit as Forgejo's default. Merge a pull request into `main` by **squash**, never by a
  merge commit.
- **`release/0.6`'s declared merge list must name `staff` beside the Reviewer** before the rule
  applies, as the feature lines of the instance repositories do, or nobody can land a
  person's pull request, an R2 pull request or a held feature train into it.
- **No check runs.** The workflows are not yet ported to `.forgejo/workflows` (pull request #5591).
  Forgejo queues `.github/workflows` instead; none of those runs has started since the move, and
  each ends cancelled, so every pull request shows its checks failed (`Has been cancelled`) and no
  `CI ready (…)` context passes: no train pull request can land, and the feature train cannot
  depart. Until #5591 lands, a person may squash-merge past those cancelled statuses and no other
  red: run the fast gate and the suites your change owes yourself, and say on the pull request what
  you ran.
- **The hub's Development board still names GitHub** (`forge: "GitHub"` in ops's `fleet.yml`), so
  its train role and its Renovate intake work GitHub's `tale-project/tale`, whose `main` has not
  moved since v0.5.113. The board's Forgejo texts are written and wait for the flip; the self-hosted
  Renovate serves no repository yet (ops `deployments/tale/renovate/pr/repositories.yml`).
- **The release lane is GitHub's.** `RELEASING.md`'s dispatches, the release gate
  (`tools/cli/scripts/release-candidate-gate.ts`, which reads pull requests with `gh api` on
  `tale-project/tale`) and `release-tag.yml` run on GitHub, whose `main` holds none of Forgejo's
  pull requests, so no candidate merged here passes the gate yet.
- **The trains here are GitHub-era branches.** `train` (2026-11-14) holds 34 commits whose
  subjects `main` does not carry, `feature-train` (2026-11-15) 26 that `release/0.6` does not, and
  `release/0.6` (2026-11-29) has not taken `main` since 2026-11-16. ops's cut-over guide
  (`docs/guides/tale-cutover.md`, step 6) settles them at the flip: it carries each such branch here
  and its notes say what became of every commit, so that none is left unlanded. Until then the
  train role's first run here would stop the stable line
  (`Waits for a person: main moved outside the train`), merge `main` into `release/0.6` and
  `release/0.6` into `feature-train`, and carry their commits forward.

Until then a change of the stable line reaches `main` through a pull request that a person
squash-merges. A change of the feature line opens its pull request into `release/0.6` and waits
there, unmerged, until a person has settled that line.
