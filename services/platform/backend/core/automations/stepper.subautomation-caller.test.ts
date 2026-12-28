import { describe, expect, it } from 'vitest';

import type { Automation } from '../../../lib/engine/core/types';
import { fakeStepperWorld, type FakeSaved } from './stepper.test-helpers.ts';
import { stepRunImpl } from './stepper.ts';

/**
 * A step that opens a member's own connection answers for the run's own
 * document and for every subautomation the run walked to reach it
 * (`CONN-R46`): the connector call names the documents it sits in, outermost
 * first, so the one that decides can ask who saved each.
 */

const RUN = { organizationId: 'org-1', runId: 'run-1' } as never;

const SYNC = {
  id: 'sync',
  type: 'folder-projects.sync',
  input: { member: 'user_mia', baseFolder: '/Clients' },
};

function document(name: string, nodes: Automation['nodes']): Automation {
  return {
    version: 1,
    name,
    nodes,
    output: '{{ nodes.sync.output }}',
  } as Automation;
}

function calling(name: string, reference: string): Automation {
  return document(name, [
    { id: 'sync', type: 'subautomation', automation: reference },
  ]);
}

/** What the connector door was asked, as the stepper made the call. */
function callersOf(world: ReturnType<typeof fakeStepperWorld>): unknown[] {
  return world.connectorCalls.map((call) => call.caller);
}

describe('the documents a connector step sits in', () => {
  it('names none for a step of the run’s own document [CONN-R46]', async () => {
    const world = fakeStepperWorld({
      document: document('nightly', [SYNC] as Automation['nodes']),
    });

    await expect(stepRunImpl(world.ctx, RUN)).resolves.toEqual({
      status: 'success',
    });

    expect(callersOf(world)).toEqual([
      { kind: 'workflow', runId: 'run-1', nodeId: 'sync' },
    ]);
  });

  it('names the subautomation a step sits in, with the version it walks [CONN-R46]', async () => {
    const saved: Record<string, FakeSaved> = {
      'shared-sync': {
        versions: {
          3: document('shared-sync', [SYNC] as Automation['nodes']),
          4: document('shared-sync', [SYNC] as Automation['nodes']),
        },
        deployed: 4,
      },
    };
    const world = fakeStepperWorld({
      document: calling('nightly', 'shared-sync'),
      saved,
    });

    await expect(stepRunImpl(world.ctx, RUN)).resolves.toEqual({
      status: 'success',
    });

    expect(callersOf(world)).toEqual([
      {
        kind: 'workflow',
        runId: 'run-1',
        nodeId: 'sync',
        documents: [{ name: 'shared-sync', version: 4 }],
      },
    ]);
  });

  it('names every subautomation on the way, outermost first [CONN-R46]', async () => {
    const saved: Record<string, FakeSaved> = {
      middle: {
        versions: { 2: calling('middle', 'inner@7') },
        deployed: 2,
      },
      inner: {
        versions: { 7: document('inner', [SYNC] as Automation['nodes']) },
        deployed: 7,
      },
    };
    const world = fakeStepperWorld({
      document: calling('nightly', 'middle'),
      saved,
    });

    await expect(stepRunImpl(world.ctx, RUN)).resolves.toEqual({
      status: 'success',
    });

    expect(callersOf(world)).toEqual([
      {
        kind: 'workflow',
        runId: 'run-1',
        nodeId: 'sync',
        documents: [
          { name: 'middle', version: 2 },
          { name: 'inner', version: 7 },
        ],
      },
    ]);
  });
});
