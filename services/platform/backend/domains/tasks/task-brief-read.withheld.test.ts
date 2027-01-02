// @vitest-environment node

/**
 * What the brief of a task's run says of each attachment: the verdict of the
 * organization's checks, read from the file's row. A file without a row has
 * no verdict, so no tool may take it. Postgres proves the same over real rows
 * and real bytes in `attachment-records.integration.ts`.
 */

import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { readTaskBrief } from './task-brief-read.ts';

const CHECKED = 's3:tale/acme/notes';
const REFUSED = 's3:tale/acme/keys';
const NO_RECORD = 's3:tale/acme/old-keys';

const cleared = {
  textStatus: 'ready',
  textErrorCode: null,
  ragStatus: 'completed',
  ragErrorCode: null,
};

/** A `sql` stand-in for the brief's reads: one task with three attachments
 * and a deliverable, and `rows` as the files the ledger records. */
function briefSql(rows: readonly Record<string, unknown>[]): Sql {
  const tag = (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('FROM app.tasks')) {
      return Promise.resolve([
        {
          title: 'Rotate the keys',
          description: null,
          labelIds: [],
          number: 7,
          projectId: 'p-1',
          attachments: [
            { fileId: CHECKED, fileName: 'notes.md' },
            { fileId: REFUSED, fileName: 'keys.txt' },
            { fileId: NO_RECORD, fileName: 'old-keys.txt' },
          ],
          outputs: [{ fileId: 's3:tale/acme/report', fileName: 'report.md' }],
          organizationId: 'org-1',
        },
      ]);
    }
    if (text.includes('FROM app.file_metadata')) return Promise.resolve(rows);
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tag call is all the reads make
  return tag as unknown as Sql;
}

describe('the attachments a run’s brief withholds [TASK-R113]', () => {
  it('withholds a file without a record, and keeps what the records say of the others', async () => {
    const brief = await readTaskBrief(
      briefSql([
        { ref: CHECKED, ...cleared },
        {
          ref: REFUSED,
          ...cleared,
          textStatus: 'refused',
          textErrorCode: 'secret_detected',
        },
      ]),
      't-1',
    );
    expect(brief?.attachments).toEqual([
      { fileId: CHECKED, fileName: 'notes.md' },
      {
        fileId: REFUSED,
        fileName: 'keys.txt',
        withheld: 'secret-detected',
      },
      { fileId: NO_RECORD, fileName: 'old-keys.txt', withheld: 'unchecked' },
    ]);
  });

  it('says nothing of a deliverable, which the checks do not guard', async () => {
    const brief = await readTaskBrief(briefSql([]), 't-1');
    expect(brief?.outputs).toEqual([
      { fileId: 's3:tale/acme/report', fileName: 'report.md' },
    ]);
  });
});
