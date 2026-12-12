import { describe, expect, it } from 'vitest';

import { AppError } from '../../../lib/shared/errors/app-error';
import { GatewayProvisioningError } from '../node_only/sandbox/gateway_provisioning_error';
import { SkillUnavailableError } from '../skills/skill_unavailable_error';
import { classifyStartFailure } from './start_failure';
import { isAutoRetryableFailure } from './task_auto_retry';
import { TaskInputMissingError } from './task_input_missing_error';

describe('classifyStartFailure', () => {
  it('settles a skill the run cannot reach as equipment_missing, named, and not retried', () => {
    const settled = classifyStartFailure(new SkillUnavailableError('docx'));
    expect(settled.failureCode).toBe('equipment_missing');
    expect(settled.reason).toBe(
      'the agent run could not start: the skill "docx" is not available to this run — it does not exist or is not shared with the run\'s scope',
    );
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(false);
  });

  it('settles an attachment the store no longer holds as input_missing, named, and not retried', () => {
    const settled = classifyStartFailure(
      new TaskInputMissingError(['Afos.xlsx', 'ks.xlsx']),
    );
    expect(settled.failureCode).toBe('input_missing');
    expect(settled.reason).toBe(
      'the agent run could not start: the attachments "Afos.xlsx" and "ks.xlsx" are no longer in storage — remove them from the task or upload them again',
    );
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(false);
  });

  it('settles a provider host the deployment refuses as provider_host_refused, named, and not retried', () => {
    // A self-hosted model behind a private address with no
    // TALE_ALLOW_PRIVATE_PROVIDER_HOSTS: chat answers, every agent start is
    // refused by the gateway's preflight, and three retries met the same
    // refusal, each after starting a sandbox for nothing.
    const message =
      'Provider host "inference-relay" resolves to a private/loopback address. Set TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1 in the platform process env to enable self-hosted backends.';
    const settled = classifyStartFailure(
      new GatewayProvisioningError(
        'gateway',
        `Provider "omlx-chat" cannot serve this session: its credential could not be pushed to the sandbox LLM gateway (${message})`,
        { cause: new AppError({ code: 'PRIVATE_HOST_BLOCKED', message }) },
      ),
    );
    expect(settled.failureCode).toBe('provider_host_refused');
    expect(settled.reason).toContain('TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1');
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(false);

    // A metadata endpoint is refused the same way and names no setting:
    // the reason says what the policy said, nothing more.
    const metadata = classifyStartFailure(
      new GatewayProvisioningError(
        'gateway',
        'Provider "x" cannot serve this session: its credential could not be pushed to the sandbox LLM gateway (Provider host "metadata.google.internal" resolves to a cloud metadata endpoint.)',
        {
          cause: new AppError({
            code: 'BLOCKED_HOST',
            message:
              'Provider host "metadata.google.internal" resolves to a cloud metadata endpoint.',
          }),
        },
      ),
    );
    expect(metadata.failureCode).toBe('provider_host_refused');
    expect(metadata.reason).toContain('cloud metadata endpoint');
    expect(metadata.reason).not.toContain('TALE_ALLOW_PRIVATE_PROVIDER_HOSTS');
  });

  it('keeps a provider host that did not resolve a retried start_failed', () => {
    // DNS may answer the next time: no policy refused anything.
    const settled = classifyStartFailure(
      new GatewayProvisioningError('gateway', 'Provider "x" cannot serve', {
        cause: new Error(
          'Provider host "relay" did not resolve to an address.',
        ),
      }),
    );
    expect(settled.failureCode).toBe('start_failed');
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(true);
  });

  it('keeps every other start error a retried start_failed with its own words', () => {
    const settled = classifyStartFailure(new Error('spawner unreachable'));
    expect(settled).toEqual({
      reason: 'the agent run could not start: spawner unreachable',
      failureCode: 'start_failed',
    });
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(true);
  });

  it('names when a broker pool that is cooling down has an account back, for the retry to wait', () => {
    const retryAtMs = Date.UTC(2026, 8, 28, 12, 1, 0);
    const settled = classifyStartFailure(
      new AppError({
        code: 'CREDENTIAL_BROKER_EXHAUSTED',
        message:
          'Every account behind credential "Team pool" is cooling down after a rate limit — try again in 42 seconds.',
        retryAtMs,
      }),
    );
    expect(settled).toEqual({
      reason:
        'the agent run could not start: Every account behind credential "Team pool" is cooling down after a rate limit — try again in 42 seconds.',
      failureCode: 'credential_cooldown',
      retryAtMs,
    });
    expect(isAutoRetryableFailure(settled.failureCode)).toBe(true);
  });

  it('words a credential refusal in its own sentence, never its payload', () => {
    const settled = classifyStartFailure(
      new AppError({
        code: 'CREDENTIAL_DISABLED',
        message: 'Credential "Primary" is disabled — enable it.',
      }),
    );
    expect(settled).toEqual({
      reason:
        'the agent run could not start: Credential "Primary" is disabled — enable it.',
      failureCode: 'start_failed',
    });
  });
});
