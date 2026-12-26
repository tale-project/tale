import { describe, expect, it } from 'vitest';

import { dropElements, replaceUpToLast, upToLast } from './markup-scan';

describe('upToLast', () => {
  it('ends at the last terminator, inclusive', () => {
    expect(upToLast('<a>one</a> <a>two</a> tail <a', '</a>')).toBe(
      '<a>one</a> <a>two</a>',
    );
  });

  it('takes a pattern terminator in any case', () => {
    expect(upToLast('<A>one</A> tail', /<\/a>/gi)).toBe('<A>one</A>');
  });

  it('is empty when the input has no terminator', () => {
    expect(upToLast('<a <a <a', '>')).toBe('');
  });
});

describe('replaceUpToLast', () => {
  it('replaces as `replace` does where a match can end', () => {
    expect(replaceUpToLast('<b>x</b> and <i>y</i>', '>', /<[^>]*>/g, '')).toBe(
      'x and y',
    );
  });

  it('leaves what follows the last terminator as it is', () => {
    expect(replaceUpToLast('<b>x</b> <b <b', '>', /<[^>]*>/g, '')).toBe(
      'x <b <b',
    );
    expect(replaceUpToLast('<b <b <b', '>', /<[^>]*>/g, '')).toBe('<b <b <b');
  });

  it('hands the groups to a replacer function', () => {
    expect(
      replaceUpToLast('<h2>Title</h2>', '>', /<h([1-6])>/g, (_whole, level) =>
        '#'.repeat(Number(level)),
      ),
    ).toBe('##Title</h2>');
  });
});

describe('dropElements', () => {
  it('drops each element with its content and leaves a space', () => {
    expect(
      dropElements('a<style>x</style>b<SCRIPT src="y">z</script >c', [
        'style',
        'script',
      ]),
    ).toBe('a b c');
  });

  it('never joins the text around an element into a new one', () => {
    expect(dropElements('<sty<style>x</style>le>y</style>', ['style'])).toBe(
      '<sty le>y</style>',
    );
  });

  it('leaves other elements and elements that are never closed', () => {
    const input = '<styles>a</styles><style-x>b</style-x><style>c</styles>';
    expect(dropElements(input, ['style'])).toBe(input);
  });

  it('still drops a closed element behind an unclosed one', () => {
    expect(
      dropElements('<style>a<script>b</script>c', ['style', 'script']),
    ).toBe('<style>a c');
  });

  it('ends with the input when the closing tag is cut off', () => {
    expect(dropElements('a<style>x</style ', ['style'])).toBe('a ');
  });

  it('costs what its length does on elements that are never closed', () => {
    const input = '<style>'.repeat(200_000);
    const startedAt = performance.now();
    expect(dropElements(input, ['style', 'script'])).toBe(input);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});
