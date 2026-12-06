/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { motion, useScroll, useTransform } from 'motion/react';
import { ArrowDown, ArrowUpRight } from 'lucide-react';
import type { Hotel } from '../../types';
import { HERO_VH } from '../../lib/timeline';
import { motionScale } from '../../hooks/useParallax';
import { SplitReveal } from '../ui/Reveal';
import ClockReadout from '../scene/ClockReadout';

/**
 * Hero – pinned while the arrival film plays behind it. The section is HERO_VH screens tall but its
 * content is `sticky`: the page stays put, and scrolling runs the film from the open sea to the
 * pool (see lib/timeline.ts). The headline "zooms" towards the viewer and clears away early so the
 * film has the screen to itself; a thin line along the foot shows how far through it you are.
 */
export default function Hero({ hotel, loaded, onReserve, onExplore }: { hotel: Hotel; loaded: boolean; onReserve: () => void; onExplore: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const k = motionScale();
  // 0 → 1 across the pinned stretch, i.e. across the film.
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end end'] });
  // (Each range runs all the way to 1: where the browser drives these from the scroll position
  // itself, a range that stops early is completed with the element's resting value – the headline
  // would fade back in.)
  const scale = useTransform(scrollYProgress, [0, 0.3, 1], [1, 1 + 0.2 * k, 1 + 0.2 * k]);
  const opacity = useTransform(scrollYProgress, [0, 0.08, 0.3, 1], [1, 1, 0, 0]);
  const y = useTransform(scrollYProgress, [0, 0.3, 1], [0, 60 * k, 60 * k]);
  // Faded-out buttons must not catch clicks meant for nothing.
  const pointerEvents = useTransform(opacity, (o) => (o > 0.15 ? 'auto' : 'none'));

  // "Solara Sands Resort" → big "Solara Sands" + serif "Resort"
  const m = hotel.name.match(/^(.*?)\s+(resort|hotel|villas?|lodge)$/i);
  const title = m ? m[1] : hotel.name;
  const suffix = m ? m[2] : '';
  const place = hotel.address.split(',').slice(0, 2).join(' · ');

  return (
    <section id="home" ref={ref} className="relative" style={{ height: `${HERO_VH * 100}svh` }} aria-label="Welcome">
      <div className="sticky top-0 h-[100svh] [overflow:clip]">
      <motion.div style={{ opacity, y, pointerEvents }} className="absolute inset-0 flex flex-col px-[var(--gutter)] pb-5 pt-24 md:pb-7 md:pt-28">
        {/* HUD row – sits in the sky */}
        <motion.div
          className="flex items-start justify-between gap-6 [text-shadow:0_1px_12px_rgba(7,12,17,0.5)]"
          initial={{ opacity: 0 }}
          animate={{ opacity: loaded ? 1 : 0 }}
          transition={{ delay: 0.6, duration: 1 }}
        >
          <p className="eyebrow min-w-0 truncate !text-sand">{suffix && <span className="max-sm:hidden">{suffix} — </span>}{place}</p>
          <ClockReadout className="eyebrow flex shrink-0 items-center gap-3 !text-sand" timeClass="!text-sand" phaseClass="!text-sun" />
        </motion.div>

        {/* Everything else lives in the lower "sea" band so the resort stays clear. */}
        <motion.div style={{ scale }} className="mt-auto origin-bottom-left will-change-transform">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
            <SplitReveal
              as="h1"
              when={loaded}
              delay={0.15}
              text={title}
              className="display hero-title text-sand"
            />

            <motion.div
              className="flex flex-col gap-5 lg:shrink-0 lg:items-end lg:pb-[0.9vw] lg:text-right"
              initial={{ opacity: 0, y: 30 }}
              animate={{ opacity: loaded ? 1 : 0, y: loaded ? 0 : 30 }}
              transition={{ delay: 0.9, duration: 1.1, ease: [0.16, 1, 0.3, 1] }}
            >
              <p className="serif-i max-w-[28ch] text-[clamp(1.2rem,1.7vw,1.7rem)] leading-[1.1] text-sand [text-shadow:0_1px_18px_rgba(7,12,17,0.55)]">{hotel.tagline}</p>
              <div className="flex flex-wrap gap-2.5 lg:flex-nowrap lg:justify-end">
                <button onClick={onReserve} className="btn">
                  Reserve a stay
                  <span className="btn-arrow"><ArrowUpRight className="h-3.5 w-3.5" /></span>
                </button>
                <button onClick={onExplore} className="btn btn--ghost">
                  <span className="sm:hidden">Explore</span>
                  <span className="max-sm:hidden">Explore the island</span>
                </button>
              </div>
            </motion.div>
          </div>
        </motion.div>

        {/* Footer row */}
        <motion.div
          className="mt-4 flex items-end justify-between"
          initial={{ opacity: 0 }}
          animate={{ opacity: loaded ? 1 : 0 }}
          transition={{ delay: 1.3, duration: 1 }}
        >
          <span className="eyebrow flex items-center gap-3 !text-sand/85">
            <span className="scroll-cue" aria-hidden /> Scroll to travel through the day
          </span>
          <span className="eyebrow hidden items-center gap-2 !text-sand/85 sm:flex"><ArrowDown className="h-3.5 w-3.5" aria-hidden /> 01 / 09</span>
        </motion.div>
      </motion.div>

      {/* How far through the film: a line along the foot */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px] bg-sand/15">
        <motion.div style={{ scaleX: scrollYProgress }} className="h-full origin-left bg-sun" />
      </div>
      </div>
    </section>
  );
}
