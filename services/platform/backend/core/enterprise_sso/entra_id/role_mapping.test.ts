import { describe, expect, it } from 'vitest';

import type { RoleMappingRule, SsoUserInfo } from '../types';
import { mapEntraRoleToPlatformRole } from './role_mapping';

const baseUser: SsoUserInfo = {
  externalId: 'user-1',
  email: 'user@example.com',
  name: 'User One',
};

describe('mapEntraRoleToPlatformRole (#1506)', () => {
  it('matches group rules against the user groups', () => {
    const rules: RoleMappingRule[] = [
      { source: 'group', pattern: 'platform-admin*', targetRole: 'admin' },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        groups: ['platform-admins', 'everyone'],
      }),
    ).toBe('admin');
  });

  it('falls back to the default role when no group matches', () => {
    const rules: RoleMappingRule[] = [
      { source: 'group', pattern: 'platform-admin*', targetRole: 'admin' },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        groups: ['everyone'],
      }),
    ).toBe('member');
  });

  it('matches claim rules via a dot-path into rawClaims (string array)', () => {
    const rules: RoleMappingRule[] = [
      {
        source: 'claim',
        claim: 'realm_access.roles',
        pattern: '*admin*',
        targetRole: 'admin',
      },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        rawClaims: { realm_access: { roles: ['uma', 'platform-admin'] } },
      }),
    ).toBe('admin');
  });

  it('matches claim rules against a single string claim value', () => {
    const rules: RoleMappingRule[] = [
      {
        source: 'claim',
        claim: 'department',
        pattern: 'engineering',
        targetRole: 'developer',
      },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        rawClaims: { department: 'Engineering' },
      }),
    ).toBe('developer');
  });

  it('skips claim rules without a claim path or without rawClaims', () => {
    const noPath: RoleMappingRule[] = [
      { source: 'claim', pattern: '*', targetRole: 'admin' },
    ];
    expect(
      mapEntraRoleToPlatformRole(noPath, 'member', {
        ...baseUser,
        rawClaims: { anything: 'x' },
      }),
    ).toBe('member');

    const withPath: RoleMappingRule[] = [
      { source: 'claim', claim: 'roles', pattern: '*', targetRole: 'admin' },
    ];
    expect(mapEntraRoleToPlatformRole(withPath, 'member', baseUser)).toBe(
      'member',
    );
  });

  it('ignores non-string entries in a claim array', () => {
    const rules: RoleMappingRule[] = [
      { source: 'claim', claim: 'roles', pattern: '*', targetRole: 'admin' },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        rawClaims: { roles: [42, { nested: true }, null] },
      }),
    ).toBe('member');
  });

  it('keeps first-match-wins ordering across mixed rule sources', () => {
    const rules: RoleMappingRule[] = [
      { source: 'group', pattern: 'editors', targetRole: 'editor' },
      {
        source: 'claim',
        claim: 'realm_access.roles',
        pattern: 'platform-admin',
        targetRole: 'admin',
      },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        groups: ['editors'],
        rawClaims: { realm_access: { roles: ['platform-admin'] } },
      }),
    ).toBe('editor');
  });

  it('matches app role rules against the app role values, case-insensitively', () => {
    const rules: RoleMappingRule[] = [
      { source: 'appRole', pattern: 'administrator', targetRole: 'admin' },
      { source: 'appRole', pattern: 'tale.*', targetRole: 'editor' },
    ];
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        appRoles: ['Tale.Editor', 'Administrator'],
      }),
    ).toBe('admin');
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        appRoles: ['Tale.Editor'],
      }),
    ).toBe('editor');
    expect(
      mapEntraRoleToPlatformRole(rules, 'member', {
        ...baseUser,
        appRoles: [],
      }),
    ).toBe('member');
  });

  describe('group rules by ID [SSO-R24]', () => {
    const GROUP_ID = '3f2b8c1e-7a4d-4e9b-9c55-0d1a2b3c4d5e';
    const byId: RoleMappingRule[] = [
      {
        source: 'group',
        matchBy: 'id',
        pattern: GROUP_ID,
        targetRole: 'admin',
      },
    ];

    it('matches the group ID', () => {
      expect(
        mapEntraRoleToPlatformRole(byId, 'member', {
          ...baseUser,
          groups: ['Platform admins'],
          groupIds: [GROUP_ID],
        }),
      ).toBe('admin');
    });

    it('never matches a group name', () => {
      expect(
        mapEntraRoleToPlatformRole(byId, 'member', {
          ...baseUser,
          groups: [GROUP_ID],
          groupIds: ['another-id'],
        }),
      ).toBe('member');
      expect(
        mapEntraRoleToPlatformRole(byId, 'member', {
          ...baseUser,
          groups: [GROUP_ID],
        }),
      ).toBe('member');
    });

    it('reads a GUID in either case, any other ID exactly', () => {
      expect(
        mapEntraRoleToPlatformRole(byId, 'member', {
          ...baseUser,
          groupIds: [GROUP_ID.toUpperCase()],
        }),
      ).toBe('admin');
      const named: RoleMappingRule[] = [
        {
          source: 'group',
          matchBy: 'id',
          pattern: '/ops',
          targetRole: 'admin',
        },
      ];
      const roleFor = (groupId: string) =>
        mapEntraRoleToPlatformRole(named, 'member', {
          ...baseUser,
          groupIds: [groupId],
        });
      expect(roleFor('/ops')).toBe('admin');
      expect(roleFor('/Ops')).toBe('member');
      expect(roleFor('/ops/night')).toBe('member');
    });

    it('treats a wildcard as a plain character and an empty ID as no match', () => {
      for (const pattern of ['*', '3f2b8c1e*', '', ' ']) {
        expect(
          mapEntraRoleToPlatformRole(
            [{ source: 'group', matchBy: 'id', pattern, targetRole: 'admin' }],
            'member',
            { ...baseUser, groupIds: [GROUP_ID, ''] },
          ),
        ).toBe('member');
      }
    });

    it('keeps a stored rule by name matching names alone', () => {
      const byName: RoleMappingRule[] = [
        { source: 'group', pattern: 'platform-*', targetRole: 'admin' },
      ];
      expect(
        mapEntraRoleToPlatformRole(byName, 'member', {
          ...baseUser,
          groups: ['Platform-admins'],
          groupIds: [GROUP_ID],
        }),
      ).toBe('admin');
      expect(
        mapEntraRoleToPlatformRole(byName, 'member', {
          ...baseUser,
          groups: ['everyone'],
          groupIds: ['platform-admins'],
        }),
      ).toBe('member');
    });
  });
});
