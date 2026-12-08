// PowerSHOT K&L2 mode - Kane & Lynch 2's "digital camcorder" post-processing
// for three.js WebGPU (pure TSL).
//
// A port of the kl2-postfx rebuild: the shaders were recovered from kl2.exe and
// recompile to IOI's exact bytecode, and the per-frame wiring follows that
// repo's D3D9 previewer (preview/k2preview.cpp), whose output matches the
// original bytecode byte for byte. Each TSL stage below names the shader it
// ports (hlsl/NN_*.hlsl there). Per frame:
//
//   input            source -> W x H (sRGB-encoded, optional handheld shake)
//   blurred   08 01  4-tap downsample + 7-tap blur H/V        -> W/2 x H/2
//   bloom     08 09 01  downsample, bright pass (t, 1/(1-t)), blur H/V -> 128 x 128H/W
//   CDS       04     35-tap scene average, temporal (10%/frame) -> 1 x 1 state
//   composite 11     lens warp, unsharp mask, green fringe, bloom, auto exposure,
//                    3x3 curve-matrix grade near/far by depth  -> W x H
//   movement  13     low-res history + accumulated movement mask -> 64 x 64H/W
//   digital   12     macroblock jitter, fake compression, tinted sensor noise -> out
//
// Domain: unlike pipeline.js (0..255), values stay in the engine's 0..1
// display-encoded range so every constant (0.07, 0.0225, 0.175, ...) matches the
// HLSL 1:1. Each pass clamps to 0..1 where the game's A8R8G8B8 target would.
//
// What is faithful vs approximated is the previewer's split (see its README):
// shaders 04/11/12/13, their constants, render-target sizes, ping-pong order,
// LUT/depth-curve data and the noise texture are traced; what feeds the blurred
// and bloom targets (and their weights/threshold), the lens-flare / smear /
// censor inputs (neutral here) and the history overlay are not.

import * as THREE from "three/webgpu";
import {
  vec2, vec3, vec4, float, uniform, texture, screenUV,
  mix, max, min, dot, abs, floor, fract, length, pow, sqrt, exp, step,
  saturate, select,
} from "three/tsl";
import {
  autoRender,
  powershotLinearGrade,
  resolvePreset,
} from "./pipeline.js";
import {
  KL2_GRADE_ROWS,
  KL2_LUT_SIZE,
  makeIdentityKl2Grade,
} from "./kl2_levels.js";

export {
  KL2_GRADE_ROWS,
  KL2_LUT_SIZE,
  decodeKl2Png,
  kl2GradeFromImages,
  loadKl2Level,
  makeIdentityKl2Grade,
} from "./kl2_levels.js";

const LUMA601 = vec3(0.3, 0.59, 0.11);
const LUMA = vec3(0.299, 0.587, 0.114);

// 7-tap gaussian (shader 01). The weights are the previewer's guess, not traced.
const BLUR_WEIGHTS = (() => {
  const w = [0.227027, 0.1945946, 0.1216216, 0.054054];
  const n = w[0] + 2 * (w[1] + w[2] + w[3]);
  return w.map((x) => x / n);
})();

// 35-tap CDS grid (shader 04): x = 0.2..0.8, rows y = 0.2/0.4/0.5/0.6/0.8; the
// 3x3 centre counts 7x with 27x on its middle column. Weights sum to 149.
const CDS_TAPS = (() => {
  const taps = [];
  for (const y of [0.2, 0.4, 0.5, 0.6, 0.8]) {
    for (let i = 2; i <= 8; i += 1) {
      const x = i / 10;
      const centreRow = y >= 0.4 && y <= 0.6;
      const w = centreRow && i === 5 ? 27 : centreRow && (i === 4 || i === 6) ? 7 : 1;
      taps.push({ x, y, w });
    }
  }
  return taps;
})();

// ---------------------------------------------------------------------------
// presets
// ---------------------------------------------------------------------------

// Engine knobs, not game data. A level's own look (grade + profile) comes
// from loadKl2Level() and setLevel(); a preset only sets the camcorder.
export const KL2_PRESETS = {
  camcorder: {
    name: "K&L2 digital camcorder",
    bloom_strength: 0.45,   // composite C.w = profile p[12] + 0.45 (global profile p[12] = 0)
    exposure_floor: 0.25,   // composite D.x = profile p[19]
    sharpen: 0.5,           // param(2); unsharp amount B.x = sharpen + 1.9
    reblur: 0.0,            // param(1); B.w, blend toward the blurred buffer
    bloom_threshold: 0.7,   // bright pass (t, 1/(1-t))
    lens: 1.0,              // L = (fov / 67 deg)^4; distortion 0.4L / 0.1L
    jitter: 1.0,            // P; macroblock jitter = P * 0.015
    health: 1.0,            // < 0.4 switches the movement exponent 0.9 -> 3.25; 0 = dead
    refresh: 1.0,           // g_Refresh; 0 = movement mask accumulates
    depth_blend: 0.0,       // depth-LUT coordinate when no depth texture is bound
    history_blur: 1.0,      // history colour: 1 = blurred buffer (previewer), 0 = composite
    shake: 0.0,             // synthetic handheld shake for stills (previewer harness)
  },
};

