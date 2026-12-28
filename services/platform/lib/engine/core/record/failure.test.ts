// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  classifyStepFailure,
  connectorFailureOf,
  errorClassOf,
  exprFailureOf,
  failureCauseOf,
  fieldOf,
  reasonFamily,
  STEP_FAILURE_REASONS,
  vendorStatusOf,
} from './failure';

const at = { pointer: '/nodes/2/when', range: [0, 20] as [number, number] };

describe('exprFailureOf', () => {
  it('reads a member read of a missing value, and the chain that held it', () => {
    const reads = () => [
      { chain: 'nodes.fetch', key: 'output', source: 'fetch' },
      { chain: 'nodes.fetch.output', key: 'items', source: 'fetch' },
      { chain: 'nodes.fetch.output.items', key: 'length', source: 'fetch' },
    ];
    expect(
      exprFailureOf(
        "Cannot read properties of undefined (reading 'length')",
        'nodes.fetch.output.items.length > 0',
        at,
        reads,
      ),
    ).toEqual({
      reason: 'EXPR_READ_MISSING',
      params: {
        field: 'when',
        expr: 'nodes.fetch.output.items.length > 0',
        key: 'length',
        base: 'undefined',
        chain: 'nodes.fetch.output.items',
        source: 'fetch',
      },
      at,
    });
  });

  it('names no chain when two reads take the same key', () => {
    const cause = exprFailureOf(
      "TypeError: Cannot read properties of null (reading 'id')",
      'input.a.id + input.b.id',
      undefined,
      () => [
        { chain: 'input.a', key: 'id' },
        { chain: 'input.b', key: 'id' },
      ],
    );
    expect(cause).toEqual({
      reason: 'EXPR_READ_MISSING',
      params: { expr: 'input.a.id + input.b.id', key: 'id', base: 'null' },
    });
  });

  it('reads the older wording of a missing member', () => {
    expect(
      exprFailureOf("Cannot read property 'x' of undefined", 'input.a.x', at)
        .params,
    ).toMatchObject({ key: 'x', base: 'undefined' });
  });

  it.each([
    ['nope is not defined', 'EXPR_NAME_UNKNOWN', { name: 'nope' }],
    [
      'ReferenceError: nope is not defined',
      'EXPR_NAME_UNKNOWN',
      { name: 'nope' },
    ],
    [
      'input.list.mapp is not a function',
      'EXPR_NOT_FUNCTION',
      { callee: 'input.list.mapp' },
    ],
    [
      'TypeError: input.n.filter is not a function',
      'EXPR_NOT_FUNCTION',
      { callee: 'input.n.filter' },
    ],
    [
      'Script execution timed out after 1000ms',
      'EXPR_TIMEOUT',
      { limitMs: 1000 },
    ],
    [
      'evaluation timed out after 1000ms; the node-vm runner process was killed',
      'EXPR_TIMEOUT',
      { limitMs: 1000 },
    ],
    ["Unexpected token ')'", 'EXPR_SYNTAX', { detail: "Unexpected token ')'" }],
    [
      'RangeError: Invalid array length',
      'EXPR_FAILED',
      { errorName: 'RangeError', detail: 'RangeError: Invalid array length' },
    ],
    ['boom', 'EXPR_FAILED', { detail: 'boom' }],
  ])('reads "%s" as %s', (message, reason, params) => {
    const cause = exprFailureOf(message, 'x', at);
    expect(cause.reason).toBe(reason);
    expect(cause.params).toMatchObject({ field: 'when', ...params });
    expect(cause.at).toEqual(at);
  });
});

describe('fieldOf', () => {
  it.each([
    ['/nodes/3/input/query', 'input.query'],
    ['/nodes/0/when', 'when'],
    ['/output/total', 'output.total'],
    ['/nodes/1/input/a~1b', 'input.a/b'],
  ])('%s → %s', (pointer, field) => {
    expect(fieldOf(pointer)).toBe(field);
  });
});

