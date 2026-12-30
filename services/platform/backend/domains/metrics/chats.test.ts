import { describe, expect, it } from 'vitest';

import { foldComparisons, foldModels } from './chats.ts';

describe('the comparisons of models [MET-R8]', () => {
  const verdict = (
    name: string,
    modelA: string,
    modelB: string,
    count = 1,
  ) => ({
    verdict: name,
    modelA,
    modelB,
    count,
  });

  it('count a win for the model, whichever side it was shown on', () => {
    const { matchups } = foldComparisons([
      verdict('a_better', 'sonnet', 'gpt'),
      verdict('b_better', 'gpt', 'sonnet'),
      verdict('a_better', 'gpt', 'sonnet'),
    ]);
    expect(matchups).toEqual([
      expect.objectContaining({
        modelLeft: 'gpt',
        modelRight: 'sonnet',
        leftWins: 1,
        rightWins: 2,
        total: 3,
      }),
    ]);
  });

  it('leave two copies of one model out of every total', () => {
    const comparisons = foldComparisons([
      verdict('a_better', 'gpt', 'gpt', 4),
      verdict('tie', 'gpt', 'sonnet', 2),
      verdict('both_bad', 'sonnet', 'gpt'),
    ]);
    expect(comparisons).toMatchObject({
      total: 3,
      decisive: 0,
      ties: 2,
      bothBad: 1,
      sameModel: 4,
    });
    expect(comparisons.matchups).toHaveLength(1);
  });

  it('take no verdict they do not know, and none without its models', () => {
    expect(
      foldComparisons([
        verdict('louder', 'gpt', 'sonnet'),
        { verdict: 'tie', modelA: null, modelB: 'gpt', count: 1 },
      ]),
    ).toMatchObject({ total: 0, sameModel: 0, matchups: [] });
  });
});

describe('the models behind the replies', () => {
  const reply = (provider: string | null, model: string, replies = 1) => ({
    provider,
    model,
    replies,
  });
  const listed = (...entries: ReturnType<typeof reply>[]) =>
    foldModels(entries).map((row) => [row.provider, row.model, row.replies]);

  it('take in a reply that names no provider where only one serves its model', () => {
    // A failed or cancelled reply stores its model alone.
    expect(listed(reply('openai', 'gpt', 3), reply(null, 'gpt', 2))).toEqual([
      ['openai', 'gpt', 5],
    ]);
  });

  it('keep it apart where that would be a guess', () => {
    expect(
      listed(
        reply('openai', 'gpt', 3),
        reply('azure', 'gpt', 2),
        reply(null, 'gpt'),
      ),
    ).toEqual([
      ['openai', 'gpt', 3],
      ['azure', 'gpt', 2],
      ['', 'gpt', 1],
    ]);
    expect(listed(reply('', 'house-model'))).toEqual([['', 'house-model', 1]]);
  });
});
