'use node';

/**
 * Reads a harness's own record of its calls out of the session it ran in
 * (`lib/harnesses/records.ts` says what is read and why): one short program
 * over the session's exec channel, which every backend has — a container on
 * the server, a connected device's, a machine that runs its own harness.
 *
 * Best-effort by contract: a session that is gone or does not answer costs
 * the turn its exact figures, never its settle. The caller then books what
 * the stream said, and the next turn of the conversation reads from where the
 * last successful read stopped.
 */

import { randomUUID } from 'node:crypto';

import {
  HARNESS_RECORDS,
  type HarnessRecords,
  type RecordsStart,
} from '../../../../lib/harnesses/records';
import { drainSessionExecResilient } from './helpers/session_client';

const READ_TIMEOUT_MS = 20_000;

export async function readHarnessRecords(args: {
  sessionId: string;
  harness: string;
  /** The harness's own id of the conversation the turn ran in. */
  conversationId: string;
  from: RecordsStart;
}): Promise<HarnessRecords | null> {
  const reader = HARNESS_RECORDS[args.harness];
  if (reader === undefined) return null;
  try {
    const result = await drainSessionExecResilient(
      args.sessionId,
      {
        execId: randomUUID(),
        command: reader.command(args.conversationId, args.from),
        cwd: '/agent',
        collectOutput: true,
        timeoutMs: READ_TIMEOUT_MS,
      },
      AbortSignal.timeout(READ_TIMEOUT_MS + 10_000),
    );
    if (
      result.status !== 'completed' ||
      (result.exitCode ?? 0) !== 0 ||
      // Part of a list of calls is no account of them.
      result.truncated.stdout
    ) {
      console.warn(
        `[harness-records] ${args.sessionId}: reading ${args.harness}'s records ended ${result.status} (exit ${result.exitCode ?? 'none'}${result.truncated.stdout ? ', cut short' : ''}); the turn books what its stream reported`,
      );
      return null;
    }
    return reader.parse(
      Buffer.from(result.stdoutBase64, 'base64').toString('utf8'),
      args.from,
    );
  } catch (error) {
    console.warn(
      `[harness-records] ${args.sessionId}: could not read ${args.harness}'s records; the turn books what its stream reported:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
