/**
 * The reads of a chat's pictures are held and booked as the person's
 * [CHAT-R52]: a token-priced direct call on the `image-read` lane under the
 * subject the turn names — the member, the key that sent the message, the
 * chat's project, and the label `image-read` — held before the read and
 * booked in the hold's place. The direct-call helpers are stand-ins.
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

const { imageReadMeter } = await import('./image-read-meter.ts');

const SQL = {} as Sql;
const SUBJECT = {
  userId: 'user-1',
  agentSlug: 'image-read',
  apiKeyId: 'key-1',
  projectIds: ['project-1'],
};
const LEASE = {
  organizationId: 'org-1',
  sessionId: 'direct-call:image-read',
  execId: 'e1',
  subject: SUBJECT,
};

describe('imageReadMeter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('holds each read under the turn’s subject on its own lane, and books it in the hold’s place [CHAT-R52]', async () => {
    mocks.openTokenCall.mockResolvedValue({ allowed: true, lease: LEASE });
    const meter = imageReadMeter(SQL, {
      organizationId: 'org-1',
      subject: SUBJECT,
    });

    await expect(
      meter.open({
        provider: 'visionco',
        model: 'qwen-vl',
        promptTokens: 4_096,
        maxOutputTokens: 2_500,
      }),
    ).resolves.toEqual({ lease: LEASE });
    expect(mocks.openTokenCall).toHaveBeenCalledWith(SQL, {
      organizationId: 'org-1',
      provider: 'visionco',
      model: 'qwen-vl',
      lane: 'image-read',
      subject: SUBJECT,
      promptTokens: 4_096,
      maxOutputTokens: 2_500,
      maxDurationMs: 2 * 60 * 1000,
    });

    await meter.settle(LEASE, {
      provider: 'visionco',
      model: 'qwen-vl',
      inputTokens: 1_500,
      outputTokens: 120,
    });
    expect(mocks.settleTokenCall).toHaveBeenCalledWith(SQL, LEASE, {
      organizationId: 'org-1',
      provider: 'visionco',
      model: 'qwen-vl',
      inputTokens: 1_500,
      outputTokens: 120,
    });
  });

  it('answers a member at a limit with no lease, so no read is made [CHAT-R52]', async () => {
    mocks.openTokenCall.mockResolvedValue({
      allowed: false,
      reason: 'Your monthly limit is reached.',
    });
    const meter = imageReadMeter(SQL, {
      organizationId: 'org-1',
      subject: SUBJECT,
    });

    await expect(
      meter.open({
        provider: 'visionco',
        model: 'qwen-vl',
        promptTokens: 4_096,
        maxOutputTokens: 2_500,
      }),
    ).resolves.toBeNull();
    expect(mocks.settleTokenCall).not.toHaveBeenCalled();
  });
});
