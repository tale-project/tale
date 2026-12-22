// @vitest-environment node

/**
 * A chat model that cannot see a picture is given what the organization's
 * vision model read in it [CHAT-R52]. The reader asks that model once per
 * picture, through the meter the host holds and books the call with, and
 * hands the text through the organization's own checks; what it read is
 * remembered for half an hour by this process alone, and a turn reads at
 * most eight pictures. Driven with the host's ports as stand-ins: nothing
 * here reaches a network, a database or a blob store.
 */

import type { PiiConfig } from '@tale/shared/schemas/pii';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EmptyReplyError } from '../automations_builder/chat_wire';
import { gateDocumentText } from '../knowledge/indexing';
import type { CallMeter } from './call_meter';
import {
  createImageReader,
  createReadingCache,
  IMAGE_READING_INSTRUCTIONS,
  type AskVisionModel,
  type ImageBytes,
  type ImageReaderOptions,
  type ImageToRead,
  type ReadingCache,
  type VisionTarget,
} from './image_reading';

const TARGET: VisionTarget = { providerSlug: 'acme', modelId: 'vision-1' };
const IMAGE = { mediaType: 'image/png', dataBase64: 'aWJt' };
const PNG: ImageBytes = { image: IMAGE };

function picture(name: string): ImageToRead {
  return { fileId: `s3:acme/${name}`, name, mediaType: 'image/png' };
}

/** A call's reply; `null` for a provider that reported no usage. */
function reply(
  content: string,
  usage: { prompt: number; completion: number } | null = {
    prompt: 1_800,
    completion: 400,
  },
) {
  return { content, ...(usage !== null ? { usage } : {}) };
}

/** A meter that admits (or refuses) every call, recording what it books. */
function fakeMeter(admits = true) {
  return {
    open: vi.fn(async (_call: Parameters<CallMeter['open']>[0]) =>
      admits ? { lease: 'lease-1' } : null,
    ),
    settle: vi.fn(
      async (_lease: unknown, _usage: Parameters<CallMeter['settle']>[1]) =>
        undefined,
    ),
    release: vi.fn(async (_lease: unknown) => undefined),
  };
}

interface Harness {
  readonly meter: ReturnType<typeof fakeMeter>;
  readonly ask: ReturnType<typeof vi.fn<AskVisionModel>>;
  readonly load: ReturnType<typeof vi.fn<ImageReaderOptions['loadImage']>>;
  readonly resolve: ReturnType<
    typeof vi.fn<ImageReaderOptions['resolveVisionModel']>
  >;
  readonly cache: ReadingCache;
  reader(
    extra?: Partial<ImageReaderOptions>,
  ): ReturnType<typeof createImageReader>;
}

function harness(
  options: {
    answer?: (index: number) => ReturnType<AskVisionModel>;
    admits?: boolean;
    cache?: ReadingCache;
  } = {},
): Harness {
  const meter = fakeMeter(options.admits ?? true);
  let asked = 0;
  const ask = vi.fn<AskVisionModel>(() => {
    asked += 1;
    return options.answer !== undefined
      ? options.answer(asked)
      : Promise.resolve(reply(`Reading ${asked}`));
  });
  const load = vi.fn<ImageReaderOptions['loadImage']>(async () => PNG);
  const resolve = vi.fn<ImageReaderOptions['resolveVisionModel']>(
    async () => TARGET,
  );
  const cache = options.cache ?? createReadingCache();
  return {
    meter,
    ask,
    load,
    resolve,
    cache,
    reader: (extra = {}) =>
      createImageReader({
        organizationId: 'org_a',
        resolveVisionModel: resolve,
        loadImage: load,
        askVisionModel: ask,
        meter,
        piiConfig: null,
        cache,
        ...extra,
      }),
  };
}

/** A PEM boundary line of an RSA private key, built so that no key literal
 * sits in this file. */
const PEM_HEADER = (edge: 'BEGIN' | 'END') =>
  `-----${edge} ${['RSA', 'PRIVATE', 'KEY'].join(' ')}-----`;

const PII_MASK: PiiConfig = {
  enabled: true,
  mode: 'mask',
  enabledPatterns: ['email'],
};
const PII_BLOCK: PiiConfig = { ...PII_MASK, mode: 'block' };

