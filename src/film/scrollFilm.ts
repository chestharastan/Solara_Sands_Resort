/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import manifest from '../content/scrollFilm.json';
import type { DeviceProfile } from '../lib/device';
import { sceneState, subscribeScene } from '../lib/sceneStore';
import { gradeFromTod } from '../lib/timeline';
import { MAX_CHAIN, createRenderer, type FlowAtlas, type FrameSource, type Rect } from './renderers';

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
 * How it stays smooth:
 *   • CUTS. The film exists as a standard cut (1280 px, WebP) and an HD cut (2560 px, AVIF), each
 *     also as a vertical crop for upright phones. The HD cut is used when the standard one would
 *     be visibly stretched on this screen – and never on data-saver or very weak devices.
 *   • LOADING is coarse-to-fine (every 16th frame, 8th … every frame) and nearest the current
 *     scroll position first, so the film can be scrubbed after a handful of requests and fills in
 *     in the background.
 *   • DECODING never happens on the main thread. The frames around the playhead are decoded ahead
 *     of time (when scrolling fast, every 2nd, 3rd … frame – the ones that will actually be
 *     shown) and handed to the renderer. Only that small window is ever held decoded.
 *   • IN BETWEEN FRAMES the picture is not simply the nearest frame (a judder) or two frames laid
 *     over each other (a double image): the renderer moves both neighbours along the measured
 *     motion of the scene until they meet at the playhead – see renderers.ts. Frames that are
 *     still downloading are bridged the same way. When scrolling stops the picture settles on one
 *     real frame.
 *   • The canvas is the size of a frame – the compositor scales it to the screen – and it only
 *     repaints when the picture actually changes. The loop sleeps when the page is still, and
 *     nothing loads, decodes or paints once the zone has scrolled away.
 *
 * Diagnosis: add `?film=debug` to the address for a live read-out (frame rate, cut, renderer, GPU).
 * `?film=sd` forces the standard cut and `?film=2d` the cross-fade renderer; combine with commas.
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

type Shape = 'wide' | 'tall';
type CutName = Shape | `${Shape}-hd`;

interface Cut {
  dir: string;
  ext: string;
  width: number;
  height: number;
  /** Where this cut sits inside the full frame (the tall cuts are a slice of it). */
  crop?: number[];
}

/** The HD cuts are optional: the build script skips them for a small source video. */
const CUTS = manifest.cuts as Partial<Record<CutName, Cut>>;
/** Motion between frames – optional too (scripts/build-film-flow.py). */
const FLOW = (manifest as { flow?: FlowAtlas }).flow;
/** `?film=debug,sd,2d,webgl` – switches for diagnosing a slow or soft picture on a real device. */
const SWITCHES = new Set((new URLSearchParams(window.location.search).get('film') ?? '').split(',').filter(Boolean));
const COUNT = manifest.count;
const LAST = COUNT - 1;

/** Loading passes, coarsest first. A pass of N asks for every Nth frame. */
const PASSES = [16, 8, 4, 2, 1];
/** Upright screens up to this aspect ratio get a "tall" cut (a little slack avoids flip-flopping). */
const TALL_MAX_ASPECT = CUTS.tall ? (CUTS.tall.width / CUTS.tall.height) * 1.08 : 0;
/** Use the HD cut once the standard one would be enlarged by more than this on the screen. */
const HD_MIN_STRETCH = 1.3;
/** The picture follows the scroll exactly, except for a jump of more than this many frames … */
const JUMP = 4;
/** … which it glides through at this rate (1/s), as it does when settling on a frame. */
const GLIDE = 22;
/** After this long without scrolling the picture settles on one whole frame. */
const REST_MS = 120;
/** Frames decoded at the same time. */
const MAX_DECODES = 4;
/** Decoded frames kept behind the playhead (the number kept ahead depends on the cut). */
const DECODED_BEHIND = 3;
/** When scrolling fast, decode at most every Nth frame ahead. */
const MAX_SKIP = 6;
/** If HD frames take longer than this to decode on this machine, drop to the standard cut. */
const HD_SLOW_DECODE_MS = 120;
/** …and likewise if the page cannot hold 20 frames a second while the HD film is scrubbed. (Well clear
 *  of the 30 fps that browsers cap animation at in low-power mode, which is not a reason to give up.) */
