// @vitest-environment node

/**
 * Two places say which config tables can hold a PROJECT's sync: each
 * adapter's own `projectScoped` flag, which the engine reads to select the
 * `project_id` column and to keep a library import off a project's row, and
 * `PROJECT_SCOPED_CONFIG_TABLES`, which the health reads and the folder
 * deactivation read to keep a project's path out of the library's. One
 * disagreeing with the other would select a column its table lacks, or read a
 * project's row as a library path, and nothing would fail until it ran against
 * Postgres. This holds them together.
 */

import { describe, expect, it } from 'vitest';

import { GOOGLE_DRIVE_SYNC_ADAPTER } from '../google_drive/service.ts';
import { WEBDAV_SYNC_ADAPTER } from '../webdav_source/service.ts';
import { ONEDRIVE_SYNC_ADAPTER } from './service.ts';
import { PROJECT_SCOPED_CONFIG_TABLES } from './sync-health.ts';

describe('the config tables that can hold a project’s sync', () => {
  const adapters = [
    ONEDRIVE_SYNC_ADAPTER,
    GOOGLE_DRIVE_SYNC_ADAPTER,
    WEBDAV_SYNC_ADAPTER,
  ];

  it('are the tables of the adapters that say they can, and no other [ODRIVE-R14]', () => {
    expect([...PROJECT_SCOPED_CONFIG_TABLES].sort()).toEqual(
      adapters
        .filter((adapter) => adapter.projectScoped === true)
        .map((adapter) => adapter.configTable)
        .sort(),
    );
  });

  it('are among the tables the engine runs a sync over [ODRIVE-R14]', () => {
    const tables = adapters.map((adapter) => adapter.configTable);
    for (const table of PROJECT_SCOPED_CONFIG_TABLES) {
      expect(tables).toContain(table);
    }
  });
});
