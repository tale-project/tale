/**
 * What a name or a server's answer can break a log line with, or dress it up
 * with, for the tests of the lines that log one: the character, and what
 * `sanitizeUntrustedField` leaves where it stood. A line break, a control
 * character or a separator becomes a space; a mark that redraws the text
 * beside it is left out.
 */
export const LINE_BREAKERS: [what: string, char: string, left: string][] = [
  ['a carriage return', '\r', ' '],
  ['a carriage return and a line feed', '\r\n', ' '],
  ['a line feed', '\n', ' '],
  ['a line separator', '\u2028', ' '],
  ['a paragraph separator', '\u2029', ' '],
  ['an escape', '\u001b', ' '],
  ['a bidi override', '\u202e', ''],
];

/** Any character of {@link LINE_BREAKERS}, wherever a line still holds one. */
export const ANY_LINE_BREAKER =
  /[\r\n\u2028\u2029\u001b\u202a-\u202e\u2066-\u2069]/;
