/**
 * The rules that know a workflow or a job by name: the readiness job a pull
 * request waits for, jobs and matrix rows that cannot run on the node, and the few
 * lines of a script that must say something else on Forgejo.
 *
 * Each is anchored on something Tale already holds still (a job id its readiness
 * table lists, a label the pool serves) or on one exact line it says out loud, and
 * says when that anchor is gone, so a workflow edited tomorrow is reported, not
 * carried through wrong.
 */

import { Pair, Scalar, YAMLMap, YAMLSeq, isMap, isScalar, isSeq } from 'yaml';
import type { Document } from 'yaml';

import { replaceText } from './actions';
import {
  SKIPPED,
  learnRemoval,
  type JobResult,
  type PortContext,
  type Rule,
} from './context';
import type { Lane } from './manifest';
import { flowSequence } from './triggers';
import {
  jobIds,
  jobOf,
  jobsOf,
  readWorkflow,
  removeJobs,
  rootOf,
  stepLists,
  stepsOf,
  stringOf,
} from './workflow';

function literal(text: string): Scalar {
  const node = new Scalar(text);
  node.type = Scalar.BLOCK_LITERAL;
  return node;
}

function quoted(text: string): Scalar {
  const node = new Scalar(text);
  node.type = Scalar.QUOTE_SINGLE;
  return node;
}

/** The Bun a readiness job sets up: the one the repository's toolchain action pins. */
export interface BunSetup {
  /** The `uses:` of the toolchain action's `oven-sh/setup-bun` step, its pin comment kept. */
  readonly uses: Scalar;
  /** The default of the toolchain action's `bun-version` input. */
  readonly version: string;
}

/**
 * The Bun a composite action sets up: the pinned `uses:` of its `oven-sh/setup-bun` step
 * and the default of its `bun-version` input. `undefined` when it lacks either.
 */
export function bunSetupOf(action: string, file: string): BunSetup | undefined {
  const root = rootOf(readWorkflow(action, file));
  const inputs = root.get('inputs');
  const input = isMap(inputs) ? inputs.get('bun-version') : undefined;
  const version = isMap(input) ? stringOf(input.get('default')) : undefined;
  const runs = root.get('runs');
  const steps = isMap(runs) ? runs.get('steps') : undefined;
  const step = isSeq(steps)
    ? steps.items.find(
        (item) =>
          isMap(item) &&
          stringOf(item.get('uses'))?.startsWith('oven-sh/setup-bun@'),
      )
    : undefined;
  const uses = isMap(step) ? step.get('uses', true) : undefined;
  if (version === undefined || version === '' || !(uses instanceof Scalar))
    return undefined;
  return { uses, version };
}

/** A verdict is given for a pull request, as on GitHub. */
const READY_CONDITION = "always() && github.event_name == 'pull_request'";

const READY_STEP = 'Evaluate native workflow';

/**
 * `CI ready (X)`: the one check a pull request waits for. It runs after every other job
 * whatever their result and judges them with Tale's own policy (see ready.ts): a
 * checkout of the policy and one command, where GitHub's version needs its API.
 *
 * The command runs with Bun, which the job sets up itself from `bun` (the pin and version
 * of Tale's toolchain action): the lane's machines hold no Bun of their own. Without
 * `bun` the job runs the Bun the runner holds.
 */
