import { register } from 'prom-client';

import { freezeScopes } from '../lib/engine/core/execute/scope';
import { setSafeFetchResolverForTests } from '../lib/net/safe-fetch';
import { OPEN_TELEMETRY_API } from './utils/open-telemetry';

/**
 * The server project's per-file setup. The unit suites stub `fetch` and
 * name fixture hosts (`api.example.com`); `safeFetch` resolves every host
 * before it dials, so without this the suites would reach real DNS. Every
 * name answers one documentation-range public address here; a suite that
 * tests the resolution guard installs its own resolver.
 */
setSafeFetchResolverForTests(() =>
  Promise.resolve([{ address: '203.0.113.10', family: 4 }]),
);

/**
 * Every scope the engine builds in a suite is a frozen copy: a write to one
 * — which production, handing out views of the run's own values, must never
 * make — throws where it happens.
 */
freezeScopes(true);

/**
 * A worker runs many files (`@tale/ui/testing/fresh-file`). prom-client keeps
 * one registry for the whole process, and our metrics register themselves in
 * it once per file: without this, the second file that serves `/metrics`
 * fails on a name that is taken.
 */
register.clear();

/**
 * Sentry registers its tracer with OpenTelemetry, which takes one registration
 * per process and refuses the next. Without this, the second file that starts
 * the SDK leaves its spans to the first one's tracer, which may record none.
 */
Reflect.deleteProperty(globalThis, OPEN_TELEMETRY_API);
