import { describe, expect, it } from 'vitest';

import { keepsCommittedReleases } from './snapshot';

describe('keepsCommittedReleases', () => {
  it('fetches when the variable is unset or empty', () => {
    expect(keepsCommittedReleases({})).toBe(false);
    expect(keepsCommittedReleases({ TALE_RELEASES_SNAPSHOT: '' })).toBe(false);
  });

  it('keeps the committed snapshot when told to', () => {
    expect(
      keepsCommittedReleases({ TALE_RELEASES_SNAPSHOT: 'committed' }),
    ).toBe(true);
  });

  it('refuses any other value rather than guess', () => {
    expect(() =>
      keepsCommittedReleases({ TALE_RELEASES_SNAPSHOT: 'true' }),
    ).toThrow('the one value it takes is "committed"');
  });
});
