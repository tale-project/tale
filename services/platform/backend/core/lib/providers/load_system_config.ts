'use node';

/**
 * Loader for the shipped AI-provider system config — one directory per entry,
 * holding that entry's canonical file (the same layout the providers
 * catalog uses, so an entry can carry siblings like `icon.svg`):
 * `providers/<name>/provider.yml`, `models/<provider>/models.yml`,
 * `harnesses/<slug>/harness.yml`. The price snapshot stands beside them as one
 * file, `pricing/openrouter.yml`.
 *
 * The directory listing IS the registry: every entry directory must hold its
 * canonical file, the file must parse through the safe YAML loader and
 * validate against its Zod schema, and the directory's name must equal the
 * identity the file declares (`providers/openrouter/` ⇒ `name: openrouter`;
 * `harnesses/pi/` ⇒ `slug: pi`; every entry of `models/anthropic/models.yml`
 * ⇒ `provider: anthropic`). A stray top-level file is an error, never
 * silently skipped; other files INSIDE an entry directory (`icon.svg`) are
 * that entry's assets and are left alone. Any violation is a packaging
 * defect and throws with the path in the message.
 *
 * Caching mirrors the pii data loader: parses are memoized per absolute
 * path keyed on (mtimeMs, size), and each directory's assembled result is
 * reused as long as the file set and every stamp are unchanged — repeat
 * calls cost a readdir plus one stat per file and return a stable
 * reference. A changed file is re-parsed on the next call.
 *
 * Root resolution is the shared system-catalog resolver
 * (`lib/shared/config/system-root.ts`): an explicit `root` (the `system/`
 * directory) wins; then `$TALE_CONFIG_SYSTEM_DIR` (the deployment contract —
 * shipped containers bake the tree in and set this, since a container has no
 * repo checkout to walk up to); otherwise the walk-up from the working
 * directory to the repo checkout's `configs/platform/system` — which covers
 * vitest, scripts, and a source checkout's dev process.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  harnessDefinitionSchema,
  modelCatalogFileSchema,
  providerDefinitionSchema,
  type HarnessDefinition,
  type ModelCatalogEntry,
  type ProviderDefinition,
} from '@tale/shared/schemas/providers';
import { z } from 'zod/v4';

import {
  resolveSystemConfigRoot,
  SYSTEM_CONFIG_ROOT_REMEDY,
} from '../../../../lib/shared/config/system-root';
import { parseYaml } from '../../../../lib/shared/config/yaml';
import {
  priceSnapshotSchema,
  type PriceSnapshot,
} from '../../../../lib/shared/pricing/price-book';
import { formatZodError } from '../../../../lib/shared/schemas/format-error';

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    // A missing path is the ordinary walk-up miss, not an error.
    return false;
  }
}

export interface LoadSystemConfigOptions {
  /**
   * Absolute path of the `system/` config directory (the one containing
   * `providers/`, `models/`, `harnesses/`). Defaults to the repo walk-up.
   */
  readonly root?: string;
}

function resolveRoot(options: LoadSystemConfigOptions): string {
  const root = resolveSystemConfigRoot({ root: options.root });
  if (root === null) {
    throw new Error(
      `[providers] no system config tree found: ${SYSTEM_CONFIG_ROOT_REMEDY}`,
    );
  }
  return root;
}

interface FileStamp {
  readonly mtimeMs: number;
  readonly size: number;
}

interface StampedFile {
  readonly filePath: string;
  /** File name without the yaml extension — the declared-identity anchor. */
  readonly stem: string;
  readonly stamp: FileStamp;
}

interface CachedParse<T> {
  readonly stamp: FileStamp;
  readonly value: T;
}

interface CachedDir<T> {
  readonly stamps: ReadonlyMap<string, FileStamp>;
  readonly values: readonly T[];
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * List a shipped config dir under the registry-completeness posture: every
 * entry is a DIRECTORY named after its identity, holding the kind's
 * canonical file (`provider.yml` / `models.yml` / `harness.yml`) — the file
 * an entry cannot exist without. Dotfiles (editor/OS droppings like
 * `.DS_Store`) are deliberately ignored; any other top-level file is a
 * packaging error. Files beside the canonical one inside an entry directory
 * (`icon.svg`) are the entry's assets and are not listed here.
 */
function listConfigDir(dir: string, canonicalFile: string): StampedFile[] {
  if (!isDirectory(dir)) {
    throw new Error(`[providers] missing shipped config directory: ${dir}`);
  }
  const files: StampedFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const entryDir = path.join(dir, name);
    if (!statSync(entryDir).isDirectory()) {
      throw new Error(
        `[providers] unexpected entry in shipped config directory: ${entryDir} — every entry is a directory holding its ${canonicalFile}`,
      );
    }
    const filePath = path.join(entryDir, canonicalFile);
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      throw new Error(
        `[providers] entry directory ${entryDir} is missing its ${canonicalFile}`,
      );
    }
    files.push({
      filePath,
      stem: name,
      stamp: { mtimeMs: stat.mtimeMs, size: stat.size },
    });
  }
  return files;
}

