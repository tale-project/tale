import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeGenerated } from './write-generated';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function target(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'write-generated-'));
  roots.push(root);
  return join(root, 'generated/module.ts');
}

describe('writeGenerated', () => {
  test('creates the module and its directory, and leaves nothing beside it', async () => {
    const path = await target();
    expect(await writeGenerated(path, 'one')).toBe('written');
    expect(await readFile(path, 'utf8')).toBe('one');
    expect(await readdir(join(path, '..'))).toEqual(['module.ts']);
  });

  test('leaves a module that already says this untouched', async () => {
    const path = await target();
    await writeGenerated(path, 'one');
    const written = new Date('2020-01-01T00:00:00Z');
    await utimes(path, written, written);
    expect(await writeGenerated(path, 'one')).toBe('unchanged');
    expect((await stat(path)).mtime).toEqual(written);
  });

  test('never shows a reader half a module', async () => {
    const path = await target();
    const versions = ['a', 'b'].map((letter) => letter.repeat(4_000_000));
    await writeGenerated(path, versions[0] ?? '');
    const write = async (): Promise<void> => {
      for (let round = 1; round <= 12; round += 1) {
        await writeGenerated(path, versions[round % 2] ?? '');
      }
    };
    const read = async (): Promise<void> => {
      for (let round = 1; round <= 40; round += 1) {
        expect(versions.includes(await readFile(path, 'utf8'))).toBe(true);
      }
    };
    await Promise.all([write(), read()]);
  });
});
