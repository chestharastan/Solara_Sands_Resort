#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prepares the arrival film that the hero scrubs as you scroll (see src/film/heroFilm.ts).
 *
 *   npm run film -- "upscaled/%03d.png" --focus=0.6        a numbered image sequence, or
 *   npm run film -- path/to/video.mp4 --end=222 --focus=0.6
 *
 * It writes, into public/media/film/:
 *
 *   arrival-720.mp4, arrival-1080.mp4, arrival-1440.mp4   the film in three sizes – a screen only
 *                                                         downloads the one it needs (sizes larger
 *                                                         than the source are skipped)
 *   first-*.webp, last-*.webp                             its first and last frames as stills, shown
 *                                                         before the film has loaded and instead of
 *                                                         it for visitors who prefer reduced motion
 *
 * and rewrites src/content/heroFilm.json so the page knows what exists.
 *
 * The videos are encoded for *seeking*, not for playback: a keyframe every 8 frames and no
 * B-frames, so that jumping to any frame means decoding at most 8 – which is what lets the browser
 * follow the scroll smoothly. A 720p clip from an AI video tool should be enlarged first with
 * scripts/upscale-frames.py.
 *
 * Options
 *   --start / --end   first and last source frame to keep (0-based, inclusive). Trim fades and cuts:
 *                     a scrubbed film has to be one continuous shot.
 *   --focus           0‥1 – the horizontal point of interest, kept in view on screens narrower than
 *                     the film (phones held upright).
 *   --fps             frame rate of an image sequence (default 24; a video keeps its own).
 *   --crf             x264 quality, lower = better and larger (default 27).
 *
 * Requires ffmpeg + ffprobe on the PATH (with libx264 and libwebp).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'media', 'film');
const MANIFEST = join(ROOT, 'src', 'content', 'heroFilm.json');

const HEIGHTS = [720, 1080, 1440]; // renditions
const POSTER_WIDTHS = [1280, 1920, 2560];
const GOP = 8; // frames between keyframes

/* ---- Arguments ---------------------------------------------------------------------------- */
const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
const isSequence = Boolean(input && /%\d*d/.test(input));
/** Path of frame `n` of an image-sequence pattern such as frames/%03d.png. */
const sequenceFile = (n) => input.replace(/%(\d*)d/, (_, pad) => String(n).padStart(Number(pad) || 0, '0'));

if (!input || !existsSync(isSequence ? sequenceFile(0) : input)) {
  console.error('Usage: npm run film -- <video.mp4 | "frames/%03d.png"> [--start=0] [--end=N] [--focus=0.6] [--fps=24] [--crf=27]');
  process.exit(1);
}
const start = opt('start', 0);
const end = opt('end', Infinity);
const focus = Math.min(1, Math.max(0, opt('focus', 0.5)));
const crf = opt('crf', 27);

/* ---- Probe -------------------------------------------------------------------------------- */
const probe = JSON.parse(
  execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames,r_frame_rate', '-of', 'json', input], { encoding: 'utf8' }),
).streams[0];
const srcFrames = Number(probe.nb_read_frames);
const last = Math.min(end, srcFrames - 1);
const frames = last - start + 1;
if (!(frames > 1)) {
  console.error(`Nothing to encode: the source has ${srcFrames} frames, asked for ${start}‥${end}.`);
  process.exit(1);
}
const [rateNum, rateDen] = probe.r_frame_rate.split('/').map(Number);
const fps = isSequence ? opt('fps', 24) : rateNum / (rateDen || 1);
const even = (n) => Math.round(n / 2) * 2;

/* ---- Encode ------------------------------------------------------------------------------- */
rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

const source = isSequence ? ['-framerate', String(fps), '-i', input] : ['-i', input];
// Keep only the wanted frames and re-time them from zero at a constant rate.
const trim = `select='between(n\\,${start}\\,${last})',setpts=N/(${fps}*TB)`;
const ffmpeg = (extra) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...source, ...extra], { stdio: 'inherit' });

const manifest = {
  // Part of every file's address, so a rebuilt film is never mixed up with a cached one (the files
  // are served with a one-year cache lifetime – see vercel.json).
  version: createHash('sha1')
    .update(readFileSync(isSequence ? sequenceFile(start) : input))
    .update(JSON.stringify({ start, last, focus, crf, fps, GOP }))
    .digest('hex')
    .slice(0, 8),
  frames,
  fps,
  duration: Number((frames / fps).toFixed(4)),
  focusX: focus,
  sources: {},
  posters: { first: [], last: [] },
};

for (const height of HEIGHTS.filter((h, i) => i === 0 || h <= probe.height)) {
  const h = Math.min(height, even(probe.height));
  const w = even((h * probe.width) / probe.height);
  const file = `arrival-${height}.mp4`;
  console.log(`Encoding ${file} (${w}×${h}) …`);
  ffmpeg([
    // Browsers assume BT.709 for HD video: convert with it and say so in the file.
    '-vf', `${trim},scale=${w}:${h}:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p`,
    '-r', String(fps),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', String(crf), '-profile:v', 'high',
    '-g', String(GOP), '-keyint_min', String(GOP), '-sc_threshold', '0', '-bf', '0',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', '-an',
    join(OUT_DIR, file),
  ]);
  const bytes = statSync(join(OUT_DIR, file)).size;
  console.log(`  ${(bytes / 1e6).toFixed(1)} MB`);
  manifest.sources[height] = { src: `/media/film/${file}`, width: w, height: h, bytes };
}

for (const [name, n] of [['first', start], ['last', last]]) {
  for (const width of POSTER_WIDTHS.filter((w, i) => i === 0 || w <= probe.width)) {
    const w = Math.min(width, even(probe.width));
    const file = `${name}-${width}.webp`;
    ffmpeg(['-vf', `select='eq(n\\,${n})',scale=${w}:-2:flags=lanczos,format=rgb24`, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '78', '-compression_level', '6', join(OUT_DIR, file)]);
    manifest.posters[name].push({ src: `/media/film/${file}`, width: w });
  }
}

writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`${frames} frames, ${manifest.duration} s → ${OUT_DIR}\nWrote ${MANIFEST}`);
