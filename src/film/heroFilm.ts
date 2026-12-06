/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import manifest from '../content/heroFilm.json';
import type { DeviceProfile } from '../lib/device';
import { sceneState, subscribeScene } from '../lib/sceneStore';
import { filmFromProgress } from '../lib/timeline';

/**
 * THE ARRIVAL FILM
 * ────────────────
 * A real <video>, never played: scrolling sets its `currentTime`. While the hero is pinned,
 * `sceneState.progress` runs the film from its first frame to its last; after that it rests on the
 * final shot behind the Story and Day chapters.
 *
 * What makes it smooth:
 *   • The browser's own video decoder does the work (on the GPU where there is one) – no images to
 *     decode or upload from script.
 *   • The film is encoded for seeking: a keyframe every 8 frames and no B-frames, so showing any
 *     frame costs at most 8 frames of decoding (scripts/build-hero-film.mjs).
 *   • The whole file is downloaded into memory before it is used, so a seek never waits on the
 *     network; only the size this screen needs is fetched.
 *   • Seeks are never queued up. One is issued at a time; when it lands, the film goes straight to
 *     wherever the scroll is by then.
 *
 * The stills underneath (SceneBackdrop) show until the film is ready, and instead of it for visitors
 * who prefer reduced motion – they never download the film at all.
 */

export interface HeroFilmOptions {
  video: HTMLVideoElement;
  /** Receives `is-ready` once the film can be shown. */
  container: HTMLElement;
  profile: DeviceProfile;
}

export interface HeroFilm {
  /** Resolves when the film can be scrubbed – or after a few seconds, so the page never waits on it. */
  ready: Promise<void>;
  dispose(): void;
}

type Rendition = keyof typeof manifest.sources;

/** Longest the page waits for the film before opening anyway (it keeps loading behind the stills). */
const MAX_WAIT_MS = 6000;
/** Two positions closer than this (seconds) are the same frame – not worth a seek. */
const SAME_FRAME = 0.5 / manifest.fps;

/**
 * The smallest film that still looks sharp here. The film is 16:9 and covers the screen, so on a
 * tall phone it is drawn much wider than the viewport. Phones stop at 1080p to keep the download
 * light; slow or data-saving connections get 720p.
 */
function pickRendition(profile: DeviceProfile): Rendition {
  const available = Object.keys(manifest.sources) as Rendition[];
  const best = (max: number) => available.filter((r) => Number(r) <= max).pop() ?? available[0];
  if (profile.saveData) return best(720);
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
  const drawnWidth = Math.max(window.innerWidth, (window.innerHeight * 16) / 9) * dpr;
  const isPhone = Math.min(window.innerWidth, window.innerHeight) < 600;
  if (drawnWidth <= 1400) return best(720);
  if (drawnWidth <= 2200 || isPhone) return best(1080);
  return best(1440);
}

/** Downloads the whole file and hands back an address for the copy in memory. */
async function loadIntoMemory(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Film request failed: ${res.status}`);
  const blob = await res.blob();
  return URL.createObjectURL(new Blob([blob], { type: 'video/mp4' }));
}

export function createHeroFilm({ video, container, profile }: HeroFilmOptions): HeroFilm {
  // Reduced motion: the stills tell the story; the film is never fetched.
  if (profile.reducedMotion) return { ready: Promise.resolve(), dispose() {} };

  let disposed = false;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((res) => (markReady = res));
  const waitTimer = window.setTimeout(() => markReady(), MAX_WAIT_MS);

  /* ---- Scroll → frame ----------------------------------------------------------------------- */
  let target = 0; // seconds
  let seeking = false;
  let raf = 0;

  const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : manifest.duration);
  // Stop just short of the end: some browsers blank the picture on the very last instant.
  const timeFor = (progress: number) => filmFromProgress(progress) * Math.max(0, duration() - 0.04);

  const sync = () => {
    raf = 0;
    if (disposed || video.readyState < 1) return;
    if (Math.abs(video.currentTime - target) <= SAME_FRAME) return;
    if (seeking) {
      // One seek at a time: `seeked` picks up wherever the scroll has got to by then.
      raf = requestAnimationFrame(sync);
      return;
    }
    seeking = true;
    try {
      video.currentTime = target;
    } catch {
      seeking = false;
    }
  };

  const follow = () => {
    target = timeFor(sceneState.progress);
    if (!raf) raf = requestAnimationFrame(sync);
  };

  const onSeeked = () => {
    seeking = false;
    if (Math.abs(video.currentTime - target) > SAME_FRAME && !raf) raf = requestAnimationFrame(sync);
  };

  const onCanPlay = () => {
    video.pause(); // it is only ever scrubbed
    container.classList.add('is-ready'); // fades the film in over the stills
    follow();
    markReady();
  };

  // The film cannot be shown (blocked, unsupported, offline): the stills stay, and the page opens.
  const onError = () => markReady();

  video.addEventListener('seeked', onSeeked);
  video.addEventListener('loadeddata', onCanPlay);
  video.addEventListener('canplay', onCanPlay);
  video.addEventListener('error', onError);
  const unsubscribe = subscribeScene(follow);

  /* ---- Download ----------------------------------------------------------------------------- */
  const download = new AbortController();
  let objectUrl = '';
  const source = manifest.sources[pickRendition(profile)];
  const url = `${source.src}?v=${manifest.version}`;
  loadIntoMemory(url, download.signal)
    .then((blobUrl) => {
      if (disposed) return URL.revokeObjectURL(blobUrl);
      objectUrl = blobUrl;
      video.src = blobUrl;
    })
    .catch(() => {
      // Could not hold it in memory: let the browser stream the file itself.
      if (!disposed && !download.signal.aborted) video.src = url;
    });

  return {
    ready,
    dispose() {
      disposed = true;
      download.abort();
      window.clearTimeout(waitTimer);
      cancelAnimationFrame(raf);
      unsubscribe();
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadeddata', onCanPlay);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('error', onError);
      video.removeAttribute('src');
      video.load(); // lets go of the decoder
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      container.classList.remove('is-ready');
    },
  };
}
