// @vitest-environment node
/**
 * `POST /model-prices/refresh`: who may have the prices read again, how often,
 * and what each outcome of a reading answers.
 */

import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UsagePrices } from '../../../lib/shared/usage-metrics.ts';
import type { OrgEnv } from '../../auth/org.ts';
import { RateLimitExceededError } from '../../lib/rate-limit.ts';
import { createProviderSettingRoutes } from './routes.ts';

const { caller, prices, userLimit } = vi.hoisted(() => ({
  caller: { role: 'admin' },
  prices: { refreshModelPrices: vi.fn(), modelPriceStatus: vi.fn() },
  userLimit: vi.fn(),
}));
vi.mock('./model-prices.ts', async (original) => ({
  ...(await original<typeof import('./model-prices.ts')>()),
  ...prices,
}));
vi.mock('../../lib/rate-limit.ts', async (original) => ({
  ...(await original<typeof import('../../lib/rate-limit.ts')>()),
  checkUserRateLimit: userLimit,
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', { user: { id: 'ada' } } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (original) => ({
  ...(await original<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'org-a');
      c.set('orgMember', { role: caller.role } as never);
      await next();
    },
}));

const inUse: UsagePrices = {
  capturedAt: '2026-12-29T06:47:00.000Z',
  origin: 'refreshed',
  failed: false,
  automatic: true,
};

function refresh() {
  return createProviderSettingRoutes({
    // The route itself asks the database nothing.
    sql: vi.fn() as unknown as Sql,
    auth: {} as never,
  }).request('/model-prices/refresh?orgId=org-a', { method: 'POST' });
}

beforeEach(() => {
  caller.role = 'admin';
  userLimit.mockReset().mockResolvedValue(undefined);
  prices.refreshModelPrices.mockReset().mockResolvedValue('refreshed');
  prices.modelPriceStatus.mockReset().mockResolvedValue(inUse);
});

describe('POST /model-prices/refresh', () => {
  it.each(['owner', 'admin', 'developer'])(
    'reads the prices again for an %s and answers the ones in use [PROV-R7]',
    async (role) => {
      caller.role = role;
      const response = await refresh();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ prices: inUse });
      expect(prices.refreshModelPrices).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        { manual: true },
      );
    },
  );

  it('answers the prices in use when the last reading is recent enough', async () => {
    prices.refreshModelPrices.mockResolvedValue('current');
    const response = await refresh();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ prices: inUse });
  });

  it('reads nothing for a member, or for somebody who asked too often', async () => {
    caller.role = 'member';
    expect((await refresh()).status).toBe(403);
    caller.role = 'admin';
    userLimit.mockRejectedValue(
      new RateLimitExceededError('Rate limit exceeded.', 4_000),
    );
    const limited = await refresh();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('4');
    expect(prices.refreshModelPrices).not.toHaveBeenCalled();
  });

  it('says that the deployment reads no prices, or that OpenRouter did not answer', async () => {
    prices.refreshModelPrices.mockResolvedValue('off');
    const off = await refresh();
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: 'MODEL_PRICE_REFRESH_OFF' });
    prices.refreshModelPrices.mockResolvedValue('failed');
    const failed = await refresh();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'MODEL_PRICES_UNAVAILABLE' });
  });
});
