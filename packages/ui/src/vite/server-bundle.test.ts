import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

import { serverBundleOnly } from './server-bundle';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Builds a site of one page and one public file, and names what came out. */
async function buildSite(ssr: boolean): Promise<string[]> {
  // The build names files by their real path, and macOS links its temporary
  // directory.
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'server-bundle-'));
  roots.push(root);
  mkdirSync(path.join(root, 'public'));
  writeFileSync(path.join(root, 'public/video.mp4'), 'a video');
  writeFileSync(
    path.join(root, 'index.html'),
    '<script type="module" src="/entry.js"></script>',
  );
  writeFileSync(path.join(root, 'entry.js'), 'export const page = 1;\n');
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [serverBundleOnly()],
    build: { outDir: 'out', ...(ssr ? { ssr: 'entry.js' } : {}) },
  });
  return readdirSync(path.join(root, 'out'));
}

describe('serverBundleOnly', () => {
  it('leaves the public files out of a server bundle', async () => {
    expect(await buildSite(true)).toEqual(['entry.mjs']);
  });

  it('keeps them in the client build, which serves them', async () => {
    expect(await buildSite(false)).toContain('video.mp4');
  });
});
