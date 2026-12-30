import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  readFilter,
  readPageQuery,
  readRange,
  readReportQuery,
  readSections,
} from './query.ts';

const NOW = Date.parse('2026-12-30T15:00:00Z');

/** What a route sees of a request. */
async function ask<T>(
  query: string,
  read: (c: Parameters<typeof readPageQuery>[0]) => T,
): Promise<T> {
  let seen: T | undefined;
  const app = new Hono();
  app.get('/', (c) => {
    seen = read(c);
    return c.text('ok');
  });
  await app.request(`/?${query}`);
  if (seen === undefined) throw new Error('the route did not run');
  return seen;
}

describe('the days a request asks for [MET-R1]', () => {
  it('are whole UTC days, both ends included', () => {
    expect(readRange({ from: '2026-11-01', to: '2026-11-30' }, NOW)).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
  });

  it('are the last thirty when it names none', () => {
    expect(readRange({}, NOW)).toEqual({
      from: '2026-12-01',
      to: '2026-12-30',
    });
  });

  it('end today at the latest: what lies ahead has no figures', () => {
    expect(readRange({ from: '2026-12-01', to: '2026-12-31' }, NOW)).toEqual({
      from: '2026-12-01',
      to: '2026-12-30',
    });
  });

  it.each([
    [{ from: '2026-12-01' }, 'to'],
    [{ to: '2026-12-01' }, 'from'],
    [{ from: '2026-12-02', to: '2026-12-01' }, 'to'],
    [{ from: '2026-02-30', to: '2026-03-01' }, 'to'],
    [{ from: '2025-01-01', to: '2026-12-01' }, 'to'],
    [{ from: 'yesterday', to: 'today' }, 'to'],
  ])('are refused, never guessed: %j', (params, path) => {
    expect(readRange(params, NOW)).toMatchObject({ path });
  });
});

describe('what a request narrows the metrics to [MET-R2]', () => {
  it('takes several values of a facet, in any order, each once', () => {
    expect(
      readFilter({ provider: ' openai, anthropic,openai ', team: '' }),
    ).toEqual({ provider: ['anthropic', 'openai'] });
  });

  it('refuses a value a closed facet does not know, by name', () => {
    expect(readFilter({ source: 'chat,telepathy' })).toMatchObject({
      path: 'source',
      message: expect.stringContaining('"telepathy" is not one of chat'),
    });
    expect(readFilter({ billing: 'free' })).toMatchObject({ path: 'billing' });
  });

  it('refuses more values than a facet takes', () => {
    const many = Array.from({ length: 51 }, (_, index) => `model-${index}`);
    expect(readFilter({ model: many.join(',') })).toMatchObject({
      path: 'model',
    });
  });

  it('answers a refusal in the shape every page reads', async () => {
    const refusal = await ask('from=2026-12-01', readPageQuery);
    if (!(refusal instanceof Response)) throw new Error('not refused');
    expect(refusal.status).toBe(400);
    expect(await refusal.json()).toMatchObject({
      error: 'INVALID_QUERY',
      message: expect.stringContaining('"to"'),
    });
  });
});

describe('the parts of a report [MET-R6]', () => {
  it('are all of them, or the named ones in the report’s order', () => {
    expect(readSections(undefined)).toEqual([
      'usage',
      'chats',
      'runs',
      'projects',
    ]);
    expect(readSections('runs,usage')).toEqual(['usage', 'runs']);
    expect(readSections('usage,weather')).toMatchObject({ path: 'sections' });
    expect(readSections('')).toMatchObject({ path: 'sections' });
  });

  it('come with the days, the filter and the language', async () => {
    expect(
      await ask(
        'from=2026-11-01&to=2026-11-30&source=agent&sections=usage&locale=de-CH',
        readReportQuery,
      ),
    ).toEqual({
      range: { from: '2026-11-01', to: '2026-11-30' },
      filter: { source: ['agent'] },
      sections: ['usage'],
      locale: 'de-CH',
    });
  });
});
