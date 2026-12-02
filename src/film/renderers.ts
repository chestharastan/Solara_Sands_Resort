/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Painting the scroll film.
 *
 * The film has far fewer frames than the scroll has pixels: between one frame and the next,
 * things in the foreground move by tens of pixels. So the picture at a position *between* two
 * frames has to be made up, and how that is done decides whether scrubbing looks smooth:
 *
 *   • WebGL renderer – MOTION-COMPENSATED. `flow.png` (scripts/build-film-flow.py) says, for every
 *     point of every frame, where it moves to in the next one. The shader slides frame A forwards
 *     and frame B backwards along that motion until they meet at the playhead, then mixes them. The
 *     result is a single, sharp picture at any in-between position – real intermediate frames, made
 *     on the GPU for free – instead of two pictures laid over each other. It also bridges frames
 *     that are still downloading, by chaining the motion of up to MAX_CHAIN steps.
 *   • 2D renderer – a plain CROSS-FADE of the two frames. The fallback when WebGL is missing, would
 *     run in software, or loses its context for good.
 *
 * Both apply the time-of-day grade (a multiply) in the same pass. A renderer owns the pixels of the
 * frames it is given; scrollFilm.ts decides which frames those are.
 */

export type FrameSource = ImageBitmap | HTMLImageElement;
/** x, y, width, height as fractions of the full film frame. */
export type Rect = [number, number, number, number];
/** A multiply colour, 0‥1 per channel. */
export type Grade = [number, number, number];

/** Where the motion fields live (see scripts/build-film-flow.py). */
export interface FlowAtlas {
  src: string;
  width: number;
  height: number;
  cols: number;
  tile: number[];
  pad: number;
  /** Largest stored movement as a fraction of the full frame's width / height. */
  max: number[];
}

export interface FilmRenderer {
  readonly kind: 'webgl' | '2d';
  readonly canvas: HTMLCanvasElement;
  /** Largest frame (in pixels, either side) this renderer can take. */
  readonly maxSize: number;
  /** Human-readable note for the debug overlay (GPU name, whether motion fields are in use). */
  describe(): string;
  /** Get ready for frames of this size – a new cut. Frames stored before must be released first. */
  resize(width: number, height: number, crop: Rect): void;
  /** Takes over a decoded frame (and closes it when done). Null if it cannot be stored right now. */
  store(source: FrameSource): unknown;
  release(frame: unknown): void;
  /**
   * Paints frame `a` – or, given `b`, the picture `mix` (0‥1) of the way from `a` to `b`.
   * `from` is the film index of `a` and `gap` how many frames later `b` is, which is what the
   * motion-compensated renderer needs to find the motion between them.
   */
  draw(a: unknown, b: unknown | null, mix: number, from: number, gap: number, grade: Grade): void;
  dispose(): void;
}

export interface RendererOptions {
  className: string;
  flow?: FlowAtlas;
  /** 'webgl' insists on WebGL even if it is software-rendered; '2d' skips WebGL. For diagnosis. */
  force?: 'webgl' | '2d';
  /** The GPU context was lost and has come back: every stored frame is gone. */
  onReset(): void;
  /** Something that affects the picture finished loading – repaint. */
  onChange(): void;
}

/** Frames this far apart can still be bridged by chaining their motion; further apart, cross-fade. */
export const MAX_CHAIN = 8;

const newCanvas = (className: string) => {
  const canvas = document.createElement('canvas');
  canvas.className = className;
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
};

export function createRenderer(options: RendererOptions): FilmRenderer | null {
  return (options.force !== '2d' && createWebglRenderer(options)) || create2dRenderer(options);
}

/* ---------------------------------------------------------------------------------------------
 *  2D canvas: cross-fade
 * ------------------------------------------------------------------------------------------- */

