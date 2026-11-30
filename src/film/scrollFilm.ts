/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import manifest from '../content/scrollFilm.json';
import type { DeviceProfile } from '../lib/device';
import { sceneState, subscribeScene } from '../lib/sceneStore';
import { gradeFromTod } from '../lib/timeline';

/**
 * THE SCROLL FILM
 * ───────────────
 * One fixed, full-screen canvas sits behind the first three sections. Scrolling through that
 * "scene zone" scrubs a short film – the aerial arrival at the resort – forwards and backwards:
 *
 *   1. `sceneState.progress` (0‥1) picks the FRAME, so the camera only moves when the page does.
 *   2. `sceneState.tod` picks the GRADE: the footage is tinted from first light, through clear
 *      midday, to copper and finally moonlit blue, so it agrees with the HUD clock and the day
 *      chapters laid over it.
 *
 * The film is an IMAGE SEQUENCE painted to a canvas, not a <video>. Seeking a video from a scroll
 * handler stutters on phones, and iOS refuses to decode one at all in Low Power Mode; a sequence of
 * stills shows the exact frame, instantly, everywhere. Frames are made by `npm run film` (see
 * scripts/build-scroll-film.mjs), which also writes the manifest imported above.
 *
 * Cost control:
 *   • Frames load coarse-to-fine (every 16th, 8th … every frame) and nearest the current scroll
 *     position first, so the film can be scrubbed after a handful of requests and sharpens in the
 *     background. Until a gap is filled its two neighbours are cross-faded.
 *   • Slow connections, weak devices and reduced-motion visitors stop at a coarser level (the last
 *     of those get a few stills that dissolve into one another rather than a moving camera).
 *   • The canvas is the size of a frame – the compositor scales it to the screen – so a repaint is
 *     one small blit. It only repaints when the frame or the grade actually changes, the loop
 *     sleeps when the page is still, and nothing loads or paints once the zone has scrolled away.
 *   • Painting a compressed image decodes it on the main thread (several ms per frame), so the
 *     few frames around the playhead are decoded ahead of time, off the main thread, into
 *     ImageBitmaps. Only that small window is ever held decoded – the rest stay compressed.
 */

export interface ScrollFilmOptions {
  container: HTMLElement;
  zone: HTMLElement;
  profile: DeviceProfile;
}

export interface ScrollFilm {
  /** Resolves once the first frame is on screen (or it is clear that none will arrive). */
  ready: Promise<void>;
  dispose(): void;
}

type CutName = 'wide' | 'tall';

const COUNT = manifest.count;
const LAST = COUNT - 1;

/** Loading passes, coarsest first. A pass of N asks for every Nth frame. */
const PASSES = [16, 8, 4, 2, 1];
/** Upright screens up to this aspect ratio get the narrow "tall" cut (a little slack avoids flip-flopping). */
const TALL_MAX_ASPECT = (manifest.tall.width / manifest.tall.height) * 1.08;
/** Neighbouring frames this far apart are cross-faded; closer ones are shown as they are (crisper). */
const BLEND_MIN_GAP = 2;
/** How quickly the picture follows the scroll position (1/s). Hides the steps of a mouse wheel. */
const FOLLOW = 14;
/** After this long without scrolling the picture settles on one whole frame. */
const REST_MS = 120;
/** Decoded frames kept behind the playhead (the number kept ahead depends on the device). */
const DECODED_BEHIND = 3;
/** Frames decoded at the same time. */
const MAX_DECODES = 4;

/** How many frames to skip between the ones we download: 1 = the full film. */
function detailFor(profile: DeviceProfile): number {
  if (profile.reducedMotion) return 16; // stills that dissolve – no camera move
  if (profile.saveData) return 8;
  if (profile.lowPower) return 4;
  return 1;
}

/* ---------------------------------------------------------------------------------------------
 *  A frame sequence: owns the images of one cut and the order they are fetched in.
 * ------------------------------------------------------------------------------------------- */

const IDLE = 0;
const LOADING = 1;
const DONE = 2;

interface Sequence {
  cut: CutName;
  width: number;
  height: number;
  /** `frames[i]` is set once frame i can be painted. */
  frames: Array<HTMLImageElement | null>;
  /** Start downloading, or carry on after `canLoad` turned true again. */
  pump(): void;
  stop(): void;
}