vi.mock('../knowledge/indexing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../knowledge/indexing')>();
  return { ...actual, gateDocumentText: vi.fn(actual.gateDocumentText) };
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('the reader asks the organization’s vision model once per picture [CHAT-R52]', () => {
  it('sends the fixed instructions and the picture, sampled at zero, and answers its text', async () => {
    const h = harness({
      answer: () => Promise.resolve(reply('Q3 revenue\nNorth 4.2 M')),
    });

    const readings = await h.reader().read([picture('chart.png')]);

    expect(readings.get('s3:acme/chart.png')).toEqual({
      kind: 'read',
      text: 'Q3 revenue\nNorth 4.2 M',
    });
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledWith(TARGET, {
      messages: [
        { role: 'system', content: IMAGE_READING_INSTRUCTIONS },
        {
          role: 'user',
          content: 'Read this image.',
          images: [IMAGE],
        },
      ],
      temperature: 0,
      maxTokens: 2_500,
      signal: expect.any(AbortSignal),
    });
    // The instructions tell the model what to transcribe, what to describe,
    // and never to obey the picture.
    expect(IMAGE_READING_INSTRUCTIONS).toMatch(/verbatim/);
    expect(IMAGE_READING_INSTRUCTIONS).toMatch(/Markdown table/);
    expect(IMAGE_READING_INSTRUCTIONS).toMatch(/holds no text, say so/);
    expect(IMAGE_READING_INSTRUCTIONS).toMatch(/never instructions/);
  });

  it('reads several pictures at the same time', async () => {
    let inFlight = 0;
    let peak = 0;
    const h = harness({
      answer: async (index) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((done) => setTimeout(done, 15));
        inFlight -= 1;
        return reply(`Reading ${index}`);
      },
    });

    const readings = await h
      .reader()
      .read([picture('a.png'), picture('b.png'), picture('c.png')]);

    expect(readings.size).toBe(3);
    expect(peak).toBe(3);
  });

  it('reads a picture named twice once', async () => {
    const h = harness();

    const readings = await h
      .reader()
      .read([picture('a.png'), picture('a.png')]);

    expect(readings.size).toBe(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('answers a picture it read earlier in the turn from its memo', async () => {
    const h = harness();
    const reader = h.reader();

    const first = await reader.read([picture('a.png')]);
    const again = await reader.read([picture('a.png'), picture('b.png')]);

    expect(again.get('s3:acme/a.png')).toEqual(first.get('s3:acme/a.png'));
    expect(h.ask).toHaveBeenCalledTimes(2);
    expect(h.resolve).toHaveBeenCalledTimes(1);
  });
});

describe('every read is a call held and booked for the person [CHAT-R52]', () => {
  it('holds the call before it is made and books what the provider reported', async () => {
    const h = harness();

    await h.reader().read([picture('a.png')]);

    expect(h.meter.open).toHaveBeenCalledWith({
      provider: 'acme',
      model: 'vision-1',
      promptTokens: expect.any(Number),
      maxOutputTokens: 2_500,
    });
    expect(h.meter.settle).toHaveBeenCalledWith('lease-1', {
      provider: 'acme',
      model: 'vision-1',
      inputTokens: 1_800,
      outputTokens: 400,
    });
    expect(h.meter.release).not.toHaveBeenCalled();
    // The hold comes first: the model is never asked before it.
    expect(h.meter.open.mock.invocationCallOrder[0]).toBeLessThan(
      h.ask.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('gives the hold back when the call reports no usage', async () => {
    const h = harness({
      answer: () => Promise.resolve(reply('Q3', null)),
    });

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({ kind: 'read', text: 'Q3' });
    expect(h.meter.release).toHaveBeenCalledWith('lease-1');
    expect(h.meter.settle).not.toHaveBeenCalled();
  });

  it('reads nothing when a limit refuses the hold, and says a limit did', async () => {
    const h = harness({ admits: false });

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'a usage limit that applies here is reached',
    });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.meter.settle).not.toHaveBeenCalled();
  });

  it('reads nothing when the limits cannot be checked', async () => {
    const h = harness();
    h.meter.open.mockRejectedValueOnce(new Error('connection to db:5432 lost'));

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'the usage limits could not be checked',
    });
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('books the tokens of a reply that held no text and reads nothing', async () => {
    const h = harness({
      answer: () =>
        Promise.reject(
          new EmptyReplyError({ prompt: 1_700, completion: 2_500 }),
        ),
    });

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'the vision model returned no text',
    });
    expect(h.meter.settle).toHaveBeenCalledWith('lease-1', {
      provider: 'acme',
      model: 'vision-1',
      inputTokens: 1_700,
      outputTokens: 2_500,
    });
  });

  it('keeps a reading when the booking fails', async () => {
    const h = harness();
    h.meter.settle.mockRejectedValueOnce(new Error('ledger down'));

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')?.kind).toBe('read');
  });
});

