/**
 * What the port decides about each file, in one place a reviewer can read.
 *
 * Nothing here lists a job or a step of a workflow that Tale edits every day: a
 * workflow is ported unless it is named below, and what is done to it is found by the
 * rules from what it says. This file names the few files that stay on GitHub or wait,
 * and the facts of the node the port is for.
 */

import type { Registry } from './actions';

export type Plan =
  /** Ported to `.forgejo/workflows`, with whatever its entry adds. */
  | {
      readonly kind: 'port';
      /** Jobs that cannot run on Forgejo even though the workflow can, with why. */
      readonly dropJobs?: readonly {
        readonly id: string;
        readonly why: string;
      }[];
      /** Events that make no sense on Forgejo even though it fires them, with why. */
      readonly dropEvents?: readonly {
        readonly name: string;
        readonly why: string;
      }[];
    }
  /** Stays on GitHub on purpose: the release lane and what only GitHub can serve. */
  | { readonly kind: 'github'; readonly why: string }
  /** Not ported yet: a follow-up with a named reason. */
  | { readonly kind: 'later'; readonly why: string };

/** A change to a workflow that stays on GitHub, made by the cut-over and by nothing before it. */
export interface GithubEdit {
  /** The file under `.github/workflows`. */
  readonly file: string;
  /** The exact text to find, once. */
  readonly find: string;
  readonly replace: string;
  readonly why: string;
}

/**
 * The runners a ported job runs on when they are not the labels a GitHub workflow names: a lane
 * of per-job virtual machines that names its own labels (ops `config/runners.yml`).
 */
export interface Lane {
  /** The label of a job whose Node heap fits the standard machine. */
  readonly standard: string;
  /** The label of a job whose Node heap does not. */
  readonly large: string;
  /**
   * The largest `--max-old-space-size` (MiB) a job's `NODE_OPTIONS` may set and still run on
   * the standard machine: its memory, less what the system, git and the job's other processes take.
   */
  readonly standardHeapMiB: number;
}

export interface Manifest {
  /** The registry CI images are pushed to, and the secret that holds the package token. */
  readonly registry: Registry;
  /**
   * The secret that holds a GitHub token for the calls a build makes to api.github.com (the
   * web site's release feed): the job's own token is Forgejo's and means nothing there. A name
   * may not start with FORGEJO_, GITEA_ or GITHUB_ (models/secret/secret.go). Absent, the
   * build keeps the committed release snapshot and calls api.github.com not at all, with
   * Forgejo's job token emptied (`githubApiToken` in workflow-rules.ts says why).
   */
  readonly githubApiTokenSecret?: string;
  /**
   * GitHub's Linux labels the runners serve: a matrix row that names another is removed, and a
   * job's label taken from a repository variable is its fallback when it is one of these.
   */
  readonly labels: readonly string[];
  /**
   * The lane that runs the ported jobs, when its labels are its own: every label of `labels`
   * is written as the lane's. Without it the files name `labels` themselves, and a `runs-on`
   * outside them does not queue, it falls back to Docker.
   */
  readonly lane?: Lane;
  /** Local composite actions that are generated for Forgejo too. */
  readonly composites: readonly string[];
  /**
   * The composite action whose Bun the readiness jobs set up: the pin of its
   * `oven-sh/setup-bun` step and the default of its `bun-version` input, the Bun every other
   * job of Tale sets up. The lane's machines hold no Bun of their own. Absent, a readiness
   * job runs the Bun the runner holds.
   */
  readonly toolchain?: string;
  /** Files copied beside the workflows, with the text edits Forgejo needs. */
  readonly scripts: readonly {
    readonly from: string;
    readonly to: string;
    readonly edits: readonly {
      readonly find: string;
      readonly replace: string;
    }[];
  }[];
  /** What happens to each file of `.github/workflows`; one that is not named is ported. */
  readonly workflows: Readonly<Record<string, Plan>>;
  /** What GitHub's own copies need once Forgejo is the source. */
  readonly githubEdits: readonly GithubEdit[];
}

const IMAGES_OFF_LANE =
  "it builds the CI images and pushes them to a registry: the runner Macs' lane `ci` holds no credential and publishes nothing (ops `config/runners.yml`), and its machines are arm64 while the images are amd64; it moves with the trusted lane that may push (ops BL-2690, BL-2691)";

const RELEASE_LANE =
  'the release lane stays on GitHub: Ops binds its jobs and its runs, it builds arm64 images, signs the macOS and Windows binaries and creates the GitHub release';

