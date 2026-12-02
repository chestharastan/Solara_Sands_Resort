#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turns a video into the scroll-scrubbed "film" behind the hero (see src/film/scrollFilm.ts).
 *
 *   npm run film -- path/to/video.mp4      [--start=0] [--end=222] [--focus=0.6]
 *   npm run film -- "frames/%03d.png"      (a numbered image sequence works too)
 *
 * A <video> element cannot be scrubbed smoothly by scroll on every browser (seeking is slow on
 * phones, and iOS will not decode a video at all in Low Power Mode), so the film ships as an image
 * sequence that is painted to a canvas. Up to four cuts are written to public/media/scroll-film/:
 *
 *   wide/      1280 px wide, WebP    landscape screens – small, decodes anywhere
 *   tall/      vertical crop, WebP   phones held upright (they only ever see a narrow slice, so
 *                                    there is no need to download the rest of the picture)
 *   wide-hd/   up to 2560 px, AVIF   large and high-density screens
 *   tall-hd/   vertical crop, AVIF   high-density phones
 *
 * The two HD cuts are only made when the source is at least 1920 px wide. A 720p clip can be
 * enlarged first with scripts/upscale-frames.py – that is how the current film was made.
 * src/content/scrollFilm.json is rewritten so the page knows the frame count and sizes.
 *
 * Options
 *   --start / --end   first and last source frame to keep (0-based, inclusive). Trim fades and cuts:
 *                     a scrubbed film has to be one continuous shot.
 *   --focus           0‥1 – the horizontal point of interest. The tall cuts are centred on it and the
 *                     wide cuts keep it in view when a screen is narrower than the video.
 *   --quality         WebP quality of the standard cuts (0‥100, default 50).
 *   --hd-crf          AVIF quantiser of the HD cuts (lower = better and larger, default 32).
 *
 * Requires ffmpeg + ffprobe on the PATH (with libwebp, and libaom-av1 for the HD cuts).
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'media', 'scroll-film');
const MANIFEST = join(ROOT, 'src', 'content', 'scrollFilm.json');

const SD_WIDTH = 1280; // px – width of the standard cut
const HD_WIDTH = 2560; // px – the HD cut is never wider than this (see README: why not 4K)
const HD_MIN_SOURCE = 1920; // px – below this an "HD" cut would only be a bigger file
const TALL_ASPECT = 0.6; // width / height of the phone cuts (3:5 covers every upright phone)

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
  console.error('Usage: npm run film -- <video.mp4 | "frames/%03d.png"> [--start=0] [--end=N] [--focus=0.6] [--quality=50] [--hd-crf=32]');
  process.exit(1);
}
const start = opt('start', 0);
const end = opt('end', Infinity);
const focus = Math.min(1, Math.max(0, opt('focus', 0.5)));
const quality = opt('quality', 50);
const hdCrf = opt('hd-crf', 32);

/* ---- Probe -------------------------------------------------------------------------------- */
const probe = JSON.parse(
  execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'json', input], { encoding: 'utf8' }),
).streams[0];
const srcFrames = Number(probe.nb_read_frames);
const last = Math.min(end, srcFrames - 1);
const count = last - start + 1;
if (!(count > 1)) {
  console.error(`Nothing to extract: the source has ${srcFrames} frames, asked for ${start}‥${end}.`);
  process.exit(1);
}

const even = (n) => Math.round(n / 2) * 2;

/** One landscape cut and its vertical crop, both `width` px wide before cropping. */
function cutPair(suffix, width, format) {
  const w = even(width);
  const h = even((w * probe.height) / probe.width);
  const tallW = Math.min(w, even(h * TALL_ASPECT));
  const tallX = Math.round((w - tallW) * focus);
  // `format=rgb24` makes ffmpeg do the YUV→RGB conversion with the source's own colour matrix, so
  // the stills match what a browser would show for the video.
  const base = `select='between(n\\,${start}\\,${last})',scale=${w}:${h}:flags=lanczos,format=rgb24`;
  // `crop` is where the cut sits inside the full frame (x, y, width, height as fractions of it) –
  // the player needs it to line the measured motion of the scene up with a cropped cut.
  return [
    { name: `wide${suffix}`, filter: base, width: w, height: h, format, crop: [0, 0, 1, 1] },
    { name: `tall${suffix}`, filter: `${base},crop=${tallW}:${h}:${tallX}:0`, width: tallW, height: h, format, crop: [tallX / w, 0, tallW / w, 1] },
  ];
}

