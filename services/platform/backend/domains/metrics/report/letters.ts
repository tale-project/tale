import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';

import { create } from 'fontkit';

/**
 * The report's font and which letters it has. Inter, the app's own font, comes
 * as one file per script, so a line that mixes them — `Łódź`, a Greek name — is
 * set in runs, each from the file that has its letters.
 */

const SUBSETS = [
  'latin',
  'latin-ext',
  'cyrillic',
  'cyrillic-ext',
  'greek',
  'greek-ext',
  'vietnamese',
] as const;

const WEIGHTS = { regular: 400, strong: 600 } as const;

export type FontWeight = keyof typeof WEIGHTS;

export interface FontFile {
  /** What the document knows it by. */
  name: string;
  data: Buffer;
  has: (codePoint: number) => boolean;
}

/**
 * A WOFF font with its tables unpacked, as the TrueType or OpenType file it
 * was made from. Every document reads its fonts anew, and unpacking them each
 * time, in JavaScript, took longer than drawing the report.
 */
export function unpackWoff(woff: Buffer): Buffer {
  if (woff.toString('latin1', 0, 4) !== 'wOFF') {
    throw new Error('not a WOFF font');
  }
  const count = woff.readUInt16BE(12);
  const tables = Array.from({ length: count }, (_, index) => {
    const entry = 44 + index * 20;
    const offset = woff.readUInt32BE(entry + 4);
    const packed = woff.readUInt32BE(entry + 8);
    const length = woff.readUInt32BE(entry + 12);
    const bytes = woff.subarray(offset, offset + packed);
    return {
      tag: woff.subarray(entry, entry + 4),
      checksum: woff.readUInt32BE(entry + 16),
      // A table that packing would not make smaller is stored as it is.
      data: packed < length ? inflateSync(bytes) : bytes,
    };
  });
  const head = Buffer.alloc(12 + count * 16);
  woff.copy(head, 0, 4, 8);
  head.writeUInt16BE(count, 4);
  // What a binary search over the tables needs; readers may ignore it.
  const power = Math.floor(Math.log2(count));
  head.writeUInt16BE(2 ** power * 16, 6);
  head.writeUInt16BE(power, 8);
  head.writeUInt16BE((count - 2 ** power) * 16, 10);
  const body: Buffer[] = [];
  let offset = head.length;
  tables.forEach(({ tag, checksum, data }, index) => {
    const entry = 12 + index * 16;
    tag.copy(head, entry);
    head.writeUInt32BE(checksum, entry + 4);
    head.writeUInt32BE(offset, entry + 8);
    head.writeUInt32BE(data.length, entry + 12);
    // Tables start at multiples of four.
    const padded = Math.ceil(data.length / 4) * 4;
    body.push(data, Buffer.alloc(padded - data.length));
    offset += padded;
  });
  return Buffer.concat([head, ...body]);
}

const require = createRequire(import.meta.url);
const loaded = new Map<FontWeight, FontFile[]>();

/** A weight's files, read once per process. */
export function fontFiles(weight: FontWeight): FontFile[] {
  let files = loaded.get(weight);
  if (files === undefined) {
    files = SUBSETS.map((subset) => {
      const data = unpackWoff(
        readFileSync(
          require.resolve(
            // WOFF, not WOFF2: a compressed glyph table cannot be cut down to
            // the letters a document uses.
            `@fontsource/inter/files/inter-${subset}-${WEIGHTS[weight]}-normal.woff`,
          ),
        ),
      );
      const font = create(data);
      if (!('hasGlyphForCodePoint' in font)) {
        throw new Error(`Inter's ${subset} file holds several fonts`);
      }
      return {
        name: `${subset}-${weight}`,
        data,
        has: (codePoint) => font.hasGlyphForCodePoint(codePoint),
      };
    });
    loaded.set(weight, files);
  }
  return files;
}

export interface TextRun {
  font: string;
  text: string;
}

/** Pictures and marks that change how a letter is drawn: left out where the
 * font has none, since a name reads as well without them. */
const DECORATION =
  /[\p{Extended_Pictographic}\p{Emoji_Component}\p{Cf}\p{Cc}\p{Mn}]/u;

/**
 * A line as runs of one font file each. A letter no file has — Chinese, Arabic
 * — is printed as a question mark, and `complete` says so.
 */
export function textRuns(
  text: string,
  weight: FontWeight,
): { runs: TextRun[]; complete: boolean } {
  const files = fontFiles(weight);
  const runs: TextRun[] = [];
  let current: FontFile | undefined;
  let complete = true;
  const add = (file: FontFile, letters: string) => {
    const last = runs.at(-1);
    if (last !== undefined && file === current) last.text += letters;
    else runs.push({ font: file.name, text: letters });
    current = file;
  };
  for (const letter of text.normalize('NFC')) {
    const isSpace = /\s/u.test(letter);
    // Nothing starts with a space, whatever stood before it and was left out.
    if (isSpace && runs.length === 0) continue;
    // Every kind of space is as good as the no-break one, which all files have.
    const wanted = isSpace && letter !== ' ' ? '\u00a0' : letter;
    const codePoint = wanted.codePointAt(0) ?? 0x20;
    // The file at work goes on as long as it can: a space or a digit between
    // two words needs no change of font.
    const file =
      current?.has(codePoint) === true
        ? current
        : files.find((entry) => entry.has(codePoint));
    if (file !== undefined) {
      add(file, wanted);
    } else if (!DECORATION.test(letter)) {
      complete = false;
      const [latin] = files;
      if (latin !== undefined) add(latin, '?');
    }
  }
  const last = runs.at(-1);
  if (last !== undefined) last.text = last.text.trimEnd();
  return { runs, complete };
}