describe('classifyStepFailure', () => {
  it('keeps the cause a failure site gave', () => {
    const error = Object.assign(new Error('boom'), {
      failure: {
        reason: 'FOREACH_NOT_LIST',
        params: { expr: 'input.items', kind: 'undefined' },
        at: { pointer: '/nodes/1/forEach', range: [3, 14] },
      },
    });
    expect(
      classifyStepFailure(error, {
        code: 'node_error',
        message: 'boom',
        hint: 'check it',
        pointer: '/nodes/1',
      }),
    ).toEqual({
      code: 'node_error',
      reason: 'FOREACH_NOT_LIST',
      params: { expr: 'input.items', kind: 'undefined' },
      message: 'boom',
      hint: 'check it',
      at: { pointer: '/nodes/1/forEach', range: [3, 14] },
    });
  });

  it('falls back to UNKNOWN at the step, with the text as a detail', () => {
    expect(
      classifyStepFailure(new Error('odd'), {
        code: 'node_error',
        message: 'odd',
        pointer: '/nodes/4',
      }),
    ).toEqual({
      code: 'node_error',
      reason: 'UNKNOWN',
      params: { detail: 'odd' },
      message: 'odd',
      at: { pointer: '/nodes/4' },
    });
  });

  it('withholds a credential in a parameter and cuts long ones', () => {
    const token = `ghp_${'a'.repeat(30)}`;
    const failure = classifyStepFailure(
      {
        failure: {
          reason: 'EXPR_FAILED',
          params: {
            detail: `bad ${token}`,
            expr: 'y'.repeat(500),
            list: ['z'],
          },
        },
      },
      { code: 'node_error', message: 'm' },
    );
    expect(failure.params.detail).toBeNull();
    expect(failure.params.expr).toBe('y'.repeat(200));
    expect(failure.params.list).toEqual(['z']);
  });

  // REGRESSION: a cut through an emoji left half of it, Postgres refused
  // the failure's jsonb, and the run's finishing write failed on every try.
  it('keeps every text it stores storable', () => {
    const callee = `${'a'.repeat(79)}😀.go`;
    const cause = exprFailureOf(`${callee} is not a function`, 'x', at);
    expect(cause.reason).toBe('EXPR_NOT_FUNCTION');
    const notFunction = classifyStepFailure(
      { failure: cause },
      { code: 'node_error', message: `${callee} is not a function` },
    );
    expect(String(notFunction.params.callee).isWellFormed()).toBe(true);
    const broken = classifyStepFailure(new Error('odd'), {
      code: 'node_error',
      message: `half \ud83d and nul \u0000 ${'m'.repeat(5000)}`,
    });
    expect(broken.message.isWellFormed()).toBe(true);
    expect(broken.message).not.toContain('\u0000');
    expect(broken.message.length).toBeLessThanOrEqual(4096);
    expect(String(broken.params.detail).isWellFormed()).toBe(true);
  });

  it('reads no cause from a value that does not carry one', () => {
    expect(failureCauseOf({ failure: 'text' })).toBeUndefined();
    expect(failureCauseOf(null)).toBeUndefined();
    expect(failureCauseOf('x')).toBeUndefined();
  });
});

