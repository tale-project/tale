import { describe, expect, it } from 'vitest';

import { readTaskProvenance, taskProvenanceSchema } from './task-provenance';

describe('a task’s provenance', () => {
  it('reads what the issue sync records', () => {
    const provenance = {
      system: 'github',
      author: { login: 'octocat', association: 'NONE' },
    };
    expect(readTaskProvenance(provenance)).toEqual(provenance);
    expect(readTaskProvenance({ system: 'glitchtip' })).toEqual({
      system: 'glitchtip',
    });
  });

  it('reads none, and nothing it cannot read, as none', () => {
    expect(readTaskProvenance(null)).toBeNull();
    expect(readTaskProvenance(undefined)).toBeNull();
    expect(readTaskProvenance({ system: 'jira' })).toBeNull();
    expect(
      readTaskProvenance({ system: 'github', author: { login: '' } }),
    ).toBeNull();
    expect(
      readTaskProvenance({
        system: 'github',
        author: { login: 'octocat', association: 'MAINTAINER' },
      }),
    ).toBeNull();
  });

  it('refuses a field it does not know', () => {
    expect(
      taskProvenanceSchema.safeParse({ system: 'github', trusted: true })
        .success,
    ).toBe(false);
  });
});
