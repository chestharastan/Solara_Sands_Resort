/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { RefObject, useEffect, useRef } from 'react';
import manifest from '../../content/heroFilm.json';
import { createHeroFilm } from '../../film/heroFilm';
import { getDevice } from '../../lib/device';
import { sceneState, subscribeScene } from '../../lib/sceneStore';
import { P_FILM_END, filmFromProgress, gradeFromTod, samplePalette, toCss } from '../../lib/timeline';

/** `srcset` for one of the film's stills; the version keeps a rebuilt film from showing a cached still. */
const srcSet = (stills: Array<{ src: string; width: number }>) => stills.map((s) => `${s.src}?v=${manifest.version} ${s.width}w`).join(', ');
const FIRST = manifest.posters.first;
const LAST = manifest.posters.last;
/** The film covers the screen, so on tall screens it is drawn wider than the viewport. */
const SIZES = '(max-aspect-ratio: 16/9) 178vh, 100vw';
/** On screens narrower than the film, keep its point of interest in view. */
const FOCUS = { objectPosition: `${manifest.focusX * 100}% 50%` };

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * The fixed backdrop behind the scene zone. Bottom to top:
 *
 *   • a CSS gradient sky – only ever seen if the pictures cannot be fetched;
 *   • the film's first and last frames as stills. They show until the film has loaded, and they
 *     are the whole story for visitors who prefer reduced motion (one dissolves into the other);
 *   • the arrival film itself, scrubbed by scrolling (film/heroFilm.ts);
 *   • the time-of-day grade: a colour multiplied over the picture, warm at sunrise, blue at night.
 *
 * Everything that follows the scroll is written straight to the DOM from the scene store – no React
 * re-renders while scrolling.
 */
export default function SceneBackdrop({ zoneRef, onReady }: { zoneRef: RefObject<HTMLElement | null>; onReady: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lastRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const gradeRef = useRef<HTMLDivElement>(null);
  const shadeRef = useRef<HTMLDivElement>(null);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const paint = () => {
      const pal = samplePalette(sceneState.tod);
      el.style.setProperty('--sky-top', toCss(pal.zenith));
      el.style.setProperty('--sky-mid', toCss(pal.horizon));
      el.style.setProperty('--sky-bot', toCss(pal.seaShallow));

      const film = filmFromProgress(sceneState.progress);
      if (gradeRef.current) gradeRef.current.style.backgroundColor = toCss(gradeFromTod(sceneState.tod));
      // Under the film: the opening still gives way to the closing one half-way through.
      if (lastRef.current) lastRef.current.style.opacity = smooth(0.35, 0.65, film).toFixed(3);
      // The headline's shade (upright screens only, see CSS) leaves with the headline.
      if (shadeRef.current) shadeRef.current.style.opacity = (1 - smooth(0.08, 0.3, film)).toFixed(3);
      // Once the film has arrived, the final shot drifts slowly closer for the rest of the zone.
      const hold = Math.min(1, Math.max(0, (sceneState.progress - P_FILM_END) / (1 - P_FILM_END)));
      if (stageRef.current) stageRef.current.style.transform = `scale(${(1 + 0.05 * hold).toFixed(4)})`;
    };
    paint();
    return subscribeScene(paint);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    const video = videoRef.current;
    const zone = zoneRef.current;
    if (!container || !video || !zone) return;

    let disposed = false;
    const film = createHeroFilm({ video, container, profile: getDevice() });
    film.ready.then(() => {
      if (!disposed) readyRef.current();
    });

    // Off screen: take the whole layer out of compositing.
    const io = new IntersectionObserver(([entry]) => container.classList.toggle('is-hidden', !entry.isIntersecting));
    io.observe(zone);

    return () => {
      disposed = true;
      io.disconnect();
      film.dispose();
      container.classList.remove('is-hidden');
    };
  }, [zoneRef]);

  return (
    <div ref={containerRef} className="scene-backdrop" aria-hidden="true">
      <div className="sky-fallback" />
      <div ref={stageRef} className="film-stage">
        <img className="film-still" src={`${FIRST[FIRST.length - 1].src}?v=${manifest.version}`} srcSet={srcSet(FIRST)} sizes={SIZES} style={FOCUS} alt="" fetchPriority="high" decoding="async" />
        <img ref={lastRef} className="film-still" src={`${LAST[LAST.length - 1].src}?v=${manifest.version}`} srcSet={srcSet(LAST)} sizes={SIZES} style={{ ...FOCUS, opacity: 0 }} alt="" fetchPriority="low" decoding="async" />
        <video ref={videoRef} className="film-video" style={FOCUS} muted playsInline preload="auto" disablePictureInPicture disableRemotePlayback tabIndex={-1} />
      </div>
      <div ref={gradeRef} className="film-grade" />
      <div ref={shadeRef} className="hero-shade" />
    </div>
  );
}
