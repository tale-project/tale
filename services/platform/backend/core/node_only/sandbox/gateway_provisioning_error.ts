/**
 * The refusal `provisionSessionGatewayKey` raises, and what a start's
 * classifier reads off it. Kept apart from the provisioning module, which
 * runs on Node, so that classifiers which only read a refusal need none of
 * it.
 */
import { AppError } from '../../../../lib/shared/errors/app-error';
import { isRecord } from '../../../../lib/utils/type-utils';

/**
 * Which side of the provisioning a refusal came from — what the person who
 * hit it can do about it:
 *
 *  - `credential`: the provider's credential could not be resolved or used —
 *    an unknown provider, a disabled or deleted credential, a secret that
 *    could not be read, a credential the gateway cannot serve. An admin
 *    fixes it in the provider's settings.
 *  - `gateway`: everything after the credential resolved — pushing it into
 *    the sandbox LLM gateway, the auth posture, a custom record's price, the
 *    mint. The gateway is down or refusing; a later retry is the remedy.
 */
export type GatewayProvisioningFailureStage = 'credential' | 'gateway';

/** A refusal `provisionSessionGatewayKey` raises, tagged with its stage. Its `message` is the
 * sentence the hosts post as the reason a turn could not start, and its
 * `cause` the failure underneath. */
export class GatewayProvisioningError extends Error {
  readonly stage: GatewayProvisioningFailureStage;

  constructor(
    stage: GatewayProvisioningFailureStage,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GatewayProvisioningError';
    this.stage = stage;
  }
}

/** The provider host policy's refusals (`checkProviderHostPolicy` and the
 * provisioning preflight): a private address the deployment does not admit,
 * or a cloud metadata endpoint. */
const PROVIDER_HOST_REFUSALS: ReadonlySet<string> = new Set([
  'PRIVATE_HOST_BLOCKED',
  'BLOCKED_HOST',
]);

/**
 * Whether `provisionSessionGatewayKey` refused because the deployment's
 * provider host policy refused the provider's base URL: it resolves to a
 * private address while `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS` is not set (the
 * reason names that setting), or to a cloud metadata endpoint (no setting
 * admits one: the provider needs another host). Nothing about a retry changes
 * either — the policy is the backend's environment, which only a recreated
 * backend reads — so a start that meets it fails at once rather than spending
 * every retry on the same refusal. A host that did not resolve at all is not
 * this: DNS may answer the next time.
 */
export function isProviderHostRefusal(error: unknown): boolean {
  return (
    error instanceof GatewayProvisioningError &&
    isProviderHostPolicyError(error.cause)
  );
}

/** Whether an error is the provider host policy's own refusal — the cause a
 * {@link GatewayProvisioningError} wraps when the policy refused. A name any
 * of whose resolved addresses is private is refused as private: a mixed
 * answer is what a rebinding attempt looks like, and the policy does not
 * wait for a cleaner one. */
export function isProviderHostPolicyError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const data: unknown = error.data;
  return (
    isRecord(data) &&
    typeof data.code === 'string' &&
    PROVIDER_HOST_REFUSALS.has(data.code)
  );
}