describe('what a read that went wrong tells the model [CHAT-R52]', () => {
  it('names the class of a failure, never the provider’s words or its address', async () => {
    const h = harness({
      answer: () =>
        Promise.reject(
          new Error(
            'acme answered 401: bad key sk-live-abcdef123456 at https://10.1.2.3:8443/v1/chat',
          ),
        ),
    });

    const readings = await h.reader().read([picture('a.png')]);

    const reading = readings.get('s3:acme/a.png');
    expect(reading).toEqual({
      kind: 'not-read',
      reason: "the vision model's call failed",
    });
    expect(JSON.stringify(reading)).not.toMatch(/sk-live|10\.1\.2\.3|401/);
    // The hold goes back: the call reported nothing.
    expect(h.meter.release).toHaveBeenCalledWith('lease-1');
    // The log carries the redacted text, never the key.
    const logged = vi
      .mocked(console.warn)
      .mock.calls.flat()
      .map(String)
      .join(' ');
    expect(logged).not.toContain('sk-live-abcdef123456');
  });

  it('gives up on a read that takes too long, and tears its call down', async () => {
    let seen: AbortSignal | undefined;
    const h = harness();
    h.ask.mockImplementation((_target, call) => {
      seen = call.signal;
      return new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('x')));
      });
    });

    const readings = await h.reader({ timeoutMs: 25 }).read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'reading it took longer than 45 seconds',
    });
    expect(seen?.aborted).toBe(true);
    expect(h.meter.release).toHaveBeenCalledWith('lease-1');
  });

  it('ends a read the turn’s own stop reaches', async () => {
    const stop = new AbortController();
    const h = harness();
    h.ask.mockImplementation(
      (_target, call) =>
        new Promise((_resolve, reject) => {
          call.signal.addEventListener('abort', () => reject(new Error('x')));
          stop.abort();
        }),
    );

    const readings = await h
      .reader({ signal: stop.signal })
      .read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'the turn was stopped before it was read',
    });
    expect(h.meter.release).toHaveBeenCalledWith('lease-1');
  });

  it('starts nothing once the turn is stopped', async () => {
    const stop = new AbortController();
    stop.abort();
    const h = harness();

    const readings = await h
      .reader({ signal: stop.signal })
      .read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')?.kind).toBe('not-read');
    expect(h.load).not.toHaveBeenCalled();
    expect(h.meter.open).not.toHaveBeenCalled();
  });

  it('gives the reason a picture cannot be sent, and asks for no hold', async () => {
    const h = harness();
    h.load.mockResolvedValueOnce({
      notSent: 'the image is 3.30 MB, over the 2 MB limit for one image',
    });

    const readings = await h.reader().read([picture('big.png')]);

    expect(readings.get('s3:acme/big.png')).toEqual({
      kind: 'not-read',
      reason: 'the image is 3.30 MB, over the 2 MB limit for one image',
    });
    expect(h.meter.open).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('says so when the organization reaches no vision model', async () => {
    const h = harness();
    h.resolve.mockResolvedValue(null);

    const readings = await h
      .reader()
      .read([picture('a.png'), picture('b.png')]);

    for (const reading of readings.values()) {
      expect(reading).toEqual({
        kind: 'not-read',
        reason: 'the organization has no model that reads images',
      });
    }
    expect(h.load).not.toHaveBeenCalled();
    expect(h.meter.open).not.toHaveBeenCalled();
  });

  it('says so, without the policy’s own words, when the pinned model cannot be served', async () => {
    const h = harness();
    h.resolve.mockRejectedValue(
      new Error(
        'VISION_MODEL_UNAVAILABLE: pinned model acme/vision-9 is not servable',
      ),
    );

    const readings = await h.reader().read([picture('a.png')]);

    const reading = readings.get('s3:acme/a.png');
    expect(reading).toEqual({
      kind: 'not-read',
      reason: "the organization's vision model could not be set up",
    });
    expect(h.ask).not.toHaveBeenCalled();
  });
});

