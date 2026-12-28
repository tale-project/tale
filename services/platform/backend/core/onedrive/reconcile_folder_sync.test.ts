import { describe, expect, it } from 'vitest';

import {
  buildSyncImportItems,
  selectDocumentsToPrune,
} from './reconcile_folder_sync';

const config = {
  configId: 'cfg-1',
  itemId: 'folder-meetings',
  itemName: 'Meetings',
  itemPath: 'Meetings',
};

describe('buildSyncImportItems', () => {
  it('roots paths at the config itemPath and links files to the folder', () => {
    const items = buildSyncImportItems(config, [
      { id: 'f1', name: 'a.txt', size: 1, relativePath: 'a.txt' },
      { id: 'f2', name: 'b.txt', size: 2, relativePath: 'Sub/b.txt' },
    ]);

    expect(items).toEqual([
      {
        id: 'f1',
        name: 'a.txt',
        size: 1,
        relativePath: 'Meetings/a.txt',
        isDirectlySelected: false,
        selectedParentId: 'folder-meetings',
        selectedParentName: 'Meetings',
        selectedParentPath: 'Meetings',
      },
      {
        id: 'f2',
        name: 'b.txt',
        size: 2,
        relativePath: 'Meetings/Sub/b.txt',
        isDirectlySelected: false,
        selectedParentId: 'folder-meetings',
        selectedParentName: 'Meetings',
        selectedParentPath: 'Meetings',
      },
    ]);
  });

  it('falls back to the file name when the listing carries no relativePath', () => {
    const items = buildSyncImportItems(config, [
      { id: 'f1', name: 'a.txt', size: 1 },
    ]);

    expect(items[0].relativePath).toBe('Meetings/a.txt');
  });
});

describe('buildSyncImportItems for a folder with no folder of its own', () => {
  const rootless = { ...config, rootless: true };

  it('files top-level files at the root and subfolders directly under it [ODRIVE-R15]', () => {
    const items = buildSyncImportItems(rootless, [
      { id: 'f1', name: 'a.txt', size: 1, relativePath: 'a.txt' },
      { id: 'f2', name: 'b.txt', size: 2, relativePath: 'Sub/b.txt' },
      { id: 'f3', name: 'c.txt', size: 3 },
    ]);

    expect(items.map((item) => item.relativePath)).toEqual([
      'a.txt',
      'Sub/b.txt',
      'c.txt',
    ]);
    // Linked to the sync, named by no synced folder: the pipeline files a
    // sync root only for a name it is given.
    for (const item of items) {
      expect(item).toMatchObject({
        isDirectlySelected: false,
        selectedParentId: 'folder-meetings',
        selectedParentName: '',
        selectedParentPath: '',
      });
    }
  });

  it('is what a sync with a folder of its own is not: nothing is rooted [ODRIVE-R15]', () => {
    const [rooted] = buildSyncImportItems(config, [
      { id: 'f1', name: 'a.txt', size: 1, relativePath: 'a.txt' },
    ]);
    const [flat] = buildSyncImportItems(rootless, [
      { id: 'f1', name: 'a.txt', size: 1, relativePath: 'a.txt' },
    ]);

    expect(rooted?.relativePath).toBe('Meetings/a.txt');
    expect(flat?.relativePath).toBe('a.txt');
  });
});

describe('selectDocumentsToPrune', () => {
  const currentIds = new Set(['f1']);

  it('prunes an auto document whose source file disappeared [ODRIVE-R1]', () => {
    expect(
      selectDocumentsToPrune('cfg-1', currentIds, [
        {
          documentId: 'doc-gone',
          externalItemId: 'f-removed',
          syncConfigId: 'cfg-1',
          sourceMode: 'auto',
        },
        {
          documentId: 'doc-kept',
          externalItemId: 'f1',
          syncConfigId: 'cfg-1',
          sourceMode: 'auto',
        },
      ]),
    ).toEqual(['doc-gone']);
  });

  it('never touches manual uploads or other configs [ODRIVE-R2]', () => {
    expect(
      selectDocumentsToPrune('cfg-1', currentIds, [
        {
          documentId: 'doc-manual',
          externalItemId: 'f-removed',
          syncConfigId: 'cfg-1',
          sourceMode: 'manual',
        },
        {
          documentId: 'doc-other-config',
          externalItemId: 'f-removed',
          syncConfigId: 'cfg-2',
          sourceMode: 'auto',
        },
        {
          documentId: 'doc-no-config',
          externalItemId: 'f-removed',
          sourceMode: 'auto',
        },
        {
          documentId: 'doc-no-external-id',
          syncConfigId: 'cfg-1',
          sourceMode: 'auto',
        },
      ]),
    ).toEqual([]);
  });
});
