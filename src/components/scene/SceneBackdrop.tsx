/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { RefObject, useEffect, useRef } from 'react';
import { createScrollFilm } from '../../film/scrollFilm';
import { getDevice } from '../../lib/device';
import { sceneState, subscribeScene } from '../../lib/sceneStore';
import { P_HERO_END, samplePalette, toCss } from '../../lib/timeline';

/**
 * Mounts the fixed film canvas behind the scene zone (see film/scrollFilm.ts –
 * scrolling scrubs the arrival film).
 *
 * A CSS gradient "sky" is always rendered underneath. It is what visitors see
 * until the first frame has loaded, and the permanent fallback if the frames
 * cannot be fetched. It follows the same time-of-day palette.
 */
export default function SceneBackdrop({ zoneRef, onReady }: { zoneRef: RefObject<HTMLElement | null>; onReady: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const shadeRef = useRef<HTMLDivElement>(null);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;

  // CSS fallback sky follows the time of day (cheap: only runs when scroll/intro changes it).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const paint = () => {
      const pal = samplePalette(sceneState.tod);
      el.style.setProperty('--sky-top', toCss(pal.zenith));
      el.style.setProperty('--sky-mid', toCss(pal.horizon));
      el.style.setProperty('--sky-bot', toCss(pal.seaShallow));
      // The headline's shade (upright screens only, see CSS) leaves with the hero.
      if (shadeRef.current) shadeRef.current.style.opacity = Math.max(0, 1 - sceneState.progress / (P_HERO_END * 0.85)).toFixed(3);
    };
    paint();
    return subscribeScene(paint);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    const zone = zoneRef.current;
    if (!container || !zone) return;

    let disposed = false;
    const film = createScrollFilm({ container, zone, profile: getDevice() });
    film.ready.then(() => {
      if (!disposed) readyRef.current();
    });

    return () => {
      disposed = true;
      film.dispose();
    };
  }, [zoneRef]);

  return (
    <div ref={containerRef} className="scene-backdrop" aria-hidden="true">
      <div className="sky-fallback" />
      <div ref={shadeRef} className="hero-shade" />
    </div>
  );
}
