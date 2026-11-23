import { describe, expect, test } from 'bun:test';

import {
  BUILD_SERVICES,
  BUILD_FILTERS,
  buildScope,
  CLI_INCUS_PARKED,
  cliIncusParked,
  cliIncusRequired,
  e2eScope,
  CI_JOBS,
  COMPOSE_SERVICES,
  evaluateReadiness,
  requiresFullScope,
  scopeBoolean,
  validateScope,
} from './ci-ready';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const pr = () => ({
  base: { sha: A },
  head: { sha: B, repo: { fork: false } },
  changed_files: 2,
  draft: false,
});
type Job = { result: string; outputs: Record<string, string> };
function fixture(workflow: keyof typeof CI_JOBS, event = 'pull_request') {
  const needs: Record<string, Job> = Object.fromEntries(
    CI_JOBS[workflow].map((id) => [id, { result: 'success', outputs: {} }]),
  );
  if (needs['candidate-source']) needs['candidate-source'].result = 'skipped';
  if (needs['candidate-gate']) needs['candidate-gate'].result = 'skipped';
  if (needs.release) needs.release.result = 'skipped';
  if (needs['pr-scope'])
    needs['pr-scope'].outputs = { run: 'true', full: 'false' };
  if (workflow === 'cli-incus-e2e') {
    needs['pr-scope']!.outputs.required = 'true';
    needs['pr-scope']!.outputs.parked = 'false';
  }
  if (needs['integration-scope'])
    needs['integration-scope'].outputs = { run: 'true' };
  if (workflow === 'build') {
    needs['smoke-test-fork']!.result = 'skipped';
    needs['image-validate-fork']!.result = 'skipped';
    needs.changes!.outputs = {
      services: JSON.stringify(BUILD_SERVICES),
      scannable_services: JSON.stringify(COMPOSE_SERVICES),
      ci_tests: 'true',
      stack: 'true',
      storybook: 'true',
    };
  }
  if (workflow === 'e2e')
    needs.scope!.outputs = {
      platform: 'true',
      static_services: '["web","docs","session-manager"]',
    };
  return {
    workflow,
    event,
    payload: { pull_request: pr() },
    source: C,
    needs,
  };
}

/** Every subset of the names, the empty one first. */
const subsets = (names: string[]) =>
  names.reduce<string[][]>(
    (all, name) => all.flatMap((set) => [set, [...set, name]]),
    [[]],
  );