export function readyJob(bun: BunSetup | undefined): Rule {
  return (doc, context) => {
    const job = jobOf(doc, 'ci-ready');
    const name = job && stringOf(job.get('name'));
    if (!job || name === undefined || !name.startsWith('CI ready (')) return;
    const checkout = stepsOf(job)?.items.find(
      (step) =>
        isMap(step) &&
        stringOf(step.get('uses'))?.startsWith('actions/checkout@'),
    );
    const pinned = isMap(checkout) ? checkout.get('uses', true) : undefined;
    if (!(pinned instanceof Scalar)) {
      context.report.warnings.push({
        file: context.file,
        at: 'jobs.ci-ready',
        rule: 'ready',
        detail: 'has no pinned checkout to copy: left as it is',
      });
      return;
    }
    const stem = context.file.replace(/\.ya?ml$/, '');
    const verdict = new YAMLMap();
    verdict.set('name', 'Checkout verdict policy');
    verdict.set('uses', pinned.clone());
    const withInputs = new YAMLMap();
    withInputs.set('persist-credentials', false);
    withInputs.set(
      'sparse-checkout',
      literal(
        '/tools/cli/scripts/ci-ready.ts\n/tools/cli/scripts/forgejo-port/ready.ts\n',
      ),
    );
    withInputs.set('sparse-checkout-cone-mode', false);
    verdict.set('with', withInputs);

    const evaluate = new YAMLMap();
    evaluate.set('name', READY_STEP);
    const env = new YAMLMap();
    env.set('CI_WORKFLOW', stem);
    env.set('CI_NEEDS', '${{ toJSON(needs) }}');
    env.set('CI_PORT_REMOVED', '');
    evaluate.set('env', env);
    evaluate.set('run', 'bun tools/cli/scripts/forgejo-port/ready.ts');

    const others = jobIds(doc).filter((id) => id !== 'ci-ready');
    const ready = new YAMLMap();
    ready.set('name', name);
    ready.set('needs', flowSequence(others));
    ready.set('if', READY_CONDITION);
    ready.set('runs-on', job.get('runs-on') ?? 'ubuntu-latest');
    ready.set('timeout-minutes', job.get('timeout-minutes') ?? 3);
    const steps = new YAMLSeq();
    steps.add(verdict);
    if (bun) {
      const setup = new YAMLMap();
      setup.set('name', 'Setup Bun');
      setup.set('uses', bun.uses.clone());
      const withBun = new YAMLMap();
      withBun.set('bun-version', quoted(bun.version));
      setup.set('with', withBun);
      steps.add(setup);
    }
    steps.add(evaluate);
    ready.set('steps', steps);
    jobsOf(doc).set('ci-ready', ready);
    context.report.changes.push({
      file: context.file,
      at: 'jobs.ci-ready',
      rule: 'ready',
      detail: bun
        ? `rewritten: one command judges a pull request's needs with Tale's readiness policy, on the Bun ${bun.version} it sets up`
        : "rewritten: one command judges a pull request's needs with Tale's readiness policy",
    });
  };
}

/**
 * After folding: say which jobs of the GitHub workflow are gone and what each would have
 * reported to a pull request, so the policy, which judges the GitHub workflow's jobs, finds
 * them where it expects them: skipped, or a scope job's success with its outputs.
 */
export const recordRemoved: Rule = (doc, context) => {
  const job = jobOf(doc, 'ci-ready');
  const steps = job && stepsOf(job);
  if (!steps) return;
  const removed: Record<string, JobResult> = {};
  for (const id of [...context.removed.keys()].toSorted())
    removed[id] = context.results.get(id) ?? SKIPPED;
  for (const step of steps.items) {
    if (!isMap(step) || stringOf(step.get('name')) !== READY_STEP) continue;
    const env = step.get('env');
    if (isMap(env))
      env.set(
        'CI_PORT_REMOVED',
        literal(`${JSON.stringify(removed, null, 2)}\n`),
      );
  }
};

/** A job the port leaves out for a reason it can name: the jobs that needed it see it skipped. */
export function dropJobs(jobs: readonly { id: string; why: string }[]): Rule {
  return (doc, context) => {
    for (const { id, why } of jobs) {
      if (!jobOf(doc, id)) continue;
      removeJobs(doc, [id]);
      context.removed.set(id, why);
      learnRemoval(context.knowledge, id);
      context.report.changes.push({
        file: context.file,
        at: `jobs.${id}`,
        rule: 'job-dropped',
        detail: `removed: ${why}`,
      });
    }
  };
}

/**
 * A job whose `runs-on` is a matrix key names its runner in every row. The pool serves
 * the labels it is given, and a job that names any other does not wait for one: the
 * runner falls back to a Docker image and runs it there. So a row whose runner the
 * pool does not have is a row that must not exist.
 */
