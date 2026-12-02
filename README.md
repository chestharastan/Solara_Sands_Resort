# Solara Sands Resort

A cinematic, scroll-driven resort website: a **film that you scrub by scrolling** – an aerial arrival at the resort, graded from sunrise to night – an **explorable 3D island**, parallax and zoom storytelling, a booking flow and a staff portal. It is built to feel smooth on a phone as well as a desktop, and it uses responsive, lazy-loaded photography (stand-ins today, easy to replace with the resort's own).

React 19 · TypeScript · Vite · Tailwind CSS v4 · WebGL · Three.js · Motion · Lenis

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
npm run build      # production build → dist/
npm run preview    # serve the production build
npm run lint       # type-check (tsc --noEmit)
npm run film -- clip.mp4   # rebuild the scroll film from a video (needs ffmpeg) – see "The scroll film"
```

Optional: set `GOOGLE_MAPS_PLATFORM_KEY` in `.env.local` to show a live Google map in the *Location* section. Without it a stylised SVG chart is shown instead – the public site never displays a setup screen.

## What's on the page

| # | Section | Idea (reference) |
|---|---|---|
| – | Preloader | A sun rises as the counter runs (Noomo-style curtain) |
| 01 | **Hero** | Opening shot of the scroll film at sunrise; headline "zooms" toward you as you leave |
| 01 | **Story** | Pinned manifesto – words light up as you scroll while the film flies in over the beach (Igloo / Beagle) |
| 02 | **A day at Solara** | Chaptered, pinned storytelling; scrolling moves the film, its time-of-day grade and the HUD clock (Persepolis) |
| – | Highlights ticker | A calm editorial ticker – one row, one direction, a little faster as you scroll |
| 03 | **Suites** | Sticky "deck" of project cards that bury each other (Noomo) |
| 04 | **Experiences** | Three columns at three parallax depths + amenity ticker (Simply Chocolate) |
| 05 | **Island explorer** | Drag-to-rotate 3D diorama with clickable hotspots (Bruno Simon) |
| 06 | Gallery | Filterable bento mosaic, zoom-in tiles, keyboard lightbox |
| 07 | Location | Chart / live map + attractions |
| 08 | Guest book | Ratings, swipeable reviews, add-a-review form |
| 09 | Reserve | Booking form with live price estimate |
| – | Staff portal | Edit suites, prices, gallery, amenities, hotel profile, inquiries (lazy-loaded; opened from the menu or footer) |

## Photography and video

The site ships with **stand-in photography** from Pexels (free for commercial use; sources in [`public/media/CREDITS.md`](public/media/CREDITS.md)). Swap in the resort's own photos before launch – nothing in the layout has to change.

* **Format:** every image exists twice, `name-640.webp` and `name-1280.webp`, in `public/media/`. `<MediaSlot/>` builds the `srcset` from the `-1280` path automatically, so phones download the small file (a full scroll is ~1.2 MB on a standard screen, only what you scroll to is fetched, and images fade in over a tinted background so nothing pops).
* **Static slots** (story, day chapters, experiences, island hotspots) are listed in [`src/content/media.ts`](src/content/media.ts). To replace one: export `my-photo-640.webp` + `my-photo-1280.webp` into `public/media/` and point `src` at `/media/my-photo-1280.webp`.
* **Data-driven slots** – suites and gallery tiles – are seeded in [`src/data.ts`](src/data.ts) and editable in the **Staff Portal** (paste an image URL).
* **Video:** set `kind: 'video'` and `src` to an MP4 (+ `poster`). Videos are muted, loop, only play while on screen, and show their poster under *prefers-reduced-motion*.
* **Empty or broken `src`** renders a *descriptive placeholder* (what to shoot, ratio, size, format) instead of a broken-image icon – useful for adding a new slot before its photo exists.
* **Share image:** add `<meta property="og:image" …>` in `index.html` (a comment marks the spot).

Recommended delivery for new photography: AVIF/WebP at 640 and 1280 px wide (2400 px if you want a larger lightbox); MP4 (H.264) + WebM, ≤ 6 MB, 8–12 s seamless loops.

## The scroll film

Hero, Story and Day chapters share one pinned "scene zone". Behind it sits a fixed canvas showing a short film – the aerial arrival at the resort – and **scrolling is the playhead**: scroll down and the camera flies in, scroll up and it flies back out.

```
src/lib/timeline.ts          ← the single source of truth: section heights, scroll → time-of-day, the grade
src/lib/sceneStore.ts        ← tiny store (scroll progress, tod) shared by DOM and canvas – no React re-renders
src/hooks/useSceneZone       ← page scroll → sceneState.progress
src/film/scrollFilm.ts       ← cut choice, frame loading, decoding ahead, scroll → frame, render loop
src/film/renderers.ts        ← painting: WebGL (motion-compensated) with a 2D canvas fallback (cross-fade)
src/content/scrollFilm.json  ← frame count, cut sizes and the motion atlas (written by the scripts below)
public/media/scroll-film/    ← the frames, in four cuts (below), and flow.png – the motion between them
scripts/upscale-frames.py → scripts/build-scroll-film.mjs → scripts/build-film-flow.py
```

* **It is an image sequence, not a `<video>`.** Seeking a video from a scroll handler stutters on phones and does not work at all on an iPhone in Low Power Mode. Stills painted to a canvas show the exact frame, instantly, in every browser.
* **Four cuts, one is chosen per screen:**

  | cut | size | format | used on |
  |---|---|---|---|
  | `wide` | 1280×720 | WebP | small or low-density landscape screens; data-saver; very weak devices; browsers without AVIF |
  | `wide-hd` | 2560×1440 | AVIF | laptops, desktops and tablets where the standard cut would be visibly stretched |
  | `tall` | 432×720 | WebP | upright phones (same fallbacks as `wide`) – a vertical crop, since a phone only sees a slice |
  | `tall-hd` | 864×1440 | AVIF | upright phones with a high-density screen |

* **Why 2560 px and not 4K.** The source clip is 1280×720; the HD cut is a 2× AI enlargement of it (see below), which is about as much real detail as there is to recover. A 4K sequence would be ~3× the download and decode work of the HD cut for no visible gain from this source – and that extra work is what makes scrubbing lag. With a genuinely higher-resolution clip, raise `HD_WIDTH` in the build script.
* **To use a different clip:**
  1. *(720p or 1080p clips only)* enlarge it first: `python3 scripts/upscale-frames.py clip.mp4 upscaled/ --end 222` (Real-ESRGAN on the CPU, ~8 s per frame; setup is in the script's header).
  2. `npm run film -- "upscaled/%03d.png" --focus=0.6` – or pass a video directly: `npm run film -- clip.mp4 --end=222 --focus=0.6`. The HD cuts are only made when the source is ≥ 1920 px wide.
  3. `python3 scripts/build-film-flow.py` – measures how the picture moves between frames (needs `pip install numpy opencv-python-headless`). Optional, but it is what makes scrubbing smooth: without `flow.png` the film cross-fades.

  `--start`/`--end` trim to one continuous shot (the current clip ends in a dissolve to another shot, so it stops at frame 222); `--focus` is the horizontal point of interest, used to crop the phone cuts. Requires `ffmpeg`. Commit the regenerated `public/media/scroll-film/` and `src/content/scrollFilm.json`.
* **Time of day is a grade.** The footage is daylight; it is multiplied by a colour that follows the clock – warm at sunrise, untouched at midday, copper at golden hour, blue at night. Edit `GRADE` in `timeline.ts` (all `#ffffff` shows the footage exactly as shot).
* **Motion between frames.** The clip is 223 frames spread over almost seven screens of scrolling, so one film frame is ~30 px of scroll – and between two frames things in the foreground move by up to 60 px on a large screen. Showing the nearest frame would judder, and cross-fading two frames gives a double image. So the film is *motion-compensated*: `flow.png` holds the measured movement of every part of the picture from each frame to the next (dense optical flow, a 128×72 field per pair, 1.8 MB in all), and a WebGL shader slides the two neighbouring frames along that movement until they meet at the playhead. The result is one sharp picture at any in-between position – in effect real intermediate frames, made on the GPU. Frames that have not downloaded yet are bridged the same way (up to 8 frames apart). When scrolling stops the picture settles on one real frame. Without WebGL (or with software WebGL) a 2D canvas cross-fades instead.
* **Scrolling itself.** Trackpads, Magic Mice and touch screens scroll natively, so the film is locked to the fingers with no added delay. Only the notched wheel of a classic mouse is eased (Lenis), because its steps would otherwise make the film jump.
* **Diagnosing a device.** Add `?film=debug` to the address for a live read-out: which cut and renderer are in use, the GPU, frames downloaded/decoded, and the frame rate while scrolling. `?film=sd` forces the standard cut, `?film=2d` the cross-fade renderer, `?film=webgl` WebGL even when it is software-rendered; combine them with commas.
* **Pacing:** the film runs first frame → last frame across the whole zone. Change `STORY_VH` / `CHAPTERS_VH` in `timeline.ts` to lengthen a section (the film slows down to match).
* **Loading is progressive.** Every 16th frame first, then every 8th, 4th, 2nd, and finally all of them, always nearest the current scroll position first. The page opens after one frame; the rest (see sizes printed by `npm run film`) arrives in the background at low priority and only while the zone is on screen. `vercel.json` gives the frames a one-year cache lifetime – their URLs carry a version that changes whenever the film is rebuilt – so a return visit loads them from disk.

## The island explorer (3D)

```
src/three/islandScene.ts ← the draggable diorama: renderer, lights, orbit, hotspots
src/three/kit.ts         ← procedural island, villa, palms (instanced), boat, lagoon
src/three/shaders.ts     ← lagoon, pool, particle and water shaders
src/three/governor.ts    ← adaptive quality (see below)
```

* The diorama is ~20 draw calls: geometry is merged per material and palms are one `InstancedMesh`.
* It is procedural and stylised (no model files). To use real 3D assets later, load a GLB with `GLTFLoader` and add it to the island group instead of calling `buildVilla()` / `buildPalms()` in `kit.ts`.

## Performance model

* **Tiers** (`src/lib/device.ts`): `low` (reduced-motion, data-saver, weak hardware), `mid` (most phones/laptops), `high` (capable desktops). They set the island explorer's pixel-ratio cap, particle count, shadows and MSAA. The tier is also exposed as `<html data-tier>` so CSS can drop backdrop-blur and film grain.
* **The scroll film scales down by itself**: the HD cut is only used where the standard one would look stretched, and never on data-saver or very weak hardware; data-saver or a 2G/3G connection loads every 8th frame, very weak hardware every 4th. Its canvas is the size of one frame (the compositor scales it up) and it repaints only when the picture changes.
* **HD has to earn its place.** If the browser cannot show AVIF, if HD frames take too long to decode, or if the page cannot hold 20 fps while the HD film is scrubbed, the film switches to the standard cut for the rest of the tab's session.
* **The film never decodes an image on the main thread while you scroll.** The frames around the playhead are decoded ahead of time (every 2nd, 3rd … frame when scrolling fast), uploaded to the GPU, and the renderer paints from whatever is ready; only about a dozen frames are held decoded at once.
* **No backdrop blur over the film.** Frosted-glass cards have to be re-blurred for every frame of whatever moves behind them, so cards over the film use a solid tint instead; the nav bar has no backing strip at all.
* **Pixel ratio** of the island explorer is capped by *both* the tier and the real `devicePixelRatio`.
* **Adaptive governor** (`src/three/governor.ts`, island explorer): measures real frame times; if slow it lowers the pixel ratio first, then sheds shadows/particles; if fast it slowly recovers.
* **Nothing renders off-screen**: the film stops painting (and stops fetching frames) when the scene zone leaves the viewport; the island loop stops when it does; both stop when the tab is hidden.
* **No idle wake-ups**: the smooth-scroll loop (mouse wheels only) runs only while scrolling/interacting.
* **Code-splitting**: Three.js is a separate chunk that is only fetched when the island explorer is near the viewport; the Staff Portal and Google Maps are lazy too.
* **Scroll-linked effects write to the DOM directly** (Motion values / refs) – scrolling does not re-render React.
* Fonts are self-hosted (no render-blocking Google Fonts request).

## Resilience & accessibility

* **Film frames slow or unreachable** → a CSS gradient sky that follows the same time-of-day palette shows until (or instead of) the first frame; the page never waits more than a few seconds for it.
* **No WebGL / GPU blocked / context creation fails** → the island explorer becomes a card list. The film does not need WebGL.
* **`prefers-reduced-motion`** → no smooth scrolling, parallax, marquee or intro animation; the film becomes 15 stills instead of a continuously moving camera.
* Keyboard: skip link, focus-visible rings, menu/lightbox with Esc + focus handling, buried suite cards are `inert`, the island has an accessible hotspot list.
* Corrupted or wrongly-shaped `localStorage` falls back to defaults instead of crashing.

## Browser support

Current Chrome, Edge, Safari 16+, Firefox. WebGL2 (or WebGL1) is required for the island explorer only; everything degrades gracefully without it.

## Notes

* Data (suites, gallery, reviews, inquiries) is persisted in the browser's `localStorage` – there is no backend. Swap the internals of `src/hooks/useResortData.ts` for API calls when one exists.
* The live-map coordinates and attractions in `src/data.ts` are still the original Carmel-by-the-Sea sample data, whereas the resort address is Sen Sok, Phnom Penh. Update `HOTEL_LOCATION` and `NEARBY_ATTRACTIONS` for the real surroundings.