describe('native CI readiness', () => {
  for (const workflow of Object.keys(CI_JOBS) as (keyof typeof CI_JOBS)[]) {
    test(`${workflow}: ordinary and ready success`, () => {
      const verdict = evaluateReadiness(fixture(workflow));
      expect(verdict.reasons).toEqual([]);
      expect(verdict.passed).toBe(true);
      expect(verdict.jobs.map((job) => job.job).toSorted()).toEqual(
        [...CI_JOBS[workflow]].toSorted(),
      );
      const input = fixture(workflow);
      input.payload.pull_request.draft = true;
      expect(evaluateReadiness(input).passed).toBe(false);
      input.payload.pull_request.draft = false;
      expect(evaluateReadiness(input).passed).toBe(true);
    });

    test(`${workflow}: failures, cancellations, missing and unexpected skips fail closed`, () => {
      for (const id of CI_JOBS[workflow]) {
        for (const result of [
          'failure',
          'cancelled',
          'skipped',
          '',
          'neutral',
          'timed_out',
        ]) {
          const input = fixture(workflow);
          const original = input.needs[id]!.result;
          if (result === original) continue;
          input.needs[id]!.result = result;
          expect(evaluateReadiness(input).passed, `${id}/${result}`).toBe(
            false,
          );
        }
        const missing = fixture(workflow);
        delete missing.needs[id];
        expect(evaluateReadiness(missing).passed, `missing ${id}`).toBe(false);
      }
      const extra = fixture(workflow);
      extra.needs['new-unclassified-proof'] = {
        result: 'success',
        outputs: {},
      };
      expect(evaluateReadiness(extra).passed).toBe(false);
    });

    test(`${workflow}: a newer native failed rerun cannot borrow a prior success`, () => {
      const input = fixture(workflow);
      expect(evaluateReadiness(input).passed).toBe(true);
      const id = evaluateReadiness(input).jobs.find(
        (job) => job.policy === 'required',
      )!.job;
      input.needs[id]!.result = 'failure';
      expect(evaluateReadiness(input).passed).toBe(false);
      input.needs[id]!.result = 'cancelled';
      expect(evaluateReadiness(input).passed).toBe(false);
      input.needs[id]!.result = 'success';
      expect(evaluateReadiness(input).passed).toBe(true);
    });
  }

  test('Checks requires each native Unit lane even when its aggregate reports success', () => {
    for (const id of ['test-platform-shards', 'test-workspaces']) {
      for (const result of ['failure', 'cancelled', 'skipped', '']) {
        const input = fixture('checks');
        expect(input.needs.test!.result).toBe('success');
        input.needs[id]!.result = result;
        expect(evaluateReadiness(input).passed, `${id}/${result}`).toBe(false);
      }
      const missing = fixture('checks');
      delete missing.needs[id];
      expect(evaluateReadiness(missing).passed, `missing ${id}`).toBe(false);
    }
  });

  test.each(['build', 'e2e', 'cli', 'security'] as const)(
    '%s: an explicit irrelevant scope permits only the corresponding skips',
    (workflow) => {
      const input = fixture(workflow);
      for (const [id, job] of Object.entries(input.needs)) {
        if (id !== 'pr-scope') job.result = 'skipped';
      }
      input.needs['pr-scope']!.outputs = { run: 'false', full: 'false' };
      expect(evaluateReadiness(input).passed).toBe(true);
      for (const value of ['', 'False', '0', 'null', 'yes']) {
        input.needs['pr-scope']!.outputs.run = value;
        expect(evaluateReadiness(input).passed).toBe(false);
      }
      input.needs['pr-scope']!.outputs = { run: 'false', full: 'true' };
      expect(evaluateReadiness(input).passed).toBe(false);
      input.needs['pr-scope']!.result = 'failure';
      input.needs['pr-scope']!.outputs = { run: 'false', full: 'false' };
      expect(evaluateReadiness(input).passed).toBe(false);
    },
  );

  test('E2E requires exactly the applicable platform and static service proofs', () => {
    const everyStatic = ['web', 'docs', 'session-manager'];
    for (const platform of [false, true]) {
      for (const services of subsets(everyStatic)) {
        const input = fixture('e2e');
        input.needs.scope!.outputs = {
          platform: String(platform),
          static_services: JSON.stringify(services),
        };
        input.needs.build!.result = platform ? 'success' : 'skipped';
        input.needs.e2e!.result = platform ? 'success' : 'skipped';
        input.needs['static-sites']!.result = services.length
          ? 'success'
          : 'skipped';
        expect(evaluateReadiness(input).passed).toBe(
          platform || services.length > 0,
        );
        if (!platform && services.length === 0) continue;
        for (const id of ['scope', 'build', 'e2e', 'static-sites']) {
          const original = input.needs[id]!.result;
          input.needs[id]!.result =
            original === 'success' ? 'skipped' : 'success';
          expect(evaluateReadiness(input).passed, id).toBe(false);
          input.needs[id]!.result = original;
        }
        input.needs['pr-scope']!.outputs.full = 'true';
        expect(evaluateReadiness(input).passed).toBe(
          platform && services.length === everyStatic.length,
        );
      }
    }
  });

  test('E2E refuses malformed service outputs and missing full coverage', () => {
    for (const [key, values] of [
      ['platform', ['', 'False', '0']],
      ['static_services', ['', '{}', 'null', '["unknown"]', '["web","web"]']],
    ] as const) {
      for (const value of values) {
        const input = fixture('e2e');
        input.needs.scope!.outputs[key] = value;
        expect(evaluateReadiness(input).passed, `${key}/${value}`).toBe(false);
      }
    }
    const input = fixture('e2e');
    input.needs['pr-scope']!.outputs.full = 'true';
    expect(evaluateReadiness(input).passed).toBe(true);
    input.needs.scope!.outputs.static_services = '["web"]';
    expect(evaluateReadiness(input).reasons).toEqual([
      'Full E2E scope lost service coverage',
    ]);
  });

  test('backend integration skips require a successful explicit PR decision', () => {
    const input = fixture('checks');
    input.needs['integration-scope']!.outputs.run = 'false';
    input.needs['backend-integration']!.result = 'skipped';
    expect(evaluateReadiness(input).passed).toBe(true);
    input.needs['integration-scope']!.outputs.run = '';
    expect(evaluateReadiness(input).passed).toBe(false);
    input.needs['integration-scope']!.outputs.run = 'false';
    input.needs['integration-scope']!.result = 'failure';
    expect(evaluateReadiness(input).passed).toBe(false);
  });

  test('fork image builds require both native local alternatives and no publication-dependent check', () => {
    const input = fixture('build');
    input.payload.pull_request.head.repo.fork = true;
    for (const id of ['smoke-test', 'image-validate']) {
      input.needs[id]!.result = 'skipped';
      input.needs[`${id}-fork`]!.result = 'success';
    }
    input.needs['vulnerability-scan']!.result = 'skipped';
    input.needs.build!.result = 'skipped';
    expect(evaluateReadiness(input).passed).toBe(true);
    input.needs['image-validate-fork']!.result = 'failure';
    expect(evaluateReadiness(input).passed).toBe(false);
  });

  test.each(['web', 'docs', 'ui-docs', 'session-manager'])(
    'Build requires the %s container proof while allowing the unneeded platform stack to skip',
    (service) => {
      const input = fixture('build');
      input.needs.changes!.outputs = {
        services: JSON.stringify([service]),
        scannable_services: '[]',
        ci_tests: 'false',
        stack: 'false',
        storybook: 'false',
      };
      for (const id of [
        'build',
        'smoke-test',
        'image-validate',
        'web-test',
        'docs-test',
        'ui-docs-test',
        'session-manager-test',
        'vulnerability-scan',
        'storybook',
      ])
        input.needs[id]!.result = 'skipped';
      input.needs[`${service}-test`]!.result = 'success';
      expect(evaluateReadiness(input).passed).toBe(true);
      input.needs[`${service}-test`]!.result = 'skipped';
      expect(evaluateReadiness(input).passed).toBe(false);
      input.needs[`${service}-test`]!.result = 'success';
      input.needs['pr-scope']!.outputs.full = 'true';
      expect(evaluateReadiness(input).passed).toBe(false);
    },
  );

  test('Build requires the stack for CI and compose changes and rejects contradictory scope', () => {
    const input = fixture('build');
    input.needs.changes!.outputs = {
      services: '[]',
      scannable_services: '[]',
      ci_tests: 'true',
      stack: 'true',
      storybook: 'false',
    };
    for (const id of [
      'web-test',
      'docs-test',
      'ui-docs-test',
      'session-manager-test',
      'vulnerability-scan',
      'storybook',
    ])
      input.needs[id]!.result = 'skipped';
    expect(evaluateReadiness(input).passed).toBe(true);
    for (const id of ['build', 'smoke-test', 'image-validate']) {
      input.needs[id]!.result = 'skipped';
      expect(evaluateReadiness(input).passed, id).toBe(false);
      input.needs[id]!.result = 'success';
    }
    const contradictory = fixture('build');
    contradictory.needs.changes!.outputs.ci_tests = 'false';
    expect(evaluateReadiness(contradictory).passed).toBe(true);
    contradictory.needs.changes!.outputs.stack = 'false';
    for (const id of ['build', 'smoke-test', 'image-validate'])
      contradictory.needs[id]!.result = 'skipped';
    expect(evaluateReadiness(contradictory).passed).toBe(false);
  });

  test('Build requires every image scan it starts to finish', () => {
    const input = fixture('build');
    const verdict = evaluateReadiness(input);
    expect(verdict.passed).toBe(true);
    expect(
      verdict.jobs.find((job) => job.job === 'vulnerability-scan')?.policy,
    ).toBe('required');
    for (const result of ['failure', 'skipped', 'cancelled', 'unknown']) {
      input.needs['vulnerability-scan']!.result = result;
      expect(evaluateReadiness(input).passed, result).toBe(false);
    }
  });

  test('Sandbox Incus E2E requires the lab for its paths and never runs a fork', () => {
    const input = fixture('sandbox-incus-e2e');
    expect(evaluateReadiness(input).passed).toBe(true);
    input.needs.incus!.result = 'skipped';
    expect(evaluateReadiness(input).passed).toBe(false);
    input.needs['pr-scope']!.outputs.run = 'false';
    expect(evaluateReadiness(input).passed).toBe(true);
    input.needs.incus!.result = 'success';
    expect(evaluateReadiness(input).passed).toBe(false);

    const fork = fixture('sandbox-incus-e2e');
    fork.payload.pull_request.head.repo.fork = true;
    fork.needs.incus!.result = 'skipped';
    const verdict = evaluateReadiness(fork);
    expect(verdict.passed).toBe(true);
    expect(verdict.jobs.find((job) => job.job === 'incus')?.policy).toBe(
      'not run for a fork',
    );
  });

  test('CLI Incus E2E blocks only on its required paths, and reports elsewhere', () => {
    const required = fixture('cli-incus-e2e');
    expect(evaluateReadiness(required).passed).toBe(true);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      required.needs.incus!.result = result;
      expect(evaluateReadiness(required).passed, result).toBe(false);
    }

    // On the broad filter alone the lab runs and its verdict is reported:
    // a red lab passes the terminal job, with the result in its summary.
    const reported = fixture('cli-incus-e2e');
    reported.needs['pr-scope']!.outputs.required = 'false';
    for (const result of ['success', 'failure', 'cancelled']) {
      reported.needs.incus!.result = result;
      const verdict = evaluateReadiness(reported);
      expect(verdict.passed, result).toBe(true);
      expect(verdict.jobs.find((job) => job.job === 'incus')).toEqual({
        job: 'incus',
        result,
        policy: 'reported, not required on these paths',
      });
    }
    // It must have run, though: a skipped lab on its paths is no report.
    reported.needs.incus!.result = 'skipped';
    expect(evaluateReadiness(reported).passed).toBe(false);

    // A full scope is required whatever the paths say.
    const full = fixture('cli-incus-e2e');
    full.needs['pr-scope']!.outputs = {
      run: 'true',
      full: 'true',
      required: 'false',
      parked: 'false',
    };
    full.needs.incus!.result = 'failure';
    expect(evaluateReadiness(full).reasons).toEqual([
      'incus: expected success, got failure',
    ]);

    // Outside the filter the lab is skipped, and the job passes.
    const outside = fixture('cli-incus-e2e');
    outside.needs['pr-scope']!.outputs = {
      run: 'false',
      full: 'false',
      required: 'false',
      parked: 'false',
    };
    outside.needs.incus!.result = 'skipped';
    expect(evaluateReadiness(outside).passed).toBe(true);
    outside.needs.incus!.result = 'success';
    expect(evaluateReadiness(outside).passed).toBe(false);

    // A required scope that excludes the lab, or no answer at all, is refused.
    for (const [value, reason] of [
      [
        { run: 'false', full: 'false', required: 'true', parked: 'false' },
        'Required CLI Incus scope cannot exclude the lab',
      ],
      [
        { run: 'true', full: 'false', parked: 'false' },
        'Scope must explicitly be true or false',
      ],
      [
        { run: 'true', full: 'false', required: 'yes', parked: 'false' },
        'Scope must explicitly be true or false',
      ],
    ] as [Record<string, string>, string][]) {
      const broken = fixture('cli-incus-e2e');
      broken.needs['pr-scope']!.outputs = value;
      expect(evaluateReadiness(broken).reasons, JSON.stringify(value)).toEqual([
        reason,
      ]);
    }

    const fork = fixture('cli-incus-e2e');
    fork.payload.pull_request.head.repo.fork = true;
    fork.needs.incus!.result = 'skipped';
    const verdict = evaluateReadiness(fork);
    expect(verdict.passed).toBe(true);
    expect(verdict.jobs.find((job) => job.job === 'incus')?.policy).toBe(
      'not run for a fork',
    );
  });

  test('cliIncusRequired holds the required paths inside the lab', () => {
    expect(cliIncusRequired({ run: true, full: false, required: true })).toBe(
      true,
    );
    expect(cliIncusRequired({ run: true, full: false, required: false })).toBe(
      false,
    );
    expect(cliIncusRequired({ run: true, full: true, required: false })).toBe(
      true,
    );
    expect(() =>
      cliIncusRequired({ run: false, full: false, required: true }),
    ).toThrow('cannot exclude the lab');
  });

  test('CLI Incus E2E accepts a parked lab as its verdict, required paths or not, and says so', () => {
    expect(CLI_INCUS_PARKED).toBe(
      'parked until the switch-role port lands, tale-project/tale#5282',
    );
    // The CLI under test refuses the revision: PR scope parked the lab, which
    // is skipped, on the paths it blocks for, the paths it reports for and a
    // full scope alike.
    for (const scope of [
      { run: 'true', full: 'false', required: 'true' },
      { run: 'true', full: 'false', required: 'false' },
      { run: 'true', full: 'true', required: 'false' },
    ]) {
      const parked = fixture('cli-incus-e2e');
      parked.needs['pr-scope']!.outputs = { ...scope, parked: 'true' };
      parked.needs.incus!.result = 'skipped';
      const verdict = evaluateReadiness(parked);
      expect(verdict.reasons, JSON.stringify(scope)).toEqual([]);
      expect(verdict.passed).toBe(true);
      expect(verdict.jobs.find((job) => job.job === 'incus')).toEqual({
        job: 'incus',
        result: 'skipped',
        policy: CLI_INCUS_PARKED,
      });
      // A lab that ran anyway is a graph that did not park it.
      for (const result of ['success', 'failure', 'cancelled']) {
        parked.needs.incus!.result = result;
        expect(evaluateReadiness(parked).reasons, result).toEqual([
          `incus: expected skipped, got ${result}`,
        ]);
      }
      // A draft is still held.
      parked.needs.incus!.result = 'skipped';
      parked.payload.pull_request.draft = true;
      expect(evaluateReadiness(parked).passed).toBe(false);
    }

    // Parking is an explicit answer: none, or another word, is refused.
    for (const value of [undefined, '', 'yes', 'True']) {
      const unknown = fixture('cli-incus-e2e');
      unknown.needs['pr-scope']!.outputs = {
        run: 'true',
        full: 'false',
        required: 'true',
        ...(value === undefined ? {} : { parked: value }),
      };
      unknown.needs.incus!.result = 'skipped';
      expect(evaluateReadiness(unknown).reasons, String(value)).toEqual([
        'Scope must explicitly be true or false',
      ]);
    }

    // Outside the filter and for a fork the lab is skipped for that reason.
    const outside = fixture('cli-incus-e2e');
    outside.needs['pr-scope']!.outputs = {
      run: 'false',
      full: 'false',
      required: 'false',
      parked: 'true',
    };
    outside.needs.incus!.result = 'skipped';
    expect(evaluateReadiness(outside).jobs).toContainEqual({
      job: 'incus',
      result: 'skipped',
      policy: 'not applicable',
    });
    expect(evaluateReadiness(outside).passed).toBe(true);
    const fork = fixture('cli-incus-e2e');
    fork.payload.pull_request.head.repo.fork = true;
    fork.needs['pr-scope']!.outputs.parked = 'true';
    fork.needs.incus!.result = 'skipped';
    expect(evaluateReadiness(fork).jobs).toContainEqual({
      job: 'incus',
      result: 'skipped',
      policy: 'not run for a fork',
    });
    expect(evaluateReadiness(fork).passed).toBe(true);
  });

  test('cliIncusParked parks only a revision with the marker whose CLI says it refuses it', () => {
    const refusal = 'A synthetic refusal of the Traefik edge.';
    expect(cliIncusParked({ marker: true, refusal })).toBe(true);
    // The marker without a refusal is the day the switch-role port lands; a
    // refusal without the marker is a revision whose edge it is not.
    expect(cliIncusParked({ marker: false, refusal })).toBe(false);
    for (const missing of [undefined, null, '', 0, true, {}, [refusal]])
      expect(
        cliIncusParked({ marker: true, refusal: missing }),
        JSON.stringify(missing),
      ).toBe(false);
  });

  test('malformed and incomplete Build scope never means no work', () => {
    for (const key of [
      'services',
      'scannable_services',
      'ci_tests',
      'stack',
      'storybook',
    ]) {
      for (const value of ['', 'null', '{}', '["unknown"]']) {
        const input = fixture('build');
        input.needs.changes!.outputs[key] = value;
        expect(evaluateReadiness(input).passed, `${key}/${value}`).toBe(false);
      }
    }
    const input = fixture('build');
    input.needs.changes!.outputs.scannable_services = '[]';
    expect(evaluateReadiness(input).passed).toBe(false);
  });

  test('source identities, unknown events and candidate lanes are not ordinary readiness', () => {
    for (const event of [
      'push',
      'schedule',
      'repository_dispatch',
      'workflow_dispatch',
      '',
    ])
      expect(evaluateReadiness(fixture('checks', event)).reasons).toEqual([
        'Readiness is only defined for pull_request',
      ]);
    for (const source of ['', 'main', B.slice(1)])
      expect(evaluateReadiness({ ...fixture('checks'), source }).passed).toBe(
        false,
      );
    expect(
      evaluateReadiness({ ...fixture('checks'), needs: null }).passed,
    ).toBe(false);
    expect(
      evaluateReadiness({ ...fixture('checks'), workflow: 'unknown' }).passed,
    ).toBe(false);
  });
});