const cuts = cutPair('', Math.min(SD_WIDTH, probe.width), 'webp');
if (probe.width >= HD_MIN_SOURCE) cuts.push(...cutPair('-hd', Math.min(HD_WIDTH, probe.width), 'avif'));
else console.log(`Source is ${probe.width} px wide – skipping the HD cuts (they need ${HD_MIN_SOURCE} px or more).`);

const FFMPEG = ['-v', 'error', '-y'];
const WEBP = ['-c:v', 'libwebp', '-quality', String(quality), '-compression_level', '6'];
// AVIF stores YUV: convert with BT.709 and say so in the file, or browsers would guess the matrix.
const AVIF_FILTER = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p';
const AVIF = ['-color_primaries', 'bt709', '-color_trc', 'iec61966-2-1', '-colorspace', 'bt709', '-color_range', 'tv', '-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(hdCrf), '-b:v', '0', '-cpu-used', '6', '-threads', '2'];

/** Writes one cut as numbered stills into `dir`. */
async function extract(cut, dir, pattern) {
  const frames = ['-i', input, '-vf', cut.filter, '-fps_mode', 'passthrough', '-start_number', '0'];
  if (cut.format === 'webp') {
    execFileSync('ffmpeg', [...FFMPEG, ...frames, ...WEBP, join(dir, `${pattern}.webp`)], { stdio: 'inherit' });
    return;
  }
  // ffmpeg cannot write a numbered sequence of AVIF stills that browsers accept (each file comes out
  // without its decoder configuration), so the frames go to lossless PNGs first and every still is
  // then encoded as a file of its own, a few at a time.
  const tmp = mkdtempSync(join(tmpdir(), 'scroll-film-'));
  try {
    execFileSync('ffmpeg', [...FFMPEG, ...frames, '-compression_level', '1', join(tmp, `${pattern}.png`)], { stdio: 'inherit' });
    const todo = readdirSync(tmp).sort();
    const run = promisify(execFile);
    const worker = async () => {
      for (let name = todo.pop(); name; name = todo.pop()) {
        await run('ffmpeg', [...FFMPEG, '-i', join(tmp, name), '-vf', AVIF_FILTER, ...AVIF, join(dir, name.replace(/\.png$/, '.avif'))]);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, cpus().length) }, worker));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/* ---- Extract ------------------------------------------------------------------------------ */
const digits = Math.max(3, String(count - 1).length);
rmSync(OUT_DIR, { recursive: true, force: true });

const manifest = {
  // Changes whenever the source or the settings do, so browsers never mix old frames with new ones
  // (the frames are served with a one-year cache lifetime – see vercel.json).
  version: createHash('sha1')
    .update(readFileSync(isSequence ? sequenceFile(start) : input))
    .update(JSON.stringify({ start, last, focus, quality, hdCrf, cuts: cuts.map((c) => [c.name, c.width, c.height]) }))
    .digest('hex')
    .slice(0, 8),
  count,
  digits,
  focusX: focus,
  cuts: {},
};

for (const cut of cuts) {
  const dir = join(OUT_DIR, cut.name);
  mkdirSync(dir, { recursive: true });
  console.log(`Extracting ${count} ${cut.name} frames (${cut.width}×${cut.height}, ${cut.format}) …`);
  await extract(cut, dir, `%0${digits}d`);
  const files = readdirSync(dir);
  if (files.length !== count) {
    console.error(`Expected ${count} frames in ${dir} but ffmpeg wrote ${files.length}.`);
    process.exit(1);
  }
  const bytes = files.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
  console.log(`  ${(bytes / 1e6).toFixed(1)} MB, ~${Math.round(bytes / count / 1000)} kB per frame`);
  manifest.cuts[cut.name] = { dir: `/media/scroll-film/${cut.name}`, ext: cut.format, width: cut.width, height: cut.height, crop: cut.crop };
}

writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${MANIFEST}`);
console.log('Next: python3 scripts/build-film-flow.py  (measures the motion between frames, for smooth scrubbing)');