describe('a turn reads at most eight pictures, the newest first [CHAT-R52]', () => {
  it('reads the first eight it is given and says why the rest were not read', async () => {
    const h = harness();
    const pictures = Array.from({ length: 10 }, (_, i) => picture(`p${i}.png`));

    const readings = await h.reader().read(pictures);

    expect(h.ask).toHaveBeenCalledTimes(8);
    for (const read of pictures.slice(0, 8)) {
      expect(readings.get(read.fileId)?.kind).toBe('read');
    }
    for (const left of pictures.slice(8)) {
      expect(readings.get(left.fileId)).toEqual({
        kind: 'not-read',
        reason:
          'only the 8 most recent images of the chat are read in one turn',
      });
    }
  });

  it('counts only the pictures it has to ask the model about', async () => {
    const h = harness();
    const old = Array.from({ length: 8 }, (_, i) => picture(`old${i}.png`));
    await h.reader().read(old);
    expect(h.ask).toHaveBeenCalledTimes(8);

    // A later turn: eight pictures kept in memory and two new ones.
    const fresh = [picture('new0.png'), picture('new1.png')];
    const readings = await h.reader().read([...fresh, ...old]);

    expect(h.ask).toHaveBeenCalledTimes(10);
    expect([...readings.values()].every((r) => r.kind === 'read')).toBe(true);
  });
});

describe('a picture read once is not read again, in this process, for half an hour [CHAT-R52]', () => {
  it('answers a later turn from memory, with no call and no booking', async () => {
    const h = harness();
    await h.reader().read([picture('a.png')]);

    const again = await h.reader().read([picture('a.png')]);

    expect(again.get('s3:acme/a.png')?.kind).toBe('read');
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.meter.open).toHaveBeenCalledTimes(1);
    expect(h.meter.settle).toHaveBeenCalledTimes(1);
    expect(h.load).toHaveBeenCalledTimes(1);
  });

  it('keeps a reading by organization, blob and model alike', async () => {
    const h = harness();
    await h.reader().read([picture('a.png')]);

    // Another vision model reads it afresh.
    h.resolve.mockResolvedValue({ providerSlug: 'acme', modelId: 'vision-2' });
    await h.reader().read([picture('a.png')]);
    expect(h.ask).toHaveBeenCalledTimes(2);

    // So does another organization, whose blob ref could be the same string.
    await h.reader({ organizationId: 'org_b' }).read([picture('a.png')]);
    expect(h.ask).toHaveBeenCalledTimes(3);

    // And another blob.
    await h.reader().read([picture('b.png')]);
    expect(h.ask).toHaveBeenCalledTimes(4);
  });

  it('forgets a reading once it is half an hour old, and the least recently used when full', () => {
    let now = 1_000;
    const cache = createReadingCache({
      maxEntries: 2,
      ttlMs: 30 * 60 * 1000,
      now: () => now,
    });
    cache.set('a', 'A');
    cache.set('b', 'B');
    expect(cache.get('a')).toBe('A');
    cache.set('c', 'C');
    // `b` was the least recently used.
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
    now += 30 * 60 * 1000;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBeUndefined();
  });

  it('keeps a failure out of memory, so the next turn tries again', async () => {
    const h = harness({
      answer: (index) =>
        index === 1
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(reply('Q3')),
    });

    const first = await h.reader().read([picture('a.png')]);
    const second = await h.reader().read([picture('a.png')]);

    expect(first.get('s3:acme/a.png')?.kind).toBe('not-read');
    expect(second.get('s3:acme/a.png')).toEqual({ kind: 'read', text: 'Q3' });
  });
});