describe('complete frozen PR scope', () => {
  const scope = () => ({
    frozen: pr(),
    before: pr(),
    after: pr(),
    touched: 'false',
    guard: 'false',
    counted: '2',
    files: '["README.md","LICENSE"]',
    added: 'false',
    deleted: 'false',
  });
  test('literal decisions and rename expansion preserve applicability', () => {
    expect(validateScope(scope())).toEqual({ run: false, full: false });
    expect(validateScope({ ...scope(), touched: 'true' })).toEqual({
      run: true,
      full: false,
    });
    // Two expected API rows, but only one unrelated rename returned: its two
    // expanded paths must never mask the missing security-relevant row.
    expect(
      validateScope({ ...scope(), added: 'true', deleted: 'true' }),
    ).toEqual({ run: true, full: true });
    expect(validateScope({ ...scope(), guard: 'true' })).toEqual({
      run: true,
      full: true,
    });
  });
  test('source/count drift before or after discovery requires full coverage', () => {
    for (const phase of ['before', 'after'] as const) {
      for (const key of ['base', 'head'] as const) {
        const input = scope();
        input[phase][key].sha = C;
        expect(validateScope(input)).toEqual({ run: true, full: true });
      }
      const input = scope();
      input[phase].changed_files = 3;
      expect(validateScope(input).full).toBe(true);
    }
  });
  test('the API truncation boundary is conservative, including exactly 3000', () => {
    for (const count of [3000, 3001, 10000]) {
      const frozen = { ...pr(), changed_files: count };
      expect(requiresFullScope(frozen, frozen)).toBe(true);
    }
    const frozen = { ...pr(), changed_files: 2999 };
    expect(requiresFullScope(frozen, frozen)).toBe(false);
  });
  test('missing/malformed API identity and incomplete discovery fail closed', () => {
    for (const value of ['', null, undefined, true, 'False', '0'])
      expect(() => scopeBoolean(value)).toThrow();
    for (const current of [
      null,
      {},
      { ...pr(), changed_files: -1 },
      { ...pr(), changed_files: '2' },
      { ...pr(), base: { sha: 'main' } },
    ])
      expect(() => requiresFullScope(pr(), current)).toThrow();
    for (const counted of ['', '1', '5', '-1', 'NaN', '9007199254740992'])
      expect(() => validateScope({ ...scope(), counted })).toThrow();
    for (const files of [
      'null',
      '{}',
      '["x","x"]',
      '["../x","y"]',
      '["/x","y"]',
      '["x",2]',
    ])
      expect(() => validateScope({ ...scope(), files })).toThrow();
    expect(() => validateScope({ ...scope(), added: '' })).toThrow();
    expect(() => validateScope({ ...scope(), touched: '' })).toThrow();
    expect(() => validateScope({ ...scope(), guard: '' })).toThrow();
  });

  test('the immutable E2E decision validates every service before conservative widening', () => {
    const filters = {
      platform: 'false',
      web: 'true',
      docs: 'false',
      'session-manager': 'false',
    };
    expect(e2eScope(filters, false)).toEqual(filters);
    expect(e2eScope(filters, true)).toEqual({
      platform: 'true',
      web: 'true',
      docs: 'true',
      'session-manager': 'true',
    });
    for (const malformed of [
      { ...filters, web: '' },
      { platform: 'true' },
      { ...filters, other: 'true' },
    ])
      expect(() => e2eScope(malformed, true)).toThrow();
  });

  test('the immutable Build decision contains only validated service and pseudo-filter IDs', () => {
    const filters = Object.fromEntries(
      BUILD_FILTERS.map((name) => [
        name,
        name === 'platform' || name === 'ci_tests' ? 'true' : 'false',
      ]),
    );
    expect(buildScope(filters, false)).toEqual({
      changes: '["platform","ci_tests"]',
      ci_tests: 'true',
      storybook: 'false',
    });
    expect(JSON.parse(buildScope(filters, true).changes)).toEqual(
      BUILD_FILTERS.filter((name) => name !== 'image_inputs'),
    );
    expect(buildScope({ ...filters, image_inputs: 'true' }, false)).toEqual(
      buildScope(filters, true),
    );
    expect(() => buildScope({ ...filters, image_inputs: '' }, false)).toThrow();
    expect(() => buildScope({ ...filters, platform: '' }, false)).toThrow();
    expect(() => buildScope({ ...filters, guard: 'true' }, false)).toThrow();
    delete filters.platform;
    expect(() => buildScope(filters, false)).toThrow();
  });
});
