import type {
  MetricsTableRow,
  MetricsTableView,
  MetricsWords,
} from '../../../../lib/shared/metrics-views/types.ts';
import { TONES } from './chart.ts';
import { COLUMN, INK, type Sheet, type TextStyle } from './sheet.ts';

const TITLE: TextStyle = { size: 10, weight: 'strong' };
const NOTE: TextStyle = { size: 7, color: INK.muted };
const PADDING = 6;
/** As narrow as the names may get before the type steps down a size. */
const NAME_WIDTH = 128;
const BAR_WIDTH = 96;
/** As many rows as a table prints: what follows is small, and it is in the
 * app and in the API. */
const MOST_ROWS = 25;
/** The height up to which a table is not split between two pages. */
const SHORT_TABLE = 300;

interface Layout {
  header: TextStyle;
  name: TextStyle;
  detail: TextStyle;
  cell: TextStyle;
  /** Each figure column's width, and its header in lines. */
  figures: { width: number; header: string[] }[];
  nameWidth: number;
}

/** A header on two lines where that makes its column narrower. */
function headerLines(
  sheet: Sheet,
  header: string,
  width: number,
  style: TextStyle,
): string[] {
  const words = header.split(' ');
  if (words.length === 1 || sheet.width(header, style) <= width)
    return [header];
  const splits = words
    .slice(1)
    .map((_, index) => [
      words.slice(0, index + 1).join(' '),
      words.slice(index + 1).join(' '),
    ]);
  const widest = (lines: string[]) =>
    Math.max(...lines.map((line) => sheet.width(line, style)));
  return splits.reduce((best, lines) =>
    widest(lines) < widest(best) ? lines : best,
  );
}

/** How wide every column is: what its values need, and the name what is left.
 * Where that is too little, the whole table steps down a size. */
function layOut(
  sheet: Sheet,
  table: MetricsTableView,
  rows: readonly MetricsTableRow[],
  size = 7.8,
): Layout {
  const cell: TextStyle = { size, tabular: true };
  const header: TextStyle = { size: size - 0.4, weight: 'strong' };
  const figures = table.columns.map((column, index) => {
    const values = Math.max(
      0,
      ...rows.map((row) => sheet.width(row.cells[index]?.text ?? '', cell)),
    );
    const lines = headerLines(sheet, column.header, values, header);
    const names = Math.max(...lines.map((line) => sheet.width(line, header)));
    return { width: Math.max(values, names) + 2 * PADDING, header: lines };
  });
  const nameWidth =
    COLUMN.width - figures.reduce((sum, figure) => sum + figure.width, 0);
  if (nameWidth < NAME_WIDTH && size > 6) {
    return layOut(sheet, table, rows, size - 0.6);
  }
  return {
    header,
    cell,
    name: { size },
    detail: { size: size - 0.8, color: INK.muted },
    figures,
    nameWidth,
  };
}

function drawHeader(
  sheet: Sheet,
  table: MetricsTableView,
  layout: Layout,
  repeated: boolean,
): void {
  const { figures, header, nameWidth } = layout;
  const lines = Math.max(1, ...figures.map((figure) => figure.header.length));
  const height = lines * 9.5 + 8;
  const top = sheet.y;
  /** A name of one line stands at the foot of a header of two. */
  const at = (count: number, index: number) =>
    top + 4 + (lines - count + index) * 9.5;
  sheet.decorate(() => {
    sheet.doc.rect(COLUMN.left, top, COLUMN.width, height).fill(INK.band);
  });
  const name = () =>
    sheet.write(table.nameHeader, COLUMN.left + PADDING, at(1, 0), header);
  const figure = (index: number) => {
    const column = figures[index];
    if (column === undefined) return;
    const right =
      COLUMN.left +
      nameWidth +
      figures.slice(0, index + 1).reduce((sum, entry) => sum + entry.width, 0);
    column.header.forEach((line, row) => {
      sheet.write(
        line,
        right - PADDING,
        at(column.header.length, row),
        header,
        'right',
      );
    });
  };
  if (repeated) {
    // Said once, at the table's head; here it is for the eye.
    sheet.decorate(() => {
      name();
      figures.forEach((_, index) => figure(index));
    });
  } else {
    sheet.group('TR', () => {
      sheet.tag('TH', name, { scope: 'Column' });
      figures.forEach((_, index) => {
        sheet.tag('TH', () => figure(index), { scope: 'Column' });
      });
    });
  }
  sheet.y = top + height;
}