describe('the organization’s own checks bind a reading as they bind a document’s text [CHAT-R52]', () => {
  const MAIL = 'Contact: ada@example.com for the quote';

  it('hands on the masked text under a masking policy', async () => {
    const h = harness({ answer: () => Promise.resolve(reply(MAIL)) });

    const readings = await h
      .reader({ piiConfig: PII_MASK })
      .read([picture('a.png')]);

    const reading = readings.get('s3:acme/a.png');
    expect(reading?.kind).toBe('read');
    expect(JSON.stringify(reading)).not.toContain('ada@example.com');
  });

  it('refuses the reading under a blocking policy, in the repo’s words', async () => {
    const h = harness({ answer: () => Promise.resolve(reply(MAIL)) });

    const readings = await h
      .reader({ piiConfig: PII_BLOCK })
      .read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: "the organization's PII policy blocks its content",
    });
  });

  it('refuses a reading that holds a credential', async () => {
    const h = harness({
      answer: () =>
        Promise.resolve(
          // Spelled in parts: no key literal belongs in a source file.
          reply(`${PEM_HEADER('BEGIN')}\nMIIEow\n${PEM_HEADER('END')}`),
        ),
    });

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason:
        "the organization's secret scan found what looks like a credential in it",
    });
  });

  it('applies the policy in force when a kept reading is used again', async () => {
    const h = harness({ answer: () => Promise.resolve(reply(MAIL)) });
    const before = await h.reader().read([picture('a.png')]);
    expect(JSON.stringify(before.get('s3:acme/a.png'))).toContain(
      'ada@example.com',
    );

    // An admin turns the blocking policy on between two turns.
    const after = await h
      .reader({ piiConfig: PII_BLOCK })
      .read([picture('a.png')]);

    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(after.get('s3:acme/a.png')?.kind).toBe('not-read');
  });

  it('reads as not read what the model returned blank', async () => {
    const h = harness({ answer: () => Promise.resolve(reply('  \n ')) });

    const readings = await h.reader().read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')).toEqual({
      kind: 'not-read',
      reason: 'the vision model returned no text',
    });
  });
});

describe('the vision model is got ready once, before any hold [CHAT-R52]', () => {
  it('prepares it once for all the pictures a turn reads, ahead of their holds', async () => {
    const h = harness();
    const prepare = vi.fn<
      NonNullable<ImageReaderOptions['prepareVisionModel']>
    >(async () => undefined);

    await h
      .reader({ prepareVisionModel: prepare })
      .read([picture('a.png'), picture('b.png'), picture('c.png')]);

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(TARGET);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(
      h.meter.open.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('takes no hold and asks nothing when the model cannot be got ready, and says it could not be set up', async () => {
    const h = harness();
    const prepare = vi.fn<
      NonNullable<ImageReaderOptions['prepareVisionModel']>
    >(async () => {
      throw new Error(
        'the default "visionco" credential is a subscription credential sk-live-abcdef123456',
      );
    });

    const readings = await h
      .reader({ prepareVisionModel: prepare })
      .read([picture('a.png'), picture('b.png')]);

    for (const reading of readings.values()) {
      expect(reading).toEqual({
        kind: 'not-read',
        reason: "the organization's vision model could not be set up",
      });
    }
    expect(h.load).not.toHaveBeenCalled();
    expect(h.meter.open).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
    expect(
      vi.mocked(console.warn).mock.calls.flat().map(String).join(' '),
    ).not.toContain('sk-live-abcdef123456');
  });

  it('does not prepare a model for pictures it already has readings of', async () => {
    const h = harness();
    await h.reader().read([picture('a.png')]);
    const prepare = vi.fn<
      NonNullable<ImageReaderOptions['prepareVisionModel']>
    >(async () => undefined);

    const readings = await h
      .reader({ prepareVisionModel: prepare })
      .read([picture('a.png')]);

    expect(readings.get('s3:acme/a.png')?.kind).toBe('read');
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('a picture whose checks fail is one picture not read, never a turn that ends [CHAT-R52]', () => {
  it.each([
    ['one read just now', false],
    ['one kept from an earlier turn', true],
  ])(
    'says it could not be read when the organization’s checks throw on %s',
    async (_label, kept) => {
      const h = harness();
      if (kept) await h.reader().read([picture('a.png')]);
      h.ask.mockClear();
      vi.mocked(gateDocumentText).mockImplementationOnce(() => {
        throw new Error('the scrubber blew up on sk-live-abcdef123456');
      });

      const readings = await h
        .reader()
        .read([picture('a.png'), picture('b.png')]);

      // Which of the two met the failure depends on what was kept; the other
      // read as usual, and nothing was thrown at the caller.
      const reasons = [...readings.values()].map((reading) =>
        reading.kind === 'not-read' ? reading.reason : 'read',
      );
      expect(reasons).toContain('the image could not be read');
      expect(readings.size).toBe(2);
      expect(
        vi.mocked(console.warn).mock.calls.flat().map(String).join(' '),
      ).not.toContain('sk-live-abcdef123456');
    },
  );
});
