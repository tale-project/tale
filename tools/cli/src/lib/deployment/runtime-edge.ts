/**
 * The edge a revision runs, and what the managed runtime says of it. This
 * module imports nothing: the pull-request scope of the CLI Incus E2E imports
 * it from a sparse checkout, with no install, to decide whether the CLI under
 * test refuses the revision under test (.github/workflows/cli-incus-e2e.yml).
 */

/**
 * The file whose presence tells a revision runs its edge on Traefik, routed by
 * the labels its services declare. The managed runtime renders the edge's
 * Caddyfile, so it refuses such a revision until it learns the Traefik edge.
 */
export const TRAEFIK_EDGE_MARKER = 'services/proxy/render/config.js';

/**
 * Why the managed runtime refuses a revision with that marker, until the
 * switch-role port lands (tale-project/tale#5282). While this is exported, CI
 * parks the CLI Incus E2E on such a revision, whose every suite would stop at
 * this refusal: delete it with the refusal, and the lab runs again.
 */
export const TRAEFIK_EDGE_REFUSAL =
  'This revision runs its edge on Traefik, which the managed runtime cannot prepare yet (tale-project/tale#5282); select a v0.5 Tale revision.';
