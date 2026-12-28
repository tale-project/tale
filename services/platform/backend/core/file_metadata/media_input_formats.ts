/**
 * The input formats ffmpeg and ffprobe may open on media from outside. Every
 * call on such media carries one of these lists as `-format_whitelist`: ffmpeg
 * recognises a format by content, so a file's name or declared type limits
 * nothing.
 *
 * The names are ffmpeg's demuxers (`ffmpeg -demuxers`). One name of a demuxer
 * admits all it reads: `mov` is also MP4, M4A, M4V and 3GP, `matroska` also
 * WebM. Add a format only when the product takes it, and never one that reads
 * XML (`dash`, `imf`, `svg_pipe`): the exception for libxml2 in
 * `.trivyignore.yaml` rests on that.
 */

/**
 * Uploaded recordings: the audio and video types of `lib/shared/file-types.ts`.
 * `aac` is there because a raw AAC file starts like an MP3 and is taken as one.
 */
export const UPLOAD_INPUT_FORMATS: readonly string[] = [
  'mov',
  'matroska',
  'mp3',
  'aac',
  'flac',
  'wav',
  'ogg',
  'avi',
  'mpeg',
  'mpegts',
];

/**
 * What yt-dlp hands to ffmpeg: the media sites serve, live-stream playlists
 * with their segments, and the subtitle formats it converts.
 */
export const VIDEO_LINK_INPUT_FORMATS: readonly string[] = [
  ...UPLOAD_INPUT_FORMATS,
  'ac3',
  'eac3',
  'asf',
  'flv',
  'live_flv',
  'hls',
  'srt',
  'webvtt',
  'ass',
];

/**
 * The option that limits the input after it to `formats`. ffmpeg applies it to
 * one input only, so it goes before every `-i`.
 */
export function inputFormatFlags(formats: readonly string[]): string[] {
  return ['-format_whitelist', formats.join(',')];
}
