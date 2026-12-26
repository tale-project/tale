import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { cleanMessagePreview } from './message-preview';

it('loads the shared preview cleaner in the unbundled Node backend', () => {
  const result = spawnSync(
    'node',
    [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      './backend/node-loader.mjs',
      '--input-type=module',
      '--eval',
      `import { cleanMessagePreview } from './lib/shared/conversations/message-preview.ts';
       process.stdout.write(cleanMessagePreview('<style>hidden</style><p>Hello &amp; &lt;123456&gt;</p>'));`,
    ],
    {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('Hello & <123456>');
});

describe('style and script blocks', () => {
  it.each(['style', 'script'])(
    'leaves no %s tag when removing a block joins its surroundings',
    (tag) => {
      const half = tag.slice(0, 3);
      const rest = tag.slice(3);
      const inputs = [
        `<${half}<${tag}>le>`,
        `<${half}<${tag}>x</${tag}>${rest}>hidden</${tag}><p>Hello</p>`,
        `<<${tag}>x</${tag}>${tag}>hidden</${tag}><p>Hello</p>`,
        `<${tag}><${tag}>x</${tag}><p>Hello</p>`,
      ];
      for (const input of inputs) {
        expect(cleanMessagePreview(input)).not.toMatch(/<\/?(?:style|script)/i);
      }
    },
  );

  it.each([
    '<style>hidden</style ><p>Hello</p>',
    '<STYLE type="text/css">hidden</Style\n><p>Hello</p>',
    '<script>hidden</script foo="bar"><p>Hello</p>',
    '<script>"<style>"</script><p>Hello</p><style>hidden</style>',
  ])('drops the whole block of %j', (input) => {
    expect(cleanMessagePreview(input)).toBe('Hello');
  });

  it('keeps the words on either side of a block apart', () => {
    expect(cleanMessagePreview('one<style>hidden</style>two')).toBe('one two');
  });

  it('keeps markup the sender wrote as text', () => {
    expect(cleanMessagePreview('<p>Use &lt;style&gt; here</p>')).toBe(
      'Use <style> here',
    );
  });
});
