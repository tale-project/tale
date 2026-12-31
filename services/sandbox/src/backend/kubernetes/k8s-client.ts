// Kubernetes API client + the HTTP primitives the exec-free KubernetesBackend
// is built on. There is NO exec websocket here: the Phase-2 spike found
// @kubernetes/client-node's `Exec` (isomorphic-ws) unreliable under Bun
// ("Expected 101" upgrade failures), while `Log.log` / `readNamespacedPodLog`
// use a plain HTTPS `fetch` that is reliable. So the backend uses ONLY
// createNamespacedPod / readNamespacedPodLog / deleteNamespacedPod + presigned-
// URL I/O done inside the Pod — every primitive below is plain HTTP.
//
// TLS NOTE (Bun + @kubernetes/client-node@1.4.0): The library sends every HTTP
// request through node-fetch@2 (gen/http/isomorphic-fetch.js does
// `import fetch from "node-fetch"` and passes `agent: request.getAgent()`).
// The kubeconfig's TLS knobs are applied as options on that https.Agent. Under
// Bun, node-fetch resolves to a fetch-backed shim. It dropped the Agent's TLS
// options until Bun 1.4.4, so the knobs did nothing (issue #1849); now they
// reach the handshake (see the end-to-end tests in k8s-client.test.ts):
//
//   • caFile / caData in the kubeconfig  → the apiserver is verified against
//     that CA. NODE_EXTRA_CA_CERTS counts only where the kubeconfig names none.
//
//   • skipTLSVerify: true in the kubeconfig → TLS is NOT verified. Never set it.
//
//   • Client certificates (cert/key) in the kubeconfig → sent.
//
// The real in-cluster path uses a ServiceAccount bearer token and the SA
// ca.crt, which loadFromCluster names as the caFile. Local dev uses a token
// too.

import {
  type ConfigurationOptions,
  CoreV1Api,
  KubeConfig,
  NetworkingV1Api,
  Observable,
} from '@kubernetes/client-node';

import { operationSignal } from '../../operation-budget.ts';

export interface K8sClient {
  core: CoreV1Api;
  /** NetworkingV1Api — session-pod egress NetworkPolicy (the k8s egress fence). */
  networking: NetworkingV1Api;
  namespace: string;
}

/** Default per-request budget for control-plane calls (small JSON bodies). */
const K8S_API_TIMEOUT_MS = 10_000;

/**
 * Per-call options that arm an AbortSignal timeout on the underlying fetch.
 * Without this no API call has ANY timeout: one wedged TCP connection (LB
 * failover, half-open socket) would hang its caller forever — deadlines in the
 * poll loops are only checked BETWEEN awaits. The signal genuinely aborts the
 * socket (the generated transport forwards `request.getSignal()` to fetch).
 * Pass as the second argument to every generated API method.
 */
export function apiTimeout(ms = K8S_API_TIMEOUT_MS): ConfigurationOptions {
  return {
    middleware: [
      {
        pre: (ctx) => {
          ctx.setSignal(operationSignal(AbortSignal.timeout(ms)));
          return new Observable(Promise.resolve(ctx));
        },
        post: (rsp) => new Observable(Promise.resolve(rsp)),
      },
    ],
    middlewareMergeStrategy: 'append',
  };
}

/**
 * HTTP status from a @kubernetes/client-node ApiException (numeric `code`).
 * Aborts/timeouts and network errors carry no code → undefined.
 */
export function httpStatusCode(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const c = err.code;
    return typeof c === 'number' ? c : undefined;
  }
  return undefined;
}

/** Definitive 4xx responses that a retry can never fix. */
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 409, 422]);

export function makeK8sClient(namespace: string): K8sClient {
  const kc = new KubeConfig();
  const server = process.env.SANDBOX_K8S_SERVER;
  const token = process.env.SANDBOX_K8S_TOKEN;
  if (server && token) {
    // Explicit bearer-token config (dev): point at the apiserver with an SA
    // token. CA trust: SANDBOX_K8S_CAFILE, or NODE_EXTRA_CA_CERTS when that is
    // unset (see TLS NOTE above).
    // skipTLSVerify is intentionally absent: it would turn verification off.
    kc.loadFromOptions({
      clusters: [
        {
          name: 'k',
          server,
          ...(process.env.SANDBOX_K8S_CAFILE && {
            caFile: process.env.SANDBOX_K8S_CAFILE,
          }),
        },
      ],
      users: [{ name: 'sa', token }],
      contexts: [{ name: 'c', cluster: 'k', user: 'sa' }],
      currentContext: 'c',
    });
  } else {
    try {
      // In-cluster: SA token + ca.crt from the projected volume.
      kc.loadFromCluster();
    } catch (err) {
      console.warn(
        '[sandbox.k8s] loadFromCluster failed; falling back to default kubeconfig:',
        err instanceof Error ? err.message : err,
      );
      kc.loadFromDefault();
    }
  }
  return {
    core: kc.makeApiClient(CoreV1Api),
    networking: kc.makeApiClient(NetworkingV1Api),
    namespace,
  };
}

/**
 * Retry a flaky HTTP call (Bun's fetch can transiently throw an AbortError).
 * Definitive 4xx responses (not-found, conflict, …) are thrown immediately —
 * retrying them only delays the caller's own 404/409 handling.
 */
export async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    operationSignal()?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      operationSignal()?.throwIfAborted();
      const status = httpStatusCode(err);
      if (status !== undefined && NON_RETRYABLE_STATUS.has(status)) throw err;
      lastErr = err;
      console.warn(
        `[sandbox.k8s] ${label} attempt ${i + 1}/${attempts} failed:`,
        err instanceof Error ? err.message : err,
      );
      if (i < attempts - 1) {
        await new Promise<void>((r) => setTimeout(r, 200 * (i + 1)));
      }
    }
  }
  throw lastErr;
}
