#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Measure how the picture moves between consecutive frames of the scroll film.

The film has far fewer frames than the scroll has pixels: from one frame to the next, things in
the foreground jump by tens of pixels. Showing the nearest frame makes that a judder, and
cross-fading two frames makes it a double image. So the player (src/film/renderers.ts) *warps* the
two frames either side of the playhead towards each other, which needs to know, for every point
of the picture, where it moves to in the next frame. This script works that out (dense optical
flow) and stores it compactly:

    python3 scripts/build-film-flow.py        # after `npm run film`

    pip install numpy opencv-python-headless  (once)

It reads the standard wide cut from public/media/scroll-film/wide/, and writes

    public/media/scroll-film/flow.png   one small tile per pair of frames; red = movement along x,
                                        green = along y (128 = none), with a 1 px border around
                                        each tile so neighbouring tiles never bleed into one another
    src/content/scrollFilm.json         gains a "flow" entry describing the atlas

A low-resolution field is enough: motion is smooth except at the edges of things, and predicting a
real frame from its two neighbours scores the same with a field this small as with one value per pixel.
Without flow.png the player simply cross-fades, so this step is optional but worth it.
"""
import json
import os

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MANIFEST = os.path.join(ROOT, 'src', 'content', 'scrollFilm.json')
OUT = os.path.join(ROOT, 'public', 'media', 'scroll-film', 'flow.png')

TILE_W, TILE_H = 128, 72  # resolution of one flow field
PAD = 1  # replicated border around each tile
COLS = 16  # tiles per row of the atlas


def main():
    with open(MANIFEST) as f:
        manifest = json.load(f)
    wide = manifest['cuts']['wide']
    count, digits = manifest['count'], manifest['digits']
    src = os.path.join(ROOT, 'public', wide['dir'].lstrip('/'))

    def gray(i):
        image = cv2.imread(os.path.join(src, f'{i:0{digits}d}.{wide["ext"]}'))
        if image is None:
            raise SystemExit(f'Cannot read frame {i} from {src}')
        return cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)

    # 1. Flow from every frame to the next, as fractions of the frame's width and height.
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    fields = []
    prev = gray(0)
    for i in range(1, count):
        cur = gray(i)
        flow = dis.calc(prev, cur, None)
        small = cv2.resize(flow, (TILE_W, TILE_H), interpolation=cv2.INTER_AREA)
        small[..., 0] /= prev.shape[1]
        small[..., 1] /= prev.shape[0]
        fields.append(small)
        prev = cur
        if i % 40 == 0:
            print(f'  {i}/{count - 1}', flush=True)
    fields = np.stack(fields)  # pairs x TILE_H x TILE_W x 2

    # 2. One range for the whole film (a few stray vectors are clipped), 8 bits per axis.
    limit = [float(np.percentile(np.abs(fields[..., k]), 99.95)) for k in (0, 1)]
    quantised = np.empty(fields.shape, np.uint8)
    for k in (0, 1):
        quantised[..., k] = np.round(np.clip(fields[..., k] / limit[k], -1, 1) * 127) + 128

    # 3. The atlas.
    cell_w, cell_h = TILE_W + 2 * PAD, TILE_H + 2 * PAD
    rows = -(-len(fields) // COLS)
    atlas = np.full((rows * cell_h, COLS * cell_w, 3), 128, np.uint8)
    for n, tile in enumerate(quantised):
        padded = np.pad(tile, ((PAD, PAD), (PAD, PAD), (0, 0)), mode='edge')
        y, x = (n // COLS) * cell_h, (n % COLS) * cell_w
        atlas[y : y + cell_h, x : x + cell_w, 2] = padded[..., 0]  # OpenCV is BGR: red = x
        atlas[y : y + cell_h, x : x + cell_w, 1] = padded[..., 1]  # green = y
    cv2.imwrite(OUT, atlas, [cv2.IMWRITE_PNG_COMPRESSION, 9])

    manifest['flow'] = {
        'src': '/media/scroll-film/flow.png',
        'width': atlas.shape[1],
        'height': atlas.shape[0],
        'cols': COLS,
        'tile': [TILE_W, TILE_H],
        'pad': PAD,
        # Largest movement stored, as a fraction of the full frame's width / height.
        'max': [round(v, 6) for v in limit],
    }
    with open(MANIFEST, 'w') as f:
        f.write(json.dumps(manifest, indent=2) + '\n')
    print(f'{len(fields)} flow fields -> {OUT} ({os.path.getsize(OUT) / 1e3:.0f} kB), '
          f'largest movement {limit[0] * 100:.1f}% of the width, {limit[1] * 100:.1f}% of the height')


if __name__ == '__main__':
    main()
