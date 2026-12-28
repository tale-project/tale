import { describe, expect, it } from 'vitest';

import { AppError } from '../../../lib/shared/errors/app-error';
import { GatewayProvisioningError } from '../node_only/sandbox/gateway_provisioning_error';
import { classifyWorkflowStartFailure } from './agent_host';
import { isWorkflowAgentRetryable } from './agent_retry';

describe('classifyWorkflowStartFailure', () => {
  it('fails a start the deployment’s provider host policy refused at once, with its reason', () => {
    const message =
      'Provider host "inference-relay" resolves to a private/loopback address. Set TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1 in the platform process env to enable self-hosted backends.';
    const settled = classifyWorkflowStartFailure(
      new GatewayProvisioningError(
        'gateway',
        `Provider "omlx-chat" cannot serve this session: its credential could not be pushed to the sandbox LLM gateway (${message})`,
        { cause: new AppError({ code: 'PRIVATE_HOST_BLOCKED', message }) },
      ),
      Date.now(),
    );
    expect(settled.failureCode).toBe('provider_host_refused');
    expect(settled.reason).toContain('TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1');
    expect(settled).not.toHaveProperty('retryAtMs');
    expect(isWorkflowAgentRetryable(settled.failureCode)).toBe(false);
  });

  it('keeps any other gateway refusal a retried start_failed', () => {
    const settled = classifyWorkflowStartFailure(
      new GatewayProvisioningError('gateway', 'the gateway did not answer', {
        cause: new Error('ECONNREFUSED'),
      }),
      Date.now(),
    );
    expect(settled.failureCode).toBe('start_failed');
    expect(isWorkflowAgentRetryable(settled.failureCode)).toBe(true);
  });
});
