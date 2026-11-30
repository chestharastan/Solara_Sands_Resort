#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turns a video into the scroll-scrubbed "film" behind the hero (see src/film/scrollFilm.ts).
 *
 *   npm run film -- path/to/video.mp4 [--start=0] [--end=222] [--focus=0.6] [--quality=50]
 *
 * A <video> element cannot be scrubbed smoothly by scroll on every browser (seeking is slow on
 * phones, and iOS will not decode a video at all in Low Power Mode), so the film ships as an image
 * sequence that is painted to a canvas. Two cuts are written:
 *
 *   public/media/scroll-film/wide/000.webp …   the full frame, for landscape screens
 *   public/media/scroll-film/tall/000.webp …   a vertical crop, for phones held upright
 *                                              (they only ever see a narrow slice – no need to
 *                                              download the rest of the picture)
 *
 * and src/content/scrollFilm.json is rewritten so the page knows the frame count and sizes.
 *
 * Options
 *   --start / --end   first and last source frame to keep (0-based, inclusive). Trim fades and cuts:
 *                     a scrubbed film has to be one continuous shot.
 *   --focus           0‥1 – the horizontal point of interest. The tall cut is centred on it and the
 *                     wide cut keeps it in view when a screen is narrower than the video.
 *   --quality         WebP quality (0‥100).
 *
 * Requires ffmpeg + ffprobe on the PATH.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'media', 'scroll-film');
const MANIFEST = join(ROOT, 'src', 'content', 'scrollFilm.json');

const WIDE_WIDTH = 1280; // px – the picture is scaled to this width
const TALL_ASPECT = 0.6; // width / height of the phone cut (3:5 covers every upright phone)

/* ---- Arguments ---------------------------------------------------------------------------- */
const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
if (!input || !existsSync(input)) {
  console.error('Usage: npm run film -- path/to/video.mp4 [--start=0] [--end=N] [--focus=0.6] [--quality=50]');
  process.exit(1);
}
const start = opt('start', 0);
const end = opt('end', Infinity);
const focus = Math.min(1, Math.max(0, opt('focus', 0.5)));
const quality = opt('quality', 50);

/* ---- Probe -------------------------------------------------------------------------------- */
const probe = JSON.parse(
  execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'json', input], { encoding: 'utf8' }),
).streams[0];
const srcFrames = Number(probe.nb_read_frames);
const last = Math.min(end, srcFrames - 1);
const count = last - start + 1;
if (!(count > 1)) {
  console.error(`Nothing to extract: the video has ${srcFrames} frames, asked for ${start}‥${end}.`);
  process.exit(1);
}

const even = (n) => Math.round(n / 2) * 2;
const wideW = Math.min(WIDE_WIDTH, even(probe.width));
const wideH = even((wideW * probe.height) / probe.width);
const tallW = Math.min(wideW, even(wideH * TALL_ASPECT));
const tallX = Math.round((wideW - tallW) * focus);

/* ---- Extract ------------------------------------------------------------------------------ */
// `format=rgb24` makes ffmpeg do the YUV→RGB conversion with the video's own colour matrix, so the
// stills match what a browser would show for the video.
const base = `select='between(n\\,${start}\\,${last})',scale=${wideW}:${wideH}:flags=lanczos,format=rgb24`;
const cuts = [
  { name: 'wide', filter: base, width: wideW, height: wideH },
  { name: 'tall', filter: `${base},crop=${tallW}:${wideH}:${tallX}:0`, width: tallW, height: wideH },
];

const digits = Math.max(3, String(count - 1).length);
rmSync(OUT_DIR, { recursive: true, force: true });

const manifest = {
  // Changes whenever the source or the settings do, so browsers never mix old frames with new ones.
  version: createHash('sha1').update(readFileSync(input)).update(JSON.stringify({ start, last, focus, quality, wideW, tallW })).digest('hex').slice(0, 8),
  count,
  digits,
  focusX: focus,
};

for (const cut of cuts) {
  const dir = join(OUT_DIR, cut.name);
  mkdirSync(dir, { recursive: true });
  console.log(`Extracting ${count} ${cut.name} frames (${cut.width}×${cut.height}) …`);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-i', input, '-vf', cut.filter, '-fps_mode', 'passthrough', '-start_number', '0', '-c:v', 'libwebp', '-quality', String(quality), '-compression_level', '6', join(dir, `%0${digits}d.webp`)],
    { stdio: 'inherit' },
  );
  const files = readdirSync(dir);
  if (files.length !== count) {
    console.error(`Expected ${count} frames in ${dir} but ffmpeg wrote ${files.length}.`);
    process.exit(1);
  }
  const bytes = files.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
  console.log(`  ${(bytes / 1e6).toFixed(1)} MB, ~${Math.round(bytes / count / 1000)} kB per frame`);
  manifest[cut.name] = { dir: `/media/scroll-film/${cut.name}`, width: cut.width, height: cut.height };
}

writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${MANIFEST}`);
