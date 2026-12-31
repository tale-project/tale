import PdfKit from 'pdfkit';

import {
  fontFiles,
  textRuns,
  type FontWeight,
  type TextRun,
} from './letters.ts';

/** What the paper is: A4, in points. */
const PAGE = { width: 595.28, height: 841.89 } as const;
const MARGIN = { side: 42, top: 42, bottom: 54 } as const;

/** Where the content stands on every page. */
export const COLUMN = {
  left: MARGIN.side,
  right: PAGE.width - MARGIN.side,
  width: PAGE.width - 2 * MARGIN.side,
} as const;

export const INK = {
  text: '#18181b',
  muted: '#63636e',
  line: '#dcdce1',
  band: '#f4f4f5',
  track: '#ececef',
  good: '#15803d',
  bad: '#b91c1c',
} as const;

export interface TextStyle {
  size: number;
  weight?: FontWeight;
  color?: string;
  /** Digits of one width, so that figures under each other line up. Not for a
   * name: its hyphens would stand as far apart as digits do. */
  tabular?: boolean;
}

function featuresOf(style: TextStyle): {
  features?: PDFKit.Mixins.OpenTypeFeatures[];
} {
  return style.tabular === true ? { features: ['tnum'] } : {};
}

type Struct = PDFKit.PDFStructureElement;

/** A paragraph's lines, in sizes of its type. */
const LEADING = 1.45;

/** What a screen reader is told about a part beyond what it is. */
type StructOptions = PDFKit.Mixins.StructureElementOptions & {
  /** A header cell's cells: those under it, or those beside it. */
  scope?: 'Column' | 'Row';
  bbox?: [number, number, number, number];
};

/**
 * The paper of a report: it sets type, keeps the place on the page and turns
 * it, and records what everything is — headings, tables, figures — so that the
 * document reads as well aloud as it looks. What is not content (rules, bands,
 * the page's number) is marked as such.
 */
export class Sheet {
  readonly doc: PDFKit.PDFDocument;
  /** Where the next part starts. */
  y: number = MARGIN.top;
  /** Every letter written so far had a glyph. */
  complete = true;
  private readonly root: Struct;
  private parent: Struct;
  /** How wide a run is at a size of one: a name or a figure is measured for
   * its column, for its line and for its end, and the measuring is most of
   * the work of a report. */
  private readonly widths = new Map<string, number>();
  private readonly chunks: Buffer[] = [];
  private readonly finished: Promise<void>;

  constructor(info: { title: string; author: string; locale: string }) {
    this.doc = new PdfKit({
      size: 'A4',
      // The sheet turns its own pages; a margin would have the library do it
      // in the middle of a table.
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      bufferPages: true,
      pdfVersion: '1.7',
      tagged: true,
      lang: info.locale,
      displayTitle: true,
      info: { Title: info.title, Author: info.author, Creator: 'Tale' },
    });
    this.finished = new Promise((resolve, reject) => {
      this.doc.on('data', (chunk: Buffer) => this.chunks.push(chunk));
      this.doc.on('end', () => resolve());
      this.doc.on('error', reject);
    });
    for (const weight of ['regular', 'strong'] as const) {
      for (const { name, data } of fontFiles(weight)) {
        this.doc.registerFont(name, data);
      }
    }
    this.root = this.doc.struct('Document');
    this.doc.addStructure(this.root);
    this.parent = this.root;
  }

  /** The room left on the page. */
  get room(): number {
    return PAGE.height - MARGIN.bottom - this.y;
  }

  /** Turn the page unless `height` still fits on it. */
  reserve(height: number): void {
    if (height > this.room) this.turn();
  }

  turn(): void {
    this.doc.addPage();
    this.y = MARGIN.top;
  }

  /** Everything `draw` adds belongs to one part of the document. */
  group(kind: string, draw: () => void, options: StructOptions = {}): void {
    const outer = this.parent;
    const element = this.doc.struct(kind, options);
    outer.add(element);
    this.parent = element;
    draw();
    element.end();
    this.parent = outer;
  }

  /** A piece of content: a paragraph, a cell, a figure. */
  tag(kind: string, draw: () => void, options: StructOptions = {}): void {
    const element = this.doc.struct(kind, options);
    this.parent.add(element);
    element.add(draw);
    element.end();
  }

  /** Something that is there for the eye alone. */
  decorate(draw: () => void, type: 'Layout' | 'Pagination' = 'Layout'): void {
    this.doc.markContent('Artifact', { type });
    draw();
    this.doc.endMarkedContent();
  }

