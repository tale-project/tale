import he from 'he';
import striptags from 'striptags';

import { dropElements } from '../../knowledge/markup-scan';

/**
 * One line of plain text from a message body, for a list preview: strips
 * script/style blocks and every tag, keeps a space where a block or line
 * break separated words, decodes entities, and collapses whitespace. Email
 * and API messages both arrive as HTML, so a raw `<pre>` or `&nbsp;` never
 * reaches a row. Call this on the complete raw body before truncating; the
 * resulting plain text must not pass through this HTML cleaner again. It is
 * text to show, never HTML to insert: markup the sender wrote escaped
 * (`&lt;b&gt;`) reads as it was typed.
 */
export function cleanMessagePreview(raw: string): string {
  let content = dropElements(raw, ['style', 'script']);
  content = content
    .replace(/<br\s*\/?>(?=\S)/gi, ' ')
    .replace(
      /<\/(p|div|li|h[1-6]|section|article|header|footer|tr|td|th)>/gi,
      ' ',
    );
  content = striptags(content).trim();
  content = he.decode(content);
  return content.replace(/\s+/g, ' ').trim();
}
