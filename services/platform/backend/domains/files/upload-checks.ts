import type { TransactionSql } from 'postgres';

import {
  isImage,
  shouldRagIndexOnUpload,
} from '../../../lib/shared/file-types.ts';
import { queueDocumentRead } from '../knowledge/read-text.ts';
import {
  markRagQueued,
  markUploadUnsupportedIfNoExtractor,
} from '../knowledge/service.ts';
import { stampImageVisionMetadata } from './service.ts';

/**
 * What a file row just written starts: the read that puts a document through
 * the organization's secret scan and PII policy, and its index after it; an
 * image's page shape; the terminal state of a file no extractor reads. One
 * rule for every door that records a file a person added — the register door
 * and the restore of a task attachment's record — so the same file is checked
 * the same way whichever wrote its row. Audio and video are the transcription
 * lane's (`queueTranscription`), which the caller queues.
 *
 * Runs on the transaction that writes the row, so a crash between them can
 * never leave a row `queued` with no job — the state the watchdog would have
 * to guess about — or a file with no check at all.
 */
export async function queueUploadChecks(
  tx: TransactionSql,
  file: {
    readonly fileId: string;
    readonly organizationId: string;
    readonly fileName: string;
    readonly contentType: string;
    /** The caller's opt-out from indexing, which the row carries too. */
    readonly skipRagIndexing?: boolean;
  },
): Promise<void> {
  // Documents are read for the assistant, then indexed, server-side (the 0.4
  // saveFileMetadata `shouldIndex` branch). Without this the row keeps a NULL
  // status forever, the composer waits on a toast that never fires, and every
  // chat turn tells the model the file is "not machine-readable". The read
  // queues the index run once it is decided (`read-text.ts`).
  if (
    file.skipRagIndexing !== true &&
    shouldRagIndexOnUpload(file.fileName, file.contentType)
  ) {
    await markRagQueued(tx, file.fileId);
    await queueDocumentRead(tx, {
      fileId: file.fileId,
      organizationId: file.organizationId,
    });
  } else if (isImage(file.contentType)) {
    // An image needs a vision model to be read at all, and the ingest lane
    // refuses it before any byte is fetched — so the honest page shape is
    // stamped here instead (0.4 parity).
    await stampImageVisionMetadata(tx, file.fileId);
  } else if (file.skipRagIndexing !== true) {
    // A file this lane never queues and no extractor reads — a `.doc`, a
    // `.zip`, a hand-uploaded `.loop` — gets the terminal state a sync import
    // and the indexer give it, not an empty status that reads as indexing
    // never started; a `.log`, which the indexer reads, keeps its empty
    // status, and audio and video are the transcription lane's. Chat-bound or
    // not: a fresh chat registers its first attachments before the thread
    // exists, so a thread id here must not change the answer, and the turn's
    // own backstop (`queueRagIndexIfUnstarted`) gives the same one.
    await markUploadUnsupportedIfNoExtractor(tx, {
      id: file.fileId,
      fileName: file.fileName,
      contentType: file.contentType,
    });
  }
}
