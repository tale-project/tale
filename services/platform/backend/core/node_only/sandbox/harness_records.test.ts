/**
 * Reading a harness's records out of a session never costs a turn its
 * settle: whatever goes wrong there answers `null`, and the caller books what
 * the stream said.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HARNESS_RECORDS } from '../../../../lib/harnesses/records';
import { loadHarnesses } from '../../lib/providers/load_system_config';

const client = vi.hoisted(() => ({ drainSessionExecResilient: vi.fn() }));
vi.mock('./helpers/session_client', () => client);

const { readHarnessRecords } = await import('./harness_records');

const ARGS = {
  sessionId: 'pa-alice',
  harness: 'codex',
  conversationId: 'thread-1',
  from: {},
};
const result = (stdout: string, overrides: Record<string, unknown> = {}) => ({
  status: 'completed',
  exitCode: 0,
  stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
  stderrBase64: '',
  truncated: { stdout: false, stderr: false },
  ...overrides,
});
const CALL = [
  '{"now":"2026-12-29T10:00:09Z"}',
  '{"thread":true}',
  '{"model":"gpt-5.6-sol"}',
  '{"at":"2026-12-29T10:00:00.500Z","total":{"input_tokens":7},"last":{"input_tokens":7,"output_tokens":3}}',
].join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('readHarnessRecords', () => {
  it('runs the harness’s program in the session, once, and reads what it printed', async () => {
    client.drainSessionExecResilient.mockResolvedValue(result(CALL));
    await expect(readHarnessRecords(ARGS)).resolves.toMatchObject({
      models: [{ model: 'gpt-5.6-sol', inputTokens: 7, outputTokens: 3 }],
    });
    expect(client.drainSessionExecResilient).toHaveBeenCalledTimes(1);
    const [sessionId, body] = client.drainSessionExecResilient.mock.calls[0];
    expect(sessionId).toBe('pa-alice');
    expect(body).toMatchObject({
      command: ['sh', '-c', expect.any(String), 'tale-usage', 'thread-1', ''],
      collectOutput: true,
    });
  });

  it('asks a session nothing for a harness that keeps no records', async () => {
    await expect(
      readHarnessRecords({ ...ARGS, harness: 'cursor' }),
    ).resolves.toBeNull();
    expect(client.drainSessionExecResilient).not.toHaveBeenCalled();
  });

  it.each([
    ['part of a list', { truncated: { stdout: true, stderr: false } }],
    ['a program that failed', { exitCode: 2 }],
    ['one that was ended', { status: 'timeout', exitCode: null }],
  ])('takes %s for no account at all', async (_label, overrides) => {
    client.drainSessionExecResilient.mockResolvedValue(result(CALL, overrides));
    await expect(readHarnessRecords(ARGS)).resolves.toBeNull();
  });

  it('answers nothing for a session that is gone', async () => {
    client.drainSessionExecResilient.mockRejectedValue(
      new Error('session not found'),
    );
    await expect(readHarnessRecords(ARGS)).resolves.toBeNull();
  });
});

it('reads the records of every runtime that can run on a subscription [GOV-R27]', () => {
  // No gateway sees such a call, and a turn that was stopped reports none: a
  // new runtime needs a reader of its own (`lib/harnesses/records.ts`).
  const onSubscription = loadHarnesses()
    .filter((harness) => harness.subscription !== undefined)
    .map((harness) => harness.slug);
  expect(onSubscription.toSorted()).toEqual(
    Object.keys(HARNESS_RECORDS).toSorted(),
  );
});