function parseFile<T>(
  file: StampedFile,
  cache: Map<string, CachedParse<T>>,
  allowArrayRoot: boolean,
  validate: (data: unknown, file: StampedFile) => T,
): T {
  const cached = cache.get(file.filePath);
  if (cached && sameStamp(cached.stamp, file.stamp)) {
    return cached.value;
  }
  const text = readFileSync(file.filePath, 'utf8');
  const parsed = parseYaml(text, { allowArrayRoot });
  if (!parsed.ok) {
    throw new Error(`[providers] ${file.filePath}: ${parsed.error}`);
  }
  let value: T;
  try {
    value = validate(parsed.data, file);
  } catch (cause) {
    // Schema failures render through the shared formatter — the raw zod/v4
    // message is a JSON issue dump, not an operator-facing sentence.
    const detail =
      cause instanceof z.ZodError
        ? formatZodError(cause)
        : cause instanceof Error
          ? cause.message
          : String(cause);
    throw new Error(`[providers] ${file.filePath}: ${detail}`, { cause });
  }
  cache.set(file.filePath, { stamp: file.stamp, value });
  return value;
}

/**
 * Load every file of one shipped dir through its validator, reusing the
 * previously assembled array while the file set and stamps are unchanged.
 */
function loadDir<T>(
  root: string,
  subdir: string,
  canonicalFile: string,
  parseCache: Map<string, CachedParse<T>>,
  dirCache: Map<string, CachedDir<T>>,
  allowArrayRoot: boolean,
  validate: (data: unknown, file: StampedFile) => T,
): readonly T[] {
  const dir = path.join(root, subdir);
  const files = listConfigDir(dir, canonicalFile);

  const stamps = new Map<string, FileStamp>();
  for (const file of files) {
    stamps.set(file.filePath, file.stamp);
  }

  const cached = dirCache.get(dir);
  if (cached && cached.stamps.size === stamps.size) {
    let fresh = true;
    for (const [filePath, stamp] of stamps) {
      const prev = cached.stamps.get(filePath);
      if (!prev || !sameStamp(prev, stamp)) {
        fresh = false;
        break;
      }
    }
    if (fresh) return cached.values;
  }

  const values = files.map((file) =>
    parseFile(file, parseCache, allowArrayRoot, validate),
  );
  dirCache.set(dir, { stamps, values });
  return values;
}

const providerParseCache = new Map<string, CachedParse<ProviderDefinition>>();
const providerDirCache = new Map<string, CachedDir<ProviderDefinition>>();

const catalogParseCache = new Map<
  string,
  CachedParse<readonly ModelCatalogEntry[]>
>();
const catalogDirCache = new Map<
  string,
  CachedDir<readonly ModelCatalogEntry[]>
>();

const harnessParseCache = new Map<string, CachedParse<HarnessDefinition>>();
const harnessDirCache = new Map<string, CachedDir<HarnessDefinition>>();
const harnessVariantCache = new WeakMap<
  readonly HarnessDefinition[],
  readonly HarnessDefinition[]
>();

/** Load the shipped providers (`providers/<name>/provider.yml`). */
export function loadProviderDefinitions(
  options: LoadSystemConfigOptions = {},
): readonly ProviderDefinition[] {
  return loadDir(
    resolveRoot(options),
    'providers',
    'provider.yml',
    providerParseCache,
    providerDirCache,
    false,
    (data, file) => {
      const provider = providerDefinitionSchema.parse(data);
      if (provider.name !== file.stem) {
        throw new Error(
          `provider name "${provider.name}" must match its directory name "${file.stem}"`,
        );
      }
      return provider;
    },
  );
}

/**
 * Load the shipped static model catalogs (`models/<provider>/models.yml`),
 * keyed by provider slug. Every entry's `provider` must equal its directory
 * name — a catalog cannot smuggle entries for another provider. What a
 * shipped catalog says about tools is stated, never assumed, so every entry
 * is marked `toolSupportStated`.
 */
export function loadStaticCatalogs(
  options: LoadSystemConfigOptions = {},
): ReadonlyMap<string, readonly ModelCatalogEntry[]> {
  const catalogs = loadDir(
    resolveRoot(options),
    'models',
    'models.yml',
    catalogParseCache,
    catalogDirCache,
    true,
    (data, file) => {
      const entries = modelCatalogFileSchema.parse(data);
      for (const entry of entries) {
        if (entry.provider !== file.stem) {
          throw new Error(
            `model "${entry.id}" declares provider "${entry.provider}" but lives in models/${file.stem}/`,
          );
        }
        entry.toolSupportStated = true;
      }
      return entries;
    },
  );
  // Entry provider === file stem (checked above) and file stems are unique
  // within a directory, so the first entry's provider can key the map.
  return new Map(
    catalogs.map((entries) => [entries[0].provider, entries] as const),
  );
}

