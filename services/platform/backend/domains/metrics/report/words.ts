import { IntlMessageFormat } from 'intl-messageformat';

import { metricsFormat } from '../../../../lib/shared/metrics-format.ts';
import { namedText } from '../../../../lib/shared/metrics-views/named.ts';
import type { MetricsWords } from '../../../../lib/shared/metrics-views/types.ts';
import { catalogString } from '../../../core/i18n/catalog.ts';

/** The languages a report comes in: the app's own, from its own catalogs. */
const REPORT_LOCALES = ['en', 'de', 'de-CH', 'fr'] as const;

export type ReportLocale = (typeof REPORT_LOCALES)[number];

/** The report's language for whatever a request names: `fr-CA` is French, and
 * a language Tale has no words in is English. */
export function reportLocale(asked: string): ReportLocale {
  const language = asked.split('-')[0];
  return (
    REPORT_LOCALES.find((locale) => locale === asked) ??
    REPORT_LOCALES.find((locale) => locale === language) ??
    'en'
  );
}

/** A language as the shared descriptions of the pages take it: the same words
 * the pages use, read and formatted the way the app does. */
export function reportWords(locale: ReportLocale): MetricsWords {
  const text = (
    path: string,
    values?: Record<string, string | number>,
  ): string => {
    const message = catalogString(locale, path);
    if (message === undefined) {
      console.warn(`[metrics] The report has no text for "${path}"`);
      return path;
    }
    return String(new IntlMessageFormat(message, locale).format(values));
  };
  return {
    t: (key, values) => text(`metrics.${key}`, values),
    named: (kind, value) => {
      const name = namedText(kind, value);
      return name === null ? value : text(`${name.topic}.${name.key}`);
    },
    format: metricsFormat(locale),
  };
}
