// @vitest-environment node

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * A template that ships as a PACK is read from the builtin catalog
 * (`TALE_CONFIG_BUILTIN_DIR/automations/<slug>`), and a `backend:integration`
 * run does not give a lane that catalog: CI starts it on an empty directory,
 * and `main()` makes an empty one when the variable is unset. A lane that
 * makes an automation from a shipped pack's template through the app's own
 * door therefore finds no template — a 404 on its first request and a thrown
 * lane after it, which truncates the run for every lane behind it.
 *
 * So a lane that names a shipped pack at the template door plants the pack
 * itself with `withBuiltinCatalog` (`backend/integration-lane-helpers.ts`),
 * in a catalog of its own that goes away with it, as `checkProvisioning`
 * does. This reads each lane module for the pack slugs it names beside
 * `automation-templates` and asks for that helper.
 */

const BACKEND_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../backend',
);
const PACKS_ROOT = path.resolve(
  BACKEND_ROOT,
  '../../../configs/platform/custom/automations',
);

/** A lane module's name: the modules the harness mounts. */
function isLaneModule(name: string): boolean {
  return (
    name.endsWith('.integration.ts') ||
    name.endsWith('-integration.ts') ||
    name.endsWith('-check.ts')
  );
}

/** The harness and every lane module it mounts, relative to `backend/`. */
function laneFiles(dir = BACKEND_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return laneFiles(full);
    return isLaneModule(entry.name) || entry.name === 'integration-check.ts'
      ? [path.relative(BACKEND_ROOT, full)]
      : [];
  });
}

/** The slug of every shipped pack: the path of a directory that holds an
 * `automation.yml` below the packs' root. */
function packSlugs(dir = PACKS_ROOT, prefix = ''): string[] {
  const slugs: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    const slug = prefix === '' ? entry : `${prefix}/${entry}`;
    if (readdirSync(full).includes('automation.yml')) slugs.push(slug);
    slugs.push(...packSlugs(full, slug));
  }
  return slugs;
}

/** The shipped packs a lane's source names at the template door: it speaks
 * of `automation-templates` and spells the pack's slug in a string. */
function packsNamedAtTheDoor(source: string, slugs: string[]): string[] {
  if (!source.includes('automation-templates')) return [];
  return slugs.filter((slug) =>
    new RegExp(`['"\`/]${slug}['"\`/]`).test(source),
  );
}

describe('backend:integration lanes that make an automation from a shipped pack', () => {
  const slugs = packSlugs();

  it('know the shipped packs they could name', () => {
    expect(slugs).toContain('folder-projects/sync-projects');
    expect(slugs).toContain('imap-smtp/sync-emails');
  });

  it('plant the pack in a builtin catalog of their own, never relying on the run’s', () => {
    const unplanted = laneFiles().flatMap((file) => {
      const source = readFileSync(path.join(BACKEND_ROOT, file), 'utf8');
      const named = packsNamedAtTheDoor(source, slugs);
      return named.length > 0 && !source.includes('withBuiltinCatalog')
        ? [`${file} names ${named.join(', ')}`]
        : [];
    });
    expect(unplanted).toEqual([]);
  });

  it('read a pack named at the template door, and no other string, as the pack', () => {
    const only = ['folder-projects/sync-projects'];
    expect(
      packsNamedAtTheDoor(
        "post('/automation-templates/folder-projects/sync-projects/instantiate')",
        only,
      ),
    ).toEqual(only);
    expect(
      packsNamedAtTheDoor(
        'const slug = "folder-projects/sync-projects"; fetch(`${base}/automation-templates${slug}`)',
        only,
      ),
    ).toEqual(only);
    // A starter of the system catalog is no pack, and a lane that never
    // speaks of the template door has nothing to plant.
    expect(
      packsNamedAtTheDoor("request('/notify-reviewer/instantiate')", only),
    ).toEqual([]);
    expect(
      packsNamedAtTheDoor(
        "const note = 'folder-projects/sync-projects';",
        only,
      ),
    ).toEqual([]);
  });
});
