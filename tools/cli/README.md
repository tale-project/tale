# Tale CLI

The `tale` command installs and operates Tale instances, applies reviewed platform
configuration and releases automation packs from client-owned repositories. Use
the [CLI reference](../../docs/en/self-hosted/install/cli-install.md) for complete
options and deployment specifications.

This README includes commands in the current source code. Published v0.5.70 lacks
`tale doctor` and `tale dev --stop`; check `tale --help` and `tale dev --help` before
using them.

## Choose your task

| Task | Start here |
| --- | --- |
| Check the machine before installing an instance | `tale doctor` when listed by `tale --help`; otherwise `docker info` and `docker compose version`. |
| Try Tale locally | [Quickstart](../../docs/en/self-hosted/install/quickstart.md): `tale init`, then `tale dev`. |
| Deploy a workspace | `tale deploy`; use `tale status` to inspect the result. |
| Upgrade an existing workspace | [Upgrades](../../docs/en/self-hosted/operate/upgrades.md): `tale update`, then `tale deploy`. |
| Deploy exact reviewed sources | `tale deploy prepare`, `verify-bundle`, then `deploy --bundle`. |
| Change native organization settings | `tale config validate`, `plan`, `apply`, then `read`. |
| Release an automation pack | [Configuration releases](../../docs/en/self-hosted/configuration/config-releases.md). |
| Recover stored state | [Backups and restore](../../docs/en/self-hosted/operate/backups-and-restore.md). |
| Run an organization's sandboxes on this machine | [Sandbox devices](../../docs/en/platform/admin/sandbox-devices.md): the command from **Settings > Sandboxes > Add device**. |

## Install and inspect

