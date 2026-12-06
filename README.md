# Solara Sands Resort

A cinematic, scroll-driven resort website: an **arrival film that you scrub by scrolling**, a day told from sunrise to night over its final shot, an **explorable 3D island**, parallax and zoom storytelling, a booking flow and a staff portal. It is built to feel smooth on a phone as well as a desktop, and it uses responsive, lazy-loaded photography (stand-ins today, easy to replace with the resort's own).

React 19 · TypeScript · Vite · Tailwind CSS v4 · Three.js · Motion · Lenis

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
npm run build      # production build → dist/
npm run preview    # serve the production build
npm run lint       # type-check (tsc --noEmit)
npm run film -- clip.mp4   # rebuild the arrival film from a video (needs ffmpeg) – see "The arrival film"
```

Optional: set `GOOGLE_MAPS_PLATFORM_KEY` in `.env.local` to show a live Google map in the *Location* section. Without it a stylised SVG chart is shown instead – the public site never displays a setup screen.

## What's on the page

| # | Section | Idea (reference) |
|---|---|---|
| – | Preloader | A sun rises as the counter runs (Noomo-style curtain) |
| 01 | **Hero** | Pinned while the arrival film plays as you scroll – from the open sea to the pool; headline "zooms" toward you and clears away |
| 01 | **Story** | Pinned manifesto over the film's final shot – words light up as you scroll (Igloo / Beagle) |
| 02 | **A day at Solara** | Chaptered, pinned storytelling; scrolling moves the time-of-day grade of the picture and the HUD clock (Persepolis) |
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

## The arrival film

The hero is pinned for about a screen and a half of scrolling, and while it is, **scrolling is the playhead** of a short film – the aerial arrival at the resort. Scroll down and the camera flies in from the sea to the pool; scroll up and it flies back out. The Story and Day chapters then scroll over the film's final shot, which is tinted by the time of day.

```
src/lib/timeline.ts          ← the single source of truth: section heights, how long the film is pinned,
                               scroll → film position, scroll → time of day, the grade
src/lib/sceneStore.ts        ← tiny store (scroll progress, tod) shared by everything – no React re-renders
src/hooks/useSceneZone       ← page scroll → sceneState.progress
src/film/heroFilm.ts         ← the film: picks a size, loads it into memory, seeks the <video> to the scroll
src/components/scene/SceneBackdrop.tsx ← the fixed backdrop: stills, the film, the grade
src/content/heroFilm.json    ← what exists (written by `npm run film`)
public/media/film/           ← arrival-720/1080/1440.mp4 and the first/last frames as stills
scripts/upscale-frames.py → scripts/build-hero-film.mjs
```

* **It is a real `<video>` that is never played** – scrolling sets its `currentTime`. The browser's video decoder does the work (on the GPU), which is why it is smooth.
* **Why it feels like video and not a slideshow:** the whole 9-second film plays in ~1,500 px of scrolling (`FILM_VH` in `timeline.ts`; shorter on phones), so every small movement of the page moves several frames. Stretch the same film over many screens and each frame becomes a visible step.
* **Encoded for seeking, not playback:** a keyframe every 8 frames and no B-frames, so showing any frame costs at most 8 frames of decoding. The whole file is downloaded into memory before use, so a seek never waits on the network, and seeks are issued one at a time – when one lands, the film goes straight to wherever the scroll is by then.
* **Three sizes** (720p ≈ 4 MB, 1080p ≈ 7 MB, 1440p ≈ 11 MB). A screen downloads only the one it needs: 1440p on large high-density screens, 1080p on most laptops and on phones, 720p on small screens and on data-saver or 2G/3G connections.
* **Stills underneath.** The film's first and last frames are also shipped as images. They show until the film has loaded, they are all there is if the film cannot be fetched, and for `prefers-reduced-motion` they replace the film entirely (one dissolves into the other; the film is never downloaded).
* **Time of day is a grade.** A colour laid over the picture and multiplied with it follows the clock – warm at sunrise, untouched at midday, copper at golden hour, blue at night. Edit `GRADE` in `timeline.ts` (all `#ffffff` shows the footage exactly as shot).
* **Smooth scrolling** (Lenis) eases wheel and trackpad input, so the page – and the film with it – glides to where you scrolled instead of jumping there.
* **To use a different clip:**
  1. *(720p or 1080p clips only)* enlarge it first: `python3 scripts/upscale-frames.py clip.mp4 upscaled/ --end 222` (Real-ESRGAN on the CPU, ~8 s per frame; setup is in the script's header). The current film is a 2× enlargement of a 1280×720 clip.
  2. `npm run film -- "upscaled/%03d.png" --focus=0.6` – or pass a video directly: `npm run film -- clip.mp4 --end=222 --focus=0.6`.

  `--start`/`--end` trim to one continuous shot (the current clip ends in a dissolve to another shot, so it stops at frame 222); `--focus` is the horizontal point of interest, kept in view on screens narrower than the film. Requires `ffmpeg`. Commit the regenerated `public/media/film/` and `src/content/heroFilm.json`. `vercel.json` gives the files a one-year cache lifetime – their addresses carry a version that changes whenever the film is rebuilt.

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
* **The film costs the page almost nothing**: the browser's video decoder shows the frames; script only sets the position. Small or data-saving devices get a smaller file.
* **No backdrop blur over the film.** Frosted-glass cards have to be re-blurred for every frame of whatever moves behind them, so cards over the film use a solid tint instead; the nav bar has no backing strip at all.
* **Pixel ratio** of the island explorer is capped by *both* the tier and the real `devicePixelRatio`.
* **Adaptive governor** (`src/three/governor.ts`, island explorer): measures real frame times; if slow it lowers the pixel ratio first, then sheds shadows/particles; if fast it slowly recovers.
* **Nothing renders off-screen**: the film backdrop is taken out of compositing when the scene zone leaves the viewport; the island loop stops when it does, and when the tab is hidden.
* **No idle wake-ups**: the smooth-scroll loop runs only while scrolling/interacting.
* **Code-splitting**: Three.js is a separate chunk that is only fetched when the island explorer is near the viewport; the Staff Portal and Google Maps are lazy too.
* **Scroll-linked effects write to the DOM directly** (Motion values / refs) – scrolling does not re-render React.
* Fonts are self-hosted (no render-blocking Google Fonts request).

## Resilience & accessibility

* **Film slow or unreachable** → its first and last frames show as stills instead; the page never waits more than a few seconds for the film. If even the stills cannot load, a CSS gradient sky in the same time-of-day palette is underneath.
* **No WebGL / GPU blocked / context creation fails** → the island explorer becomes a card list. The film does not need WebGL.
* **`prefers-reduced-motion`** → no smooth scrolling, parallax, marquee or intro animation; the film is replaced by two stills that dissolve into each other.
* Keyboard: skip link, focus-visible rings, menu/lightbox with Esc + focus handling, buried suite cards are `inert`, the island has an accessible hotspot list.
* Corrupted or wrongly-shaped `localStorage` falls back to defaults instead of crashing.

## Browser support

Current Chrome, Edge, Safari 16+, Firefox. WebGL2 (or WebGL1) is required for the island explorer only; everything degrades gracefully without it.

## Notes

* Data (suites, gallery, reviews, inquiries) is persisted in the browser's `localStorage` – there is no backend. Swap the internals of `src/hooks/useResortData.ts` for API calls when one exists.
* The live-map coordinates and attractions in `src/data.ts` are still the original Carmel-by-the-Sea sample data, whereas the resort address is Sen Sok, Phnom Penh. Update `HOTEL_LOCATION` and `NEARBY_ATTRACTIONS` for the real surroundings.
