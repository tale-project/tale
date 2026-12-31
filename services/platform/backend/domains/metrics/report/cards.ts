import { computePointChange, computeTrend, formatChange } from '@tale/ui/trend';

import {
  isComparable,
  type MetricsCard,
  type MetricsChange,
  type MetricsWords,
} from '../../../../lib/shared/metrics-views/types.ts';
import { COLUMN, INK, type Sheet, type TextStyle } from './sheet.ts';

const LABEL: TextStyle = { size: 7.5, color: INK.muted };
const VALUE: TextStyle = { size: 14, weight: 'strong' };
const SMALL: TextStyle = { size: 7, color: INK.muted };
const PADDING = 9;
const ACROSS = 4;

/** `↑ +12%`, in the color of good or bad news where it is either. */
function changeText(
  change: MetricsChange,
  words: MetricsWords,
  locale: string,
): { text: string; color: string } | null {
  const { value, previous, share = false, better } = change;
  if (value === null || !isComparable(change)) return null;
  const { deltaPct, direction } = share
    ? computePointChange(value, previous)
    : computeTrend(value, previous);
  if (deltaPct === null) return null;
  const written = formatChange(deltaPct, locale, share);
  const amount = share
    ? words.t('report.points', { change: written })
    : written;
  const arrow = { up: '↑ ', down: '↓ ', flat: '' }[direction];
  const good =
    better !== undefined && (direction === 'up') === (better === 'more');
  return {
    text: `${arrow}${amount}`,
    color:
      better === undefined || direction === 'flat'
        ? INK.muted
        : good
          ? INK.good
          : INK.bad,
  };
}

/** Headline figures side by side, as on the page: what each is, how much, and
 * how that compares with the days before. */
export function drawCards(
  sheet: Sheet,
  cards: readonly MetricsCard[],
  words: MetricsWords,
  locale: string,
): void {
  // Six figures make two full rows of three; anything else goes by four.
  const across = cards.length % 3 === 0 && cards.length % 4 !== 0 ? 3 : ACROSS;
  const width = COLUMN.width / across;
  const inner = width - 2 * PADDING;
  for (let first = 0; first < cards.length; first += across) {
    const row = cards.slice(first, first + across).map((card) => {
      const change =
        card.change === undefined
          ? null
          : changeText(card.change, words, locale);
      const before = card.change?.before;
      return {
        label: sheet.wrap(card.label, inner, LABEL),
        value: sheet.clip(card.value, inner, VALUE),
        change,
        before:
          change === null || before === undefined
            ? null
            : words.t('report.previously', { value: before }),
        detail:
          card.detail === undefined
            ? []
            : sheet.wrap(card.detail, inner, SMALL),
      };
    });
    const labels = Math.max(...row.map((card) => card.label.length));
    const details = Math.max(
      ...row.map((card) => card.detail.length + (card.change === null ? 0 : 1)),
    );
    const height = 2 * PADDING + labels * 10 + 20 + details * 9.5;
    sheet.reserve(height);
    const top = sheet.y;
    sheet.decorate(() => {
      sheet.doc
        .rect(COLUMN.left, top, row.length * width, height)
        .lineWidth(0.5)
        .strokeColor(INK.line)
        .stroke();
      row.slice(1).forEach((_, index) => {
        const x = COLUMN.left + (index + 1) * width;
        sheet.doc
          .moveTo(x, top)
          .lineTo(x, top + height)
          .stroke();
      });
    });
    sheet.group('L', () => {
      row.forEach((card, index) => {
        const x = COLUMN.left + index * width + PADDING;
        sheet.group('LI', () => {
          sheet.tag('Lbl', () => {
            card.label.forEach((line, at) => {
              // A label of one line stands at the foot, next to its figure.
              const shift = labels - card.label.length;
              sheet.write(line, x, top + PADDING + (at + shift) * 10, LABEL);
            });
          });
          // Each on its own, so that they are not read out as one number.
          sheet.group('LBody', () => {
            let y = top + PADDING + labels * 10;
            sheet.tag('P', () => sheet.write(card.value, x, y, VALUE));
            y += 20;
            const { change, before } = card;
            if (change !== null) {
              const style = { ...SMALL, color: change.color };
              sheet.tag('P', () => sheet.write(change.text, x, y, style));
              if (before !== null) {
                const from = sheet.width(change.text, style) + 5;
                sheet.tag('P', () => {
                  const text = sheet.clip(before, inner - from, SMALL);
                  sheet.write(text, x + from, y, SMALL);
                });
              }
              y += 9.5;
            }
            if (card.detail.length > 0) {
              sheet.tag('P', () => {
                for (const line of card.detail) {
                  sheet.write(line, x, y, SMALL);
                  y += 9.5;
                }
              });
            }
          });
        });
      });
    });
    // Rows share their border.
    sheet.y += height;
  }
  sheet.y += 14;
}
