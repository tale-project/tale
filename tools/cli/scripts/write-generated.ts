import { rename, rm } from 'node:fs/promises';

/**
 * Writes a generated module. A build and a type check of one Turbo run
 * generate and read the same file at the same time: a file that already says
 * this stays untouched, and a new one appears whole or not at all.
 */
export async function writeGenerated(
  path: string,
  content: string,
): Promise<'written' | 'unchanged'> {
  const file = Bun.file(path);
  if ((await file.exists()) && (await file.text()) === content) {
    return 'unchanged';
  }
  const partial = `${path}.${process.pid}.partial`;
  try {
    // Bun creates the directory of a first run.
    await Bun.write(partial, content);
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
  return 'written';
}