describe('reasonFamily', () => {
  it.each([
    ['CONNECTOR_AUTH', 'connector_error'],
    ['CONNECTOR_INPUT_REFUSED', 'connector_error'],
    ['LLM_OUTPUT_INVALID', 'llm_output_invalid'],
    ['EXECUTION_LIMIT', 'execution_limit'],
    ['APPROVAL_REJECTED', 'approval_rejected'],
    ['EFFECT_IN_DOUBT_FAILED', 'effect_in_doubt'],
    ['EXPR_READ_MISSING', 'node_error'],
    ['SOMETHING_NEWER', 'node_error'],
  ])('%s → %s', (reason, family) => {
    expect(reasonFamily(reason)).toBe(family);
  });

  it.each([
    ['CONNECTOR_UNREACHABLE', undefined],
    ['CONNECTOR_RATE_LIMITED', { status: 429 }],
    ['HTTP_TIMEOUT', undefined],
    ['HTTP_UNREACHABLE', undefined],
    ['HTTP_RATE_LIMITED', undefined],
    // A NAS that does not answer tonight may answer at the next run.
    ['FOLDER_PROJECTS_SERVER_AWAY', undefined],
    ['HTTP_STATUS', { status: 503 }],
    ['HTTP_STATUS', { status: 429 }],
    ['CONNECTOR_FAILED', { status: 502 }],
    ['KNOWLEDGE_UNAVAILABLE', { providerCode: 'EMBEDDING_UPSTREAM_ERROR' }],
  ])(
    'a service that may answer next time is unavailable, not a failing connector: %s %j',
    (reason, params) => {
      expect(reasonFamily(reason, params)).toBe('connector_unavailable');
    },
  );

  it.each([
    ['HTTP_STATUS', { status: 404 }],
    ['CONNECTOR_FAILED', { status: 400 }],
    ['CONNECTOR_FAILED', undefined],
    ['KNOWLEDGE_NOT_CONFIGURED', undefined],
    // A password the NAS refused, a folder it cannot list and a member who
    // left repeat at every run until someone acts.
    ['FOLDER_PROJECTS_NO_CONNECTION', undefined],
    ['FOLDER_PROJECTS_LISTING_FAILED', undefined],
    ['FOLDER_PROJECTS_MEMBER_UNKNOWN', undefined],
    ['FOLDER_PROJECTS_MEMBER_CANNOT_SYNC', undefined],
    ['FOLDER_PROJECTS_NOT_ALLOWED', undefined],
    // A connection nobody vouched for, and a base folder another sync holds,
    // stay so until a person saves the automation again or stops that sync.
    ['FOLDER_PROJECTS_CONNECTION_NOT_THEIRS', undefined],
    ['FOLDER_PROJECTS_BASE_FOLDER_SYNCED', undefined],
    ['FOLDER_PROJECTS_NO_FOLDER_IDS', undefined],
    ['FOLDER_PROJECTS_ALL_FAILED', undefined],
    // A refused account or credential repeats at the next occurrence.
    ['KNOWLEDGE_UNAVAILABLE', { providerCode: 'EMBEDDING_CREDIT_EXHAUSTED' }],
    ['KNOWLEDGE_UNAVAILABLE', undefined],
  ])(
    'a refusal the next occurrence would repeat stays a connector failure: %s %j',
    (reason, params) => {
      expect(reasonFamily(reason, params)).toBe('connector_error');
    },
  );

  it('keeps a usage limit a budget refusal', () => {
    expect(reasonFamily('BUDGET_EXCEEDED')).toBe('budget_exceeded');
  });

  it('names a family for every reason', () => {
    for (const reason of STEP_FAILURE_REASONS) {
      expect(reasonFamily(reason)).toMatch(/^[a-z_]+$/);
    }
  });
});

