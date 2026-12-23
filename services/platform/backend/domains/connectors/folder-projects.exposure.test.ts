// @vitest-environment node

/**
 * Where the projects-from-folders connector is, and is not, offered: it is
 * the platform's own capability, so nothing is connected for it, no agent is
 * equipped with it, its write is not one an agent's bridge runs, and the
 * approvals policy lets the write of a platform capability through. Each is
 * read off the shipped manifest, not restated.
 */

import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { loadConnectorDefinitions } from '../../../lib/connectors/catalog';
import { resolveApprovalDecision } from '../../core/approvals/policy';
import { listConnectorSummaries } from '../../core/connector_credentials/connector_catalog';
import { runBridgeConnectorImpl } from '../../core/node_only/sandbox/connectors_bridge';

const SYSTEM_ROOT = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../../../configs/platform/system',
);

function manifest() {
  const connector = loadConnectorDefinitions({ root: SYSTEM_ROOT }).find(
    (entry) => entry.name === 'folder-projects',
  );
  if (connector === undefined) {
    throw new Error('folder-projects ships with the platform');
  }
  return connector;
}

describe('the connector is the platform’s own, and no agent is offered it [CONN-R43]', () => {
  it('declares the platform as its only sign-in, a read preview and one idempotent write [CONN-R43]', () => {
    const connector = manifest();
    expect(connector.auth).toEqual([{ method: 'platform' }]);
    const byName = Object.fromEntries(
      connector.actions.map((action) => [action.name, action]),
    );
    expect(Object.keys(byName).sort()).toEqual(['preview', 'sync']);
    expect(byName.preview?.effects).toBe('read');
    expect(byName.sync?.effects).toBe('write');
    // An interrupted unattended run repeats it instead of waiting for a
    // person: every write it makes is found again by its key.
    expect(byName.sync?.idempotent).toBe(true);
    expect(byName.preview?.idempotent).not.toBe(true);
    expect(connector.actions.map((action) => action.backend?.kind)).toEqual([
      'native',
      'native',
    ]);
  });

  it('is not among the connectors an agent can be equipped with, nor the ones to connect [CONN-R43]', () => {
    const slugs = listConnectorSummaries().map((summary) => summary.slug);
    expect(slugs).not.toContain('folder-projects');
    // The listing is the catalog's, not an empty one.
    expect(slugs).toContain('github');
  });

  it('refuses an agent’s call of its write before it dispatches anything [CONN-R43]', async () => {
    const dispatch = vi.fn();
    const answer = await runBridgeConnectorImpl(dispatch, {
      organizationId: 'org_1',
      userId: 'user_ada',
      slug: 'folder-projects',
      operation: 'sync',
      callArgs: { member: 'user_ada', baseFolder: '/Clients' },
    });
    expect(answer).toMatchObject({
      status: 'unavailable',
      blockers: [{ code: 'write_not_supported' }],
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('lets its write run without an approval, as every write of the platform’s own does [CONN-R43]', () => {
    const platformInternal = manifest().auth.some(
      (method) => method.method === 'platform',
    );
    expect(platformInternal).toBe(true);
    expect(
      resolveApprovalDecision({
        connector: 'folder-projects',
        action: 'sync',
        platformInternal,
        policy: null,
      }),
    ).toEqual({ requirement: 'allow', by: 'platform' });
  });
});