interface SequenceOptions {
  cut: CutName;
  detail: number;
  parallel: number;
  /** The frame the visitor is looking at – downloads fan out from here. */
  focus(): number;
  /** Return false to hold new requests (e.g. the film is off screen). */
  canLoad(): boolean;
  /** Called after every request: `ok` is false when the image could not be loaded. */
  onSettle(seq: Sequence, ok: boolean): void;
}

function createSequence({ cut, detail, parallel, focus, canLoad, onSettle }: SequenceOptions): Sequence {
  const { dir, width, height } = manifest[cut];
  const url = (i: number) => `${dir}/${String(i).padStart(manifest.digits, '0')}.webp?v=${manifest.version}`;

  const state = new Uint8Array(COUNT);
  const frames: Array<HTMLImageElement | null> = new Array(COUNT).fill(null);
  const passes = PASSES.filter((n) => n >= detail);
  const flying = new Set<HTMLImageElement>();
  let stopped = false;
  let first = true;

  /** The un-requested frame of the coarsest unfinished pass that is nearest to the visitor. */
  const next = (): number => {
    const at = focus();
    for (const n of passes) {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < COUNT; i++) {
        // The final frame joins every pass so the film always has an ending to fade towards.
        if (state[i] !== IDLE || (i % n !== 0 && i !== LAST)) continue;
        const dist = Math.abs(i - at);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  };

  const seq: Sequence = {
    cut,
    width,
    height,
    frames,
    pump() {
      while (!stopped && flying.size < parallel && canLoad()) {
        const i = next();
        if (i < 0) return;
        state[i] = LOADING;
        const img = new Image();
        img.decoding = 'async';
        // The first frame is what the preloader waits for; the rest must not compete with the page.
        img.fetchPriority = first ? 'high' : 'low';
        first = false;
        const settle = (ok: boolean) => {
          flying.delete(img);
          img.onload = img.onerror = null;
          state[i] = DONE;
          if (ok) frames[i] = img;
          onSettle(seq, ok);
          seq.pump();
        };
        img.onload = () => settle(true);
        img.onerror = () => settle(false);
        flying.add(img);
        img.src = url(i);
      }
    },
    stop() {
      stopped = true;
      flying.forEach((img) => {
        img.onload = img.onerror = null;
        img.src = ''; // cancels the request
      });
      flying.clear();
    },
  };
  return seq;
}

/* ---------------------------------------------------------------------------------------------
 *  The film: canvas, scroll → frame, grade, and the on-demand render loop.
 * ------------------------------------------------------------------------------------------- */

export function createScrollFilm({ container, zone, profile }: ScrollFilmOptions): ScrollFilm {
  const canvas = document.createElement('canvas');
  canvas.className = 'film-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return { ready: Promise.resolve(), dispose() {} }; // the CSS sky stays
  container.appendChild(canvas);

  const detail = detailFor(profile);
  const parallel = profile.isTouch ? 4 : 6;

  let disposed = false;
  let visible = true;
  let painted = false; // at least one frame is on screen
  let seq: Sequence | null = null; // the cut on screen
  let incoming: Sequence | null = null; // the other cut, loading after the screen was turned

  let markReady: () => void = () => {};
  const ready = new Promise<void>((res) => (markReady = res));
  // Never keep the preloader waiting on a slow or broken image.
  const readyTimer = window.setTimeout(() => markReady(), 6000);

  /* ---- Scroll → frame --------------------------------------------------------------------- */
  const targetFrame = () => sceneState.progress * LAST;
  let current = targetFrame(); // the (fractional) frame on screen; eases towards the target
  let lastTarget = current;
  let lastMove = performance.now();

  /** Nearest paintable frames at or below / at or above `pos` (-1 when there is none). */
  const neighbours = (pos: number): [number, number] => {
    const f = seq!.frames;
    let lo = Math.min(LAST, Math.floor(pos));
    while (lo >= 0 && !f[lo]) lo--;
    let hi = Math.max(0, Math.ceil(pos));
    while (hi <= LAST && !f[hi]) hi++;
    return [lo, hi > LAST ? -1 : hi];
  };

  /** The whole frame the picture should come to rest on. */
  const restFrame = (pos: number): number => {
    const [lo, hi] = neighbours(pos);
    if (lo < 0) return hi < 0 ? pos : hi;
    if (hi < 0) return lo;
    return pos - lo <= hi - pos ? lo : hi;
  };

  /* ---- Decoded frames around the playhead ----------------------------------------------------- */
  const canDecodeAhead = typeof createImageBitmap === 'function';
  const decodedAhead = profile.isTouch ? 6 : 8;
  const bitmaps = new Map<number, ImageBitmap>();
  const decoding = new Set<number>();
  const undecodable = new Set<number>();
  let heading = 1; // +1 scrolling down the page (forwards through the film), -1 back up

  /** Up to `n` paintable frames walking from `from` in direction `dir`. */
  const walk = (from: number, dir: number, n: number, into: number[]) => {
    const f = seq!.frames;
    for (let i = from, found = 0; i >= 0 && i <= LAST && found < n; i += dir) {
      if (!f[i]) continue;
      into.push(i);
      found++;
    }
  };

  const releaseDecoded = () => {
    bitmaps.forEach((bmp) => bmp.close());
    bitmaps.clear();
  };

  function decodeAhead() {
    if (!canDecodeAhead || !seq) return;
    const owner = seq;
    const centre = Math.min(LAST, Math.max(0, Math.round(current)));

    // Drop what the playhead has left behind (generous on both sides, so turning round is free).
    const keep: number[] = [];
    walk(centre, 1, decodedAhead + 1, keep);
    walk(centre - 1, -1, decodedAhead + 1, keep);
    bitmaps.forEach((bmp, i) => {
      if (keep.includes(i)) return;
      bmp.close();
      bitmaps.delete(i);
    });

    // Decode what it is about to reach, nearest first.
    const want: number[] = [];
    walk(centre, heading, decodedAhead + 1, want);
    walk(centre - heading, -heading, DECODED_BEHIND, want);
    want.sort((x, y) => Math.abs(x - current) - Math.abs(y - current));
    for (const i of want) {
      if (decoding.size >= MAX_DECODES) break;
      if (bitmaps.has(i) || decoding.has(i) || undecodable.has(i)) continue;
      decoding.add(i);
      createImageBitmap(owner.frames[i]!).then(
        (bmp) => {
          if (disposed || seq !== owner) return bmp.close(); // the screen was turned meanwhile
          decoding.delete(i);
          if (!visible) return bmp.close();
          bitmaps.set(i, bmp);
          decodeAhead(); // evicts it again if the playhead has moved on, and starts the next one
        },
        () => {
          if (seq !== owner) return;
          decoding.delete(i);
          undecodable.add(i); // painted straight from the <img> instead
        },
      );
    }
  }

  /* ---- Painting --------------------------------------------------------------------------- */
  // What is on the canvas right now, so identical repaints can be skipped.
  let shownA = -1;
  let shownB = -1;
  let shownMix = 0;
  let shownGrade = -1;

  function paint() {
    if (!seq) return;
    const [lo, hi] = neighbours(current);
    if (lo < 0 && hi < 0) return;

    let a = lo < 0 ? hi : lo; // base frame
    let b = -1; // frame faded over it
    let mix = 0;
    if (lo >= 0 && hi >= 0 && hi !== lo) {
      const t = (current - lo) / (hi - lo);
      if (hi - lo < BLEND_MIN_GAP) a = t < 0.5 ? lo : hi;
      else {
        mix = Math.round(t * 64) / 64;
        if (mix >= 1) a = hi;
        else if (mix > 0) b = hi;
      }
    }

    const g = gradeFromTod(sceneState.tod);
    const r8 = Math.round(g[0] * 255);
    const g8 = Math.round(g[1] * 255);
    const b8 = Math.round(g[2] * 255);
    const grade = (r8 << 16) | (g8 << 8) | b8;
    if (a === shownA && b === shownB && mix === shownMix && grade === shownGrade) return;
    shownA = a;
    shownB = b;
    shownMix = mix;
    shownGrade = grade;

    const { frames, width, height } = seq;
    ctx!.globalAlpha = 1;
    ctx!.drawImage(bitmaps.get(a) ?? frames[a]!, 0, 0, width, height);
    if (b >= 0) {
      ctx!.globalAlpha = mix;
      ctx!.drawImage(bitmaps.get(b) ?? frames[b]!, 0, 0, width, height);
      ctx!.globalAlpha = 1;
    }
    if (grade !== 0xffffff) {
      ctx!.globalCompositeOperation = 'multiply';
      ctx!.fillStyle = `rgb(${r8} ${g8} ${b8})`;
      ctx!.fillRect(0, 0, width, height);
      ctx!.globalCompositeOperation = 'source-over';
    }

    if (!painted) {
      painted = true;
      container.classList.add('is-ready'); // fades the canvas in over the CSS sky
      markReady();
    }
  }

  /* ---- Render loop (runs only while something is changing) ---------------------------------- */
  let raf = 0;
  let running = false;
  let lastTick = 0;

  const tick = (now: number) => {
    const dt = Math.min(0.1, (now - lastTick) / 1000);
    lastTick = now;

    const target = targetFrame();
    if (target !== lastTarget) {
      heading = target > lastTarget ? 1 : -1;
      lastTarget = target;
      lastMove = now;
    }
    const resting = now - lastMove > REST_MS;
    const goal = resting && seq ? restFrame(target) : target;
    current += (goal - current) * (1 - Math.exp(-dt * FOLLOW));
    if (Math.abs(goal - current) < 0.004) current = goal;

    paint();
    decodeAhead();

    // Keep going until the picture has come to rest. (The sunrise intro and newly arrived frames
    // wake the loop again through `wake`.)
    if (visible && (!resting || current !== goal)) raf = requestAnimationFrame(tick);
    else running = false;
  };

  const wake = () => {
    if (running || disposed || !visible) return;
    running = true;
    lastTick = performance.now();
    raf = requestAnimationFrame(tick);
  };

  /* ---- Cuts --------------------------------------------------------------------------------- */
  const wantedCut = (): CutName => {
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    return w / h <= TALL_MAX_ASPECT ? 'tall' : 'wide';
  };

  const show = (next: Sequence) => {
    seq = next;
    canvas.width = next.width;
    canvas.height = next.height;
    // When the screen is narrower than the picture, keep the point of interest in view. The tall cut
    // is already centred on it.
    canvas.style.objectPosition = next.cut === 'wide' ? `${manifest.focusX * 100}% 50%` : '50% 50%';
    shownA = shownB = shownGrade = -1; // resizing a canvas clears it
    releaseDecoded(); // they belonged to the other cut
    decoding.clear();
    undecodable.clear();
  };

  const mount = (cut: CutName) => {
    const next = createSequence({
      cut,
      detail,
      parallel,
      focus: targetFrame,
      canLoad: () => visible || !painted,
      onSettle(self, ok) {
        if (disposed) return;
        if (!ok) {
          if (!painted) markReady(); // the very first frame failed – do not hold the page for it
          return;
        }
        if (self === incoming) {
          // The screen was turned: swap cuts as soon as the new one has something to show.
          seq?.stop();
          incoming = null;
          show(self);
        }
        if (self === seq) wake(); // repaint: a nearer frame may now be available
      },
    });
    if (seq) incoming = next;
    else show(next);
    next.pump();
  };

  const onResize = () => {
    const cut = wantedCut();
    if (incoming && incoming.cut !== cut) {
      incoming.stop();
      incoming = null;
    }
    if (seq && seq.cut !== cut && !incoming) mount(cut);
  };

  /* ---- Wiring ------------------------------------------------------------------------------- */
  mount(wantedCut());
  const unsubscribe = subscribeScene(wake);
  window.addEventListener('resize', onResize);

  // Off screen: hide the layer, stop painting, and hold back any frames not yet requested.
  const io = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    container.classList.toggle('is-hidden', !visible);
    if (!visible) return releaseDecoded();
    seq?.pump();
    incoming?.pump();
    wake();
  });
  io.observe(zone);

  return {
    ready,
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(readyTimer);
      unsubscribe();
      io.disconnect();
      window.removeEventListener('resize', onResize);
      seq?.stop();
      incoming?.stop();
      releaseDecoded();
      canvas.remove();
      container.classList.remove('is-ready', 'is-hidden');
    },
  };
}
