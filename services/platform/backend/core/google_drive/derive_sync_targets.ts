/**
 * Derive Sync Targets - the mapping every drive import shares lives in
 * `core/cloud_import/derive_sync_targets.ts`; Google Drive reads it from here.
 */

export {
  deriveSyncTargets,
  type SyncTarget,
} from '../cloud_import/derive_sync_targets';
