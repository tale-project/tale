# Shipped configuration catalog

`configs/platform/` contains the reusable configuration Tale ships with its images. It contains no
customer deployment configuration. Each organization owns its runtime files under
`$TALE_CONFIG_DIR/<org-slug>/`; the [configuration registry](../services/platform/lib/shared/config/registry.ts)
defines which domains are seeded and how.

## Choose the right tree

| Tree | Purpose | Examples |
| --- | --- | --- |
| `platform/system/` | Read-only, organization-independent definitions shipped with the platform | Provider protocols, model catalogs, model prices, connector definitions, harness metadata, PII patterns |
| `platform/custom/` | Defaults copied into an organization's configuration when scaffolded | Agents, skills, automation bundles, governance policies, branding |
| A client's private repository | Client-specific packs, configuration releases, deployment targets, and business rules | Never place these in this shared catalog |

Organizations edit their own seeded copies. Editing a builtin file does not by itself update an
existing organization's copy; use the documented scaffolding or configuration-release workflow.
The registry distinguishes per-file, bundle, and recursive copy behavior. Check that behavior before
changing a domain's layout or planning a reseed.

## File formats and schemas

Configuration uses YAML with JSON compatibility where the domain loader supports it. A skill is a
`SKILL.md` file with YAML frontmatter and can include scripts or reference assets. Automation bundles
contain their definition and workflow files. Do not treat arbitrary JSON, YAML, and Markdown files as
interchangeable: the relevant domain schema and loader define the accepted shape.

Shared native schemas live under [`packages/shared/src/schemas/`](../packages/shared/src/schemas/).
Platform-specific schemas and compatibility exports live under
[`services/platform/lib/shared/schemas/`](../services/platform/lib/shared/schemas/). Keep one canonical
schema for a concept. The [safe YAML loader](../services/platform/lib/shared/config/yaml.ts) handles parsing.

Provider credentials are stored through the platform credential service, not added to catalog files.
Other domains may use encrypted sidecars. Follow [secrets with SOPS](../docs/en/self-hosted/configuration/secrets-with-sops.md)
for the distinction; never commit a real credential to either tree.

## Explicit harness variants

A system harness may declare `variants` beside its full definition. Each entry contains only
`slug`, `displayName`, and a nonempty `env.base` map of environment strings. The loader inherits
the owning harness, shallowly overlays that map, and validates the resulting definition. It rejects
duplicate identities across the catalog, including a variant shadowing another base. Variants cannot
reference another base, form chains, or override commands, parsers, tools, capabilities or credential
policy. The closed shipped-harness registry must include each choice.

`claude-code-compact` inherits `claude-code` and sets `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=1` for
that exec only. Select it through the existing workflow `harness` field when the workflow supplies
its own complete domain instructions. Ordinary `claude-code` remains unchanged. The pinned Claude
Code 2.1.283 keeps its tools, hooks, MCP, discovered instructions and the platform's appended domain
and safety guidance; its built-in prompt and some tool descriptions are shorter. A model the CLI
already gives its short prompt, such as Claude Opus 4.8 or Claude Opus 5.5, sees no change. This
flag does not enable `CLAUDE_CODE_SIMPLE` or `--bare`. Measure correctness and processing time
against the selected model before adopting the variant in a deployed workflow; smaller prompt
bytes alone do not prove lower latency. Restoring `harness: claude-code` removes the opt-in on the
next fresh run.

## Model prices

`platform/system/pricing/openrouter.yml` holds what each model costs on OpenRouter, and every
`pricing` block in `platform/system/models/` that OpenRouter can price comes from the same reading.
Neither is typed by hand:

```bash
bun run prices:update            # read the prices now and write both
bun run prices:update --check    # report what would change
```

Run it after adding a model and before a release: a deployment reads newer prices once a day, but
one with `MODEL_PRICE_REFRESH=off` keeps what its image brought. The command ends with the models it
could not price; check those against the vendor's own price page. Give a model whose id does not
name it on OpenRouter an `openRouterId`.

## Validate a catalog change

```bash
bun run --filter @tale/platform configs:validate
bun run check
```

Read the [repo contract](../.agents/repo.md) before changing a config schema or migration behavior.
For an operator-facing workflow, see [configuration releases](../docs/en/self-hosted/configuration/config-releases.md).
