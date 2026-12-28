// @vitest-environment node

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  chunkCompressedAudio,
  compressAudio,
  probeAudioDurationSec,
} from './audio_preprocess';
import {
  UPLOAD_INPUT_FORMATS,
  VIDEO_LINK_INPUT_FORMATS,
} from './media_input_formats';

/**
 * Every ffmpeg and ffprobe call on an upload states which formats it may
 * open. The two programs are stand-ins that write down their arguments; the
 * `checkMediaInputFormats` lane runs the real ones on real files.
 */
describe('the input format limit on uploads', () => {
  let bin = '';

  beforeEach(async () => {
    bin = await mkdtemp(join(tmpdir(), 'audio-preprocess-'));
    // One line per call. ffmpeg's last argument is its output file.
    await writeFile(
      join(bin, 'ffmpeg'),
      `#!/bin/sh
echo "ffmpeg $*" >> '${bin}/calls'
for last; do :; done
echo audio > "$(echo "$last" | sed 's/%03d/000/')"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, 'ffprobe'),
      `#!/bin/sh
echo "ffprobe $*" >> '${bin}/calls'
echo 12.5
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(bin, { recursive: true, force: true });
  });

  async function calls(): Promise<string[]> {
    return (await readFile(join(bin, 'calls'), 'utf8')).trimEnd().split('\n');
  }

  const LIMIT = `-format_whitelist ${UPLOAD_INPUT_FORMATS.join(',')}`;

  it('covers the duration probe', async () => {
    expect(await probeAudioDurationSec(new Blob(['x']), 'a.mp3')).toBe(12.5);
    const made = await calls();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/^ffprobe /);
    expect(made[0]).toContain(`${LIMIT} ${tmpdir()}`);
  });

  it('covers the compression and the chunking', async () => {
    const compressed = await compressAudio(new Blob(['x']), 'a.mp4');
    await compressed.cleanup();
    const chunked = await chunkCompressedAudio(compressed.blob);
    await chunked.cleanup();
    expect(chunked.chunks).toHaveLength(1);

    const made = await calls();
    const ffmpeg = made.filter((call) => call.startsWith('ffmpeg '));
    expect(ffmpeg).toHaveLength(2);
    for (const call of ffmpeg) expect(call).toContain(`${LIMIT} -i `);
    const ffprobe = made.filter((call) => call.startsWith('ffprobe '));
    expect(ffprobe).toHaveLength(2);
    for (const call of ffprobe) expect(call).toContain(`${LIMIT} ${tmpdir()}`);
  });
});

describe('the format lists', () => {
  // The exception for libxml2 in `.trivyignore.yaml` rests on this.
  it.each([
    ['uploads', UPLOAD_INPUT_FORMATS],
    ['video links', VIDEO_LINK_INPUT_FORMATS],
  ])('admit no format that reads XML: %s', (_name, formats) => {
    expect(formats).not.toContain('dash');
    expect(formats).not.toContain('imf');
    expect(formats).not.toContain('svg_pipe');
  });
});