export function dropForeignRows(labels: readonly string[]): Rule {
  return (doc, context) => {
    for (const id of jobIds(doc)) {
      const job = jobOf(doc, id);
      const runsOn = job && stringOf(job.get('runs-on'));
      const key = runsOn?.match(
        /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/,
      )?.[1];
      const strategy = job?.get('strategy');
      const matrix = isMap(strategy) ? strategy.get('matrix') : undefined;
      const include = isMap(matrix) ? matrix.get('include') : undefined;
      if (key === undefined || !isSeq(include)) continue;
      for (let index = include.items.length - 1; index >= 0; index -= 1) {
        const row = include.items[index];
        const runner = isMap(row) ? stringOf(row.get(key)) : undefined;
        if (runner === undefined || labels.includes(runner)) continue;
        const named = isMap(row)
          ? (stringOf(row.get('platform')) ??
            stringOf(row.get('name')) ??
            runner)
          : runner;
        include.items.splice(index, 1);
        context.report.changes.push({
          file: context.file,
          at: `jobs.${id}.strategy.matrix.include[${index}]`,
          rule: 'matrix-row',
          detail: `removed the \`${named}\` row: the pool has no \`${runner}\` runner`,
        });
      }
    }
  };
}

/**
 * `runs-on: ${{ github.event.pull_request.head.repo.fork && 'L' || vars.NAME || 'F' }}`, or
 * the same without the fork guard: GitHub picks a job's runner from a repository variable
 * and falls back to a hosted label. Forgejo must know the label when the file is generated,
 * and it validates no pull request from a fork (ready.ts), so the job runs on the label the
 * expression falls back to, once the pool serves it. A label it does not serve is left for
 * the validation to report.
 */