Install the published binary on macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/tale-project/tale/main/scripts/install-cli.sh | bash
```

For Windows and pinned versions, follow the
[installation guide](../../docs/en/self-hosted/install/cli-install.md). Confirm the
installed version and available commands before using a runbook:

```bash
tale --version
tale --help
tale deploy --help
tale config --help
```

The workspace instance commands align to the version recorded by `tale.json`.
Managed bundle and configuration commands use an independently pinned CLI revision
and explicit inputs. Do not assume that updating your workstation binary upgrades
running containers.

## Start and stop a local instance

The release binary needs no Bun installation or repository checkout. Have Docker
with Compose ready, then create the project in the directory where you want to
keep its configuration:

```bash
tale init my-project
cd my-project
tale dev
```

Open the printed URL, create the owner account and organization, then connect a
credential under **Settings > AI providers**. Verify a finished reply with
[Send your first message](../../docs/en/get-started/quickstart.md).

`Ctrl-C` stops the foreground run. Run `tale dev` from the same directory to
resume. If `tale dev --help` lists `--stop`, you can start in the background with
`tale dev --detach` and stop with `tale dev --stop`, preserving the data. Otherwise,
keep the foreground run. The production deployment uses separate data volumes and
does not import the local instance's data.

When available, `doctor` checks Docker, the Docker Engine version (24.0 or later), Compose, daemon architecture and local port availability
without installing dependencies or changing files. Use `tale doctor --port 8443`
when selecting another HTTPS port, or `tale doctor --json` for structured output.
Its warnings include limitations such as ARM64 emulation; a successful check is
not evidence that image pulls or model requests will succeed. Remote Docker
contexts skip local port checks.
In a workspace that declares the Incus runtime, `doctor` checks the Incus
credentials, the Incus API and the instances Incus stopped after repeated
crashes instead, and `tale dev` refuses: it runs on Docker only.
`tale doctor --offline` makes no network call.

## Operate a workspace

Run these commands from the initialized project directory:

```bash
tale status
tale logs platform --tail 100
tale deploy --dry-run
tale backup
```

`status` and `logs` inspect the deployment. `deploy --dry-run` previews the change
and exits `3` when its preflight would block a real deploy;
`backup` creates a snapshot. A backup is only useful when you have tested restoring
it with the corresponding platform version and encryption secrets.

`tale update` changes the CLI and project files, staying in the current `x.y` line
unless you select another version. It installs a download only when its SHA-256 is
the one the release's `tale_checksums.txt` lists. `tale deploy` rolls application containers;
`--stop` also permits stop-gated updates with downtime. Blue-green rollout does not
make every operation downtime-free.

`tale rollback` is limited to a recorded compatible patch version. Recovery across
minor or major migrations uses a snapshot and its matching version; see the
[upgrade guide](../../docs/en/self-hosted/operate/upgrades.md) before crossing a
release line. After the automation writer-protocol cutover, deploy and rollback
also require a compatible, source-identified image and a readable installed
protocol floor. Already-created protocol-2 backend images raise that floor even
before their migration commits. The CLI rereads it after slow preparation;
concurrent manual or older-CLI mutation is outside its deployment lock.
An older CLI cannot enforce this guard; a snapshot cannot undo
external effects. Repair forward with a compatible runtime. Tag deployments with
an external `DATABASE_URL` or a custom application database are refused until a
separately verified database readback path is available. The 0.5 cutover requires
a fresh deployment from earlier lines.

Commands such as `reset`, `restore`, `--override` and `--override-all` change or
replace state. Read their reference and preview what is available before using
confirmation-bypass flags. They are not routine fixes for an unexplained failure.

`tale stop` stops the whole environment gracefully in three groups (the edge, the
traffic switch and both colours; the sandbox services; the data services), and
`tale start` starts it again the other way round, each group healthy before the
next. Both take `--dry-run`. Run `tale stop` before a host that runs other projects
beside Tale shuts down.

### Move snapshots between hosts and runtimes

```bash
tale backup export <snapshot-id> --to snapshot.tar   # one file: manifest + tar.gz archives
tale backup import snapshot.tar                       # checked by sha256 on arrival
tale restore <snapshot-id> --stop
```

`export` and `import` work on Docker and Incus alike, in the same archive format, and
never overwrite a file or a snapshot ID that exists. See
[Backups and restore](../../docs/en/self-hosted/operate/backups-and-restore.md#export-import).

### Run a workspace on Incus (experimental)

A workspace whose `tale.json` declares `runtime.engine` `incus` (`tale init --runtime
incus --incus-…`) deploys as Incus instances with the same commands:

```sh
sudo tale incus bootstrap          # once, over the admin socket: project, bridge, certificates in .tale/
tale incus check                   # the node read back with the restricted certificate
tale --json deploy --plan-only > plan.json
tale deploy --plan plan.json       # converge volumes, infrastructure, stateful tier, then flip colours
tale status                        # replicas, switch admission, an unfinished flip or restore
```

Upgrades flip colours behind a traffic switch that admits a replica by its admission
probe and is never reloaded; `--stop` also replaces `db`, `object-store`, `proxy`,
the resolvers and the switch. `tale logs` reads a running service only with
`--consume`, because a read takes the lines it shows.

Snapshots are native Incus volume snapshots:

- `tale backup --archive` also writes a `tar.gz` archive of each volume into
  `backups` (Docker always does).
- `tale restore <id> --stop` sets each volume aside (`<volume>.pre-restore-<ts>`)
  and copies the snapshot into a fresh one, after checking that the pool's free
  space and the project's disk quota fit the copies plus 10% (the volume set
  aside keeps the old data, so a restore needs about twice the space). An
  interrupted restore blocks
  `deploy`, `start`, `rollback` and `runtime migrate` until `tale restore --resume`
  finishes it or `tale restore --abort` puts every volume back.
- `tale backup prune` lists the volumes restores set aside and deletes, after
  asking, those no listed snapshot lives on (`--dry-run`, `--yes`).
- `tale reset --all` and `tale uninstall --purge` archive the newest snapshot into
  `backups` first and refuse if that fails, unless `--discard-snapshots` accepts
  losing the native snapshots.

`tale runtime migrate --to incus` moves a running Docker workspace to the Incus
runtime `runtime.next` declares, at the same version and with the same `.env`; it
resumes after an interruption, `--to docker` rolls back to the stopped Docker
stack, and `--finish` removes that stack. See
[Run Tale on Incus](../../docs/en/self-hosted/install/incus.md#migrate).

## Deploy a reviewed bundle

Managed deployments select full source commits, a target, credentials and a pinned
CLI revision. Preparation verifies source and image provenance; application keeps
persistent deployment receipts and verifies native state.

The `--spec` file is JSON, or the same declaration as YAML when its name ends in
`.yml` or `.yaml` (the `configurationSource` file it points at follows the same rule).
YAML is read as version 1.2 and refused, in fixed words that quote nothing, when it
repeats a key, uses an alias, holds a second document or does not parse; a declaration
means exactly the same either way. The deployment observation hashes the file as
written, so it reports a different `specSha256` for the YAML spelling of one spec.

Preparation checks configurations before it pulls runtime images. It refuses a
pack that declares fields this CLI does not know and names those fields, so pin a
CLI at least as new as the Tale your packs target.

Git acquisition failures identify the runtime or configuration source, the Git
stage and its exit status when available. The fixed failure hint distinguishes
disk space, name resolution, timeout and output-limit failures; `unknown` retains
no unrecognized Git text. Hints narrow the investigation without proving a cause.
Check the preparation runner at the reported stage before retrying. A source is
fetched as one shallow commit plus only the tags that point at it (the `tags`
stage lists them), never every tag's tree. The Tale runtime is read only as Git
objects, so it is fetched without file contents and never checked out: the
`files` stage then fetches the few files prepare reads (`compose.yml`, the proxy
`Caddyfile` and the automation protocol declaration), well under a MiB in all. A
configuration source is fetched and checked out in full. Each transfer has a
30-minute deadline for a runner on a slow uplink, and Git aborts one that stays
under 1 KiB/s for two minutes; every other Git command has a five-minute deadline.
Each has a 1 MiB combined output limit; diagnostics omit repository URLs, local
paths, credentials and raw Git output.

```bash
tale deploy prepare --spec "$TALE_DEPLOY_SPEC" --output "$TALE_DEPLOY_BUNDLE" --json
tale deploy verify-bundle --bundle "$TALE_DEPLOY_BUNDLE" --cli-ref "$TALE_CLI_COMMIT" --json
tale deploy --bundle "$TALE_DEPLOY_BUNDLE" --cli-ref "$TALE_CLI_COMMIT" --dry-run --json
```

After review, applying the same bundle with `--yes` authorizes the deployment.
Prepare and apply managed bundles on Linux with a matching architecture; managed
bundle commands require POSIX custody checks and are unavailable on Windows.
Retain the bundle, source pins and receipts together. Serialize competing
deployments externally: a local lock does not coordinate separate hosts.

The protocol-1 to protocol-2 automation upgrade uses a bounded admission barrier
for the bundled database and the verified `b4931db4` legacy runtime. It requires
the complete legacy migration inventory in one validated `public` or `tale`
ledger and zero unfinished automation runs across every organization. A second
or malformed ledger refuses admission. A held database lock blocks new legacy admissions and
claims while the CLI gracefully stops every recorded backend API and worker
container. The CLI observes those exact containers exited before releasing the
lock; the new images install their protocol fence before serving requests or
starting workers. Busy or unsupported sources and database layouts refuse the
upgrade before any backend stop. Fresh installations and compatible later
deployments do not need the legacy barrier.

A workspace deployment (`tale deploy`, blue/green) runs the same barrier itself
when its admitted image is protocol 2 and its database is not: with custody of
the deployment's own and both colour projects, where its backend writers run.
Everything that can refuse is read first, without the lock and before the deploy
changes anything: the v0.5.77 backend source and restart policy, the ledger, an
empty census across every organization, a workspace that records its live
colour, no `--stop` or `--services`, and, when new writers already exist, the
recorded handoff (a verify-only barrier call that never locks or stops). Each
refusal names the next step (`tale update -v 0.5.77` for an older workspace).
Right before the new colour starts, the held census stops the old writers and
records them in `.tale/automation-cutover.json`. A rerun resumes: while the new
colour runs (it installs `0163` before it serves or works), it verifies the
recorded handoff; otherwise, with no new colour or one that stopped before it
finished, it takes a fresh held census over the old writers, over v0.5.77's
ledger or one a first boot cut before `0163` continued (the interrupt removes
that colour and migrations commit per file). A reboot or a snapshot restored in
place is therefore counted again, never waved through. `tale rollback` never crosses the cutover and refuses while such a
partly upgraded ledger exists. `scripts/workspace-upgrade-check.ts` (the
**Workspace upgrade** workflow, nightly) upgrades a real v0.5.77 workspace and
one on the previous release with the CLI built from `main`.

If the lock connection drops, a stop times out, or identities change, the CLI
leaves the runtime pending and starts no new containers. Keep the bundle and
`.tale/automation-cutover.json` receipt, then retry the same managed deployment.
Before another legacy handoff, the retry verifies the recorded identities and
takes a fresh locked census. If Compose already created some target containers,
it can resume only with every retained old writer still exactly stopped, each
replacement on the prepared target image, complete backend roles and the same
database incarnation. Unknown identities or missing roles require reconciliation
of the pending deployment. Elapsed time never authorizes a retry. The CLI does not
force-kill or automatically restart old writers. Do not run an older CLI or
manually restart containers during this transition. Terminal legacy runs may
still have historical external effects; this barrier does not claim those
effects have retired or cancel independent project agents.

After a completed rollout, `tale --json deploy accept --bundle
"$TALE_DEPLOY_BUNDLE" --cli-ref "$TALE_CLI_COMMIT" --deployment-ref "$DEPLOYMENT_COMMIT"
--expected-version "$TALE_RELEASE_VERSION"` collects current read-only acceptance.
It verifies the exact Ready receipt, runtime image custody and OCI release labels,
complete SQL/TypeScript migration inventories, and both frontend/API serving
processes. The canonical HTTPS health responses must carry the same fresh public
process identities as the captured local containers, including a final reread;
another installation at the same version is refused. Legacy servers without that
identity contract cannot supply acceptance. No application/configuration state is
written. The existing lock and an owned temporary bundle copy preserve custody.
For a private origin unreachable from the deployment host, pass
`--origin-container "$TALE_GATEWAY_CONTAINER_ID"` with the full ID of its running
local gateway. The CLI requires exactly one container network with an IPv4
address and keeps that container, image, start time, restart count and network
identity stable through acceptance. It connects through that address while
preserving the canonical HTTPS hostname, certificate verification and both
serving-process checks. This observes the local private gateway; it does not
prove remote staff membership or public DNS reachability. Without this option,
acceptance uses the origin's normal DNS route. Captured-route receipts include
`serving.originRoute` with the container ID, network ID and address.

External observations share a 120-second elapsed budget; the bundle's existing
2 GiB/256 MiB-per-file limits bound preparation resources, but filesystem waits
and cleanup do not have a cancellable whole-command deadline. Use an external
process supervisor when a total deadline is required. A receipt is point-in-time
correlation, not authentication or a guarantee of later routing. `sourceTag` is
image-reference metadata; OCI labels and frontend health establish the version.

`tale --json deploy observe --spec <file> --cli-ref <sha> --deployment-ref <sha>
--machine-id-sha256 <digest>` reads an existing admitted host and retained native
configuration without preparing a bundle or compiling preserved packs. Private stdin
is `{"environment":{"UPPERCASE_ENV_NAME":"value"}}`: an explicit map only, at most
64 KiB, 128 keys and 8192 bytes per value. It uses the pinned compiled CLI and local
Docker socket, existing account/organization custody and credentials, bounded SQL
and GET verification, temporary root-owned tooling and temporary authentication.
It performs no provisioning, configuration apply, migration, restart, prune or
cutover-lock acquisition. Complete reports have `ok:true` and `data.complete:true`;
missing retained custody or owned-skill ownership preserves partial host/database
facts with `ok:false`, `data.complete:false` and exit `3`. Identity drift and unsafe
custody refuse. Refusal summaries identify a bounded, source-authored verification
phase without returning private input, paths, command output or native responses;
they identify where verification stopped, not the underlying host cause. Cleanup
refusals take precedence. Retain partial reports for investigation; neither result is Ready
acceptance or authorization for a rollout. An external supervisor must also bound
filesystem waits. The public CLI guide documents the full input and result contract.

`tale deploy smoke --url <url>` checks any running deployment through its public
URL as a browser would, without credentials or writes: health and version,
readiness, the app shell, an anonymous session, and the `/events` and `/api/app`
session gates. `--full` also signs in as `TALE_SMOKE_EMAIL`/`TALE_SMOKE_PASSWORD`
and creates, observes (live update) and deletes a task (archives it, when the
account may not delete tasks); `--chat` adds one model
turn. `--json` reports every check; exit `5` means a check failed.

Managed runtime error reporting defaults `SENTRY_ENVIRONMENT` to the deployment's
retained `name`. To use a canonical reporting label, declare
`"environment": { "SENTRY_ENVIRONMENT": { "env": "TALE_REPORTING_ENVIRONMENT" } }`
and supply that variable at the destination, for example `example-pr`. The label
must start with a lowercase letter or digit and contain 1–64 lowercase letters,
digits or hyphens. Browser, backend and sandbox events use it; deployment identity,
Compose ownership, state paths and stored credentials keep their existing values.

The managed proxy blocks public account and organization creation. It also serves
`GET /api/app/organizations/capabilities` with `canCreate: false`, so the app hides
organization creation and directs users to the operator. Existing deployments need
a newly prepared and applied runtime bundle to gain this capability response;
updating the platform image alone does not change their retained proxy policy.

### Apply instruction and workflow changes without a rollout

After a full deployment using a CLI and platform revision that support managed
instruction and automation resources, prepare a new reviewed bundle and apply it
with `tale deploy --bundle "$TALE_DEPLOY_BUNDLE" --configuration-only --yes --json`.
Add `--dry-run` first to verify the runtime prerequisites without applying changes.
This mode changes managed resources only: instructions, agent tools and models,
review contexts, automations and project dispatch.

This mode requires a completed deployment receipt that records its exact runtime
and identity basis, the same healthy running containers and images, and no pending
runtime rollout. Only native `configuration` may change; changing identity, runtime,
pack sources or other deployment inputs requires a full deployment. An older receipt
without this capability proof must first complete one normal deployment with the
updated CLI. A refusal never falls back to a full deployment automatically.

After a successful bundle takeover, remove `supersedesPendingBundle` and prepare
again before using this mode. Removing that transient recovery declaration does
not change the stable runtime and identity basis. A legacy Ready receipt whose
basis included the declaration is accepted only when its recorded final
`supersededBundles` entry reconstructs that exact hash with all other protected
inputs unchanged. Missing or mismatched history still refuses the apply. Keep
the historical Ready receipt and recovery snapshot intact; no receipt editing or
extra rollout is needed solely to remove the declaration when a legacy receipt
retains that history. A legacy receipt without it needs one normal deployment.
A pending rollout or any remaining `supersedesPendingBundle` declaration
remains ineligible.

The CLI reuses its existing deployment lock, private native provisioning session,
configuration plan, journal and readback. It changes only managed instruction and
automation resources; every declared branding, governance, provider, embedding or
instance setting must already be unchanged. A retained pending plan that changed
one of those resources must finish through the full lane, including when its write
landed before the reply was lost. Existing operator and organization IDs are checked;
this mode does not bootstrap accounts or reconcile clients or SSO.

The apply takes no snapshot, pauses no containers and performs no Compose rollout
or restart. It preserves `deployment-ready.json` and writes a separate
`configuration-ready.json` only after native readback and a second runtime identity
check. A failed apply retains the native journal for exact-plan recovery. Its receipt
proves the configuration phase, not a new full runtime deployment.

### Name managed containers

Use `runtime.containerPrefix`, for example `north-desk-prod`, to give every managed
service a visible `<prefix>-<service>` name. The prefix is a lowercase hyphenated
slug of at most 40 characters. Service DNS names keep their existing meaning.

Changing or removing the prefix recreates containers and can briefly interrupt
service. Keep `name`, `composeProject` and `stateDirectory` unchanged to retain the
existing deployment, volumes, credentials and recovery records. Prepare and preview
a new bundle; after an interrupted apply, retry the exact pending bundle.

Omit the option to use source container names. Continue to run one complete managed
runtime per Docker daemon: naming does not allocate separate ports, sandbox networks
or host workspaces. The [container-naming guide](../../docs/en/self-hosted/install/cli-install.md#choose-container-names)
explains validation, identity and the transition back to source names.

Client content belongs in its own repository under `tale/`. The shared CLI owns
compilation, validation, deployment and readback; it does not contain client
business rules. Ignore `.tale/`, which holds local coordination state.

### Change a managed deployment hostname

Set the deployment’s new `origin` and declare
`identity.migrateOriginFrom: "https://old.example.org"` with the exact previous
HTTPS origin. The two origins must differ. Keep `bootstrap: "fresh"`, the same
account and organization, and the same managed client keys: this reuses a completed
managed identity, rather than creating a replacement account or rotating secrets.

The CLI authenticates the retained account and verifies the managed clients before
updating their origin bindings. Required recovery records are:

- The completed bootstrap journal.
- The completed email-attestation journal, if `emailVerification` is declared.
- Completed journals for each declared managed client.
- A ready native configuration receipt, if native configuration is declared.

Missing, pending or unrelated identity/client journals stop migration. Completed
journals at either reviewed origin allow a retry to finish an interrupted change.
Native configuration keeps the same organization ID and slug and checks every
resource through its normal plan and readback flow. An interrupted configuration
write at the new origin resumes the exact pending plan; a pending receipt at the
old origin blocks migration.

After a ready receipt, remove `migrateOriginFrom` from subsequent deployment
specifications and export consumer configuration for the new issuer. To reverse a
completed migration, explicitly swap the two origins and repeat the reviewed
bundle deployment. This operation updates retained origin bindings; it does not
move a database or replace the retained identity. See
[managed origin migration](../../docs/en/self-hosted/install/cli-install.md#managed-origin-migration)
for the complete specification and credential-export procedure.

### Rename the deploy operator's address

A managed deployment signs in as its `identity` operator on every run. To give
that account a machine address, set `identity.email` to the new address and
declare `identity.migrateEmailFrom` with the exact previous one. Keep
`bootstrap: "fresh"` and the account's password. The user ID stays, and with it
the managed clients, operator-owned skills, API keys and retained journals.

The CLI reads the retained account's current address inside the backend, signs in
with it and proves the retained user ID. It journals the change, renames the
account through the native adapter, guarded by the previous address, ends every
session the account holds and signs in again with the new address. A declared
email attestation then verifies the new address. A replay after an interruption
completes the journals without a second rename. Another account holding the new
address, a retained account holding neither, or a single sign-on link on the
operator account stops the deployment first. See
[operator address migration](../../docs/en/self-hosted/install/cli-install.md#managed-operator-address-migration).

### Declare a break-glass administrator

`identity.breakGlass: { "email": …, "passwordHash": { "env": … } }` keeps one
administrator for when the deploy operator is unavailable. Only a Better Auth hash
reaches the deployment; `tale auth hash-password` prints one from stdin or a hidden
prompt and refuses a password that fails the platform's default policy. Every
deployment creates the account, binding its ID in a retained journal as soon as
it exists, or sets the bound account back to exactly the declared credential,
ending its sessions whenever that changes (also when finishing an interrupted
run). An account at the address that the deployment did not create is refused.
The account becomes an `admin` of the managed organization through the native
member endpoints, never touching an `owner`. The deployment never signs in as
this account and records no password-change time, so an organization rotation
policy may ask it for a new password that the next deployment sets back.

A managed deployment signs in with the operator's password alone. Under an
enforced `two_factor_policy`, keep the operator on a passkey and never an
authenticator app: the CLI stops at a TOTP challenge or at an enrolment wall after
the grace period, and names which one it met.

### Sign people in through an OpenID Connect provider

Beside the Entra fields, `identity.oidc` declares a generic OpenID Connect
connection: `issuer` (HTTPS, a literal or an environment reference), `clientId` and
`clientSecret` (environment references, so a bundle carries names and never values),
and optionally `displayName`, `scopes`, `pkce`, `claimMappings` (`email`, `name`,
`groups`) and `trustEmail`. `trustEmail` marks the mapped email claim as verified and
needs `claimMappings.email`; the backend refuses a sign-in that lacks a mapped email
claim instead of falling back to `email`. A declaration without the block behaves as
before.

Declare both blocks when one declaration serves hosts with different providers: every
reference of both must then be `optional`, and the destination's environment selects
the block whose credentials resolve. Both resolving, neither resolving or one
resolving only in part refuses the deployment before anything changes. A declaration
that names `identity.oidc` also reads the stored connection first, replaces the
managed Entra or OpenID Connect one by the other, removes either when `ssoEnabled` is
`false`, and stops on any other connection. See
[sign people in through an OpenID Connect provider](../../docs/en/self-hosted/install/cli-install.md#managed-oidc-sign-in).

### Serve additional origins

Declare top-level `additionalOrigins` for the other HTTPS origins the same instance
answers on: 1 to 16 distinct bare origins on the default port, or environment
references that preparation resolves. None may repeat `origin`; one may equal
`identity.migrateOriginFrom` to keep a previous hostname answering during a move.
With `tlsMode: "letsencrypt"`, local hostnames and IP addresses are refused.

The CLI writes the list to the managed `ADDITIONAL_SITE_URLS` runtime variable and
refuses it as an `environment` entry; removing the declaration and applying again
removes the variable. Native identity, client journals, the OIDC issuer, passkeys
and email links stay on `origin`. Preparation refuses a Tale revision whose proxy
cannot trust an external TLS terminator (`Runtime does not serve additional
origins`). The [additional-origins guide](../../docs/en/self-hosted/install/cli-install.md#managed-additional-origins)
covers forwarding, `TRUSTED_PROXIES` and callback registration.

### Name who may create organizations

A managed deployment refuses organization creation at its proxy for everyone.
Declare `organizations.creators` — 1 to 64 distinct sign-in addresses, literal or
environment references that preparation resolves — and the CLI writes them to the
managed `TALE_ORGANIZATION_CREATORS` runtime variable, drops the proxy refusal and
leaves the backend to judge each caller: listed addresses may create, everyone
else gets `403 ORGANIZATION_CREATION_FORBIDDEN`, and the app shows **Create
organization** only to them. The managed organization is created during bootstrap,
and a deployment's first organization is always allowed. Removing the declaration
restores the refusal and removes the variable; an `environment` entry cannot set
it. See the [organization-creators guide](../../docs/en/self-hosted/install/cli-install.md#managed-organization-creators).

### Run the sandbox on an Incus node

Declare `sandbox` with `backend: "incus"`, an `address` and an `egressProxy` (each a
unicast IPv4 address or `http://<IPv4>:<port>`, or an environment reference that
preparation resolves) to run the sandbox spawner against an Incus node. The prepared
runtime then mounts no Docker socket and no session directory on the spawner, only
the three PEM files of `<stateDirectory>/sandbox-incus/` (`client.crt`, `client.key`,
`server.crt`) read-only at `/run/secrets/incus`, publishes the backend API and the
model gateway on `address` (ports 3005 and 8080), and sets the backend, the image
alias and source, the three paths and the egress proxy itself. An `environment` entry
cannot name those variables. The apply checks the files' metadata, never their
content, before it touches Docker, and switching a running deployment between the
Docker and the Incus backend first drains the outgoing spawner and refuses while it
holds sessions; a refused switch leaves its bundle pending, so only that bundle
applies again. Without `sandbox` the only change is that every apply removes the
Incus variables an earlier declaration left in the managed `.env` file, unless the
`environment` declares them. See the
[Incus sandbox guide](../../docs/en/self-hosted/install/cli-install.md#managed-incus-sandbox).

When the whole stack runs on Incus, `runtime.incus.sandboxHosts` declares the
Incus hosts for the spawner (one to 64, each with its own `egressProxy` and `dns`
on its own sandbox network): the compiled spawner then gets
`SANDBOX_INCUS_ENDPOINTS` in place of `SANDBOX_INCUS_ENDPOINT` and the three
certificate paths, each host's three files from `sandbox-incus/<name>/`, and a
`sandbox-state` data volume at `/var/lib/tale-sandbox/incus` for its record of the
host each session lives on. A stack that ran without the list takes it on a later
deploy: the volume starts empty and the spawner rebuilds its record from every
host's listing. It takes it only with an entry of the one host's endpoint and
project (`project` defaults to `SANDBOX_INCUS_PROJECT`), which the CLI reads off the
running spawner and keeps in the Incus journal: without one, the deploy (plan
included) is refused before anything changes, naming that host; no flag overrides
it, and `tale reset --all` leaves those sessions on purpose. Without the list the spawner drives the one host, as before. A stack down to one host keeps the list of one; dropping the list while
the `sandbox-state` volume is kept is refused unless `tale deploy
--clear-sandbox-placement` deletes the record (once the spawner no longer mounts
it).

### Run the whole stack on Incus (experimental)

With `runtime.engine` `incus` and a `runtime.incus` block, a managed deployment
runs every service as an Incus instance in one restricted project, and its sessions
in a project beside it (`sandbox` is then `{ "backend": "incus" }`). Preparation
reads the images from their registries and needs no Docker. The node is described
and made ready with `tale incus`:

```sh
tale incus contract --spec spec.json --compose bundle/runtime/compose.yml   # the node contract, as JSON
sudo tale incus bootstrap --spec spec.json --compose bundle/runtime/compose.yml   # a single host, over the admin socket
tale incus check --spec spec.json --compose bundle/runtime/compose.yml      # read back with the restricted certificate
tale --json deploy --bundle bundle --cli-ref <sha> --plan-only > plan.json
tale --yes deploy --bundle bundle --cli-ref <sha> --plan plan.json
```

In a workspace, `tale incus` reads `tale.json` (`--workspace <dir>` names another
one) instead of `--spec`/`--compose`. `bootstrap --remove` takes away
what bootstrap made; `check --no-probes` runs no helper and refuses. `--plan-only`
prints the plan and changes nothing, `--plan` applies a reviewed plan only while the
node still needs exactly it, and `--stop` accepts the downtime a plan names. See
[Run Tale on Incus](../../docs/en/self-hosted/install/incus.md).

## Apply native configuration

`config validate`, `plan`, `apply` and `read` use the same native configuration
engine as managed deployments. Supported declarations include branding, governance,
providers, environment credential metadata, embeddings, deployment settings, project
and agent instructions, agent tool grants, standing-task descriptions and native automation definitions,
deployments and schedules.

Review the saved plan before applying it with `--plan`, `--receipt` and `--yes`.
The plan binds the destination, declaration and prior native state. Concurrent
changes are rejected; a partially applied operation can retain earlier writes and
a pending receipt. Follow the receipt’s recovery state rather than issuing an
unrelated overwrite.

If the retained plan can no longer complete, review a replacement declaration and
fresh plan with the same target and resource identities. Apply with the original
receipt and `--supersedes-pending-plan <sha256>`, using the hash of the retained
plan’s canonical JSON. The receipt preserves the previous plan and verified writes
under `superseded`; unrelated native edits block replacement before mutation.

Managed deployments use `supersedesPendingConfigurationPlan` for that same hash.
`supersedesPendingBundle` selects a pending rollout separately and does not replace
native configuration intent. Remove recovery selectors after the operation reaches
`ready`. The [recovery procedure](../../docs/en/self-hosted/install/cli-install.md#replace-a-pending-configuration-plan)
includes the hash command, review steps and readback checks.

A pending rollout permits at most 64 bundle takeovers. At that limit, recover
the exact pending bundle before selecting another rollout. Older CLI journals
with 65 retained entries remain recoverable; the CLI preserves their history.

Secret values come from environment references. The CLI does not install model
servers or migrate existing embedding vectors. Read the
[configuration examples](../../docs/en/self-hosted/install/cli-install.md#configure-the-platform)
for restart requirements, embedding preconditions and exact schemas.

### Adopt instructions and recurring workflows

Native resource kinds `project-instructions`, `agent-instructions` and
`task-instructions` name existing `projectId`, `agentId` or `taskId` values explicitly.
They change only `instructions` or the task's `description`. They do not provision a
new fleet, replace agent equipment, select models, grant secrets, assign tasks or
change task status. Project and task text retain whitespace; agent instructions use
the native writer's trimming rule. Each text field is limited to 20,000 UTF-16 code
units. The native route checks the previous field hash atomically and retains its
audit and permission rules.

An `agent-tools` resource adopts an existing `projectId` and `agentId` with a
complete desired `tools` array. Keep every existing grant you intend to retain:
the array replaces the tool set. The native catalog validates every name, removes
duplicates and orders grants consistently before hashing. Unknown names fail;
they are never silently removed. For example, this declaration equips one
existing reviewer with task lookup and independent review:

```json
{
  "schemaVersion": 1,
  "resources": [
    {
      "kind": "agent-tools",
      "config": {
        "projectId": "11111111-1111-4111-8111-111111111111",
        "agentId": "22222222-2222-4222-8222-222222222222",
        "tools": ["task_find", "task_get", "task_review"]
      }
    }
  ]
}
```

Replace the example IDs with exact identities already read from the platform.
The caller needs editor access to the active project, and the agent must not be
managed by the platform. Members can read the narrow configuration but cannot
apply tool changes. The writer preserves instructions, model, skills, connectors
and every secret grant exactly, including unavailable equipment. An equal set
changes no timestamp or audit row; a changed set invalidates stale full-agent
saves. Plan/readback exposes only identity, tools and their native hash. A runtime
without this configuration facet or a requested capability refuses the operation.
Interrupted application uses the same pending receipt recovery described above.

A `task-review-context` resource explicitly enrolls a pristine native operational
task with `projectId`, `taskId`, `reviewerAgentId` and `enabled`. The editor must
name an existing open task without retained execution, review or source work,
external identity, children or dependencies, and an eligible project reviewer
already granted `task_review`. Enrollment does not grant tools or start work.
Its reviewer and purpose remain fixed when disabled. A runtime without the
native facet refuses planning; interrupted application reconciles the same
native hash before writing again.

To provision a new context, add `createIfMissing: true` beside `kind` and `config`
and declare a stable UUID as `config.taskId`. The same editor-only transaction
creates a backlog task assigned to the reviewer and enrolls it; a failed
enrollment leaves neither the task nor its audit/count changes. The flag never
changes the stored configuration hash. Existing tasks still pass the pristine
checks, and an occupied identity is never overwritten. Keep the ID and pending
receipt when retrying. Omit the flag for adoption only. Disabling a context keeps
its identity and purpose; it does not delete the task or grant tools.

A live project manager with `task_review` and `task_start_agent` starts an
occurrence through `task_review` operation `start_batch`, supplying a request
UUID, `contextTaskId`, and one to twenty exact `{taskId, expected}` targets copied
from native review reads. Use operation `read_batch` with its `batchId` to recover
the result. Only matching native decisions from that batch can complete it; a
settled report does not. An incomplete replay starts nothing. A new occurrence
must explicitly name the remaining targets. Each source task keeps its original
independent review gate; the operational context produces no report-review gate.

An `agent-model` resource selects `harness`, `model` and an explicit
`modelProvider` for an existing `projectId` and `agentId`. The native model
catalog checks the exact combination and credentials without provider fallback.
The same project editing permissions and platform-managed-agent restriction
apply. Only those serving fields change; instructions and all equipment and
secret grants retain their exact stored values. Queued and running work retains
the tuple stamped at admission. Future starts use the new selection. An equal
selection is a no-op, and a changed selection invalidates stale full-agent saves.
A legacy unset provider is observed as `null`; desired declarations require an
explicit provider. Plan, apply, interrupted recovery and readback use the same
configuration flow. A runtime without this facet refuses the operation.

An `automation-definition` resource declares `projectId`, the exact native `name`
(including folder slashes), `document`, `settings`, `presentation` and `taskContract`.
The three metadata fields are required: copy their observed native values, or use
`null` to clear them intentionally. Missing metadata is not evidence that it is empty.
Native authoring validates the document and requires passing attached tests before
saving an immutable version. An existing automation must already belong to its
declared project; a new definition binds to that existing project.

Declare an `automation-deployment` for the same name and project, with
`definitionSha256` equal to SHA-256 of the complete expanded definition configuration,
serialized as compact JSON with object keys sorted recursively. Arrays retain their
order. The CLI refuses a different digest. A schedule also requires both phases in
the same declaration. Its `automation-schedule` configuration has `projectId`,
`name`, `cron`, `timezone` and `enabled`, and optionally `wakeOnSlotFreed: true`, which
also fires the schedule as soon as an agent of its project frees its slot; leave it out
to opt out. Only one enabled schedule per project may set it: a second one, or binding its
automation to a project another schedule already wakes, is refused with 409. Application saves definitions, promotes their
exact tested versions, then reconciles schedules. Existing runs retain their version.

Equal resources are no-ops. Interrupted phases reconcile native readback before
retrying, so a lost response does not mint another version or trigger. Schedule edits
retain the existing trigger ID, firing cursors and failure accounting. Configuration
refuses to re-enable an existing disabled schedule or modify a schedule paused after
failures: investigate and recover it through the native trigger controls first, then
plan again. Automation deletion also requires explicit native recovery; a source
apply cannot resurrect a tombstoned name.

A `project-dispatch` resource declares one project's
[dispatch](../../docs/en/platform/projects/dispatch.md) with its exact `projectId`
and the dispatch's fields: `enabled`, `agents`, `maxConcurrentRuns`, `statuses` and
`assignment`, and optionally `perAgentConcurrency`, `rebalance`, `labels`,
`admission`, `standingRoles` and `gates`. A declaration creates the dispatch when the
project has none, switched on or off as `enabled` says. Each apply replaces the whole
document: an omitted field reads as its default, and an edit made in the app is
overwritten. Applying requires a project administrator, or an organization Owner or
Admin, on an active project. The platform refuses a dispatch that names an agent or
task outside the project, a standing role on an archived task, a cron expression
that does not parse, or a label the project lacks; declare labels with
`project-label`, or create them first. A dispatch
switched on starts work at once, so application writes it after every other
resource. Gates are configuration: what an external system reports on a gate through
`POST /api/v1/projects/{id}/dispatch/gates/{key}` is runtime state and never enters
the declaration, plan or readback, so a report never makes a plan differ. A stored
dispatch the runtime cannot read, such as one a newer version wrote, is refused at
planning instead of planned as a new one.

### Create a fleet: projects, labels, agents, tasks and secrets

Six kinds create what a fleet of agents works with, or adopt what exists:
`project`, `project-label`, `project-agent`, `task`, `agent-secret` and
`connector-credential`. Without a policy each adopts the resource its identity
names and refuses a missing one. With `createIfMissing: true` beside `kind` and
`config` it creates an absent one; a project, agent or task then needs a stable
UUID as its `projectId`, `agentId` or `taskId`, so a retried apply finds what an
interrupted one created and an id another organization holds is refused. A
field a declaration leaves out keeps what is stored (a project's `description`
and `teamIds`, an agent's `connectors`, `secrets`, `skills`,
`connectorCredentials` and `gitIdentity`, a task's
`labels`, `assigneeAgentId` and `priority`, a credential's `endpoint` and
`isDefault`); a stated field is reset to the declared value at every apply.

- `project` declares `name`; `key` beside `createIfMissing` chooses its task key
  once. A created project gets the default labels a project created in Tale gets.
- `project-label` declares `projectId` and `name`. Names compare case-insensitively
  and a different spelling is respelled; the color is derived from the name.
- `project-agent` declares `name` and its equipment. Its harness, model,
  instructions and tools stay with `agent-model`, `agent-instructions` and
  `agent-tools`: creating an agent requires its `agent-model` in the same
  declaration, and the agent is created with the declared serving, instructions
  and tools, so those resources read back as declared at once. A granted secret
  the organization lacks is refused, never dropped, and so is a pinned
  credential (`connectorCredentials`, connector slug to credential name) the
  organization does not hold for that connector; declare the
  `connector-credential` beside it. Only a connector that opens git remotes
  (GitHub, Forgejo) takes a pin, and a pin names the credential exactly as its
  name is stored: one spelled in another case is refused, since it could never
  read back as declared. `gitIdentity` is the `{name, email}` its commits
  carry. A declaration that leaves either field out keeps what is stored. The
  standard agent is never changed.
- `task` declares `title`; `initialStatus` (`backlog` or `todo`) beside
  `createIfMissing` chooses its first column, and its description comes from
  `task-instructions`. Its status is never read or reconciled afterwards; a person
  assigned to it keeps it until the declaration names an agent. Its `labels` name
  existing or declared labels whatever their case and read back case-folded
  (`Bug` and `bug` are one label); their spelling is the `project-label`'s.
- `agent-secret` declares `name` and `envName`; `connector-credential` declares
  `connector`, `name`, `authMethod` (`api-key`, `bearer` or `basic`) and `fields`
  mapping each secret field to `{ "env": "<variable>" }`: `token`, or
  `username` and `password`. A sign-in the outside system renews (`oauth2`) is
  never declared, and a credential keeps its sign-in method. A declaration
  carries none of a connector's per-credential settings, so a new credential for
  a connector that requires some (`imap-smtp`, `http`) is refused at planning;
  connect it in Tale. Planning asks the platform whether the connector takes each
  credential (connector, sign-in method, endpoint), without the values, and names
  the refused field and code.

Secret values never enter the declaration, plan, receipt or logs. Variables must
start with `TALE_CONFIG_SECRET_`, so a declaration cannot reach the platform's own
variables; inside a managed deployment they are read from the platform's
environment. The platform answers a salted PBKDF2-SHA-256 digest of the stored
value (600,000 iterations), never the value, and the CLI compares it with the
digest of the value it would write: a value rotated in the environment, or
replaced in Tale, plans as `update` while the declaration's hash stays the same.
`tale config platform read` shows `valueMatches` instead of the digest. The
digest is still a verifier of the value: anyone holding it, or a plan's or
receipt's hashes of a secret resource, can test guesses offline, so treat plans,
receipts and journals of declarations with secrets as sensitive and give secrets
high-entropy values. Planning refuses an unset variable, and a managed deployment
refuses a declared secret whose variable is not a required `environment`
reference, as it does a provider credential's.

Apply order is projects, labels, agent secrets, connector credentials, agents,
tasks, the instruction/tool/model/review kinds, automations, then dispatch.
Nothing inside a project, agent or task the declaration creates is read while
planning: such resources plan as `create`, and apply writes them on the state
the creation left, also when retrying the same plan. Only what can be written
there plans: a resource that creates itself (`createIfMissing`, an automation,
a dispatch), a project's instructions, an agent's model, instructions and tools
when the declaration creates the agent, a task's description and review context
when it creates the task. Planning refuses, before anything is written, any
other resource there — a label or agent without `createIfMissing`, the model of
an agent nothing declares — and a task in a created project assigned to an agent
the declaration does not create there. The dispatch check sends
the agents, standing tasks and labels the dispatch names that the declaration
creates in the project (and whether it creates the project) as `planned`; the
platform counts them for the check only, and the dispatch save checks what then
exists. Declaring a dispatch for a project the declaration creates requires an
organization Owner or Admin. Configuration-only deployments accept all six
kinds, but a secret's value reaches the backend through its environment:
declaring a new secret (a new `TALE_CONFIG_SECRET_` reference) or rotating a
value changes the deployment's runtime inputs and needs a full deployment, which
a configuration-only one refuses. Every other change to these kinds applies
configuration-only.

Nothing is deleted. Dropping a resource from a declaration stops managing it.
Retire in two phases: apply a declaration that switches the part off (for
example `enabled: false` on its dispatch), then drop it and remove what is no
longer needed in Tale.

### Capture configuration from owned source files

A deployment specification may use
`"configurationSource": "autonomous-cycle/configuration.json"` instead of inline
`configuration`. The referenced JSON contains the same `schemaVersion: 1` and
`resources` envelope. It may also list other declaration files under `include`,
each relative to the file that includes it and under the same source rules;
they are merged, in the order listed, before the declaration is validated. A
declaration file included twice (or in a cycle) is refused. One declaration
holds at most 512 resources across all its files.

Instruction values may be `{ "file": "roles/reviewer.md" }`; task descriptions use
that reference in `description`. A definition's `document` may be
`{ "file": "workflows/review.yml" }`. These paths resolve relative to the declaration
file. For example:

```json
{
  "schemaVersion": 1,
  "resources": [
    {
      "kind": "project-instructions",
      "config": {
        "projectId": "existing-project-id",
        "instructions": { "file": "policy.md" }
      }
    }
  ]
}
```

Preparation captures expanded text and parsed YAML inside the immutable bundle;
application never follows source paths. References must be owned regular files with
relative paths, no traversal or symlinks: `.md` for instructions, `.yml` or `.yaml` for
workflows. A file several resources name is read once. Duplicate YAML keys, invalid
UTF-8, files larger than 512 KiB, more than 512 distinct files, or a total above 8 MiB
are refused. There is no templating,
environment interpolation or remote fetch. Calculate definition digests from the
expanded configuration, not the file-reference objects or YAML bytes.

## Release a configuration pack

Use `config build` and `verify --rebuild` to produce and reproduce reviewed
artifacts, `stage` to prepare transfer, and `deploy` to install through the native
API. `verify-native` reads the deployed content without importing or deploying it.
The full source commit identifies a new release; owned skill slugs include that
commit and the compiler binds their owner.

Keep the native operator session in `TALE_CONFIG_COOKIE`, never in an argument,
archive or public receipt. A stored receipt does not prove current native content;
perform readback after deployment and operational tests. The
[release guide](../../docs/en/self-hosted/configuration/config-releases.md) covers
recovery and preserved historical release formats.

## Run sandboxes on this machine

A machine with Docker can run a Tale organization's sandboxes as a device. An
admin copies the connect command from **Settings > Sandboxes > Add device**; it
installs the CLI when needed and runs:

```bash
tale sandbox connect https://your-org.tale.dev --token tsdj_…
tale sandbox status
tale sandbox logs --follow
tale sandbox disconnect
```

`connect` trades the single-use token for the device's own credential, writes
`~/.tale/sandbox/device.json` (owner-only; `TALE_SANDBOX_HOME` moves it) and lets
the sandbox image's `device-apply` helper start the device's containers at the
server's release. The device dials out to the site, so nothing listens on the
machine, and follows server updates by itself unless connected with
`--no-auto-update`. With `--runtime raw` the sandboxes run directly on the machine,
without Docker, with the harnesses installed there (`--install claude-code`, or
`tale sandbox install claude-code` later, has Tale install Claude Code for them); the
[raw device contract](../../services/sandbox/docs/raw.md) has the details. The
[device guide](../../docs/en/platform/admin/sandbox-devices.md) and the
[command reference](../../docs/en/self-hosted/install/cli-install.md#sandbox-device)
cover placement, updates and removal.

## Build and test this workspace

From the repository root, install dependencies and generate the embedded catalog
before running the source entry point:

```bash
bun install
bun run --filter @tale/cli generate
bun tools/cli/src/index.ts --help
bun run --filter @tale/cli test
```

Compile the target you need:

```bash
bun run --filter @tale/cli build:mac
bun run --filter @tale/cli build:linux
```

These produce `tools/cli/dist/tale`; choose one target for an artifact rather than
expecting both binaries at that path. Linux x64 CPUs without AVX2 need
`build:linux-baseline`. Other target scripts are listed in `package.json`.
`build:host` regenerates the embedded catalog, compiles for the machine that runs
it and checks the bundle; the Unix installer points there on a system or
architecture without a release binary. Move that `dist/tale` into a directory on
your `PATH` to run it as `tale`. `build`, which `bun run build` runs for the whole
repository, adds the backend-local bundle to that. It compiles for no other
machine: the release workflow builds each target on its own, and a target differs
only in the Bun runtime it carries.

`TALE_BINARY` selects the compiled executable for `tests/smoke.test.ts`; CI sets
it on each native target. The parent-directory `dev` case uses a valid child
project descriptor so only its guidance guard consumes that case's deadline.
The separate `init` cases still exercise full embedded scaffolding. The source
fixture regression runs that actual smoke case with owned subprocesses; it does
not establish native Windows performance or compiled-binary acceptance.

`bun run --filter @tale/cli test` is the whole suite in one process, one file after
another, as the native release jobs run it. `bunx turbo run test --filter=@tale/cli` runs it
several files at a time, each in a process of its own (`scripts/bun-test-files.ts` at the
repository root), as three tasks: the CLI's suites (`test`), those beside the workflow and
release scripts (`test:ci`), and the guards over every workspace's cache lists (`test:lists`).
Pass a path to run what it names.

Generated embedded files are build inputs, not hand-authored configuration. Change
the source catalog or template and regenerate them. Run the repository gate before
submitting a CLI change, and verify any changed command against an isolated
instance with appropriate state and credentials.
