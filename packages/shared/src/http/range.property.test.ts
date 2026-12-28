import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { formatRangeHeader, parseRangeHeader } from './range';

// Each run draws a fresh seed; a failure prints it with the shrunk input.
// Repeat one with `{ seed, path }` beside `numRuns`.
const RUNS = { numRuns: 1000 };

/** Text built from the field's own pieces: random characters alone rarely get
 * past the unit. */
const rangeLikeText = fc
  .array(
    fc.oneof(
      fc.constantFrom('bytes=', 'bytes', '=', '-', ',', ' ', '\t', '+', '.'),
      fc.constantFrom('0', '00', '1e3', '0x10', 'NaN', '9'.repeat(400)),
      fc.nat().map(String),
      fc.string({ maxLength: 3 }),
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(''));

const anyHeader = fc.oneof(
  fc.string(),
  fc.string({ unit: 'binary' }),
  rangeLikeText,
  rangeLikeText.map((text) => `bytes=${text}`),
  fc
    .tuple(
      fc.constantFrom('', '0', '7', '9'.repeat(400)),
      fc.constantFrom('', '0', '7', '9'.repeat(400)),
    )
    .map(([first, last]) => `bytes=${first}-${last}`),
);

const anySize = fc.oneof(fc.nat({ max: 20 }), fc.maxSafeNat());

/** A non-empty representation and one range inside it. */
const rangeWithin = fc
  .oneof(
    fc.integer({ min: 1, max: 20 }),
    fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
  )
  .chain((size) =>
    fc
      .tuple(fc.nat({ max: size - 1 }), fc.nat({ max: size - 1 }))
      .map(([a, b]) => ({
        size,
        start: Math.min(a, b),
        end: Math.max(a, b),
      })),
  );

describe('parseRangeHeader, for generated input', () => {
  it('answers any text with null, unsatisfiable or a range inside the representation', () => {
    fc.assert(
      fc.property(anyHeader, anySize, (header, size) => {
        const range = parseRangeHeader(header, size);
        if (range === null || range === 'unsatisfiable') return;
        expect(Number.isSafeInteger(range.start)).toBe(true);
        expect(Number.isSafeInteger(range.end)).toBe(true);
        expect(range.start).toBeGreaterThanOrEqual(0);
        expect(range.end).toBeGreaterThanOrEqual(range.start);
        expect(range.end).toBeLessThan(size);
      }),
      RUNS,
    );
  });

  it('reads a closed range back to the positions it was built from', () => {
    fc.assert(
      fc.property(rangeWithin, ({ size, start, end }) => {
        expect(
          parseRangeHeader(formatRangeHeader({ start, end }), size),
        ).toEqual({ start, end });
      }),
      RUNS,
    );
  });

  it('reads an open range, and a last position past the end, to the end', () => {
    fc.assert(
      fc.property(rangeWithin, fc.nat(), ({ size, start }, past) => {
        const toTheEnd = { start, end: size - 1 };
        const last = BigInt(size) + BigInt(past);
        expect(parseRangeHeader(`bytes=${start}-`, size)).toEqual(toTheEnd);
        expect(parseRangeHeader(`bytes=${start}-${last}`, size)).toEqual(
          toTheEnd,
        );
      }),
      RUNS,
    );
  });

  it('reads a suffix as that many last bytes, or all of a shorter representation', () => {
    fc.assert(
      fc.property(
        rangeWithin,
        fc.integer({ min: 1 }),
        ({ size, start }, more) => {
          expect(parseRangeHeader(`bytes=-${size - start}`, size)).toEqual({
            start,
            end: size - 1,
          });
          expect(
            parseRangeHeader(`bytes=-${BigInt(size) + BigInt(more)}`, size),
          ).toEqual({ start: 0, end: size - 1 });
        },
      ),
      RUNS,
    );
  });

  it('is unsatisfiable from any first position at or past the end', () => {
    fc.assert(
      fc.property(anySize, fc.nat(), (size, past) => {
        const first = BigInt(size) + BigInt(past);
        expect(parseRangeHeader(`bytes=${first}-`, size)).toBe('unsatisfiable');
      }),
      RUNS,
    );
  });
});
