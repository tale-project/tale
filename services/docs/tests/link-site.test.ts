import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { leftOutFiles } from '@/scripts/link-site';

/**
 * CI's link check runs in a checkout without pictures and films (`CI.md`, "What
 * a checkout brings"). The site serves them, so a page that shows one is no
 * broken link there.
 */
describe('a checkout that leaves files out', () => {
  it('names the files Git left out, and none that is only deleted', ({
    onTestFinished,
  }) => {
    const repo = mkdtempSync(join(tmpdir(), 'tale-docs-link-site-'));
    onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    mkdirSync(join(repo, 'public', 'videos'), { recursive: true });
    for (const file of [
      'elsewhere.mp4',
      'public/logo.svg',
      'public/deleted.svg',
      'public/videos/welcome.en.mp4',
      'public/videos/welcome.en.vtt',
    ]) {
      writeFileSync(join(repo, file), file);
    }
    git('add', '.');
    const tree = git('write-tree');
    git('config', 'core.sparseCheckout', 'true');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(
      join(repo, '.git', 'info', 'sparse-checkout'),
      '/*\n!*.mp4\n',
    );
    git('read-tree', '-m', '-u', tree);
    rmSync(join(repo, 'public', 'deleted.svg'));

    expect(leftOutFiles(join(repo, 'public'))).toEqual([
      '/videos/welcome.en.mp4',
    ]);
  });

  it('names none where Git cannot say, and warns', ({ onTestFinished }) => {
    const folder = mkdtempSync(join(tmpdir(), 'tale-docs-link-site-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    expect(leftOutFiles(folder)).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