describe('connectorFailureOf', () => {
  const failed = (status?: number, message = 'boom') =>
    Object.assign(new Error(message), status === undefined ? {} : { status });

  it.each([
    [401, 'CONNECTOR_AUTH'],
    [403, 'CONNECTOR_AUTH'],
    [404, 'CONNECTOR_NOT_FOUND'],
    [429, 'CONNECTOR_RATE_LIMITED'],
    [500, 'CONNECTOR_FAILED'],
  ])('reads status %s as %s', (status, reason) => {
    const cause = connectorFailureOf(failed(status), 'github', 'github.issue');
    expect(cause.reason).toBe(reason);
    expect(cause.params).toMatchObject({
      connector: 'github',
      action: 'github.issue',
      status,
    });
  });

  it('reads a network that never answered', () => {
    expect(
      connectorFailureOf(failed(undefined, 'fetch failed'), 'x', 'x.y').reason,
    ).toBe('CONNECTOR_UNREACHABLE');
  });

  it('keeps any other failure as a detail', () => {
    expect(connectorFailureOf('odd', 'x', 'x.y')).toEqual({
      reason: 'CONNECTOR_FAILED',
      params: { connector: 'x', action: 'x.y', detail: 'odd' },
    });
  });

  // An error as postgres.js throws one: its class's name, the SQLSTATE as
  // its code, the server's words as its message.
  const database = (code: string, message: string) =>
    Object.assign(new Error(message), { name: 'PostgresError', code });

  it.each([
    [
      'a transaction that lost to another one',
      database(
        '40001',
        'could not serialize access due to read/write dependencies among transactions',
      ),
      { errorName: 'PostgresError', errorCode: '40001' },
    ],
    [
      'a deadlock',
      database('40P01', 'deadlock detected'),
      { errorName: 'PostgresError', errorCode: '40P01' },
    ],
    [
      'a write a constraint refused',
      database(
        '23505',
        'duplicate key value violates unique constraint "runs_one_live"',
      ),
      { errorName: 'PostgresError', errorCode: '23505' },
    ],
    [
      'an exception a trigger raised',
      database('P0001', 'itest admission fault'),
      { errorName: 'PostgresError', errorCode: 'P0001' },
    ],
    [
      'a refusal of the task domain',
      Object.assign(
        new Error(
          'The automation run asking to start an agent no longer exists',
        ),
        { name: 'TaskError', code: 'AGENT_START_FORBIDDEN' },
      ),
      { errorName: 'TaskError', errorCode: 'AGENT_START_FORBIDDEN' },
    ],
    [
      'a connection the database closed',
      Object.assign(new Error('write CONNECTION_CLOSED db:5432'), {
        code: 'CONNECTION_CLOSED',
      }),
      { errorName: 'Error', errorCode: 'CONNECTION_CLOSED' },
    ],
    [
      'a defect',
      new TypeError("Cannot read properties of undefined (reading 'id')"),
      { errorName: 'TypeError' },
    ],
    [
      'an error with no code',
      new Error('agent run insert failed'),
      { errorName: 'Error' },
    ],
  ])(
    'keeps the class of %s a door handed on, never its words',
    (_case, thrown, errorClass) => {
      const door = new Error(
        `the live task.start_agent call failed: ${thrown.message}`,
        { cause: thrown },
      );
      expect(
        connectorFailureOf(door, 'task', 'task.start_agent', thrown),
      ).toEqual({
        reason: 'CONNECTOR_FAILED',
        params: {
          connector: 'task',
          action: 'task.start_agent',
          ...errorClass,
          detail: door.message,
        },
      });
    },
  );

  it('names the error itself when no door wrapped it', () => {
    expect(
      connectorFailureOf(database('40001', 'boom'), 'x', 'x.y').params,
    ).toEqual({
      connector: 'x',
      action: 'x.y',
      errorName: 'PostgresError',
      errorCode: '40001',
      detail: 'boom',
    });
  });

  it('keeps no part of a class out of its shape', () => {
    const odd = Object.assign(new Error('boom'), {
      name: 'Bearer sk-live-0123456789 refused',
      code: 'could not serialize access',
    });
    expect(connectorFailureOf(odd, 'x', 'x.y').params).toEqual({
      connector: 'x',
      action: 'x.y',
      detail: 'boom',
    });
  });

  it('names no class for a cause another reason states', () => {
    const refused = Object.assign(new Error('denied'), {
      name: 'HttpError',
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(connectorFailureOf(refused, 'x', 'x.y')).toEqual({
      reason: 'CONNECTOR_AUTH',
      params: { connector: 'x', action: 'x.y', status: 403 },
    });
  });
});

describe('vendorStatusOf', () => {
  it.each([
    [{ status: 429 }, 429],
    [{ status: 503 }, 503],
    [{ status: 0 }, undefined],
    [{ status: 600 }, undefined],
    [{ status: 429.5 }, undefined],
    [{ status: '503' }, undefined],
    [{ vendorStatus: 429 }, 429],
    [{ vendorStatus: undefined }, undefined],
    [{}, undefined],
    ['busy', undefined],
    [null, undefined],
  ])('reads %j as %s', (error, status) => {
    expect(vendorStatusOf(error)).toBe(status);
  });

  it('reads a status no answer gave as a network that never answered', () => {
    const never = Object.assign(new Error('fetch failed'), { status: 0 });
    expect(connectorFailureOf(never, 'x', 'x.y').reason).toBe(
      'CONNECTOR_UNREACHABLE',
    );
  });
});

describe('errorClassOf', () => {
  it('reads a name and a code, each in its shape', () => {
    expect(errorClassOf({ name: 'PostgresError', code: '40001' })).toEqual({
      errorName: 'PostgresError',
      errorCode: '40001',
    });
    expect(
      errorClassOf({ name: 'ConnectorError', code: 'INTERRUPTED' }),
    ).toEqual({ errorName: 'ConnectorError', errorCode: 'INTERRUPTED' });
    expect(errorClassOf(new RangeError('x'))).toEqual({
      errorName: 'RangeError',
    });
    expect(errorClassOf({ code: 'ECONNRESET' })).toEqual({
      errorCode: 'ECONNRESET',
    });
  });

  it.each([
    ['words', 'could not serialize access'],
    ['a token', 'Bearer sk-live-0123456789abcdef'],
    ['a lower-case code', 'card_declined'],
    ['a number', 40001],
    ['an overlong name or code', 'A'.repeat(65)],
    ['nothing', null],
  ])('names nothing for %s', (_case, value) => {
    expect(errorClassOf({ name: value, code: value })).toEqual({});
  });

  it('names nothing for a value that is not an object', () => {
    for (const value of [undefined, null, 'PostgresError', 40001]) {
      expect(errorClassOf(value)).toEqual({});
    }
  });
});
