/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import Lenis from 'lenis';
import { getDevice } from './device';

/**
 * Smooth scrolling (Lenis) + a few helpers so the rest of the app never touches
 * `window.scrollTo` directly (which would fight the smoothing).
 *
 * Lenis only eases the *stepped* wheel of a classic mouse, whose notches would otherwise make the
 * page (and the film behind it) jump. Trackpads, Magic Mice and touch screens already scroll in
 * fine, continuous steps with their own momentum; easing those a second time only makes the page
 * trail behind the fingers, so they stay native. It is skipped entirely when the visitor prefers
 * reduced motion.
 */

let lenis: Lenis | null = null;
let wake: () => void = () => {};

/**
 * Does this wheel event come from a device that scrolls in fine, continuous steps (trackpad, Magic
 * Mouse, precision touchpad) rather than a notched mouse wheel? Browsers do not say, but a notched
 * wheel reports whole lines, or `wheelDelta` in multiples of 120; continuous devices report pixels.
 */
let lastFineAt = 0;
function isFineScroll(event: WheelEvent): boolean {
  const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  const notched = event.deltaMode !== 0 || (legacy !== undefined && legacy !== 0 && Math.abs(legacy) % 120 === 0);
  // A continuous gesture can momentarily look like a notch (a delta that happens to be 120): stick
  // with what the last quarter of a second said.
  if (!notched || event.timeStamp - lastFineAt < 250) {
    lastFineAt = event.timeStamp;
    return true;
  }
  return false;
}

/**
 * Lenis normally runs its own requestAnimationFrame loop forever (~60 wake-ups/s even when nothing moves,
 * which costs battery). We drive it ourselves instead: the loop starts on any scroll-ish input and stops
 * ~0.9s after the page has settled.
 */
export function initSmoothScroll(): () => void {
  if (getDevice().reducedMotion) return () => {};
  const instance = new Lenis({
    autoRaf: false,
    lerp: 0.1,
    wheelMultiplier: 0.95,
    // Touch stays native (default); nested scrollers opt out with data-lenis-prevent.
    virtualScroll: ({ event }) => {
      if (event.type !== 'wheel' || !isFineScroll(event as WheelEvent)) return true;
      // Leave this one to the browser. If Lenis was still gliding (a jump link, an earlier mouse
      // wheel), stop that first so the two do not fight over the scroll position.
      if (instance.isScrolling === 'smooth' && !instance.isStopped) instance.scrollTo(instance.actualScroll, { immediate: true, force: true });
      return false;
    },
  });
  lenis = instance;

  let raf = 0;
  let running = false;
  let lastWake = 0;
  const loop = (t: number) => {
    instance.raf(t);
    if (instance.isScrolling || performance.now() - lastWake < 900) raf = requestAnimationFrame(loop);
    else running = false;
  };
  wake = () => {
    lastWake = performance.now();
    if (!running) {
      running = true;
      raf = requestAnimationFrame(loop);
    }
  };

  const events = ['wheel', 'touchstart', 'touchmove', 'keydown', 'pointerdown', 'scroll', 'resize'] as const;
  events.forEach((e) => window.addEventListener(e, wake, { passive: true }));
  wake();

  return () => {
    events.forEach((e) => window.removeEventListener(e, wake));
    cancelAnimationFrame(raf);
    running = false;
    instance.destroy();
    lenis = null;
    wake = () => {};
  };
}

const easeOutExpo = (t: number) => (t === 1 ? 1 : 1 - Math.pow(2, -10 * t));

/**
 * Scroll to a section by id. Lenis computes the destination once, but layout can still shift while we
 * travel (lazily mounted sections, late media). So when the glide ends we check we really arrived and,
 * if not, re-aim (twice at most).
 */
export function scrollToId(id: string, offset = 0, attempt = 0) {
  const el = document.getElementById(id);
  if (!el) return;
  if (lenis) {
    lenis.scrollTo(el, {
      offset,
      duration: 1.8,
      easing: easeOutExpo,
      force: true,
      onComplete: () => {
        if (attempt < 2 && Math.abs(el.getBoundingClientRect().top + offset) > 24) scrollToId(id, offset, attempt + 1);
      },
    });
    wake();
  } else {
    el.scrollIntoView({ behavior: getDevice().reducedMotion ? 'auto' : 'smooth', block: 'start' });
  }
}

export function scrollToY(y: number) {
  if (lenis) {
    lenis.scrollTo(y, { duration: 1.8, easing: easeOutExpo, force: true });
    wake();
  }
  else window.scrollTo({ top: y, behavior: getDevice().reducedMotion ? 'auto' : 'smooth' });
}

export function scrollToTop() {
  if (lenis) {
    lenis.scrollTo(0, { duration: 1.6, easing: easeOutExpo, force: true });
    wake();
  }
  else window.scrollTo({ top: 0, behavior: getDevice().reducedMotion ? 'auto' : 'smooth' });
}

/** Freeze/unfreeze page scrolling (menu overlay, lightbox, preloader). */
export function lockScroll(locked: boolean) {
  if (lenis) {
    if (locked) lenis.stop();
    else lenis.start();
    wake();
  }
  document.documentElement.style.overflow = locked ? 'hidden' : '';
}