  width(text: string, style: TextStyle): number {
    let width = 0;
    for (const run of textRuns(text, style.weight ?? 'regular').runs) {
      width += this.runWidth(run, style);
    }
    return width;
  }

  private runWidth({ font, text }: TextRun, style: TextStyle): number {
    const key = `${font}|${String(style.tabular === true)}|${text}`;
    let unit = this.widths.get(key);
    if (unit === undefined) {
      this.doc.font(font).fontSize(1);
      unit = this.doc.widthOfString(text, featuresOf(style));
      this.widths.set(key, unit);
    }
    return unit * style.size;
  }

  /** One line of type, its top at `y`; aligned right it ends at `x`. */
  write(
    text: string,
    x: number,
    y: number,
    style: TextStyle,
    align: 'left' | 'right' | 'center' = 'left',
  ): void {
    const { runs, complete } = textRuns(text, style.weight ?? 'regular');
    if (!complete) this.complete = false;
    const shift = { left: 0, right: 1, center: 0.5 }[align];
    let at = shift === 0 ? x : x - this.width(text, style) * shift;
    this.doc.fillColor(style.color ?? INK.text);
    for (const run of runs) {
      this.doc.font(run.font).fontSize(style.size);
      this.doc.text(run.text, at, y, {
        lineBreak: false,
        ...featuresOf(style),
      });
      at += this.runWidth(run, style);
    }
  }

  /** A text as lines no wider than `width`; one word that is wider is cut. */
  wrap(text: string, width: number, style: TextStyle): string[] {
    const lines: string[] = [];
    let line = '';
    for (const word of text.split(/ +/)) {
      const longer = line === '' ? word : `${line} ${word}`;
      if (line === '' || this.width(longer, style) <= width) {
        line = longer;
      } else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
    return lines.map((entry) => this.clip(entry, width, style));
  }

  /** A text that fits `width`, cut with an ellipsis where it does not. */
  clip(text: string, width: number, style: TextStyle): string {
    if (this.width(text, style) <= width) return text;
    const letters = Array.from(text);
    let from = 0;
    let to = letters.length;
    // The longest beginning that still fits with its ellipsis.
    while (from < to) {
      const middle = Math.ceil((from + to) / 2);
      const cut = `${letters.slice(0, middle).join('').trimEnd()}…`;
      if (this.width(cut, style) <= width) from = middle;
      else to = middle - 1;
    }
    return `${letters.slice(0, from).join('').trimEnd()}…`;
  }

  /** The room a paragraph takes. */
  heightOf(text: string, style: TextStyle): number {
    return this.wrap(text, COLUMN.width, style).length * style.size * LEADING;
  }

  /** A paragraph in the content's column, the place moved below it. */
  paragraph(
    text: string,
    style: TextStyle,
    { kind = 'P', after = 0 }: { kind?: string; after?: number } = {},
  ): void {
    const lines = this.wrap(text, COLUMN.width, style);
    const height = style.size * LEADING;
    this.reserve(lines.length * height);
    this.tag(kind, () => {
      for (const line of lines) {
        this.write(line, COLUMN.left, this.y, style);
        this.y += height;
      }
    });
    this.y += after;
  }

  rule(y: number, color: string = INK.line): void {
    this.doc
      .moveTo(COLUMN.left, y)
      .lineTo(COLUMN.right, y)
      .lineWidth(0.5)
      .strokeColor(color)
      .stroke();
  }

  /** Put a line under every page, once their number is known. */
  footer(left: string, right: (page: number, pages: number) => string): void {
    const style = { size: 7, color: INK.muted };
    const { start, count } = this.doc.bufferedPageRange();
    for (let index = 0; index < count; index += 1) {
      this.doc.switchToPage(start + index);
      const y = PAGE.height - MARGIN.bottom + 18;
      const number = right(index + 1, count);
      const room = COLUMN.width - this.width(number, style) - 16;
      this.decorate(() => {
        this.rule(y - 7);
        this.write(this.clip(left, room, style), COLUMN.left, y, style);
        this.write(number, COLUMN.right, y, style, 'right');
      }, 'Pagination');
    }
  }

  /** The finished document. */
  async close(): Promise<Buffer> {
    this.root.end();
    this.doc.end();
    await this.finished;
    return Buffer.concat(this.chunks);
  }
}
