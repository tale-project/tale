/**
 * The meter every small model call of a chat's person goes through holds the
 * call under the lane and the longest hold it is given, answers a refusal as
 * no lease, and books or releases only a lease it issued. The direct-call
 * helpers are stand-ins; each lane's own test names its lane and its label.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openTokenCall: vi.fn(),
  settleTokenCall: vi.fn(async () => 'settled'),
  releaseDirectCall: vi.fn(async () => undefined),
}));

vi.mock('../governance/direct-calls.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/direct-calls.ts')>()),
  openTokenCall: mocks.openTokenCall,
  settleTokenCall: mocks.settleTokenCall,
  releaseDirectCall: mocks.releaseDirectCall,
}));

const { tokenCallMeter } = await import('./token-call-meter.ts');

const SQL = {} as Sql;
const SUBJECT = {
  userId: 'user-1',
  agentSlug: 'a-lane-label',
  apiKeyId: 'key-1',
  projectIds: ['project-1'],
};
const LEASE = {
  organizationId: 'org-1',
  sessionId: 'direct-call:a-lane',
  execId: 'e1',
  subject: SUBJECT,
};
const CALL = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  promptTokens: 4_096,
  maxOutputTokens: 2_500,
};

describe('tokenCallMeter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('holds a call under the lane and the longest hold it is given, and books it in the hold’s place', async () => {
    mocks.openTokenCall.mockResolvedValue({ allowed: true, lease: LEASE });
    const meter = tokenCallMeter(SQL, {
      organizationId: 'org-1',
      subject: SUBJECT,
      lane: 'a-lane',
      maxDurationMs: 45_000,
    });

    await expect(meter.open(CALL)).resolves.toEqual({ lease: LEASE });
    expect(mocks.openTokenCall).toHaveBeenCalledWith(SQL, {
      organizationId: 'org-1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      lane: 'a-lane',
      subject: SUBJECT,
      promptTokens: 4_096,
      maxOutputTokens: 2_500,
      maxDurationMs: 45_000,
    });

    await meter.settle(LEASE, {
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 1_800,
      outputTokens: 420,
    });
    expect(mocks.settleTokenCall).toHaveBeenCalledWith(SQL, LEASE, {
      organizationId: 'org-1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 1_800,
      outputTokens: 420,
    });
  });

  it('answers a refusal with no lease, and leaves what it did not issue alone', async () => {
    mocks.openTokenCall.mockResolvedValue({ allowed: false, reason: 'x' });
    const meter = tokenCallMeter(SQL, {
      organizationId: 'org-1',
      subject: SUBJECT,
      lane: 'a-lane',
      maxDurationMs: 45_000,
    });

    await expect(meter.open(CALL)).resolves.toBeNull();
    await meter.settle('not-a-lease', {
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 1,
      outputTokens: 1,
    });
    await meter.release(undefined);
    expect(mocks.settleTokenCall).not.toHaveBeenCalled();
    expect(mocks.releaseDirectCall).not.toHaveBeenCalled();

    await meter.release(LEASE);
    expect(mocks.releaseDirectCall).toHaveBeenCalledWith(SQL, LEASE);
  });
});
