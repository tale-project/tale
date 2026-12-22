// @vitest-environment node

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallMeter } from '../../core/chat/call_meter.ts';
import { executeTurn } from '../../core/chat/turn_action.ts';
import { imageReadMeter } from './image-read-meter.ts';
import { runChatTurn } from './service.ts';

vi.mock('../../core/chat/turn_action.ts', () => ({ executeTurn: vi.fn() }));
vi.mock('./image-read-meter.ts', () => ({ imageReadMeter: vi.fn() }));

const mockedImageReadMeter = vi.mocked(imageReadMeter);
const STAND_IN_METER: CallMeter = {
  open: async () => null,
  settle: async () => undefined,
  release: async () => undefined,
};

beforeEach(() => {
  vi.mocked(executeTurn).mockReset();
});

describe('runChatTurn carries REST scope to the prompt and atomic store', () => {
  it.each(['project_a', null])(
    'refuses a thread moved after accepting scope %s, before the host opens the turn',
    async (expectedProjectId) => {
      let currentProjectId = expectedProjectId;
      const writes: string[] = [];
      const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('FOR UPDATE OF tm')) {
          return Promise.resolve(
            values.at(-1) === currentProjectId ? [{ id: 'thread_1' }] : [],
          );
        }
        if (text.includes('INSERT INTO')) writes.push(text);
        return Promise.resolve([]);
      };
      const sql = Object.assign(tag, {
        begin: (
          _options: string,
          callback: (tx: unknown) => Promise<unknown>,
        ) => callback(sql),
      }) as unknown as Sql;
      vi.mocked(executeTurn).mockImplementation(
        async (_ctx, args, overrides) => {
          // Context is pinned to the accepted path even if metadata changes
          // while the host resolves the provider and assembles the prompt.
          expect(args.expectedProjectId).toBe(expectedProjectId);
          currentProjectId = 'project_b';
          await overrides.deps.store.beginTurn({
            organizationId: args.organizationId,
            threadId: args.threadId,
            userParts: [{ type: 'text', text: args.userText }],
          });
          throw new Error('A moved thread must never reach the model call');
        },
      );

      await expect(
        runChatTurn(sql, {
          organizationId: 'org_1',
          userId: 'user_1',
          threadId: 'thread_1',
          userText: 'hello',
          modelId: 'model-a',
          expectedProjectId,
        }),
      ).rejects.toMatchObject({ code: 'THREAD_SCOPE_CHANGED' });
      expect(writes).toEqual([]);
    },
  );
});

describe('runChatTurn offers the settings tools in the app only [CHAT-R45]', () => {
  const sql = Object.assign(() => Promise.resolve([]), {
    begin: (_options: string, callback: (tx: unknown) => Promise<unknown>) =>
      callback(sql),
  }) as unknown as Sql;

  it.each([
    ['an app send', {}, true],
    ['an API send', { apiKeyId: 'key_1', expectedProjectId: null }, false],
  ] as const)('%s', async (_name, request, offered) => {
    vi.mocked(executeTurn).mockImplementation(
      async (_ctx, _args, overrides) => {
        expect(overrides.settingsTools !== undefined).toBe(offered);
        throw new Error('stop before the model call');
      },
    );
    await expect(
      runChatTurn(sql, {
        organizationId: 'org_1',
        userId: 'user_1',
        threadId: 'thread_1',
        userText: 'hello',
        modelId: 'model-a',
        ...request,
      }),
    ).rejects.toThrow('stop before the model call');
  });
});

describe('runChatTurn hands the turn a meter for its picture reads [CHAT-R52]', () => {
  const sql = Object.assign(() => Promise.resolve([]), {
    begin: (_options: string, callback: (tx: unknown) => Promise<unknown>) =>
      callback(sql),
  }) as unknown as Sql;

  it('builds it for the organization, under the subject the turn names', async () => {
    let meter:
      | ReturnType<
          NonNullable<Parameters<typeof executeTurn>[2]['meterImageReads']>
        >
      | undefined;
    vi.mocked(executeTurn).mockImplementation(
      async (_ctx, _args, overrides) => {
        meter = overrides.meterImageReads?.({
          userId: 'user_1',
          agentSlug: 'image-read',
          apiKeyId: 'key_1',
          projectIds: ['project_1'],
        });
        throw new Error('stop before the model call');
      },
    );
    mockedImageReadMeter.mockReturnValue(STAND_IN_METER);

    await expect(
      runChatTurn(sql, {
        organizationId: 'org_1',
        userId: 'user_1',
        threadId: 'thread_1',
        userText: 'hello',
        modelId: 'model-a',
        apiKeyId: 'key_1',
      }),
    ).rejects.toThrow('stop before the model call');

    expect(meter).toBe(STAND_IN_METER);
    expect(mockedImageReadMeter).toHaveBeenCalledWith(sql, {
      organizationId: 'org_1',
      subject: {
        userId: 'user_1',
        agentSlug: 'image-read',
        apiKeyId: 'key_1',
        projectIds: ['project_1'],
      },
    });
  });
});