export const KL2_PRESET_KEYS = Object.keys(KL2_PRESETS);

export function makeKl2Uniforms() {
  return {
    resolution: uniform(new THREE.Vector2(1, 1)),
    texel: uniform(new THREE.Vector2(1, 1)),      // 1/W, 1/H (composite c0.xy)
    blurTexel: uniform(new THREE.Vector2(1, 1)),  // blurred target texel
    bloomTexel: uniform(new THREE.Vector2(1, 1)), // bloom target texel
    blockCount: uniform(new THREE.Vector4(64, 36, 1 / 64, 1 / 36)), // digital c2
    frame: uniform(0),
    power: uniform(1),
    outputBrightness: uniform(0),
    outputContrast: uniform(0),
    sceneExposure: uniform(0),
    // per-frame engine state, written by renderTexture() from P below
    digital: uniform(new THREE.Vector4(1, 0, 0, 0.015)), // c0 (P, rand, frac(t/1024), P*0.015)
    detectMovement: uniform(0.9),                       // g_DetectMovement
    shakeUV: uniform(new THREE.Vector4(1, 1, 0, 0)),     // input uv scale (xy), offset (zw)
    P: {
      bloomStrength: uniform(0.45),
      exposureFloor: uniform(0.25),
      sharpen: uniform(0.5),
      reblur: uniform(0),
      bloomThreshold: uniform(0.7),
      lens: uniform(1),
      depthBlend: uniform(0),
      depthScale: uniform(0.000142877558), // composite: zc = (1/(1-z) - 1) * this
      jitter: uniform(1),
      health: uniform(1),
      refresh: uniform(1),
      historyBlur: uniform(1),
      shake: uniform(0),
      // stage switches that are pure weights (the previewer's 3/4/5 keys)
      grade: uniform(1),
      bloom: uniform(1),
      noise: uniform(1),
    },
  };
}

export function applyKl2Preset(ctx, preset) {
  const P = ctx.P;
  P.bloomStrength.value = preset.bloom_strength ?? 0.45;
  P.exposureFloor.value = preset.exposure_floor ?? 0.25;
  P.sharpen.value = preset.sharpen ?? 0.5;
  P.reblur.value = preset.reblur ?? 0;
  P.bloomThreshold.value = preset.bloom_threshold ?? 0.7;
  P.lens.value = preset.lens ?? 1;
  P.jitter.value = preset.jitter ?? 1;
  P.health.value = preset.health ?? 1;
  P.refresh.value = preset.refresh ?? 1;
  P.depthBlend.value = preset.depth_blend ?? 0;
  P.historyBlur.value = preset.history_blur ?? 1;
  P.shake.value = preset.shake ?? 0;
}

// A level's camcorder profile (ZGEOM_CheapCamValues p[12..20], as
// loadKl2Level returns it). The previewer reads two of the nine values:
// bloom = p[12] + 0.45 and the exposure floor p[19].
export function applyKl2Profile(ctx, profile) {
  if (!Array.isArray(profile) || profile.length < 8) return;
  ctx.P.bloomStrength.value = profile[0] + 0.45;
  ctx.P.exposureFloor.value = profile[7];
}

// ---------------------------------------------------------------------------
// noise texture (kl2.exe sub_415CD0, reproduced bit for bit by k2noise.py)
// ---------------------------------------------------------------------------

// 64x64 A1R5G5B5, three LCG draws per texel packed as (a<<1)|(b<<6)|(c<<11).
// The shifts straddle the format's channel fields; reproduced as-is, decoded
// to RGBA8 the way the GPU samples it. Column-major fill.
export function makeKl2NoiseData(seed = 12345) {
  let s = seed >>> 0;
  const draw = () => {
    s = (Math.imul(s, 69069) + 1) >>> 0;
    return ((s >>> 8) & 0x7fff) / 32768;
  };
  const expand = (v) => (v << 3) | (v >> 2);
  const data = new Uint8Array(64 * 64 * 4);
  for (let x = 0; x < 64; x += 1) {
    for (let y = 0; y < 64; y += 1) {
      const a = Math.floor(draw() * 32);
      const b = Math.floor(draw() * 32);
      const c = Math.floor(draw() * 32);
      const word = ((a << 1) | (b << 6) | (c << 11)) & 0xffff;
      const o = (y * 64 + x) * 4;
      data[o] = expand((word >> 10) & 31);
      data[o + 1] = expand((word >> 5) & 31);
      data[o + 2] = expand(word & 31);
      data[o + 3] = word & 0x8000 ? 255 : 0;
    }
  }
  return data;
}