/** One of a page's breakdowns: names on the left, figures on the right, the
 * header again at the top of every page it runs over. */
export function drawTable(
  sheet: Sheet,
  table: MetricsTableView,
  { t, format }: MetricsWords,
): void {
  const rows = table.rows.slice(0, MOST_ROWS);
  const layout = layOut(sheet, table, rows);
  const { figures, name, cell, detail, nameWidth } = layout;
  const heightOf = (row: MetricsTableRow) =>
    14 +
    (row.detail === undefined ? 0 : 8.5) +
    (row.share === undefined ? 0 : 5);
  const left = table.rows.length - rows.length;
  const note = [
    ...(left > 0 ? [t('report.more', { count: format.count(left) })] : []),
    ...(table.note === undefined ? [] : [table.note]),
  ].join(' ');
  // A short table stays in one piece. A long one starts with its first rows at
  // least: a heading alone at the foot of a page helps nobody.
  const heightWith = (count: number) =>
    rows.slice(0, count).reduce((sum, row) => sum + heightOf(row), 17 + 30);
  const whole = heightWith(rows.length) + sheet.heightOf(note, NOTE);
  sheet.reserve(whole <= SHORT_TABLE ? whole : heightWith(3));
  const top = sheet.y;
  sheet.tag('H3', () => sheet.write(table.label, COLUMN.left, top, TITLE));
  sheet.y += 17;
  if (rows.length === 0) {
    sheet.paragraph(table.empty.description, NOTE, { after: 14 });
    return;
  }
  sheet.group('Table', () => {
    drawHeader(sheet, table, layout, false);
    for (const row of rows) {
      const height = heightOf(row);
      // The note stays with the table: it comes along with the last row.
      const needed =
        row === rows.at(-1) && note !== ''
          ? height + 5 + sheet.heightOf(note, NOTE)
          : height;
      if (needed > sheet.room) {
        sheet.turn();
        drawHeader(sheet, table, layout, true);
      }
      const y = sheet.y + 3;
      sheet.group('TR', () => {
        sheet.tag(
          'TH',
          () => {
            const room = nameWidth - 2 * PADDING;
            const x = COLUMN.left + PADDING;
            sheet.write(sheet.clip(row.name, room, name), x, y, name);
            if (row.detail !== undefined) {
              sheet.write(
                sheet.clip(row.detail, room, detail),
                x,
                y + 9.5,
                detail,
              );
            }
          },
          { scope: 'Row' },
        );
        let right = COLUMN.left + nameWidth;
        figures.forEach((figure, index) => {
          right += figure.width;
          sheet.tag('TD', () => {
            sheet.write(
              row.cells[index]?.text ?? '',
              right - PADDING,
              y,
              cell,
              'right',
            );
          });
        });
      });
      sheet.decorate(() => {
        if (row.share !== undefined) {
          const width = Math.min(BAR_WIDTH, nameWidth - 2 * PADDING);
          const x = COLUMN.left + PADDING;
          const under = sheet.y + height - 4.8;
          sheet.doc.rect(x, under, width, 1.6).fill(INK.track);
          if (row.share > 0) {
            sheet.doc
              .rect(x, under, Math.max(1, width * row.share), 1.6)
              .fill(TONES.primary);
          }
        }
        sheet.rule(sheet.y + height);
      });
      sheet.y += height;
    }
  });
  sheet.y += 5;
  if (note !== '') sheet.paragraph(note, NOTE);
  sheet.y += 14;
}
