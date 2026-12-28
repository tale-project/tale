import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  formatEntityTag,
  parseEntityTag,
  parseEntityTagList,
  type EntityTag,
} from './entity-tag';

// Each run draws a fresh seed; a failure prints it with the shrunk input.
// Repeat one with `{ seed, path }` beside `numRuns`.
const RUNS = { numRuns: 1000 };

/** Text built from the field's own pieces: random characters alone rarely
 * form a tag. */
const tagLikeText = fc
  .array(
    fc.oneof(
      fc.constantFrom('"', '""', 'W/', 'w/', '*', ',', ' ', '\t', '\u00a0'),
      fc.constantFrom('"a"', 'W/"a"', '"a,b"', '"\u0100"', '"\u007f"'),
      fc.string({ maxLength: 3 }),
    ),
    { maxLength: 12 },
  )
  .map((parts) => parts.join(''));

const anyHeader = fc.oneof(
  fc.string(),
  fc.string({ unit: 'binary' }),
  tagLikeText,
);

/** `etagc` as RFC 9110 §8.8.3 lists it, by code unit. */
function isEtagc(code: number): boolean {
  return (
    code === 0x21 ||
    (code >= 0x23 && code <= 0x7e) ||
    (code >= 0x80 && code <= 0xff)
  );
}

const etagc = fc.oneof(
  fc.constantFrom(',', '*', '/', 'W', '\\', '\u0080', '\u00a0', '\u00ff'),
  fc
    .integer({ min: 0x21, max: 0xff })
    .filter(isEtagc)
    .map((code) => String.fromCharCode(code)),
);

const entityTag: fc.Arbitrary<EntityTag> = fc.record({
  weak: fc.boolean(),
  opaque: fc.string({ unit: etagc, maxLength: 12 }),
});

const whitespace = fc.string({
  unit: fc.constantFrom(' ', '\t'),
  maxLength: 3,
});

/** One comma or more (empty list elements), with whitespace around each. */
const separator = fc
  .tuple(whitespace, fc.array(whitespace, { minLength: 1, maxLength: 3 }))
  .map(([before, after]) => before + after.map((ows) => `,${ows}`).join(''));

describe('parseEntityTagList, for generated input', () => {
  it('answers any text with any, malformed or a list of well-formed tags', () => {
    fc.assert(
      fc.property(anyHeader, (header) => {
        const list = parseEntityTagList(header);
        if (list.kind !== 'tags') {
          expect(['any', 'malformed']).toContain(list.kind);
          return;
        }
        expect(list.tags.length).toBeGreaterThan(0);
        for (const tag of list.tags) {
          expect(
            Array.from(tag.opaque).every((char) => isEtagc(char.charCodeAt(0))),
          ).toBe(true);
          expect(parseEntityTag(formatEntityTag(tag))).toEqual(tag);
        }
      }),
      RUNS,
    );
  });

  it('reads a list back to the tags it was built from, whatever separates them', () => {
    fc.assert(
      fc.property(
        entityTag,
        fc.array(fc.tuple(separator, entityTag), { maxLength: 6 }),
        fc.tuple(whitespace, whitespace),
        (first, rest, [before, after]) => {
          const header =
            before +
            formatEntityTag(first) +
            rest.map(([gap, tag]) => gap + formatEntityTag(tag)).join('') +
            after;
          expect(parseEntityTagList(header)).toEqual({
            kind: 'tags',
            tags: [first, ...rest.map(([, tag]) => tag)],
          });
        },
      ),
      RUNS,
    );
  });

  it('refuses a list whose tags no comma separates', () => {
    fc.assert(
      fc.property(entityTag, whitespace, entityTag, (first, gap, second) => {
        const header = formatEntityTag(first) + gap + formatEntityTag(second);
        expect(parseEntityTagList(header)).toEqual({ kind: 'malformed' });
      }),
      RUNS,
    );
  });
});