// One draw of the engine's frame LCG (seed * 69069 + 1).
function lcgNext(state) {
  const next = (Math.imul(state, 69069) + 1) >>> 0;
  return { state: next, value: ((next >>> 8) & 0x7fff) / 32768 };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function srgbEncode(c) {
  const v = c.clamp(0.0, 1.0);
  return mix(v.mul(12.92), pow(v, 1.0 / 2.4).mul(1.055).sub(0.055), step(0.0031308, v));
}

function srgbDecode(c) {
  const v = c.clamp(0.0, 1.0);
  return mix(v.div(12.92), pow(v.add(0.055).div(1.055), 2.4), step(0.04045, v));
}

// D3DTADDRESS_MIRROR on a clamped sampler: reflecting the coordinate is the
// same as reflecting texel indices, so bilinear results match exactly.
function mirrorUV(uv) {
  return vec2(1.0).sub(abs(fract(uv.mul(0.5)).mul(2.0).sub(1.0)));
}

// Depth textures (and RedFormat) sample as float, not vec4.
function sampleScalar(tex, uv) {
  const s = texture(tex, uv);
  return tex.isDepthTexture === true || tex.format === THREE.RedFormat ? s : s.r;
}

// ---------------------------------------------------------------------------
// stages
// ---------------------------------------------------------------------------

// Source -> W x H, display-encoded 0..1. Exposure is a linear-light gain, as in
// every PowerShot pipeline; "linear" sources take the sRGB OETF the game's
// backbuffer would have had. The shake transform is the previewer's handheld
// wobble (identity unless P.shake > 0).
function stInput(src, ctx, inputEncoding) {
  const uv = screenUV.mul(ctx.shakeUV.xy).add(ctx.shakeUV.zw);
  const s = texture(src, uv);
  const linear = inputEncoding === "linear" ? s.rgb.max(0.0) : srgbDecode(s.rgb);
  const gain = exp(ctx.sceneExposure.mul(Math.LN2));
  return vec4(srgbEncode(linear.mul(gain)), s.a);
}

// shader 08: 4-tap diagonal box at +-delta, alpha forced to 1
function stDownsample(tex, delta) {
  const flip = vec2(-1.0, 1.0);
  const c = texture(tex, screenUV.add(delta)).rgb
    .add(texture(tex, screenUV.sub(delta)).rgb)
    .add(texture(tex, screenUV.add(delta.mul(flip))).rgb)
    .add(texture(tex, screenUV.sub(delta.mul(flip))).rgb);
  return vec4(c.mul(0.25), 1.0);
}

// shader 01: symmetric 7-tap blur along `stepUV`
function stBlur7(tex, stepUV) {
  let c = texture(tex, screenUV).mul(BLUR_WEIGHTS[0]);
  for (let i = 1; i <= 3; i += 1) {
    const o = stepUV.mul(i);
    c = c.add(texture(tex, screenUV.add(o)).mul(BLUR_WEIGHTS[i]));
    c = c.add(texture(tex, screenUV.sub(o)).mul(BLUR_WEIGHTS[i]));
  }
  return c;
}

// shader 09: bright pass (t, 1/(1-t)); the scaled result saturates in the
// engine's 8-bit target
function stBrightPass(tex, ctx) {
  const t = ctx.P.bloomThreshold;
  const scale = float(1.0).div(float(1.0).sub(t).max(1e-3));
  return vec4(saturate(saturate(texture(tex, screenUV).rgb.sub(t)).mul(scale)), 1.0);
}

// shader 04: scene average / exposure tracker. The engine stores the value as
// an 8-bit hi/lo pair in a 2x1 target (decoded v = hi + lo/255, alpha scaled
// by 63.75); this keeps the decoded value itself in a 1x1 float target:
//   rgb = running average colour, 10% new per frame
//   a   = (trend + 2) / 4, trend = 0.95 * old trend + (sqrt(lum) - sqrt(old.r))
// Downstream: composite exposure = .g, digital noise gain = .b.
function stCds(blurTex, prevTex) {
  const old = texture(prevTex, vec2(0.5, 0.5));
  let sum = null;
  for (const { x, y, w } of CDS_TAPS) {
    const tap = texture(blurTex, vec2(x, y)).rgb;
    const term = w === 1 ? tap : tap.mul(w);
    sum = sum === null ? term : sum.add(term);
  }
  const avg = sum.div(149.0);
  const lum = sqrt(abs(dot(LUMA601, avg)));
  const oldLum = sqrt(abs(old.r));
  const trend = old.a.sub(0.5).mul(3.8).add(lum.sub(oldLum));
  const rgb = avg.mul(0.1).add(old.rgb.mul(0.9));
  return saturate(vec4(rgb, trend.add(2.0).mul(0.25)));
}

// shader 11: the composite. Lens flare / smear / censor inputs are neutral
// (as in the previewer), which drops the flare add, the flare re-blur mask and
// the rolling band x smear term.
function stComposite(colorTex, blurTex, bloomTex, cdsTex, gradeTex, depthLutTex, depthTex, ctx) {
  const P = ctx.P;
  const uv = screenUV;

  // lens distortion: c0.zw = (0.4L, 0.1L), applied as .wz
  const bendScale = vec2(P.lens.mul(0.1), P.lens.mul(0.4));
  const bend = uv.yx.sub(1.0).mul(uv.yx).mul(bendScale);
  const lensUV = bend.mul(uv.sub(0.5)).add(uv);

  // unsharp mask against the blurred buffer
  const blurred = texture(blurTex, lensUV);
  const color = texture(colorTex, mirrorUV(lensUV));
  const diff = blurred.rgb.sub(color.rgb);
  const d = dot(diff, vec3(0.4, 0.4, 0.2));
  // d + 0.001 is only ever near zero where the numerator is already zero
  const k = saturate(d.sub(0.07)).mul(1.0752689).div(d.add(0.001).max(1e-4));
  const sharpAmount = P.sharpen.add(1.9);
  const sharp = saturate(color.rgb.sub(diff.mul(k).mul(sharpAmount)));

  // re-blur: saturate(flare.a * 32 + B.w), flare.a = 0
  let col = mix(sharp, blurred.rgb, saturate(P.reblur));

  // green-channel radial fringe: offset ~ r^4 * 2.5, blend ~ saturate(r^4 * 20)
  const toCenter = vec2(0.5).sub(uv);
  const r2 = dot(toCenter, toCenter);
  const r4 = r2.mul(r2);
  const shiftUV = lensUV.add(ctx.texel.mul(r4.mul(2.5 * 8.0)));
  const shiftedG = texture(colorTex, mirrorUV(shiftUV)).g;
  col = vec3(col.r, mix(col.g, shiftedG, saturate(r4.mul(20.0))), col.b);

  // bloom (BORDER sampler: lensUV never leaves 0..1, the warp only pulls inward)
  const bloom = texture(bloomTex, lensUV).rgb.mul(P.bloom);
  col = bloom.mul(P.bloomStrength).add(col);

  // auto exposure from the CDS average
  const exposure = texture(cdsTex, vec2(0.5, 0.5)).g;
  const exposed = min(max(col.sub(exposure.mul(col.add(bloom).add(0.5))), col.mul(P.exposureFloor)), 1.0);

  // 3x3 curve-matrix grade, near (rows 0-2) and far (rows 3-5), POINT clamp
  const row = (r) => (r + 0.5) / KL2_GRADE_ROWS;
  const lut = (u, r) => texture(gradeTex, vec2(u, row(r))).rgb;
  const nearC = lut(exposed.r, 0).add(lut(exposed.g, 1)).add(lut(exposed.b, 2));
  const farC = lut(exposed.r, 3).add(lut(exposed.g, 4)).add(lut(exposed.b, 5));

  let zc;
  if (depthTex) {
    const z = sampleScalar(depthTex, lensUV).clamp(0.000001, 0.99999);
    zc = saturate(float(1.0).div(float(1.0).sub(z)).sub(1.0).mul(P.depthScale));
  } else {
    zc = saturate(P.depthBlend);
  }
  const dBlend = texture(depthLutTex, vec2(zc, 0.5)).r;
  const result = mix(exposed, mix(nearC, farC, dBlend), P.grade);

  return vec4(saturate(result), color.a);
}

// shader 13: movement detector / low-res history. The overlay is the blurred
// buffer bound as texBloodAndRainHack; its alpha (blood/rain coverage in the
// engine) is 1 out of the previewer's blur chain, so P.historyBlur stands in.
function stMovement(frameTex, overlayTex, prevTex, ctx) {
  const frame = texture(frameTex, screenUV);
  const overlay = texture(overlayTex, screenUV);
  const color = mix(frame.rgb, overlay.rgb, ctx.P.historyBlur);
  const history = texture(prevTex, screenUV);
  const delta = length(abs(color.sub(history.rgb)));
  const movement = saturate(pow(delta, ctx.detectMovement).sub(0.175));
  const accum = saturate(history.a.add(movement));
  return vec4(color, mix(accum, movement, ctx.P.refresh));
}

// shader 12: the digital camcorder pass (censor input neutral)
function digitalColor(frameTex, historyTex, noiseTex, cdsTex, ctx) {
  const uv = screenUV;
  const params = ctx.digital;

  // macroblock grid
  const blockPos = ctx.blockCount.xy.mul(uv);
  const block = floor(blockPos);
  const blockRnd = block.mul(0.1);

  // per-block noise, scrolled by (rand, frac(t/1024))
  const noiseUV = blockPos.mul(0.0625).add(block.mul(0.1).add(params.yz));
  const n = texture(noiseTex, noiseUV);
  let noise = saturate(vec3(n.r, n.b, n.g).sub(0.3));

  // block jitter where things move
  const lowRez = texture(historyTex, uv);
  const jitUV = uv.add(blockRnd.mul(lowRez.a).mul(params.w));
  const color = texture(frameTex, jitUV);

  // fake compression: average with the low-res frame unless they differ enough
  const diff = length(lowRez.rgb.sub(color.rgb));
  const threshold = lowRez.a.mul(0.05).add(0.0225);
  let result = select(diff.greaterThanEqual(threshold), color.rgb, color.rgb.add(lowRez.rgb).mul(0.5));

  // sensor noise: gain from the CDS blue, mostly in the shadows, tinted
  const gain = texture(cdsTex, vec2(0.5, 0.5)).b.mul(ctx.P.noise);
  const dark = saturate(float(0.875).sub(dot(color.rgb, LUMA601)));
  noise = noise.mul(gain).mul(dark);
  result = noise.mul(vec3(0.160837501, 0.105250001, 0.319674999)).add(result);

  return vec4(result, color.a);
}

// Final: power mix against the encoded input, PowerShot's shared output grade
// (linear, pivoted on 18% grey), alpha as in pipeline.js.
function outputColor(effect, inputTex, ctx) {
  const source = texture(inputTex, screenUV);
  const mixed = mix(source.rgb, effect.rgb, ctx.power);
  const lin = mixed.clamp(0.0, 1.0).pow(2.2);
  const graded = powershotLinearGrade(lin, ctx).pow(1.0 / 2.2).clamp(0.0, 1.0);
  const sourceAlpha = source.a.clamp(0.0, 1.0);
  const effectAlpha = dot(abs(mixed.sub(source.rgb)), LUMA).sub(0.002).mul(6.0).clamp(0.0, 0.65);
  const alpha = sourceAlpha.add(effectAlpha.mul(sourceAlpha.oneMinus())).clamp(0.0, 1.0);
  return vec4(graded, alpha);
}

// ---------------------------------------------------------------------------
// pipeline
// ---------------------------------------------------------------------------

export const KL2_STAGE_DEFS = [
  { id: "composite", label: "Composite (lens, sharpen, bloom, exposure, grade)" },
  { id: "digital", label: "Digital camcorder (blocks, compression, noise)" },
  { id: "grade", label: "Colour grade" },
  { id: "bloom", label: "Bloom" },
  { id: "noise", label: "Sensor noise" },
];

// stages that are pure weights inside the composite / digital pass
const WEIGHT_STAGES = { grade: "grade", bloom: "bloom", noise: "noise" };

export class Kl2Pipeline {
  constructor(renderer) {
    this.renderer = renderer;
    this.ctx = makeKl2Uniforms();

    const opts = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      colorSpace: THREE.NoColorSpace,
    };
    const pointOpts = { ...opts, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
    this.rtIn = new THREE.RenderTarget(1, 1, opts);
    this.rtComp = new THREE.RenderTarget(1, 1, { ...opts });
    this.rtBlurA = new THREE.RenderTarget(1, 1, { ...opts });
    this.rtBlurB = new THREE.RenderTarget(1, 1, { ...opts });
    this.rtBloomA = new THREE.RenderTarget(1, 1, { ...opts });
    this.rtBloomB = new THREE.RenderTarget(1, 1, { ...opts });
    // movement history: one texel per macroblock, point-sampled by both the
    // movement and digital passes (which is what makes the blocks)
    this.rtHistA = new THREE.RenderTarget(1, 1, pointOpts);
    this.rtHistB = new THREE.RenderTarget(1, 1, { ...pointOpts });
    // CDS state: the engine's hi/lo 8-bit pair is ~16-bit, so keep fp32 where
    // it is sampleable (see pipeline.js on float32-filterable).
    const cdsType = renderer.hasFeature?.("float32-filterable") ? THREE.FloatType : THREE.HalfFloatType;
    this.rtCdsA = new THREE.RenderTarget(1, 1, { ...pointOpts, type: cdsType });
    this.rtCdsB = new THREE.RenderTarget(1, 1, { ...pointOpts, type: cdsType });

    // grade LUTs (256 x 6, POINT clamp) and depth-blend curve (256 x 1)
    this.gradeData = new Uint8Array(KL2_LUT_SIZE * KL2_GRADE_ROWS * 4);
    this.gradeTexture = this._dataTexture(this.gradeData, KL2_LUT_SIZE, KL2_GRADE_ROWS, THREE.NearestFilter);
    this.depthLutData = new Uint8Array(KL2_LUT_SIZE * 4);
    this.depthLutTexture = this._dataTexture(this.depthLutData, KL2_LUT_SIZE, 1, THREE.NearestFilter);
    this.noiseTexture = this._dataTexture(makeKl2NoiseData(), 64, 64, THREE.LinearFilter);
    this.noiseTexture.wrapS = THREE.RepeatWrapping;
    this.noiseTexture.wrapT = THREE.RepeatWrapping;
    this.grade = null;
    this.setGrade(null);

    this.quadScene = new THREE.Scene();
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.mesh.frustumCulled = false;
    this.quadScene.add(this.mesh);

    this.enabled = new Set(KL2_STAGE_DEFS.map((s) => s.id));
    this.source = null;
    this.depthTexture = null;
    this.inputEncoding = "srgb";
    this.size = { w: 0, h: 0 };
    this.steps = [];
    this.outputMat = null;
    this.clearMat = null;
    this.dirty = true;
    this.historyNeedsInit = true;
    this.timeMs = 0;
    this.lcgState = 12345;
    this.lcgValue = 0;
    this.lastFrame = null;
  }

  _dataTexture(data, w, h, filter) {
    const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.minFilter = filter;
    tex.magFilter = filter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  _mat(colorNode) {
    const m = new THREE.MeshBasicNodeMaterial();
    m.colorNode = colorNode;
    m.depthTest = false;
    m.depthWrite = false;
    m.toneMapped = false;
    // NoBlending keeps alpha: the history mask and CDS trend live there, and
    // an opaque NormalBlending material would force it to 1
    m.blending = THREE.NoBlending;
    return m;
  }

  setInputEncoding(mode) {
    const next = mode === "linear" ? "linear" : "srgb";
    if (this.inputEncoding === next) return;
    this.inputEncoding = next;
    this.dirty = true;
  }

  setInputExposure(stops = 0) {
    this.ctx.sceneExposure.value = Number.isFinite(stops) ? stops : 0;
  }

  setOutputColorGrading({ brightness = 0, contrast = 0 } = {}) {
    this.ctx.outputBrightness.value = Number.isFinite(brightness) ? brightness : 0;
    this.ctx.outputContrast.value = Number.isFinite(contrast) ? contrast : 0;
  }

  // Accepts a KL2_PRESETS key ("camcorder") or a preset object. Leaves the
  // grade alone; levels carry their own (setLevel).
  setPreset(preset) {
    applyKl2Preset(this.ctx, resolvePreset(KL2_PRESETS, preset, "K&L2 preset"));
    return this;
  }

  // A grade from loadKl2Level / kl2GradeFromImages, or null for identity.
  // Uploads into the existing LUT textures: no graph rebuild.
  setGrade(grade) {
    const g = grade || makeIdentityKl2Grade();
    if (!(g.luts instanceof Uint8Array) || g.luts.length < this.gradeData.length) {
      throw new Error(`K&L2 grade needs ${KL2_GRADE_ROWS} LUT rows of ${KL2_LUT_SIZE} RGBA texels`);
    }
    this.gradeData.set(g.luts.subarray(0, this.gradeData.length));
    this.depthLutData.fill(0);
    for (let i = 0; i < KL2_LUT_SIZE; i += 1) {
      const v = g.depthBlur ? g.depthBlur[i] : 0;
      this.depthLutData[i * 4] = this.depthLutData[i * 4 + 1] = this.depthLutData[i * 4 + 2] = v;
      this.depthLutData[i * 4 + 3] = 255;
    }
    this.gradeTexture.needsUpdate = true;
    this.depthLutTexture.needsUpdate = true;
    this.grade = grade || null;
    return this;
  }

  // A level from loadKl2Level(): its camcorder profile and grade.
  setLevel(level) {
    if (!level) return this.setGrade(null);
    applyKl2Profile(this.ctx, level.profile);
    return this.setGrade(level.grade);
  }

  // Optional scene depth for the near/far grade blend (standard [0,1] depth;
  // the composite's 1/(1-z) mapping assumes a perspective, non-reversed,
  // non-logarithmic buffer). Without one, P.depthBlend is the LUT coordinate.
  setDepthTexture(tex) {
    const next = tex || null;
    if (this.depthTexture === next) return;
    this.depthTexture = next;
    this.dirty = true;
  }

  setSource(tex) {
    if (this.source === tex) return;
    this.source = tex;
    this.dirty = true;
  }

  setSize(w, h) {
    if (w === this.size.w && h === this.size.h) return;
    this.size = { w, h };
    this.rtIn.setSize(w, h);
    this.rtComp.setSize(w, h);
    // integer sizes exactly as sub_6683B0 / the previewer compute them
    const bw = Math.max(1, Math.floor(w / 2));
    const bh = Math.max(1, Math.floor(h / 2));
    const aspect1024 = Math.floor((h * 1024) / w);
    const bloomH = Math.max(1, aspect1024 >> 3);
    const histH = Math.max(1, aspect1024 >> 4);
    this.rtBlurA.setSize(bw, bh);
    this.rtBlurB.setSize(bw, bh);
    this.rtBloomA.setSize(128, bloomH);
    this.rtBloomB.setSize(128, bloomH);
    this.rtHistA.setSize(64, histH);
    this.rtHistB.setSize(64, histH);
    this.ctx.resolution.value.set(w, h);
    this.ctx.texel.value.set(1 / w, 1 / h);
    this.ctx.blurTexel.value.set(1 / bw, 1 / bh);
    this.ctx.bloomTexel.value.set(1 / 128, 1 / bloomH);
    this.ctx.blockCount.value.set(64, (64 * h) / w, 1 / 64, w / (64 * h));
    this.historyNeedsInit = true;
    this.dirty = true;
  }

  setEnabled(id, on) {
    const has = this.enabled.has(id);
    if (on === has) return;
    if (on) this.enabled.add(id);
    else this.enabled.delete(id);
    const weight = WEIGHT_STAGES[id];
    if (weight) this.ctx.P[weight].value = on ? 1 : 0;
    else this.dirty = true;
  }

  // Movement history and the exposure tracker start from black, as the
  // engine's freshly cleared targets do.
  clearHistory() {
    this.historyNeedsInit = true;
  }

  _rebuild() {
    for (const s of this.steps) s.material.dispose();
    if (this.outputMat) this.outputMat.dispose();
    this.steps = [];
    this.outputMat = null;
    this.dirty = false;
    if (!this.source) return;
    if (!this.clearMat) this.clearMat = this._mat(vec4(0.0));

    const ctx = this.ctx;
    const push = (node, target) => this.steps.push({ material: this._mat(node), target });
    const xStep = (t) => vec2(t.x, 0.0);
    const yStep = (t) => vec2(0.0, t.y);

    push(stInput(this.source, ctx, this.inputEncoding), this.rtIn);

    // blurred buffer W/2 x H/2
    push(stDownsample(this.rtIn.texture, ctx.texel), this.rtBlurA);
    push(stBlur7(this.rtBlurA.texture, xStep(ctx.blurTexel)), this.rtBlurB);
    push(stBlur7(this.rtBlurB.texture, yStep(ctx.blurTexel)), this.rtBlurA);

    // bloom 128 x 128H/W
    push(stDownsample(this.rtBlurA.texture, ctx.blurTexel), this.rtBloomA);
    push(stBrightPass(this.rtBloomA.texture, ctx), this.rtBloomB);
    push(stBlur7(this.rtBloomB.texture, xStep(ctx.bloomTexel)), this.rtBloomA);
    push(stBlur7(this.rtBloomA.texture, yStep(ctx.bloomTexel)), this.rtBloomB);

    // CDS: update A -> B, copy B -> A (everything downstream reads A)
    push(stCds(this.rtBlurA.texture, this.rtCdsA.texture), this.rtCdsB);
    push(texture(this.rtCdsB.texture, vec2(0.5, 0.5)), this.rtCdsA);

    let frameTex = this.rtIn.texture;
    if (this.enabled.has("composite")) {
      push(stComposite(
        this.rtIn.texture,
        this.rtBlurA.texture,
        this.rtBloomB.texture,
        this.rtCdsA.texture,
        this.gradeTexture,
        this.depthLutTexture,
        this.depthTexture,
        ctx,
      ), this.rtComp);
      frameTex = this.rtComp.texture;
    }

    let finalColor;
    if (this.enabled.has("digital")) {
      // movement history: update A -> B, copy B -> A
      push(stMovement(frameTex, this.rtBlurA.texture, this.rtHistA.texture, ctx), this.rtHistB);
      push(texture(this.rtHistB.texture, screenUV), this.rtHistA);
      finalColor = digitalColor(frameTex, this.rtHistA.texture, this.noiseTexture, this.rtCdsA.texture, ctx);
    } else {
      finalColor = texture(frameTex, screenUV);
    }

    this.outputMat = this._mat(outputColor(finalColor, this.rtIn.texture, ctx));
    this.outputMat.transparent = true;
  }

  // Per-frame engine state: frame LCG, clock, health-driven movement
  // detection (sub_89C760 as the previewer models it), handheld shake.
  _updateFrameState(frame, dt) {
    const step = Math.min(Math.max(Number.isFinite(dt) ? dt : 1 / 60, 0), 0.1);
    this.timeMs += step * 1000;
    if (frame !== this.lastFrame) {
      const r = lcgNext(this.lcgState);
      this.lcgState = r.state;
      this.lcgValue = r.value;
      this.lastFrame = frame;
    }

    const P = this.ctx.P;
    const health = P.health.value;
    const dead = health < 1e-6;
    this.ctx.detectMovement.value = dead ? 1.85 : health < 0.4 ? 3.25 : 0.9;
    const jitter = dead ? 0 : P.jitter.value;
    this.ctx.digital.value.set(jitter, this.lcgValue, (this.timeMs / 1024) % 1, jitter * 0.015);

    const a = P.shake.value;
    if (a > 0) {
      const t = (this.timeMs / 1000) * (0.5 + 0.5 * a);
      const z = a >= 1 ? 0.9 : 1 - 0.1 * a;
      const ox = a * (0.010 * Math.sin(t * 0.7) + 0.005 * Math.sin(t * 2.3 + 1.0) + 0.002 * Math.sin(t * 9.1));
      const oy = a * (0.007 * Math.sin(t * 0.9 + 2.0) + 0.004 * Math.sin(t * 3.1) + 0.002 * Math.sin(t * 8.3 + 0.5));
      this.ctx.shakeUV.value.set(z, z, 0.5 - z / 2 + ox, 0.5 - z / 2 + oy);
    } else {
      this.ctx.shakeUV.value.set(1, 1, 0, 0);
    }
  }

  renderTexture(inputTexture, frame = 0, { outputTarget = null, dt = 1 / 60, depthTexture } = {}) {
    if (!inputTexture) return false;
    if (depthTexture !== undefined) this.setDepthTexture(depthTexture);
    this.setSource(inputTexture);
    if (this.dirty) this._rebuild();
    if (!this.source || !this.outputMat) return false;
    this.ctx.frame.value = frame;
    this._updateFrameState(frame, dt);
    const r = this.renderer;
    const previousTarget = r.getRenderTarget?.() ?? null;

    try {
      if (this.historyNeedsInit) {
        this.mesh.material = this.clearMat;
        for (const target of [this.rtHistA, this.rtHistB, this.rtCdsA, this.rtCdsB]) {
          r.setRenderTarget(target);
          r.render(this.quadScene, this.quadCam);
        }
        this.historyNeedsInit = false;
      }
      for (const step of this.steps) {
        this.mesh.material = step.material;
        r.setRenderTarget(step.target);
        r.render(this.quadScene, this.quadCam);
      }
      this.mesh.material = this.outputMat;
      r.setRenderTarget(outputTarget);
      r.render(this.quadScene, this.quadCam);
      return true;
    } finally {
      r.setRenderTarget(previousTarget);
    }
  }

  // See autoRender for the legacy/friendly overload contract (withDt: the
  // friendly path measures dt for the clock and shake).
  async render(input, options = {}) {
    return autoRender(this, input, options, this.source, true);
  }

  dispose() {
    for (const s of this.steps) s.material.dispose();
    this.steps = [];
    if (this.outputMat) this.outputMat.dispose();
    this.outputMat = null;
    if (this.clearMat) this.clearMat.dispose();
    this.clearMat = null;
    for (const rt of [
      this.rtIn, this.rtComp, this.rtBlurA, this.rtBlurB, this.rtBloomA, this.rtBloomB,
      this.rtHistA, this.rtHistB, this.rtCdsA, this.rtCdsB,
    ]) rt.dispose();
    this.gradeTexture.dispose();
    this.depthLutTexture.dispose();
    this.noiseTexture.dispose();
    this.mesh.geometry.dispose();
  }
}