function create2dRenderer({ className }: RendererOptions): FilmRenderer | null {
  const canvas = newCanvas(className);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  return {
    kind: '2d',
    canvas,
    maxSize: 4096,
    describe: () => 'canvas 2D (cross-fade)',
    resize(width, height) {
      canvas.width = width;
      canvas.height = height;
    },
    store: (source) => source,
    release(frame) {
      if (typeof ImageBitmap !== 'undefined' && frame instanceof ImageBitmap) frame.close();
    },
    draw(a, b, mix, _from, _gap, grade) {
      const { width, height } = canvas;
      ctx.globalAlpha = 1;
      ctx.drawImage(a as CanvasImageSource, 0, 0, width, height);
      if (b) {
        ctx.globalAlpha = mix;
        ctx.drawImage(b as CanvasImageSource, 0, 0, width, height);
        ctx.globalAlpha = 1;
      }
      if (grade[0] < 1 || grade[1] < 1 || grade[2] < 1) {
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = `rgb(${Math.round(grade[0] * 255)} ${Math.round(grade[1] * 255)} ${Math.round(grade[2] * 255)})`;
        ctx.fillRect(0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
      }
    },
    dispose() {
      canvas.remove();
    },
  };
}

/* ---------------------------------------------------------------------------------------------
 *  WebGL: motion-compensated interpolation
 * ------------------------------------------------------------------------------------------- */

const VERTEX = /* glsl */ `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); // origin top-left, like the images
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

const FRAGMENT = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uA;      // the frame behind the playhead
  uniform sampler2D uB;      // the frame ahead of it
  uniform sampler2D uFlow;   // atlas of motion fields, one tile per pair of consecutive frames
  uniform float uMix;        // 0 = exactly at A, 1 = exactly at B
  uniform float uFrom;       // film index of A (= index of the field from A to the next frame)
  uniform float uGap;        // how many frames later B is; 0 = no motion data, cross-fade
  uniform float uCols;       // tiles per atlas row
  uniform vec2 uCell;        // size of a tile including its border, in atlas uv
  uniform vec2 uInset;       // the border, in atlas uv
  uniform vec2 uTile;        // size of a tile without its border, in atlas uv
  uniform vec4 uCrop;        // this cut's rectangle inside the full frame the motion was measured on
  uniform vec2 uGain;        // stored value → movement in this cut's uv
  uniform vec3 uGrade;

  // Movement of the point at uv between frame index and the one after it.
  vec2 field(float index, vec2 uv) {
    float row = floor((index + 0.5) / uCols);
    vec2 cell = vec2(index - row * uCols, row);
    vec2 inFull = uCrop.xy + clamp(uv, 0.0, 1.0) * uCrop.zw;
    vec2 f = texture2D(uFlow, cell * uCell + uInset + inFull * uTile).rg;
    return (f * 255.0 - 128.0) / 127.0 * uGain;
  }

  // Movement of the point at uv (in frame A) by the time of frame B: one field after another.
  vec2 travel(vec2 uv) {
    vec2 sum = vec2(0.0);
    for (int k = 0; k < ${MAX_CHAIN}; k++) {
      if (float(k) >= uGap) break;
      sum += field(uFrom + float(k), uv + sum);
    }
    return sum;
  }

  void main() {
    vec3 color;
    if (uGap > 0.5) {
      // Read the motion where this pixel came from, then pull A forwards and B backwards along it.
      vec2 move = travel(vUv - uMix * travel(vUv));
      vec3 a = texture2D(uA, vUv - uMix * move).rgb;
      vec3 b = texture2D(uB, vUv + (1.0 - uMix) * move).rgb;
      color = mix(a, b, uMix);
    } else {
      color = mix(texture2D(uA, vUv).rgb, texture2D(uB, vUv).rgb, uMix);
    }
    gl_FragColor = vec4(color * uGrade, 1.0);
  }
`;

function createWebglRenderer({ className, flow, force, onReset, onChange }: RendererOptions): FilmRenderer | null {
  const canvas = newCanvas(className);
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    // Software WebGL would run the warp on the CPU – slower than a 2D cross-fade. Decline it.
    failIfMajorPerformanceCaveat: force !== 'webgl',
  });
  if (!gl) return null;
  // The tile arithmetic needs full float precision in the fragment shader.
  if ((gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision ?? 0) < 23) return null;
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'WebGL';
  // Some browsers hand out a software context without calling it a caveat. Same answer.
  if (force !== 'webgl' && /swiftshader|llvmpipe|software/i.test(gpu)) return null;

  let uniforms: Record<string, WebGLUniformLocation | null> = {};
  let flowTexture: WebGLTexture | null = null;
  let flowImage: FrameSource | null = null; // kept so it can be re-uploaded after a context loss
  let crop: Rect = [0, 0, 1, 1];
  let lost = false;
  let disposed = false;

  const maxSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 2048;

  const texture = (source: FrameSource, format: number): WebGLTexture | null => {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, format, format, gl.UNSIGNED_BYTE, source);
    } catch {
      gl.deleteTexture(tex); // this browser cannot upload that kind of source
      return null;
    }
    return tex;
  };

  const uploadFlow = () => {
    // An atlas the GPU cannot hold is left out: the shader then cross-fades.
    if (!flowImage || lost || !flow || Math.max(flow.width, flow.height) > maxSize) return;
    flowTexture = texture(flowImage, gl.RGB);
  };

  /** Compiles the program and sets everything that never changes. False if the GPU refuses. */
  const setup = (): boolean => {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    uniforms = {};
    for (const name of ['uA', 'uB', 'uFlow', 'uMix', 'uFrom', 'uGap', 'uCols', 'uCell', 'uInset', 'uTile', 'uCrop', 'uGain', 'uGrade']) {
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    gl.uniform1i(uniforms.uA, 0);
    gl.uniform1i(uniforms.uB, 1);
    gl.uniform1i(uniforms.uFlow, 2);
    if (flow) {
      const [tw, th] = flow.tile;
      gl.uniform1f(uniforms.uCols, flow.cols);
      gl.uniform2f(uniforms.uCell, (tw + 2 * flow.pad) / flow.width, (th + 2 * flow.pad) / flow.height);
      gl.uniform2f(uniforms.uInset, flow.pad / flow.width, flow.pad / flow.height);
      gl.uniform2f(uniforms.uTile, tw / flow.width, th / flow.height);
    }
    // The motion values are data, not colour: no colour management, no premultiplying.
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    uploadFlow();
    return true;
  };
  if (!setup()) return null;

  const applyCrop = () => {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform4f(uniforms.uCrop, crop[0], crop[1], crop[2], crop[3]);
    if (flow) gl.uniform2f(uniforms.uGain, flow.max[0] / crop[2], flow.max[1] / crop[3]);
  };

  // The motion fields load on their own; until they arrive the shader cross-fades.
  if (flow) {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      if (disposed) return;
      const ready = (source: FrameSource) => {
        if (disposed) return;
        flowImage = source;
        uploadFlow();
        onChange();
      };
      // Decode off the main thread, and without colour conversion, where the browser allows it.
      if (typeof createImageBitmap === 'function') {
        createImageBitmap(image, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).then(ready, () => ready(image));
      } else ready(image);
    };
    image.src = flow.src;
  }

  const onLost = (event: Event) => {
    event.preventDefault(); // allows the context to be restored
    lost = true;
    flowTexture = null;
  };
  const onRestored = () => {
    lost = false;
    if (!setup()) return;
    applyCrop();
    onReset();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  return {
    kind: 'webgl',
    canvas,
    maxSize,
    describe: () => `${gpu} · ${flowTexture ? 'motion-compensated' : 'cross-fade (no motion data yet)'}`,
    resize(width, height, rect) {
      canvas.width = width;
      canvas.height = height;
      crop = rect;
      if (!lost) applyCrop();
    },
    store(source) {
      if (lost) return null;
      const tex = texture(source, gl.RGB);
      // The pixels now live on the GPU; the decoded copy in memory is no longer needed.
      if (tex && typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
      return tex;
    },
    release(frame) {
      gl.deleteTexture(frame as WebGLTexture);
    },
    draw(a, b, mix, from, gap, grade) {
      if (lost) return;
      const warp = b && flowTexture && gap >= 1 && gap <= MAX_CHAIN;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, a as WebGLTexture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, (b ?? a) as WebGLTexture);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, flowTexture ?? (a as WebGLTexture)); // never leave a sampler unbound
      gl.uniform1f(uniforms.uMix, b ? mix : 0);
      gl.uniform1f(uniforms.uFrom, from);
      gl.uniform1f(uniforms.uGap, warp ? gap : 0);
      gl.uniform3f(uniforms.uGrade, grade[0], grade[1], grade[2]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      disposed = true;
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      gl.getExtension('WEBGL_lose_context')?.loseContext(); // hand the GPU memory back now
      canvas.remove();
    },
  };
}
