import { describe, expect, it } from 'vitest';

import {
  issueProvenance,
  readTaskProvenance,
  taskProvenanceSchema,
} from './task-provenance';

const repository = { repositoryId: 4242, fullName: 'example/web' };

describe('a task’s provenance', () => {
  it('reads what the issue sync records', () => {
    const provenance = {
      system: 'github',
      repository,
      author: { login: 'octocat', association: 'NONE' },
    };
    expect(readTaskProvenance(provenance)).toEqual(provenance);
    const forgejo = {
      system: 'forgejo',
      repository: { endpoint: 'https://git.example', ...repository },
      author: { login: 'octocat' },
    };
    expect(readTaskProvenance(forgejo)).toEqual(forgejo);
    expect(readTaskProvenance({ system: 'glitchtip' })).toEqual({
      system: 'glitchtip',
    });
  });

  it('reads none, and nothing it cannot read, as none', () => {
    expect(readTaskProvenance(null)).toBeNull();
    expect(readTaskProvenance(undefined)).toBeNull();
    expect(readTaskProvenance({ system: 'jira' })).toBeNull();
    expect(
      readTaskProvenance({
        system: 'github',
        repository,
        author: { login: '' },
      }),
    ).toBeNull();
    expect(
      readTaskProvenance({
        system: 'github',
        repository,
        author: { login: 'octocat', association: 'MAINTAINER' },
      }),
    ).toBeNull();
  });

  // A standing holds on one repository: without it, an OWNER of a
  // repository anyone could create would read as trusted.
  it('never records an author without the repository their standing holds on', () => {
    expect(
      taskProvenanceSchema.safeParse({
        system: 'github',
        author: { login: 'octocat', association: 'OWNER' },
      }).success,
    ).toBe(false);
  });

  it('names the instance of a Forgejo repository, and none of a GitHub one', () => {
    expect(
      taskProvenanceSchema.safeParse({ system: 'forgejo', repository }).success,
    ).toBe(false);
    expect(
      taskProvenanceSchema.safeParse({
        system: 'github',
        repository: { endpoint: 'https://github.example', ...repository },
      }).success,
    ).toBe(false);
    expect(
      taskProvenanceSchema.safeParse({ system: 'glitchtip', repository })
        .success,
    ).toBe(false);
  });

  it('refuses a field it does not know', () => {
    expect(
      taskProvenanceSchema.safeParse({ system: 'github', trusted: true })
        .success,
    ).toBe(false);
    expect(
      taskProvenanceSchema.safeParse({
        system: 'github',
        repository: { ...repository, trusted: true },
      }).success,
    ).toBe(false);
  });
});

describe('the provenance the issue sync records', () => {
  const issue = {
    id: '1',
    title: 'Login page 500',
    description: '',
    url: 'https://github.com/example/web/issues/7',
    state: 'open' as const,
    syncedAt: 0,
    repositoryId: 4242,
    number: 7,
  };
  const author = { login: 'octocat', association: 'OWNER' as const };

  it('records the tracker, the repository and the author', () => {
    expect(
      issueProvenance({ system: 'github', issue, author, repository }),
    ).toEqual({ system: 'github', repository, author });
  });

  it('records no author without the repository the issue was read from', () => {
    expect(issueProvenance({ system: 'github', issue, author })).toEqual({
      system: 'github',
    });
    expect(
      issueProvenance({
        system: 'github',
        issue,
        author,
        repository: { repositoryId: 99, fullName: 'mallory/web' },
      }),
    ).toEqual({ system: 'github' });
  });

  it('records the tracker alone when the repository cannot be read', () => {
    // A Forgejo repository must name its instance.
    expect(
      issueProvenance({ system: 'forgejo', issue, author, repository }),
    ).toEqual({ system: 'forgejo' });
  });
});
