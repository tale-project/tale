/**
 * Real-ffmpeg proof of the input format limit (`media_input_formats.ts`): the
 * media the product takes still opens, and a DASH manifest, which ffmpeg would
 * read with an XML parser, is refused whatever its name, on uploads and on
 * what yt-dlp hands to ffmpeg. ffmpeg makes the files itself.
 */
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  errorText,
  type RecordCheck,
  videoLaneFfmpegLocation,
} from '../../integration-lane-helpers.ts';
import { ffmpegLocationFlags } from '../video_links/ytdlp.ts';
import { compressAudio, probeAudioDurationSec } from './audio_preprocess.ts';

const run = promisify(execFile);
/** Stops an ffmpeg that hangs; each file here takes well under a second. */
const FFMPEG_BUDGET_MS = 60_000;

const VIDEO = [
  '-f',
  'lavfi',
  '-i',
  'testsrc=size=176x144:rate=25:duration=2',
  '-c:v',
  'mpeg4',
];

/** One file per container the upload door takes, and how ffmpeg makes it. */
const UPLOADS: readonly (readonly [string, readonly string[]])[] = [
  ['a.mp3', []],
  ['a.wav', []],
  ['a.m4a', []],
  ['a.ogg', ['-c:a', 'libopus']],
  ['a.webm', ['-c:a', 'libopus']],
  ['a.aac', []],
  ['a.flac', []],
  ['v.mp4', VIDEO],
  ['v.m4v', VIDEO],
  ['v.mov', VIDEO],
  ['v.mkv', VIDEO],
  ['v.avi', VIDEO],
  ['v.3gp', [...VIDEO, '-c:a', 'aac']],
  ['v.mpeg', [...VIDEO, '-c:v', 'mpeg1video']],
  ['v.ts', [...VIDEO, '-c:v', 'mpeg2video']],
];

/** What only a video link brings: live-stream playlists and subtitles. */
const LINK_ONLY: readonly (readonly [string, readonly string[]])[] = [
  ['live.m3u8', ['-c:a', 'aac', '-f', 'hls']],
  ['v.flv', [...VIDEO, '-c:v', 'flv', '-c:a', 'aac']],
];

const REFUSED = 'Format not on whitelist';

/** Why `attempt` failed, or null when it did not. */
async function failure(
  attempt: () => Promise<unknown>,
): Promise<string | null> {
  try {
    await attempt();
    return null;
  } catch (error) {
    return errorText(error);
  }
}

export async function checkMediaInputFormats(
  record: RecordCheck,
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'itest-media-'));
  const at = (name: string): string => path.join(dir, name);
  const ffmpeg = (program: string, args: readonly string[]) =>
    run(program, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      timeout: FFMPEG_BUDGET_MS,
    });
  try {
    const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'];
    for (const [name, args] of [...UPLOADS, ...LINK_ONLY]) {
      // Inputs come first, so a video source moves ahead of the codecs.
      const [inputs, output] =
        args[0] === '-f' && args[1] === 'lavfi'
          ? [args.slice(0, 4), args.slice(4)]
          : [[], args];
      await ffmpeg('ffmpeg', [...tone, ...inputs, ...output, at(name)]);
    }
    await ffmpeg('ffmpeg', [
      ...tone,
      '-c:a',
      'aac',
      '-f',
      'dash',
      at('manifest.mpd'),
    ]);
    await copyFile(at('manifest.mpd'), at('manifest.mp3'));

    // The other format read with an XML parser: an SVG picture.
    await writeFile(
      at('picture.mp3'),
      '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>\n',
    );

    // --- uploads -----------------------------------------------------------
    const unopened: string[] = [];
    for (const [name] of UPLOADS) {
      const blob = new Blob([await readFile(at(name))]);
      const why = await failure(async () => {
        // A raw stream may state no duration; it only has to open.
        await probeAudioDurationSec(blob, name);
        await (await compressAudio(blob, name)).cleanup();
      });
      if (why !== null) unopened.push(`${name}: ${why}`);
    }
    record(
      'media formats: every container the upload door takes still opens',
      unopened.length === 0,
      unopened.join('; ') || `${UPLOADS.length} files probed and compressed`,
    );

    const manifest = new Blob([await readFile(at('manifest.mpd'))]);
    const picture = new Blob([await readFile(at('picture.mp3'))]);
    const uploadRefusals = await Promise.all(
      (
        [
          [manifest, 'manifest.mpd'],
          [manifest, 'manifest.mp3'],
          [picture, 'picture.mp3'],
        ] as const
      ).flatMap(([blob, name]) => [
        failure(() => probeAudioDurationSec(blob, name)),
        failure(() => compressAudio(blob, name)),
      ]),
    );
    record(
      'media formats: an uploaded DASH manifest or SVG is refused, also under an audio name',
      uploadRefusals.every((why) => why?.includes(REFUSED)),
      uploadRefusals.map((why) => why ?? 'opened').join('; '),
    );

    // --- video links -------------------------------------------------------
    const location = await videoLaneFfmpegLocation();
    const [, limited] = await ffmpegLocationFlags(
      location === null
        ? process.env
        : { VIDEO_INGEST_FFMPEG_LOCATION: location },
      dir,
    );
    const limitedProbe = path.join(path.dirname(limited), 'ffprobe');
    const toMp3 = (program: string, inputs: readonly string[]) =>
      ffmpeg(program, [
        ...inputs.flatMap((name) => ['-i', at(name)]),
        '-map',
        `${inputs.length - 1}:a`,
        at('out.mp3'),
      ]);

    const unread: string[] = [];
    for (const [name] of [...UPLOADS, ...LINK_ONLY]) {
      const why = await failure(async () => {
        await run(limitedProbe, ['-v', 'error', at(name)], {
          timeout: FFMPEG_BUDGET_MS,
        });
        await toMp3(limited, [name]);
      });
      if (why !== null) unread.push(`${name}: ${why}`);
    }
    record(
      'media formats: yt-dlp’s ffmpeg still opens what media sites serve',
      unread.length === 0,
      unread.join('; ') ||
        `${UPLOADS.length + LINK_ONLY.length} files probed and converted`,
    );

    // The same manifest opens without the limit, so the limit refuses it.
    const unlimited = await failure(() => toMp3('ffmpeg', ['manifest.mp3']));
    const linkRefusals = await Promise.all([
      failure(() => toMp3(limited, ['manifest.mpd'])),
      failure(() => toMp3(limited, ['manifest.mp3'])),
      failure(() => toMp3(limited, ['a.mp3', 'manifest.mp3'])),
      failure(() => run(limitedProbe, ['-v', 'error', at('manifest.mp3')])),
      failure(() => run(limitedProbe, ['-v', 'error', at('picture.mp3')])),
    ]);
    record(
      'media formats: yt-dlp’s ffmpeg refuses a DASH manifest, also as a second input, and an SVG',
      unlimited === null && linkRefusals.every((why) => why?.includes(REFUSED)),
      `without the limit: ${unlimited ?? 'opened'}; with it: ${linkRefusals
        .map((why) => why ?? 'opened')
        .join('; ')}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