const RUNNER_VARIABLE =
  /^\$\{\{\s*(?:github\.event\.pull_request\.head\.repo\.fork\s*&&\s*'([^']+)'\s*\|\|\s*)?vars\.[A-Za-z0-9_]+\s*\|\|\s*'([^']+)'\s*\}\}$/;

export function plainRunner(labels: readonly string[]): Rule {
  return (doc, context) => {
    for (const id of jobIds(doc)) {
      const job = jobOf(doc, id);
      const runsOn = job && stringOf(job.get('runs-on'));
      const match = runsOn?.match(RUNNER_VARIABLE);
      const fork = match?.[1];
      const label = match?.[2];
      if (!job || label === undefined || !labels.includes(label)) continue;
      if (fork !== undefined && !labels.includes(fork)) continue;
      job.set('runs-on', label);
      context.report.changes.push({
        file: context.file,
        at: `jobs.${id}.runs-on`,
        rule: 'runner-variable',
        detail: `\`${runsOn}\` is \`${label}\`: the label must be known when the file is generated`,
      });
    }
  };
}

const LINT_LINKS = 'bun run lint:links';

/**
 * `lint:links` holds a change to the pages it retires by comparing the tree with the commit
 * the change branched from. Under GitHub Actions it takes `HEAD^1`, which is that commit only
 * because GitHub checks a pull request out as a merge commit whose first parent is the base
 * branch. Here a pull request is checked out as its own head, so `HEAD^1` is the previous
 * commit of the pull request: a page retired without a redirect in any earlier commit would
 * never be seen. A pull request's base is the merge base with the branch it targets
 * (`GITHUB_BASE_REF`, main or a release line), which needs the history down to it. A push to
 * main keeps the commit before it, as on GitHub: main's merge base with itself is the pushed
 * commit, and a push compared with itself retires nothing.
 */
export const lintLinksBase: Rule = (doc, context) => {
  if (context.file !== 'checks.yml') return;
  const { file, report } = context;
  for (const { at, steps } of stepLists(doc)) {
    const index = steps.items.findIndex(
      (step) => isMap(step) && stringOf(step.get('run'))?.trim() === LINT_LINKS,
    );
    const lint = steps.items[index];
    if (!isMap(lint)) continue;
    const checkout = steps.items
      .slice(0, index)
      .findLast(
        (step) =>
          isMap(step) &&
          stringOf(step.get('uses'))?.startsWith('actions/checkout@'),
      );
    if (!isMap(checkout)) break;

    const comment =
      ' lint:links compares a pull request with the commit it branched from, the merge base with the\n' +
      ' branch it targets, and a push with the commit before it: a pull request is checked out as its own\n' +
      ' head here, not as a merge commit, so a page one of its earlier commits retired is only seen from\n' +
      ' the whole history.';
    const existing = checkout.get('with');
    const inputs = isMap(existing) ? existing : new YAMLMap();
    if (!isMap(existing)) checkout.set('with', inputs);
    const depth = inputs.items.find(
      (pair) => stringOf(pair.key) === 'fetch-depth',
    );
    const key = isScalar(depth?.key) ? depth.key : new Scalar('fetch-depth');
    key.commentBefore = comment;
    if (depth) depth.value = new Scalar(0);
    else inputs.items.push(new Pair(key, new Scalar(0)));

    lint.set(
      'run',
      literal(
        'if [ "$GITHUB_EVENT_NAME" = pull_request ]; then\n' +
          '  base="$(git merge-base HEAD "origin/$GITHUB_BASE_REF")"\n' +
          'else\n' +
          '  base="$(git rev-parse HEAD^1)"\n' +
          'fi\n' +
          `LINT_LINKS_BASE="$base" ${LINT_LINKS}\n`,
      ),
    );
    report.changes.push({
      file,
      at: `${at}.steps[${index}]`,
      rule: 'lint-links-base',
      detail:
        'compares a pull request with the merge base with the branch it targets: it is checked out as its own head, not as a merge commit',
    });
    return;
  }
  report.warnings.push({
    file,
    at: 'jobs',
    rule: 'anchor',
    detail: `the step \`run: ${LINT_LINKS}\` after a checkout is gone: a retired page may no longer be caught`,
  });
};

/** Run URLs on Forgejo carry the run's number in the repository, not its database id. */
export const runUrls: Rule = (doc, context) => {
  const count = replaceText(
    doc,
    '/actions/runs/${{ github.run_id }}',
    '/actions/runs/${{ github.run_number }}',
  );
  if (count > 0)
    context.report.changes.push({
      file: context.file,
      at: '',
      rule: 'run-url',
      detail: `${count} run URL${count === 1 ? '' : 's'} use github.run_number: Forgejo's URLs count runs per repository`,
    });
};

/** Text a script or a workflow says about where it lives, in the places Forgejo keeps them. */
export function movePaths(
  moves: readonly { from: string; to: string }[],
): Rule {
  return (doc: Document, context: PortContext) => {
    for (const { from, to } of moves) {
      const count = replaceText(doc, from, to);
      if (count > 0)
        context.report.changes.push({
          file: context.file,
          at: '',
          rule: 'path',
          detail: `\`${from}\` is \`${to}\` in ${count} place${count === 1 ? '' : 's'}`,
        });
    }
  };
}

/**
 * The package publisher pushes `dist/*` branches and package tags to the repository it
 * runs in, with the job's token. It names GitHub as the host, and prints the spec a
 * consumer installs from, which is GitHub's whatever the repository is called here.
 */
export const publishRemote: Rule = (doc, context) => {
  if (context.file !== 'publish-packages.yml') return;
  const edits = [
    {
      from: 'https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git',
      to: 'https://x-access-token:${GITHUB_TOKEN}@${GITHUB_SERVER_URL#https://}/${GITHUB_REPOSITORY}.git',
      detail: 'pushes to the Forgejo repository it runs in',
    },
    {
      from: 'github:${GITHUB_REPOSITORY}#',
      to: 'github:tale-project/tale#',
      detail: 'prints the GitHub spec consumers install from: the mirror',
    },
  ];
  for (const edit of edits) {
    if (replaceText(doc, edit.from, edit.to) > 0)
      context.report.changes.push({
        file: context.file,
        at: 'jobs.publish',
        rule: 'publish-remote',
        detail: edit.detail,
      });
    else
      context.report.warnings.push({
        file: context.file,
        at: 'jobs.publish',
        rule: 'anchor',
        detail: `the text \`${edit.from}\` is gone: the publisher would ${edit.detail.replace('pushes', 'push').replace('prints', 'print')} wrongly`,
      });
  }
};

const ON_TAG = "startsWith(github.ref, 'refs/tags/')";

/**
 * The release lane stays on GitHub, but the tags it releases are pushed to Forgejo, so the
 * package snapshots pinned for a release are made where the tag is: Forgejo's refs are what
 * the push mirror makes GitHub's, and it deletes any ref Forgejo does not hold. A tag run
 * does what the dispatch of `release_tag` and `source_sha` does on GitHub: the tooling is
 * main's, the source is the tag's commit.
 */
export const publishOnTag: Rule = (doc, context) => {
  if (context.file !== 'publish-packages.yml') return;
  const { file, report } = context;
  const missing = (at: string, what: string): void => {
    report.warnings.push({
      file,
      at,
      rule: 'anchor',
      detail: `${what} is not as the port expects: a release tag does not pin the package snapshots`,
    });
  };

  const events = rootOf(doc).get('on');
  const push = isMap(events) ? events.get('push') : undefined;
  const job = jobOf(doc, 'publish');
  const steps = job && stepsOf(job);
  const checkout = steps?.items.find(
    (step) =>
      isMap(step) &&
      stringOf(step.get('uses'))?.startsWith('actions/checkout@') &&
      stringOf(step.get('name')) === 'Checkout',
  );
  const resolve = steps?.items.find(
    (step) => isMap(step) && stringOf(step.get('id')) === 'tag',
  );
  const env = isMap(resolve) ? resolve.get('env') : undefined;
  if (
    !isMap(push) ||
    !isMap(checkout) ||
    !isMap(env) ||
    stringOf(env.get('REF')) !== '${{ github.ref }}' ||
    stringOf(env.get('RELEASE_TAG')) !== '${{ inputs.release_tag }}' ||
    stringOf(env.get('SOURCE_SHA')) !== '${{ inputs.source_sha }}'
  ) {
    missing('on.push', 'the publisher');
    return;
  }

  const tagsKey = new Scalar('tags');
  tagsKey.commentBefore = ' A release tag pins the snapshot of its own commit.';
  push.items.push(new Pair(tagsKey, flowSequence(['v*.*.*'])));
  const inputs = checkout.get('with');
  if (isMap(inputs)) inputs.set('ref', `\${{ ${ON_TAG} && 'main' || '' }}`);
  else {
    const added = new YAMLMap();
    added.set('ref', `\${{ ${ON_TAG} && 'main' || '' }}`);
    checkout.set('with', added);
  }
  env.set('REF', `\${{ ${ON_TAG} && 'refs/heads/main' || github.ref }}`);
  env.set(
    'RELEASE_TAG',
    `\${{ inputs.release_tag || ${ON_TAG} && github.ref_name || '' }}`,
  );
  env.set(
    'SOURCE_SHA',
    `\${{ inputs.source_sha || ${ON_TAG} && github.sha || '' }}`,
  );
  report.changes.push({
    file,
    at: 'jobs.publish',
    rule: 'publish-on-tag',
    detail:
      "a release tag pushed to Forgejo pins the package snapshots, from main's tooling and the tag's commit",
  });
};

/**
 * A step that builds with turbo hands the job's token to the web site's release feed,
 * which calls api.github.com with it. The job's token on Forgejo is Forgejo's own: sent
 * to GitHub it is a bad credential, and GitHub answers a bad credential with a refusal
 * where it answers no credential with a rate limit. The feed takes a GitHub token of its
 * own from `secret`. With none (a runner that holds no credential), the build keeps the
 * committed release snapshot (`TALE_RELEASES_SNAPSHOT: committed`, services/web) and calls
 * GitHub not at all: the lane's machines share one address, which GitHub's limit for
 * unsigned calls (60 an hour) would fail at random, a few pages a build. The step's
 * `GITHUB_TOKEN` is emptied, not removed: Forgejo's runner sets it to the job's token in
 * every step's environment, and only the step's own `env` comes after that
 * (forgejo-runner `act/runner/run_context.go` `withGithubEnv`, `act/runner/step.go`
 * `setupEnv`).
 */
export function githubApiToken(secret: string | undefined): Rule {
  return (doc, context) => {
    for (const { at, steps } of stepLists(doc)) {
      for (const [index, step] of steps.items.entries()) {
        if (!isMap(step) || !stringOf(step.get('run'))?.includes('turbo run'))
          continue;
        const env = step.get('env');
        if (
          !isMap(env) ||
          stringOf(env.get('GITHUB_TOKEN')) !== '${{ secrets.GITHUB_TOKEN }}'
        )
          continue;
        if (secret === undefined) {
          // GitHub's comment on the token (it says to hand the feed the job token) sits on
          // the map when the token is its first key, on the key otherwise: this one replaces it.
          const comment =
            " Forgejo's runner puts the job token in every step's GITHUB_TOKEN, and GitHub\n" +
            ' refuses it: emptied here. With no GitHub token on this lane, the web build keeps\n' +
            ' the committed release snapshot and calls api.github.com not at all.';
          const token = env.items.find(
            (pair) => stringOf(pair.key) === 'GITHUB_TOKEN',
          );
          if (token === env.items[0] && env.commentBefore)
            env.commentBefore = comment;
          else if (token && isScalar(token.key))
            token.key.commentBefore = comment;
          env.set('GITHUB_TOKEN', quoted(''));
          env.set('TALE_RELEASES_SNAPSHOT', 'committed');
          context.report.changes.push({
            file: context.file,
            at: `${at}.steps[${index}].env.GITHUB_TOKEN`,
            rule: 'github-api-token',
            detail:
              "a build's release feed calls api.github.com: with no GitHub token to hand it, the build keeps the committed release snapshot, and Forgejo's job token is emptied, not sent to GitHub",
          });
          continue;
        }
        env.set('GITHUB_TOKEN', `\${{ secrets.${secret} }}`);
        context.report.changes.push({
          file: context.file,
          at: `${at}.steps[${index}].env.GITHUB_TOKEN`,
          rule: 'github-api-token',
          detail: `a build's release feed calls api.github.com: it takes \`secrets.${secret}\`, not Forgejo's job token`,
        });
      }
    }
  };
}

/**
 * The heap, in MiB, one `env` map's `NODE_OPTIONS` gives Node: its last
 * `--max-old-space-size`, as Node reads it (V8 takes `_` for `-` in a flag's name, and
 * its value after `=` or a space).
 */
function heapIn(env: unknown): number | undefined {
  const options = isMap(env) ? stringOf(env.get('NODE_OPTIONS')) : undefined;
  const sizes = [
    ...(options ?? '').matchAll(/--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/g),
  ];
  const last = sizes.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
}

/**
 * The largest heap, in MiB, any process of a job gives Node: its `NODE_OPTIONS` at the
 * workflow, at the job and at each step; `undefined` when none sets one.
 */
function heapOf(doc: Document, job: YAMLMap): number | undefined {
  const root = rootOf(doc);
  const steps = stepsOf(job);
  const heaps = [
    heapIn(root.get('env')),
    heapIn(job.get('env')),
    ...(steps
      ? steps.items.map((step) =>
          heapIn(isMap(step) ? step.get('env') : undefined),
        )
      : []),
  ].filter((heap): heap is number => heap !== undefined);
  return heaps.length === 0 ? undefined : Math.max(...heaps);
}

/**
 * The lane's labels in place of GitHub's: a job that runs on a label of `served` (after the
 * rules above made it one plain label, or a matrix key whose rows name one) runs on the lane's
 * standard machine, or on its large one when the heap its `NODE_OPTIONS` set (at the workflow,
 * the job or any of its steps) is more than the standard machine holds. The heap is what the job
 * says it needs, so the rule names no job.
 */
export function laneRunner(lane: Lane, served: readonly string[]): Rule {
  return (doc, context) => {
    for (const id of jobIds(doc)) {
      const job = jobOf(doc, id);
      if (!job) continue;
      const heap = heapOf(doc, job);
      const label =
        heap !== undefined && heap > lane.standardHeapMiB
          ? lane.large
          : lane.standard;
      const why =
        label === lane.large
          ? `its NODE_OPTIONS give Node ${heap} MiB, more than the ${lane.standardHeapMiB} MiB the standard machine holds`
          : 'the standard machine';
      const runsOn = stringOf(job.get('runs-on'));
      if (runsOn !== undefined && served.includes(runsOn)) {
        job.set('runs-on', label);
        context.report.changes.push({
          file: context.file,
          at: `jobs.${id}.runs-on`,
          rule: 'lane-label',
          detail: `\`${runsOn}\` is \`${label}\`: ${why}`,
        });
        continue;
      }
      const key = runsOn?.match(
        /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/,
      )?.[1];
      const strategy = job.get('strategy');
      const matrix = isMap(strategy) ? strategy.get('matrix') : undefined;
      const include = isMap(matrix) ? matrix.get('include') : undefined;
      if (key === undefined || !isSeq(include)) continue;
      for (const [index, row] of include.items.entries()) {
        const runner = isMap(row) ? stringOf(row.get(key)) : undefined;
        if (!isMap(row) || runner === undefined || !served.includes(runner))
          continue;
        row.set(key, label);
        context.report.changes.push({
          file: context.file,
          at: `jobs.${id}.strategy.matrix.include[${index}].${key}`,
          rule: 'lane-label',
          detail: `\`${runner}\` is \`${label}\`: ${why}`,
        });
      }
    }
  };
}

const BROWSER_RUN = /\bturbo run test:browser(?![\w:-])/g;

const BROWSER_COMMENT =
  ' One workspace at a time: Vitest opens a Chromium page per CPU but one in each, and two\n' +
  " workspaces at once outgrow the lane's machine and starve a test that waits for a lazy chunk.";

/**
 * `turbo run test:browser` runs the browser projects of every workspace at once, and Vitest
 * opens one Chromium page per CPU but one in each. GitHub's hosted runner (4 CPUs) holds six
 * pages in 16 GiB; a lane machine of 8 CPUs opens fourteen in 12 GiB, which fills it and
 * starves a test that waits for a lazy chunk to load. Vitest's `--maxWorkers` does not reach
 * its browser pool, so the workspaces run one after the other.
 */
export const browserOneAtATime: Rule = (doc, context) => {
  for (const { at, steps } of stepLists(doc)) {
    for (const [index, step] of steps.items.entries()) {
      const pair = isMap(step)
        ? step.items.find((item) => stringOf(item.key) === 'run')
        : undefined;
      const script = pair?.value;
      if (!pair || !isScalar(script) || typeof script.value !== 'string')
        continue;
      if (script.value.includes('--concurrency')) continue;
      const next = script.value.replace(BROWSER_RUN, '$& --concurrency=1');
      if (next === script.value) continue;
      script.value = next;
      if (isScalar(pair.key)) pair.key.commentBefore = BROWSER_COMMENT;
      context.report.changes.push({
        file: context.file,
        at: `${at}.steps[${index}].run`,
        rule: 'browser-concurrency',
        detail:
          "runs the workspaces' browser tests one after the other: two at once outgrow the lane's machine",
      });
    }
  }
};

const BROWSER_LOCALE_COMMENT =
  ' A lane job starts with no LANG: Chromium then reports `en-US@posix`, which Intl refuses,\n' +
  ' and every page the tests open warns about it.';

/**
 * A lane job starts with no `LANG`, so Chromium reports the locale `en-US@posix`, which `Intl`
 * refuses: every page the browser tests open warns about it, and a test that counts warnings
 * fails. GitHub's hosted runner sets one. The browser run gets `LANG=en_US.UTF-8`.
 */
export const browserLocale: Rule = (doc, context) => {
  for (const { at, steps } of stepLists(doc)) {
    for (const [index, step] of steps.items.entries()) {
      if (!isMap(step)) continue;
      const script = stringOf(step.get('run'));
      if (script === undefined || script.search(BROWSER_RUN) < 0) continue;
      const env = step.get('env');
      if (isMap(env) && env.has('LANG')) continue;
      if (isMap(env)) env.set('LANG', 'en_US.UTF-8');
      else
        step.add(
          new Pair(new Scalar('env'), doc.createNode({ LANG: 'en_US.UTF-8' })),
        );
      const pair = step.items.find((item) => stringOf(item.key) === 'env');
      if (pair && isScalar(pair.key))
        pair.key.commentBefore = BROWSER_LOCALE_COMMENT;
      context.report.changes.push({
        file: context.file,
        at: `${at}.steps[${index}].env`,
        rule: 'browser-locale',
        detail:
          "gives the browser tests a real locale: a lane job has no LANG and Chromium's `en-US@posix` breaks `Intl`",
      });
    }
  }
};

const TYPECHECK_RUN = /turbo run typecheck(?![\w:-])/;
const TYPECHECK_COMMENT =
  " The lane's machine has 12 GiB: the workspaces' compilers, each allowed 8 GiB of heap, run\n" +
  ' two at a time so their peaks do not meet.';

/**
 * The type check runs one `tsc` per workspace, at once by default, and the platform's alone holds
 * about 7 GiB: on the lane's 12 GiB machine the peaks meet and the kernel kills one. The run gets
 * `--concurrency=2`; a command that names a concurrency keeps it.
 */
export const typecheckFewAtOnce: Rule = (doc, context) => {
  for (const { at, steps } of stepLists(doc)) {
    for (const [index, step] of steps.items.entries()) {
      const pair = isMap(step)
        ? step.items.find((item) => stringOf(item.key) === 'run')
        : undefined;
      const script = pair?.value;
      if (!pair || !isScalar(script) || typeof script.value !== 'string')
        continue;
      if (script.value.includes('--concurrency')) continue;
      const next = script.value.replaceAll(
        new RegExp(TYPECHECK_RUN, 'g'),
        '$& --concurrency=2',
      );
      if (next === script.value) continue;
      script.value = next;
      if (isScalar(pair.key)) pair.key.commentBefore = TYPECHECK_COMMENT;
      context.report.changes.push({
        file: context.file,
        at: `${at}.steps[${index}].run`,
        rule: 'typecheck-concurrency',
        detail:
          "runs the workspaces' type checks two at a time: their peaks together outgrow the lane's machine",
      });
    }
  }
};

const BROWSER_RETRY_COMMENT =
  ' A browser test that times out on the lane (a tooltip, an editor still closing) runs again,\n' +
  ' up to twice.';

/**
 * A browser test waits for real rendering, and on the lane's arm64 machine a slower frame now and
 * then fails one that passes on GitHub's runner: a different test each run. The browser run retries
 * a failed test twice; a command that names a retry keeps it.
 */
export const browserRetries: Rule = (doc, context) => {
  for (const { at, steps } of stepLists(doc)) {
    for (const [index, step] of steps.items.entries()) {
      const pair = isMap(step)
        ? step.items.find((item) => stringOf(item.key) === 'run')
        : undefined;
      const script = pair?.value;
      if (!pair || !isScalar(script) || typeof script.value !== 'string')
        continue;
      if (script.value.includes('--retry')) continue;
      const lines = script.value.split('\n');
      const hit = lines.findIndex((line) => line.search(BROWSER_RUN) >= 0);
      if (hit < 0) continue;
      const line = lines[hit] as string;
      lines[hit] = line.includes(' -- ')
        ? `${line} --retry=2`
        : `${line} -- --retry=2`;
      script.value = lines.join('\n');
      if (isScalar(pair.key))
        pair.key.commentBefore = [pair.key.commentBefore, BROWSER_RETRY_COMMENT]
          .filter(Boolean)
          .join('\n');
      context.report.changes.push({
        file: context.file,
        at: `${at}.steps[${index}].run`,
        rule: 'browser-retries',
        detail:
          "runs a failed browser test up to twice more: the lane's machine renders slower and fails one now and then",
      });
    }
  }
};

const SUMMARY_COMMENT =
  ' The summary is for reading: an upload the forge refuses must not fail the check.';

/** The Turbo run summaries are uploaded for reading: a failed upload does not fail the job. */
export const summaryUploadBestEffort: Rule = (doc, context) => {
  for (const { at, steps } of stepLists(doc)) {
    for (const [index, step] of steps.items.entries()) {
      if (!isMap(step) || step.has('continue-on-error')) continue;
      if (!stringOf(step.get('uses'))?.includes('upload-artifact@')) continue;
      const inputs = step.get('with');
      const name = isMap(inputs) ? stringOf(inputs.get('name')) : undefined;
      if (!name?.startsWith('turbo-')) continue;
      const pair = new Pair(new Scalar('continue-on-error'), new Scalar(true));
      (pair.key as Scalar).commentBefore = SUMMARY_COMMENT;
      step.items.splice(
        step.items.findIndex((item) => stringOf(item.key) === 'uses'),
        0,
        pair,
      );
      context.report.changes.push({
        file: context.file,
        at: `${at}.steps[${index}]`,
        rule: 'summary-upload-best-effort',
        detail:
          'keeps a failed upload of the Turbo summary from failing the job',
      });
    }
  }
};

/** A workflow that names its own file in a trigger path names the Forgejo copy. */
export const ownPath: Rule = (doc, context) => {
  const from = `.github/workflows/${context.file}`;
  const count = replaceText(doc, from, `.forgejo/workflows/${context.file}`);
  if (count > 0)
    context.report.changes.push({
      file: context.file,
      at: 'on',
      rule: 'own-path',
      detail: `\`${from}\` is its Forgejo copy in ${count} place${count === 1 ? '' : 's'}`,
    });
};
