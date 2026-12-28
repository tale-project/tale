// @vitest-environment node

/**
 * The real-Postgres lane of Projects from folders makes its automation from
 * the shipped template through the app's own door. That template is a PACK of
 * the builtin catalog, and a `backend:integration` run gives a lane no pack:
 * CI starts the catalog empty. These hold the lane's own catalog to what it
 * needs, without a database.
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { findAutomationTemplate } from '../../../lib/automations/templates';
import { resolveBuiltinCatalogRoot } from '../../core/lib/config_store/builtin_catalog.ts';
import { withBuiltinCatalog } from '../../integration-lane-helpers.ts';
import { folderProjectsPack } from './folder-projects.integration.ts';

const SLUG = 'folder-projects/sync-projects';
const VARIABLE = 'TALE_CONFIG_BUILTIN_DIR';

/** The template the door would find in the catalog the run names now. */
const templateInTheRunsCatalog = () =>
  findAutomationTemplate(SLUG, { packsRoot: resolveBuiltinCatalogRoot() });

describe('the builtin catalog of the Projects from folders lane', () => {
  const inherited = process.env[VARIABLE];
  const made: string[] = [];

  afterEach(async () => {
    if (inherited === undefined) delete process.env[VARIABLE];
    else process.env[VARIABLE] = inherited;
    await Promise.all(
      made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('is needed: a run whose catalog is empty, as CI starts it, has no such template', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'itest-run-catalog-'));
    made.push(empty);
    process.env[VARIABLE] = empty;

    expect(templateInTheRunsCatalog()).toBeNull();
  });

  it('holds the shipped template once the lane has planted its pack', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'itest-run-catalog-'));
    made.push(empty);
    process.env[VARIABLE] = empty;

    const found = await withBuiltinCatalog(folderProjectsPack(), async () =>
      templateInTheRunsCatalog(),
    );

    expect(found).toMatchObject({ slug: SLUG, source: 'pack' });
    // The run's own catalog is back as it was, and nothing was written to it.
    expect(process.env[VARIABLE]).toBe(empty);
    expect(templateInTheRunsCatalog()).toBeNull();
  });

  it('plants the two files a pack is read from, each the one the repository ships', () => {
    const pack = folderProjectsPack();

    expect(Object.keys(pack).sort()).toEqual([
      `automations/${SLUG}/automation.yml`,
      `automations/${SLUG}/workflow.yml`,
    ]);
    for (const source of Object.values(pack)) {
      expect(existsSync(source), source).toBe(true);
      expect(source).toContain(
        path.join('configs', 'platform', 'custom', 'automations', SLUG),
      );
    }
  });
});
