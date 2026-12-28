// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { MOCK_PROPOSALS, MOCK_TRIGGERS } from './canned';
import { handleChatCompletions } from './chat-completions';

/** The tool calls a streamed mock completion made, in order. */
async function toolCallsOf(
  response: Response,
): Promise<{ function: { name: string; arguments: string } }[]> {
  const frames = (await response.text())
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: {'))
    .map(
      (frame) =>
        JSON.parse(frame.slice('data: '.length)) as {
          choices?: {
            delta?: {
              tool_calls?: { function: { name: string; arguments: string } }[];
            };
          }[];
        },
    );
  return frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? []);
}

describe('the mock gateway’s proposal scenario', () => {
  it('names the project on the trigger’s line, whatever notices the turn appends after it', async () => {
    const response = await handleChatCompletions(
      new Request('http://mock.invalid/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'mock-model',
          stream: true,
          messages: [
            {
              role: 'user',
              content: `${MOCK_TRIGGERS.proposeAgent} Proposals 3d751d\n\n[Current time: 2026-11-29T10:00:00.000Z (UTC).]`,
            },
          ],
        }),
      }),
    );
    const [call] = await toolCallsOf(response);
    expect(call?.function.name).toBe('propose_project_settings');
    expect(JSON.parse(call?.function.arguments ?? '{}')).toEqual(
      MOCK_PROPOSALS.agent('Proposals 3d751d'),
    );
  });
});
