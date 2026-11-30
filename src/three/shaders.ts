/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * GLSL for the island explorer's diorama: the lagoon ring, the pools, drifting
 * light particles and the water "puck" the island sits on.
 */

/* -------------------------------------------------------------------------- */
/*  Shallow lagoon + animated foam ring around the island                      */
/* -------------------------------------------------------------------------- */

export const LAGOON_VERT = /* glsl */ `
  varying vec2 vP;
  void main() {
    vP = position.xz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const LAGOON_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vP;
  uniform float uR;
  uniform float uTime;
  uniform vec3 uShallow;
  uniform vec3 uFoam;
  uniform float uLight;   // overall brightness (night dims it)

  // Must match coastRadius() in kit.ts so the foam hugs the real shoreline.
  float coast(float a) {
    return uR * (1.0 + 0.08 * sin(3.0 * a + 1.0) + 0.05 * sin(5.0 * a + 2.0) + 0.03 * sin(9.0 * a));
  }

  void main() {
    float r = length(vP);
    float a = atan(vP.y, vP.x);
    float d = r - coast(a);                // >0 outside the beach
    if (d < -0.04) discard;

    float lag = 1.0 - smoothstep(0.0, uR * 0.5, d);
    float wave = sin(d * 5.0 - uTime * 0.8 + sin(a * 7.0 + uTime * 0.2) * 1.5);
    float foam = smoothstep(0.55, 1.0, wave) * (1.0 - smoothstep(0.0, 1.3, d)) * 0.55;
    float edge = smoothstep(0.0, 0.18, d) * (1.0 - smoothstep(0.18, 0.55, d)) * 0.5;

    vec3 col = uShallow * uLight + uFoam * (foam + edge) * uLight;
    float alpha = clamp(lag * 0.62 + foam + edge, 0.0, 0.9);
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/* -------------------------------------------------------------------------- */
/*  Pool water                                                                 */
/* -------------------------------------------------------------------------- */

export const POOL_VERT = /* glsl */ `
  varying vec3 vL;
  void main() {
    vL = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const POOL_FRAG = /* glsl */ `
  precision highp float;
  varying vec3 vL;
  uniform float uTime;
  uniform vec3 uA;
  uniform vec3 uB;
  uniform float uGlow;   // pool lights at night
  void main() {
    float l = sin((vL.x * 4.0 + sin(vL.z * 3.0 + uTime)) * 3.0 + uTime * 1.5) * 0.5 + 0.5;
    float l2 = sin((vL.z * 5.0 + sin(vL.x * 2.0 - uTime * 0.7)) * 3.0 - uTime) * 0.5 + 0.5;
    vec3 c = mix(uA, uB, 0.25 + 0.35 * l + 0.25 * l2);
    c += uB * uGlow * 0.9;
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/* -------------------------------------------------------------------------- */
/*  Floating light particles (sand glints by day, fireflies by night)          */
/* -------------------------------------------------------------------------- */

export const PARTICLE_VERT = /* glsl */ `
  attribute float aSeed;
  uniform float uTime;
  uniform float uSize;
  uniform float uPR;
  uniform float uDrift;   // 1 = dust carried by a breeze, 0 = fixed in place (lanterns)
  varying float vA;
  void main() {
    vec3 p = position;
    float edge = 1.0;
    if (uDrift > 0.5) {
      // Steady one-way drift (wind to +x, a slow rise) that wraps round inside the box – nothing sways to and fro.
      p.x = mod(position.x + 35.0 + uTime * (0.3 + aSeed * 0.5), 70.0) - 35.0;
      float yy = mod(position.y - 0.4 + uTime * (0.05 + aSeed * 0.08), 13.0);
      p.y = yy + 0.4;
      // Fade at the wrap edges so a speck never pops in or out.
      edge = smoothstep(0.0, 5.0, 35.0 - abs(p.x)) * smoothstep(0.0, 1.2, yy) * smoothstep(0.0, 1.2, 13.0 - yy);
    }
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(uSize * uPR * (0.4 + aSeed) * (30.0 / -mv.z), 1.0, 26.0 * uPR);
    vA = (0.5 + 0.5 * sin(uTime * (1.0 + aSeed * 2.0) + aSeed * 40.0)) * edge; // twinkle (brightness only)
  }
`;

export const PARTICLE_FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uColor;
  uniform float uAlpha;
  varying float vA;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, d);
    a *= a;
    gl_FragColor = vec4(uColor, a * vA * uAlpha);
    #include <colorspace_fragment>
  }
`;

/* -------------------------------------------------------------------------- */
/*  Diorama water "puck" (island explorer)                                     */
/* -------------------------------------------------------------------------- */

export const PUCK_VERT = /* glsl */ `
  varying vec3 vL;
  void main() {
    vL = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const PUCK_FRAG = /* glsl */ `
  precision highp float;
  varying vec3 vL;
  uniform float uTime;
  uniform float uR;
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  void main() {
    float r = length(vL.xz);
    float k = smoothstep(uR * 0.35, uR, r);
    vec3 c = mix(uShallow, uDeep, k);
    float w = sin(r * 1.6 - uTime * 0.9 + sin(atan(vL.z, vL.x) * 5.0) * 0.6) * 0.5 + 0.5;
    c += vec3(0.08, 0.2, 0.22) * w * (1.0 - k) * 0.6;
    float rim = smoothstep(uR * 0.96, uR, r);
    c = mix(c, vec3(0.55, 0.9, 0.9), rim * 0.55);
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;
