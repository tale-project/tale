# Platform tests

Choose the layer that proves your change. Run workspace scripts from the repository root with
`bun run --filter @tale/platform <script>`; root-level Docker scripts run from the repository root.

| Layer | What it proves | Entry point |
| --- | --- | --- |
| Server and library tests | Domain rules, request handling, parsing, and deterministic effects | `bun run --filter @tale/platform test` |
| React interaction tests | Component behavior, validation, and accessibility semantics | `bun run --filter @tale/platform test:ui` |
| Browser component tests | Behavior that depends on the browser engine | `bun run --filter @tale/platform test:browser` |
| Backend integration | Real Postgres, migrations, transactions, auth, and API effects | `bun run --filter @tale/platform backend:integration` |
| Full application | Browser journeys against a running platform | [E2E README](e2e/README.md) |
| Manual review | Layout, focus, live interactions, and exploratory behavior | [Manual test guide](manual/readme.md) |
| Documentation images | Repeatable captures of real UI with demo data | [Screenshot runbook](docs-screenshots/README.md) |

React interaction tests run in jsdom under `vitest.ui.config.ts` alone; a bare `bunx vitest` reads
`vitest.config.ts`, which leaves them out. To run one of them, from `services/platform`:
`bunx vitest --run --config vitest.ui.config.ts <file>`.

The server and library tests are five lanes, one Vitest project each: `server`, `app` (what the
browser runs that is no component), `guards` (the suites that read the repository as text), `image`
(the image's shell scripts) and `pii`. `test` runs them all, or the files you name:
`bun run --filter @tale/platform test backend/domains/chat`. Under Turbo each lane is a task with
inputs of its own, so an edit re-runs the lanes it can turn. A new test file joins a lane by where it
lies; `guards/turbo-inputs.guard.test.ts` fails when none runs it, or when a lane imports what its task
does not hash. A file a test reads as text it cannot see: list it in `turbo.json` and in that guard.

The document skills' suites start the machine's own `python3`, 3.10 or later, and need its XML parser.
On a Mac, Homebrew's current builds (3.14.6, 3.15.2) cannot load theirs: `python3 -c 'import pyexpat'`
says so. One from `uv python install 3.12`, first in the path, can.

A worker runs many files, one after another, and is reset between them
([`fresh-file`](../../../packages/ui/src/testing/fresh-file.ts)). When a test passes alone and fails in
a full run, repeat the order that failed:

```bash
cd services/platform
bunx vitest --run --config vitest.ui.config.ts --sequence.shuffle.files --sequence.seed=<n>
```

Vitest prints the seed of a shuffled run. The usual causes are state a package keeps for the whole
process, which the suite's setup file has to empty (`setup-ui.ts`, `setup-server.ts`), and an element
the test found just before a later render replaced it.

CI runs the backend integration layer in the **Backend integration** check, against the
`tale-db` image built from the change and the CLI's object-store pin. The
[backend README](../backend/README.md) explains its prerequisites and when CI runs it. Use a dedicated test
database and configuration directory. A separate Git checkout alone does not isolate Postgres,
object storage, or other backing services.

## Container tests

The Bun scripts under [`integration/`](integration/) build or inspect images and exercise container
contracts. They require Docker and the dependencies described in each script's header.

| Root command | Script |
| --- | --- |
| `bun run docker:test` | `integration/container-smoke-test.ts` |
| `bun run docker:test:image` | `integration/container-image-test.ts` |
| `bun run docker:test:web` | `integration/container-web-test.ts` |
| `bun run docker:test:docs` | `integration/container-docs-test.ts` |
| `bun run docker:test:ui-docs` | `integration/container-ui-docs-test.ts` |
| `bun run docker:test:session-manager` | `integration/container-session-manager-test.ts` |
| `bun run docker:test:sandbox-runtime` | `integration/container-sandbox-runtime-test.ts` |
| `bun run docker:test:vulnerability` | `integration/container-vulnerability-scan.ts` |
| `bun run docker:e2e` | `integration/master-e2e-test.ts` |

Read the selected script before using flags such as `SKIP_BUILD` or `KEEP_RUNNING`; availability and
cleanup behavior belong to that script. Keep traces and local session evidence outside the clone.
Published manual-round records follow the [round journal](manual/runs/readme.md).
