/**
 * Import Google Drive files into Knowledge Documents (one-time or sync).
 *
 * The pipeline itself is shared with the other drive sources
 * (`core/cloud_import/import_files.ts`); this module binds what names Google
 * Drive in it.
 */

import {
  importFilesFrom,
  type ImportFilesArgs,
  type ImportFilesDependencies as SharedImportFilesDependencies,
  type ImportFilesResult,
  type ImportSourceDescriptor,
} from '../cloud_import/import_files';

export type {
  ImportFileResult,
  ImportFilesResult,
  ImportItem,
} from '../cloud_import/import_files';

export type ImportFilesDependencies =
  SharedImportFilesDependencies<'google_drive'>;

const GOOGLE_DRIVE_SOURCE: ImportSourceDescriptor<'google_drive'> = {
  sourceProvider: 'google_drive',
  itemIdMetadataKey: 'googleDriveItemId',
  logTag: 'google_drive.importFiles',
};

export function importFiles(
  args: ImportFilesArgs,
  deps: ImportFilesDependencies,
): Promise<ImportFilesResult> {
  return importFilesFrom(GOOGLE_DRIVE_SOURCE, args, deps);
}