const HD_SLOW_FRAME_MS = 50;
/** Remembers, for this tab, that HD proved too heavy – a reload should not try it again. */
const HD_OFF_KEY = 'solara:film-standard';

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
  /** `frames[i]` is set once frame i has been downloaded. */
  frames: Array<HTMLImageElement | null>;
  /** How many frames have arrived so far. */
  loaded: number;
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
  const { dir, ext, width, height } = CUTS[cut]!;
  const url = (i: number) => `${dir}/${String(i).padStart(manifest.digits, '0')}.${ext}?v=${manifest.version}`;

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
    loaded: 0,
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
          if (ok) {
            frames[i] = img;
            seq.loaded++;
          }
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
 *  The film: scroll → frame, decoding ahead, grade, and the on-demand render loop.
 * ------------------------------------------------------------------------------------------- */

export function createScrollFilm({ container, zone, profile }: ScrollFilmOptions): ScrollFilm {
  let disposed = false;
  let visible = true;
  let painted = false; // at least one frame is on screen

  /** Frames handed to the renderer, by film index. */
  const decoded = new Map<number, unknown>();
  const decoding = new Set<number>();

  const renderer = createRenderer({
    className: 'film-canvas',
    flow: FLOW,
    force: SWITCHES.has('2d') ? '2d' : SWITCHES.has('webgl') ? 'webgl' : undefined,
    onReset() {
      decoded.clear(); // the GPU dropped them
      decoding.clear();
      shownA = -1;
      wake();
    },
    onChange() {
      shownA = -1;
      wake();
    },
  });
  if (!renderer) return { ready: Promise.resolve(), dispose() {} }; // the CSS sky stays
  const canvas = renderer.canvas;
  container.appendChild(canvas);

  const detail = detailFor(profile);
  const parallel = profile.isTouch ? 5 : 8;

  // True once HD is ruled out here: the browser cannot show its image format, or it proved too heavy.
  let hdBroken = SWITCHES.has('sd');
  try {
    hdBroken ||= sessionStorage.getItem(HD_OFF_KEY) === '1';
  } catch {
    // Storage can be blocked (private mode, sandboxed frames) – then we simply find out again.
  }
  let hdVerdict = '';
  const giveUpHd = (why: string) => {
    hdBroken = true;
    hdVerdict = why;
    try {
      sessionStorage.setItem(HD_OFF_KEY, '1');
    } catch {
      // see above
    }
  };
  let seq: Sequence | null = null; // the cut on screen
  let incoming: Sequence | null = null; // another cut, loading after the screen was turned or resized

  let markReady: () => void = () => {};
  const ready = new Promise<void>((res) => (markReady = res));
  // Never keep the preloader waiting on a slow or broken image.
  const readyTimer = window.setTimeout(() => markReady(), 6000);
  let firstPaintAt = 0;

  /* ---- Scroll → frame --------------------------------------------------------------------- */
  const targetFrame = () => sceneState.progress * LAST;
  let current = targetFrame(); // the (fractional) frame on screen
  let lastTarget = current;
  let lastMove = performance.now();
  let heading = 1; // +1 scrolling down the page (forwards through the film), -1 back up
  let speed = 0; // frames per display refresh, smoothed

  /** Nearest downloaded frames at or below / at or above `pos` (-1 when there is none). */
  const loadedAround = (pos: number): [number, number] => {
    const f = seq!.frames;
    let lo = Math.min(LAST, Math.floor(pos));
    while (lo >= 0 && !f[lo]) lo--;
    let hi = Math.max(0, Math.ceil(pos));
    while (hi <= LAST && !f[hi]) hi++;
    return [lo, hi > LAST ? -1 : hi];
  };

  /** The whole frame the picture should come to rest on (-1 while nothing has been downloaded). */
  const restFrame = (pos: number): number => {
    const [lo, hi] = loadedAround(pos);
    if (lo < 0) return hi;
    if (hi < 0) return lo;
    return pos - lo <= hi - pos ? lo : hi;
  };

  /* ---- Decoded frames around the playhead ----------------------------------------------------- */
  const canDecodeOffThread = typeof createImageBitmap === 'function';
  let decodedAhead = 8;
  // How long a frame takes to decode here (smoothed) – one measure of whether HD is affordable.
  let decodeMs = 0;
  let decodeSamples = 0;

  const releaseDecoded = () => {
    decoded.forEach((frame) => renderer.release(frame));
    decoded.clear();
  };

  /** Nearest decoded frames at or below / at or above `pos` (-1 when there is none). */
  const decodedAround = (pos: number): [number, number] => {
    let lo = -1;
    let hi = -1;
    decoded.forEach((_, i) => {
      if (i <= pos && i > lo) lo = i;
      if (i >= pos && (hi < 0 || i < hi)) hi = i;
    });
    return [lo, hi];
  };

  function decodeAhead() {
    if (!seq) return;
    const owner = seq;
    const f = owner.frames;
    // Scrolling fast, only every `skip`-th frame will ever be shown – decode just those.
    const skip = Math.max(1, Math.min(MAX_SKIP, Math.round(speed)));
    const centre = Math.min(LAST, Math.max(0, Math.round(current)));

    // What the playhead needs, most urgent first: where it will come to rest, then what lies ahead.
    const want: number[] = [];
    const rest = restFrame(lastTarget);
    if (rest >= 0) want.push(rest);
    const collect = (from: number, dir: number, n: number) => {
      for (let i = from, found = 0; i >= 0 && i <= LAST && found < n; ) {
        if (!f[i]) {
          i += dir;
          continue;
        }
        if (!want.includes(i)) want.push(i);
        found++;
        i += dir * skip;
      }
    };
    collect(centre, heading, decodedAhead + 1);
    collect(centre - heading, -heading, DECODED_BEHIND);

    // Make room: drop the decoded frames the playhead has left furthest behind.
    const room = decodedAhead + DECODED_BEHIND + 3;
    while (decoded.size > room) {
      let worst = -1;
      let worstScore = -1;
      decoded.forEach((_, i) => {
        if (want.includes(i)) return;
        const ahead = (i - current) * heading;
        const score = ahead >= 0 ? ahead : -ahead * 1.5; // what is behind goes first
        if (score > worstScore) {
          worstScore = score;
          worst = i;
        }
      });
      if (worst < 0) break;
      renderer.release(decoded.get(worst));
      decoded.delete(worst);
    }

    // With nothing decoded yet, do the most urgent frame on its own so it is the first to appear.
    const limit = decoded.size === 0 ? 1 : MAX_DECODES;
    for (const i of want) {
      if (decoding.size >= limit) break;
      if (decoded.has(i) || decoding.has(i)) continue;
      decoding.add(i);
      const began = performance.now();
      const keep = (source: FrameSource, timed: boolean) => {
        if (disposed || seq !== owner) return closeSource(source); // the cut was swapped meanwhile
        decoding.delete(i);
        if (!visible) return closeSource(source);
        // (If the renderer cannot take a decoded bitmap, it may still take the <img> it came from.)
        const frame = renderer.store(source) ?? (source === f[i] ? null : renderer.store(f[i]!));
        if (!frame) return closeSource(source);
        decoded.set(i, frame);
        if (timed) {
          decodeMs += (performance.now() - began - decodeMs) / Math.min(++decodeSamples, 12);
          if (decodeSamples >= 12 && decodeMs > HD_SLOW_DECODE_MS && owner.cut.endsWith('-hd')) {
            // This machine cannot decode HD frames fast enough to follow the scroll. A soft picture
            // that keeps up beats a sharp one that trails behind.
            giveUpHd(`HD frames took ${Math.round(decodeMs)} ms to decode`);
            return onResize();
          }
        }
        decodeAhead();
        wake(); // it may be the frame the picture is waiting for
      };
      // Without createImageBitmap (very old browsers) the <img> itself is handed over: it then
      // decodes on the main thread, once.
      if (canDecodeOffThread) createImageBitmap(f[i]!).then((bmp) => keep(bmp, true), () => keep(f[i]!, false));
      else Promise.resolve().then(() => keep(f[i]!, false));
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
    const [lo, hi] = decodedAround(current);
    if (lo < 0 && hi < 0) return; // nothing decoded yet – the first frame is a few milliseconds away

    let a = lo < 0 ? hi : lo; // base frame
    let b = -1; // the frame the picture is on its way to
    let mix = 0;
    if (lo >= 0 && hi >= 0 && hi !== lo) {
      mix = Math.round(((current - lo) / (hi - lo)) * 256) / 256;
      if (mix >= 1) a = hi;
      if (mix > 0 && mix < 1) b = hi;
      else mix = 0;
    }

    const grade = gradeFromTod(sceneState.tod);
    const gradeKey = (Math.round(grade[0] * 255) << 16) | (Math.round(grade[1] * 255) << 8) | Math.round(grade[2] * 255);
    if (a === shownA && b === shownB && mix === shownMix && gradeKey === shownGrade) return;
    shownA = a;
    shownB = b;
    shownMix = mix;
    shownGrade = gradeKey;

    renderer.draw(decoded.get(a), b >= 0 ? decoded.get(b) : null, mix, a, b >= 0 ? b - a : 0, grade);

    if (!painted) {
      painted = true;
      firstPaintAt = performance.now();
      container.classList.add('is-ready'); // fades the canvas in over the CSS sky
    }
    offBy = b >= 0 ? 0 : Math.abs(current - a);
  }

  /** The page may open once the film can be scrubbed without long leaps: the first frame is up and
   *  the coarse passes are in (or have had their chance). */
  function maybeReady() {
    if (!painted || !seq) return;
    const coarse = Math.ceil(COUNT / Math.max(detail, MAX_CHAIN));
    if (seq.loaded >= coarse || performance.now() - firstPaintAt > 2500) markReady();
    else window.setTimeout(maybeReady, 120);
  }

  /* ---- Render loop (runs only while something is changing) ---------------------------------- */
  let raf = 0;
  let running = false;
  let lastTick = 0;
  // Frame pacing while the HD film is being scrubbed (see HD_SLOW_FRAME_MS).
  let paceSum = 0;
  let paceTicks = 0;
  let slowSpells = 0;
  // For the debug read-out.
  let offBy = 0;
  let fps = 0;
  let worstFrame = 0;

  const tick = (now: number) => {
    const dt = Math.min(0.1, (now - lastTick) / 1000);
    lastTick = now;

    const target = targetFrame();
    const moved = target - lastTarget;
    if (moved !== 0) {
      heading = moved > 0 ? 1 : -1;
      lastTarget = target;
      lastMove = now;
    }
    speed += (Math.abs(moved) - speed) * 0.3;

    if (moved !== 0 && dt > 0) {
      fps += (1 / dt - fps) * 0.1;
      worstFrame = Math.max(worstFrame * 0.995, dt * 1000);
      // Is the page keeping up? Judge only frames in which the film actually moved, a spell at a
      // time; two slow spells in a row and HD is not worth it on this machine.
      if (seq?.cut.endsWith('-hd')) {
        paceSum += dt;
        if (++paceTicks === 40) {
          const average = (paceSum / paceTicks) * 1000;
          slowSpells = average > HD_SLOW_FRAME_MS ? slowSpells + 1 : 0;
          paceSum = paceTicks = 0;
          if (slowSpells === 2) {
            slowSpells = 0;
            giveUpHd(`only ${Math.round(1000 / average)} frames a second while scrubbing HD`);
            onResize();
          }
        }
      }
    }

    // While scrolling the picture is locked to the page; a sudden leap (a key press, a jump link) is
    // glided through instead, and when scrolling stops it settles on one real frame.
    const resting = now - lastMove > REST_MS && !HOLD();
    const rest = resting && seq ? restFrame(target) : -1;
    const goal = rest >= 0 ? rest : target;
    if (!resting && Math.abs(goal - current) <= JUMP) current = goal;
    else current += (goal - current) * (1 - Math.exp(-dt * GLIDE));
    if (Math.abs(goal - current) < 0.004) current = goal;

    paint();
    decodeAhead();

    // Keep going until the picture has come to rest. (The sunrise intro, and frames that finish
    // downloading or decoding, wake the loop again through `wake`.)
    if (visible && (!resting || current !== goal)) raf = requestAnimationFrame(tick);
    else running = false;
  };

  function wake() {
    if (running || disposed || !visible) return;
    running = true;
    lastTick = performance.now();
    raf = requestAnimationFrame(tick);
  }

  /* ---- Cuts --------------------------------------------------------------------------------- */
  const wantedCut = (): CutName => {
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    const shape: Shape = CUTS.tall && w / h <= TALL_MAX_ASPECT ? 'tall' : 'wide';
    const standard = CUTS[shape]!;
    const hd = CUTS[`${shape}-hd`];
    if (!hd || hdBroken || profile.saveData || profile.lowPower || Math.max(hd.width, hd.height) > renderer.maxSize) return shape;
    // How far the standard frame would be stretched to cover this screen, in real pixels.
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const stretch = Math.max((w * dpr) / standard.width, (h * dpr) / standard.height);
    return stretch > HD_MIN_STRETCH ? `${shape}-hd` : shape;
  };

  const show = (next: Sequence) => {
    releaseDecoded(); // they belonged to the other cut
    decoding.clear();
    seq = next;
    renderer.resize(next.width, next.height, (CUTS[next.cut]!.crop ?? [0, 0, 1, 1]) as Rect);
    // When the screen is narrower than the picture, keep the point of interest in view. The tall
    // cuts are already centred on it.
    canvas.style.objectPosition = next.cut.startsWith('wide') ? `${manifest.focusX * 100}% 50%` : '50% 50%';
    shownA = shownB = shownGrade = -1; // resizing a canvas clears it
    decodeMs = decodeSamples = 0;
    // Hold fewer of the big frames decoded: an HD frame is four times the memory of a standard one.
    const big = next.width * next.height > 1.5e6;
    decodedAhead = big ? (profile.isTouch ? 4 : 5) : profile.isTouch ? 6 : 8;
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
          if (self.cut.endsWith('-hd') && self.loaded === 0) {
            // The very first HD frame failed: most likely a browser without AVIF. Use the standard cut.
            giveUpHd('this browser could not load the HD frames');
            self.stop();
            if (self === seq) seq = null;
            if (self === incoming) incoming = null;
            if (!seq || seq.cut !== wantedCut()) mount(wantedCut());
          } else if (!painted) markReady(); // no first frame – do not hold the page for it
          return;
        }
        if (self === incoming) {
          // Swap cuts as soon as the new one has something to show.
          seq?.stop();
          incoming = null;
          show(self);
        }
        if (self === seq) wake(); // repaint: a nearer frame may now be available
      },
    });
    if (seq) incoming = next;
    else show(next);
    // Start fetching once the page has measured where it is scrolled to (a reload half-way down
    // should fetch the frames around that point first, not the opening shot).
    queueMicrotask(() => next.pump());
  };

  /** Re-check which cut this screen should have (after a resize, or when HD proved too heavy). */
  function onResize() {
    const cut = wantedCut();
    if (incoming && incoming.cut !== cut) {
      incoming.stop();
      incoming = null;
    }
    if (seq && seq.cut !== cut && !incoming) mount(cut);
  }

  /* ---- Wiring ------------------------------------------------------------------------------- */
  mount(wantedCut());
  const unsubscribe = subscribeScene(wake);
  window.addEventListener('resize', onResize);
  const readyPoll = window.setInterval(() => {
    if (!painted) return;
    window.clearInterval(readyPoll);
    maybeReady();
  }, 60);

  // Off screen: hide the layer, stop painting, free the decoded frames, and hold back any frames
  // not yet requested.
  const io = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    container.classList.toggle('is-hidden', !visible);
    if (!visible) return releaseDecoded();
    shownA = -1;
    seq?.pump();
    incoming?.pump();
    wake();
  });
  io.observe(zone);

  /* ---- Debug read-out (?film=debug) ----------------------------------------------------------- */
  let readout: HTMLElement | null = null;
  let readoutTimer = 0;
  if (SWITCHES.has('debug')) {
    readout = document.createElement('pre');
    readout.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99;margin:0;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.82);color:#9f9;font:11px/1.45 ui-monospace,Menlo,monospace;pointer-events:none;white-space:pre';
    document.body.appendChild(readout);
    readoutTimer = window.setInterval(() => {
      if (!readout) return;
      readout.textContent = [
        `film      ${seq ? `${seq.cut} ${seq.width}x${seq.height}` : '-'}${incoming ? ` (→ ${incoming.cut})` : ''}`,
        `renderer  ${renderer.describe()}`,
        `frames    ${seq?.loaded ?? 0}/${COUNT} downloaded · ${decoded.size} decoded · decode ${Math.round(decodeMs)} ms`,
        `scrub     ${Math.round(fps)} fps while scrolling · worst frame ${Math.round(worstFrame)} ms · off by ${offBy.toFixed(1)}`,
        `screen    ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}x · touch ${profile.isTouch} · reduced motion ${profile.reducedMotion}`,
        `hd        ${hdBroken ? `off – ${hdVerdict || 'switched off earlier in this tab'}` : 'allowed'}`,
      ].join('\n');
    }, 400);
  }

  if (import.meta.env.DEV) {
    // Development only: lets a test see how the film is doing.
    (window as unknown as { __film?: () => Record<string, unknown> }).__film = () => ({
      cut: seq?.cut,
      renderer: renderer.describe(),
      loaded: seq?.loaded,
      decoded: decoded.size,
      decodeMs: Math.round(decodeMs),
      current,
      shown: [shownA, shownB, shownMix],
      offBy,
      fps: Math.round(fps),
      hd: hdBroken ? hdVerdict || 'off' : 'allowed',
    });
  }

  return {
    ready,
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(readyTimer);
      window.clearInterval(readyPoll);
      window.clearInterval(readoutTimer);
      readout?.remove();
      unsubscribe();
      io.disconnect();
      window.removeEventListener('resize', onResize);
      seq?.stop();
      incoming?.stop();
      releaseDecoded();
      renderer.dispose();
      container.classList.remove('is-ready', 'is-hidden');
    },
  };
}

function closeSource(source: FrameSource) {
  if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
}

/** Development only: `window.__filmHold = true` keeps the picture between frames instead of settling. */
const HOLD = () => import.meta.env.DEV && Boolean((window as unknown as { __filmHold?: boolean }).__filmHold);
