import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Renovate opens its non-security updates once a week, one pull request per
 * ecosystem: a JavaScript, a Docker, a Python and a GitHub Actions group, so
 * a review reads one kind of change at a time and the workflow and image
 * updates, which touch CI and the shipped images, never ride along with a
 * package bump. Security updates stay ungrouped and immediate, majors open
 * apart from the weekly groups, and the lockstep groups (Bun, better-auth,
 * CodeMirror) cross ecosystems on purpose. The rules are evaluated here the
 * way Renovate applies them: in order, a later matching rule overriding an
 * earlier one, from the top-level minimumReleaseAge on. The presets the
 * config extends (config:recommended's monorepo groups) are not modelled.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));

type Rule = {
  description?: string;
  matchUpdateTypes?: string[];
  matchManagers?: string[];
  matchDatasources?: string[];
  matchPackageNames?: string[];
  groupName?: string | null;
  enabled?: boolean;
  [key: string]: unknown;
};
type CustomManager = {
  customType: string;
  managerFilePatterns: string[];
  matchStrings: string[];
  depNameTemplate?: string;
  datasourceTemplate?: string;
};
type Config = {
  minimumReleaseAge?: string | null;
  schedule?: string[];
  customManagers?: CustomManager[];
  packageRules?: Rule[];
  vulnerabilityAlerts?: Record<string, unknown>;
};
type Update = {
  packageName: string;
  manager: string;
  datasource: string;
  updateType: string;
};

const config = JSON.parse(
  readFileSync(join(root, '.github/renovate.json'), 'utf8'),
) as Config;
const rules = config.packageRules ?? [];

/** The matchers this evaluation understands; any other one fails the suite. */
const MATCHERS = new Set([
  'matchUpdateTypes',
  'matchManagers',
  'matchDatasources',
  'matchPackageNames',
]);

function nameMatches(patterns: string[], name: string) {
  return patterns.some((pattern) =>
    pattern.startsWith('/') && pattern.endsWith('/')
      ? new RegExp(pattern.slice(1, -1)).test(name)
      : pattern === name,
  );
}

function matches(rule: Rule, update: Update) {
  return (
    (rule.matchUpdateTypes?.includes(update.updateType) ?? true) &&
    (rule.matchManagers?.includes(update.manager) ?? true) &&
    (rule.matchDatasources?.includes(update.datasource) ?? true) &&
    (rule.matchPackageNames
      ? nameMatches(rule.matchPackageNames, update.packageName)
      : true)
  );
}

/** The group, switch and release age an update ends with after every rule applied. */
function resolve(update: Update) {
  let groupName: string | null = null;
  let enabled = true;
  let minimumReleaseAge = config.minimumReleaseAge ?? null;
  for (const rule of rules) {
    if (!matches(rule, update)) continue;
    if (rule.groupName !== undefined) groupName = rule.groupName;
    if (rule.enabled !== undefined) enabled = rule.enabled;
    if (rule.minimumReleaseAge !== undefined)
      minimumReleaseAge = rule.minimumReleaseAge as string | null;
  }
  return { groupName, enabled, minimumReleaseAge };
}

/** A package.json dependency: Renovate's bun manager owns them, since the repo locks with bun.lock. */
const npm = (packageName: string, updateType: string): Update => ({
  packageName,
  manager: 'bun',
  datasource: 'npm',
  updateType,
});

describe('Renovate groups non-security updates weekly per ecosystem', () => {
  test('every rule matches only on what this evaluation understands', () => {
    const unknown = rules.flatMap((rule) =>
      Object.keys(rule).filter(
        (key) => key.startsWith('match') && !MATCHERS.has(key),
      ),
    );
    expect(unknown).toEqual([]);
  });

  test('updates open in one weekly window', () => {
    expect(config.schedule).toEqual(['before 9am on monday']);
  });

  test.each<[string, Update, string]>([
    ['an npm patch', npm('zod', 'patch'), 'javascript packages'],
    ['an npm minor', npm('zod', 'minor'), 'javascript packages'],
    ['an npm range pin', npm('picomatch', 'pin'), 'javascript packages'],
    [
      'a Dockerfile digest',
      {
        packageName: 'debian',
        manager: 'dockerfile',
        datasource: 'docker',
        updateType: 'digest',
      },
      'docker images',
    ],
    [
      'a Dockerfile digest pin',
      {
        packageName: 'alpine',
        manager: 'dockerfile',
        datasource: 'docker',
        updateType: 'pinDigest',
      },
      'docker images',
    ],
    [
      'a Compose minor',
      {
        packageName: 'registry',
        manager: 'docker-compose',
        datasource: 'docker',
        updateType: 'minor',
      },
      'docker images',
    ],
    [
      'a custom regex image patch',
      {
        packageName: 'ghcr.io/distribution/distribution',
        manager: 'regex',
        datasource: 'docker',
        updateType: 'patch',
      },
      'docker images',
    ],
    [
      'a Python requirement minor',
      {
        packageName: 'openpyxl',
        manager: 'pip_requirements',
        datasource: 'pypi',
        updateType: 'minor',
      },
      'python packages',
    ],
    [
      'a GitHub Action digest',
      {
        packageName: 'actions/checkout',
        manager: 'github-actions',
        datasource: 'github-tags',
        updateType: 'digest',
      },
      'github actions',
    ],
    [
      'a Docker image a workflow runs',
      {
        packageName: 'alpine',
        manager: 'github-actions',
        datasource: 'docker',
        updateType: 'patch',
      },
      'github actions',
    ],
  ])('%s joins its ecosystem group', (_, update, group) => {
    expect(resolve(update)).toMatchObject({ groupName: group, enabled: true });
  });

  test.each<[string, Update]>([
    ['an npm major', npm('zod', 'major')],
    [
      'a Dockerfile major',
      {
        packageName: 'python',
        manager: 'dockerfile',
        datasource: 'docker',
        updateType: 'major',
      },
    ],
    [
      'a Python major',
      {
        packageName: 'openpyxl',
        manager: 'pip_requirements',
        datasource: 'pypi',
        updateType: 'major',
      },
    ],
  ])('%s opens apart from the weekly groups', (_, update) => {
    expect(resolve(update)).toMatchObject({ groupName: null, enabled: true });
  });

  test.each(['patch', 'digest', 'minor', 'major'])(
    'Bun moves as one: a %s waits as long in every manager that pins it',
    (updateType) => {
      const pins: Update[] = [
        npm('bun', updateType),
        {
          packageName: 'oven/bun',
          manager: 'dockerfile',
          datasource: 'docker',
          updateType,
        },
        {
          packageName: 'bun',
          manager: 'github-actions',
          datasource: 'npm',
          updateType,
        },
        { packageName: 'bun', manager: 'regex', datasource: 'npm', updateType },
      ];
      const resolved = pins.map((pin) => ({
        pin: `${pin.manager} ${pin.packageName}`,
        ...resolve(pin),
      }));
      const expected = resolve(pins[0]!);
      expect(expected.groupName).toBe('bun');
      expect(expected.enabled).toBe(true);
      expect(expected.minimumReleaseAge).not.toBeNull();
      expect(resolved).toEqual(
        pins.map((pin) => ({
          pin: `${pin.manager} ${pin.packageName}`,
          ...expected,
        })),
      );
    },
  );

  test('Renovate reads the setup-turbo Bun default, which no built-in manager sees', () => {
    const file = '.github/actions/setup-turbo/action.yml';
    const version = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ).packageManager.replace('bun@', '');
    const found = (config.customManagers ?? []).flatMap((manager) =>
      manager.managerFilePatterns.some((pattern) =>
        new RegExp(pattern.slice(1, -1)).test(file),
      )
        ? manager.matchStrings.flatMap((matchString) =>
            [
              ...readFileSync(join(root, file), 'utf8').matchAll(
                new RegExp(matchString, 'g'),
              ),
            ].map((match) => ({
              depName: manager.depNameTemplate,
              datasource: manager.datasourceTemplate,
              currentValue: match.groups?.currentValue,
            })),
          )
        : [],
    );
    expect(found).toEqual([
      { depName: 'bun', datasource: 'npm', currentValue: version },
    ]);
  });

  test.each<[string, string]>([
    ['better-auth', 'better-auth'],
    ['@simplewebauthn/server', 'better-auth'],
    ['@codemirror/view', 'codemirror'],
    ['@lezer/common', 'codemirror'],
  ])('%s keeps its lockstep group over the ecosystem one', (name, group) => {
    expect(resolve(npm(name, 'minor')).groupName).toBe(group);
  });

  test.each([
    'convex',
    'convex-helpers',
    '@convex-dev/auth',
    'ai',
    '@ai-sdk/openai',
  ])('%s stays a manual upgrade', (name) => {
    expect(resolve(npm(name, 'patch')).enabled).toBe(false);
  });

  test('security updates are never grouped and never wait for the window', () => {
    expect(config.vulnerabilityAlerts).toMatchObject({
      enabled: true,
      groupName: null,
      schedule: [],
      minimumReleaseAge: null,
      prCreation: 'immediate',
    });
  });

  test('the stabilization ages carry no group, so they never split one', () => {
    const ages = rules.filter(
      (rule) =>
        rule.minimumReleaseAge !== undefined &&
        rule.matchPackageNames === undefined &&
        rule.matchManagers === undefined,
    );
    expect(ages.length).toBeGreaterThan(0);
    expect(ages.filter((rule) => rule.groupName !== undefined)).toEqual([]);
  });
});