/** The price snapshot, relative to the system config tree. */
export const PRICE_SNAPSHOT_FILE = 'pricing/openrouter.yml';

const priceParseCache = new Map<string, CachedParse<PriceSnapshot>>();

/**
 * The model prices that ship (`pricing/openrouter.yml`, written by
 * `bun run prices:update`), or `undefined` for a tree that ships none: a
 * test's own, or one a deployment mounts from before there was a snapshot.
 */
export function loadPriceSnapshot(
  options: LoadSystemConfigOptions = {},
): PriceSnapshot | undefined {
  const filePath = path.join(resolveRoot(options), PRICE_SNAPSHOT_FILE);
  if (!existsSync(filePath)) return undefined;
  const { mtimeMs, size } = statSync(filePath);
  return parseFile(
    { filePath, stem: 'openrouter', stamp: { mtimeMs, size } },
    priceParseCache,
    false,
    (data) => priceSnapshotSchema.parse(data),
  );
}

const priceAliasCache = new WeakMap<
  readonly ModelCatalogEntry[],
  readonly (readonly [string, string])[]
>();

/** OpenRouter's id of every shipped model that names it itself
 * (`openRouterId`), by `<provider>/<modelId>` — the aliases a price book
 * takes. */
export function loadModelPriceAliases(
  options: LoadSystemConfigOptions = {},
): ReadonlyMap<string, string> {
  return new Map(
    [...loadStaticCatalogs(options).values()].flatMap((entries) => {
      let aliases = priceAliasCache.get(entries);
      if (aliases === undefined) {
        aliases = entries.flatMap((entry) =>
          entry.openRouterId !== undefined
            ? [[`${entry.provider}/${entry.id}`, entry.openRouterId] as const]
            : [],
        );
        priceAliasCache.set(entries, aliases);
      }
      return aliases;
    }),
  );
}

/** Load base harness files and their explicit env-only variants. Expansion
 * is cached by the loader's stable source-array identity; a changed base
 * file invalidates its variants too. Every returned identity is unique. */
export function loadHarnesses(
  options: LoadSystemConfigOptions = {},
): readonly HarnessDefinition[] {
  const definitions = loadDir(
    resolveRoot(options),
    'harnesses',
    'harness.yml',
    harnessParseCache,
    harnessDirCache,
    false,
    (data, file) => {
      const harness = harnessDefinitionSchema.parse(data);
      if (harness.slug !== file.stem) {
        throw new Error(
          `harness slug "${harness.slug}" must match its directory name "${file.stem}"`,
        );
      }
      return harness;
    },
  );
  const cached = harnessVariantCache.get(definitions);
  if (cached) return cached;
  const facts: HarnessDefinition[] = [];
  const slugs = new Set<string>();
  const add = (fact: HarnessDefinition) => {
    if (slugs.has(fact.slug)) {
      throw new Error(`[providers] duplicate harness slug "${fact.slug}"`);
    }
    slugs.add(fact.slug);
    facts.push(fact);
  };
  for (const definition of definitions) {
    const { variants, ...base } = definition;
    add(base);
    for (const variant of variants ?? []) {
      add(
        harnessDefinitionSchema.parse({
          ...base,
          slug: variant.slug,
          displayName: variant.displayName,
          exec: {
            ...base.exec,
            env: {
              ...base.exec.env,
              base: { ...base.exec.env?.base, ...variant.env.base },
            },
          },
        }),
      );
    }
  }
  harnessVariantCache.set(definitions, facts);
  return facts;
}

/**
 * A shipped entry's `icon.svg` as an inline data URL, or `undefined` when it
 * ships none. Served inline for the same reasons the providers catalog
 * serves its icons inline: the SVGs are small, identical for every
 * organization, and live in the same tree the entries themselves resolve
 * from — no extra HTTP surface, and the UI falls back to its placeholder.
 */
export function readSystemEntryIcon(
  kind: 'providers' | 'harnesses',
  slug: string,
  options: LoadSystemConfigOptions = {},
): string | undefined {
  const file = path.join(resolveRoot(options), kind, slug, 'icon.svg');
  if (!existsSync(file)) return undefined;
  try {
    const svg = readFileSync(file, 'utf8');
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  } catch (err) {
    console.warn(
      `[providers] icon.svg for ${kind}/${slug} is present but unreadable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}