export const MANIFEST: Manifest = {
  registry: { host: 'git.tale.dev', tokenSecret: 'CI_PACKAGES_TOKEN' },
  labels: ['ubuntu-latest', 'ubuntu-24.04'],
  lane: { standard: 'tale-ci', large: 'tale-ci-large', standardHeapMiB: 4096 },
  composites: ['setup-turbo'],
  toolchain: 'setup-turbo',
  scripts: [
    {
      from: '.github/scripts/pull-ci-images.sh',
      to: '.forgejo/scripts/pull-ci-images.sh',
      edits: [
        {
          find: '^ghcr\\.io/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$',
          replace:
            '^(ghcr\\.io|git\\.tale\\.dev)/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$',
        },
      ],
    },
  ],
  githubEdits: [
    {
      file: 'publish-packages.yml',
      find: '  publish:\n    name: Publish ${{ matrix.package }}\n',
      replace:
        "  publish:\n    name: Publish ${{ matrix.package }}\n    # Forgejo publishes the snapshots and the sync carries them to GitHub by fast-forward\n    # alone: a snapshot made here would part GitHub's branch from Forgejo's for good.\n    if: vars.TALE_SOURCE != 'forgejo'\n",
      why: 'the release lane still dispatches this workflow on GitHub, and it must publish nothing once Forgejo is the source',
    },
    {
      file: 'release-tag.yml',
      find: '  tag:\n    name: Tag\n',
      replace:
        "  tag:\n    name: Tag\n    # Release tags are pushed to Forgejo, and the sync creates each tag GitHub lacks and\n    # never moves one: a tag pushed here first would hold another commit for good.\n    if: vars.TALE_SOURCE != 'forgejo'\n",
      why: 'release tags are pushed to Forgejo once it is the source: a tag this workflow pushed to GitHub first would hold another commit there',
    },
  ],
  workflows: {
    'cli.yml': {
      kind: 'port',
      dropEvents: [
        {
          name: 'workflow_dispatch',
          why: 'it builds the binaries of a release tag, to attach them to a GitHub release; releases are made on GitHub',
        },
      ],
      dropJobs: [
        {
          id: 'release',
          why: 'its manual publication uploads to a GitHub release with `gh`; releases are made on GitHub',
        },
      ],
    },
    'docs-screenshots.yml': {
      kind: 'port',
      dropEvents: [
        {
          name: 'push',
          why: 'a push to a `docs-screenshots/` branch proves a change to the workflow on GitHub, which dispatches only a workflow its default branch holds; here a push is one to main and the workflow is dispatched',
        },
      ],
    },
    'build.yml': { kind: 'later', why: IMAGES_OFF_LANE },
    'publish-packages.yml': {
      kind: 'later',
      why: "it pushes the package snapshots' branches and tags to the repository, a publication: the runner Macs' lane `ci` publishes nothing, and it moves with the trusted lane",
    },
    'release.yml': { kind: 'github', why: RELEASE_LANE },
    'release-candidate-source.yml': {
      kind: 'github',
      why: 'a reusable workflow of the candidate dispatch, which only GitHub can send',
    },
    'release-candidate-receipt.yml': {
      kind: 'github',
      why: 'a reusable workflow of the candidate dispatch, which only GitHub can send',
    },
    'release-tag.yml': {
      kind: 'github',
      why: 'it pushes a release tag with a deploy key that a GitHub environment holds, on a repository dispatch only GitHub can send',
    },
    'scorecard.yml': {
      kind: 'github',
      why: "OpenSSF Scorecard publishes to GitHub with GitHub's OIDC identity",
    },
    'load.yml': {
      kind: 'github',
      why: 'a manual load test of the whole stack, which GitHub-hosted runners serve as they are',
    },
    'workspace-upgrade.yml': {
      kind: 'github',
      why: "it upgrades a workspace from the published releases, which it resolves through GitHub's release API and pulls from GHCR",
    },
    'sandbox-incus-e2e.yml': {
      kind: 'later',
      why: 'it builds an Incus node with a ZFS pool on the runner, which needs a runner that is a virtual machine; the pool serves system containers',
    },
    'cli-incus-e2e.yml': {
      kind: 'later',
      why: "it builds an Incus node with a ZFS pool on the runner, as the sandbox's Incus lab does, which needs a runner that is a virtual machine",
    },
    'issue-labeler.yml': {
      kind: 'later',
      why: "it labels issues with github-script and GitHub's REST API; Forgejo's labels API takes ids, not names",
    },
    'cleanup-pr-images.yml': {
      kind: 'later',
      why: "it deletes a closed pull request's image tags through GHCR's API; Forgejo's registry needs its own cleanup (a package cleanup rule of the organization, or the package API with a token)",
    },
  },
};

export function planFor(manifest: Manifest, file: string): Plan {
  return manifest.workflows[file] ?? { kind: 'port' };
}
